import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieParser from 'cookie-parser';
import { WebSocketServer } from 'ws';

import { q, migrate, getSetting, setSetting, pruneLocations } from './db.js';
import { geocode, findPlace, parseStopLine, routingProvider, googleUsage, haversineMeters } from './google.js';
import { currentWeather, refreshWeather, startWeatherLoop } from './weather.js';
import { loadTrip, listActiveTrips, recalcTrip, syncTripStops, setTripStopOrder } from './trips.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || ADMIN_PASSWORD || 'dev-secret';
const LIVE_RECALC_MS = Number(process.env.LIVE_RECALC_MINUTES || 2) * 60 * 1000;
const ARRIVE_RADIUS_M = Number(process.env.ARRIVE_RADIUS_METERS || 100);
const SHOP_RADIUS_M = Number(process.env.SHOP_RADIUS_METERS || 150);

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '200kb' }));
app.use(cookieParser());

// ---------- 登入 ----------
const sessionValue = () =>
  crypto.createHmac('sha256', SESSION_SECRET).update('admin-session-v1').digest('hex');

function isAdmin(req) {
  if (!ADMIN_PASSWORD) return true; // 本機開發未設定密碼時不需登入
  return req.cookies?.sid === sessionValue();
}
function requireAdmin(req, res, next) {
  if (isAdmin(req)) return next();
  return res.status(401).json({ error: '請先登入' });
}

app.post('/api/login', (req, res) => {
  const pw = String(req.body?.password ?? '');
  const ok =
    ADMIN_PASSWORD &&
    pw.length === ADMIN_PASSWORD.length &&
    crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(ADMIN_PASSWORD));
  if (!ok && ADMIN_PASSWORD) return res.status(401).json({ error: '密碼錯誤' });
  res.cookie('sid', sessionValue(), {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure,
    maxAge: 1000 * 60 * 60 * 24 * 30,
  });
  return res.json({ ok: true });
});
app.post('/api/logout', (req, res) => {
  res.clearCookie('sid');
  res.json({ ok: true });
});
app.get('/api/session', (req, res) => res.json({ loggedIn: isAdmin(req), needsPassword: Boolean(ADMIN_PASSWORD) }));

// ---------- 即時推播 ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (!req.url.startsWith('/ws')) return socket.destroy();
  const cookies = Object.fromEntries(
    (req.headers.cookie ?? '').split(';').map((c) => c.trim().split('=').map(decodeURIComponent)),
  );
  if (ADMIN_PASSWORD && cookies.sid !== sessionValue()) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});
function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const c of wss.clients) if (c.readyState === 1) c.send(data);
}
const changed = (what = 'all') => broadcast({ type: 'changed', what });
// 保持連線（也讓 Railway Free 方案在有人開著畫面時不會休眠）
setInterval(() => broadcast({ type: 'ping', at: Date.now() }), 30000);

// ---------- 小工具 ----------
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((err) => {
    console.error(err);
    res.status(400).json({ error: err.message });
  });
const num = (v, d = null) => (v === '' || v == null || Number.isNaN(Number(v)) ? d : Number(v));
const str = (v) => (v == null || v === '' ? null : String(v).trim());
const newToken = () => crypto.randomBytes(18).toString('base64url');

// ---------- 整體狀態 ----------
app.get(
  '/api/state',
  requireAdmin,
  wrap(async (req, res) => {
    const [shop, vehicles, devices, stops, bookings, trips, weather] = await Promise.all([
      getSetting('shop'),
      q('SELECT * FROM vehicles WHERE NOT archived ORDER BY id'),
      q('SELECT * FROM devices ORDER BY id'),
      q('SELECT * FROM stops WHERE NOT archived ORDER BY name'),
      q(`SELECT * FROM bookings
          WHERE status IN ('waiting','assigned')
             OR (status = 'done' AND created_at > now() - interval '12 hours')
          ORDER BY COALESCE(requested_time, created_at)`),
      listActiveTrips(),
      currentWeather(),
    ]);
    res.json({
      shop,
      vehicles: vehicles.rows,
      devices: devices.rows,
      stops: stops.rows,
      bookings: bookings.rows,
      trips,
      weather,
      routing: { provider: routingProvider(), usage: googleUsage() },
      serverTime: new Date().toISOString(),
    });
  }),
);

// ---------- 車輛 ----------
app.post(
  '/api/vehicles',
  requireAdmin,
  wrap(async (req, res) => {
    const b = req.body;
    if (!str(b.name)) throw new Error('請輸入車名');
    const { rows } = await q(
      `INSERT INTO vehicles (name, plate, seats, ski_capacity, driver_name, notes)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [str(b.name), str(b.plate), num(b.seats, 8), num(b.ski_capacity, 8), str(b.driver_name), str(b.notes)],
    );
    changed();
    res.json(rows[0]);
  }),
);
app.put(
  '/api/vehicles/:id',
  requireAdmin,
  wrap(async (req, res) => {
    const b = req.body;
    const { rows } = await q(
      `UPDATE vehicles SET name=$1, plate=$2, seats=$3, ski_capacity=$4, driver_name=$5, notes=$6
        WHERE id=$7 RETURNING *`,
      [str(b.name), str(b.plate), num(b.seats, 8), num(b.ski_capacity, 8), str(b.driver_name), str(b.notes), req.params.id],
    );
    changed();
    res.json(rows[0]);
  }),
);
app.delete(
  '/api/vehicles/:id',
  requireAdmin,
  wrap(async (req, res) => {
    await q('UPDATE vehicles SET archived = TRUE WHERE id = $1', [req.params.id]);
    await q('UPDATE devices SET vehicle_id = NULL WHERE vehicle_id = $1', [req.params.id]);
    changed();
    res.json({ ok: true });
  }),
);

// ---------- 定位裝置（公務 iPhone） ----------
app.post(
  '/api/devices',
  requireAdmin,
  wrap(async (req, res) => {
    const name = str(req.body.name) ?? '公務 iPhone';
    const { rows } = await q(
      'INSERT INTO devices (name, token, vehicle_id) VALUES ($1, $2, $3) RETURNING *',
      [name, newToken(), num(req.body.vehicle_id)],
    );
    changed();
    res.json(rows[0]);
  }),
);
// 換車：把裝置改綁到另一台車
app.put(
  '/api/devices/:id',
  requireAdmin,
  wrap(async (req, res) => {
    const { rows } = await q(
      'UPDATE devices SET name = COALESCE($1, name), vehicle_id = $2 WHERE id = $3 RETURNING *',
      [str(req.body.name), num(req.body.vehicle_id), req.params.id],
    );
    changed();
    res.json(rows[0]);
  }),
);
app.post(
  '/api/devices/:id/token',
  requireAdmin,
  wrap(async (req, res) => {
    const { rows } = await q('UPDATE devices SET token = $1 WHERE id = $2 RETURNING *', [newToken(), req.params.id]);
    changed();
    res.json(rows[0]);
  }),
);
app.delete(
  '/api/devices/:id',
  requireAdmin,
  wrap(async (req, res) => {
    await q('DELETE FROM devices WHERE id = $1', [req.params.id]);
    changed();
    res.json({ ok: true });
  }),
);

// ---------- 停靠點 ----------
async function resolveCoords(b) {
  let lat = num(b.lat);
  let lng = num(b.lng);
  let address = str(b.address);
  if ((lat == null || lng == null) && address) {
    const g = await geocode(address, await getSetting('shop'));
    lat = g.lat;
    lng = g.lng;
  }
  if (lat == null || lng == null) throw new Error('請輸入日文地址，或直接輸入緯度、經度');
  return { lat, lng, address };
}
// 批次匯入：每行一個停靠點。已有同名的會跳過；沒有座標的用店名（或地址）查詢。
app.post(
  '/api/stops/import',
  requireAdmin,
  wrap(async (req, res) => {
    const lines = (Array.isArray(req.body.lines) ? req.body.lines : []).slice(0, 25);
    const shop = await getSetting('shop');
    const results = [];
    for (const raw of lines) {
      const row = parseStopLine(raw);
      if (!row) continue;
      try {
        const dup = await q('SELECT id FROM stops WHERE NOT archived AND lower(name) = lower($1)', [row.name]);
        if (dup.rows.length) {
          results.push({ name: row.name, status: 'skipped', message: '已經有同名的停靠點' });
          continue;
        }
        let { lat, lng, address } = row;
        let note = null;
        if (lat == null) {
          if (address) {
            const g = await geocode(address, shop);
            ({ lat, lng } = g);
          } else {
            const g = await findPlace(row.name, shop);
            ({ lat, lng } = g);
            address = g.formatted;
            note = g.matchedName && g.matchedName !== row.name ? `對到：${g.matchedName}，請確認` : null;
          }
        }
        const km = haversineMeters(shop, { lat, lng }) / 1000;
        if (km > 40) note = `${note ? `${note}；` : ''}離店舖 ${Math.round(km)} 公里，請確認位置`;
        await q('INSERT INTO stops (name, address, lat, lng) VALUES ($1,$2,$3,$4)', [row.name, address, lat, lng]);
        results.push({ name: row.name, status: 'added', message: note });
      } catch (err) {
        results.push({ name: row.name, status: 'failed', message: err.message });
      }
    }
    changed();
    res.json({ results });
  }),
);

app.post(
  '/api/stops',
  requireAdmin,
  wrap(async (req, res) => {
    const b = req.body;
    if (!str(b.name)) throw new Error('請輸入停靠點名稱');
    const c = await resolveCoords(b);
    const { rows } = await q(
      'INSERT INTO stops (name, address, lat, lng, notes) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [str(b.name), c.address, c.lat, c.lng, str(b.notes)],
    );
    changed();
    res.json(rows[0]);
  }),
);
app.put(
  '/api/stops/:id',
  requireAdmin,
  wrap(async (req, res) => {
    const b = req.body;
    const c = await resolveCoords(b);
    const { rows } = await q(
      'UPDATE stops SET name=$1, address=$2, lat=$3, lng=$4, notes=$5 WHERE id=$6 RETURNING *',
      [str(b.name), c.address, c.lat, c.lng, str(b.notes), req.params.id],
    );
    changed();
    res.json(rows[0]);
  }),
);
app.delete(
  '/api/stops/:id',
  requireAdmin,
  wrap(async (req, res) => {
    await q('UPDATE stops SET archived = TRUE WHERE id = $1', [req.params.id]);
    changed();
    res.json({ ok: true });
  }),
);

// ---------- 設定 ----------
app.put(
  '/api/settings/shop',
  requireAdmin,
  wrap(async (req, res) => {
    const b = req.body;
    const c = await resolveCoords(b);
    const shop = { name: str(b.name) ?? '店舖', address: c.address, lat: c.lat, lng: c.lng, geocoded: true };
    await setSetting('shop', shop);
    refreshWeather().catch(() => {});
    changed();
    res.json(shop);
  }),
);
app.put(
  '/api/settings/weather_mode',
  requireAdmin,
  wrap(async (req, res) => {
    const mode = { manual: Boolean(req.body.manual), factor: Math.min(3, Math.max(1, num(req.body.factor, 1.5))) };
    await setSetting('weather_mode', mode);
    await recalcPlannedTrips();
    changed();
    res.json(mode);
  }),
);
app.post(
  '/api/weather/refresh',
  requireAdmin,
  wrap(async (req, res) => {
    await refreshWeather();
    await recalcPlannedTrips();
    changed();
    res.json(await currentWeather());
  }),
);

async function recalcPlannedTrips() {
  const { rows } = await q(`SELECT id FROM trips WHERE status = 'planned'`);
  for (const r of rows) await recalcTrip(r.id).catch((e) => console.warn(e.message));
}

// ---------- 客人 ----------
app.post(
  '/api/bookings',
  requireAdmin,
  wrap(async (req, res) => {
    const b = req.body;
    if (!str(b.customer_name)) throw new Error('請輸入客人姓名');
    const { rows } = await q(
      `INSERT INTO bookings (customer_name, phone, party_size, ski_count, stop_id, direction, requested_time, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [
        str(b.customer_name), str(b.phone), num(b.party_size, 1), num(b.ski_count, 0),
        num(b.stop_id), b.direction === 'from_shop' ? 'from_shop' : 'to_shop', str(b.requested_time), str(b.notes),
      ],
    );
    changed();
    res.json(rows[0]);
  }),
);
app.put(
  '/api/bookings/:id',
  requireAdmin,
  wrap(async (req, res) => {
    const b = req.body;
    const { rows } = await q(
      `UPDATE bookings SET customer_name=$1, phone=$2, party_size=$3, ski_count=$4, stop_id=$5,
              direction=$6, requested_time=$7, notes=$8 WHERE id=$9 RETURNING *`,
      [
        str(b.customer_name), str(b.phone), num(b.party_size, 1), num(b.ski_count, 0), num(b.stop_id),
        b.direction === 'from_shop' ? 'from_shop' : 'to_shop', str(b.requested_time), str(b.notes), req.params.id,
      ],
    );
    if (rows[0]?.trip_id) {
      await syncTripStops(rows[0].trip_id);
      await recalcTrip(rows[0].trip_id);
    }
    changed();
    res.json(rows[0]);
  }),
);
app.post(
  '/api/bookings/:id/cancel',
  requireAdmin,
  wrap(async (req, res) => {
    const before = await q('SELECT trip_id FROM bookings WHERE id = $1', [req.params.id]);
    const oldTrip = before.rows[0]?.trip_id;
    await q(`UPDATE bookings SET status = 'cancelled', trip_id = NULL WHERE id = $1`, [req.params.id]);
    if (oldTrip) {
      await syncTripStops(oldTrip);
      await recalcTrip(oldTrip);
    }
    changed();
    res.json({ ok: true });
  }),
);

// ---------- 趟次 ----------
async function assignBookings(tripId, bookingIds) {
  for (const id of bookingIds ?? []) {
    await q(`UPDATE bookings SET trip_id = $1, status = 'assigned' WHERE id = $2 AND status <> 'cancelled'`, [tripId, id]);
  }
  await syncTripStops(tripId);
}

app.post(
  '/api/trips',
  requireAdmin,
  wrap(async (req, res) => {
    const b = req.body;
    const { rows } = await q(
      'INSERT INTO trips (vehicle_id, planned_departure, notes) VALUES ($1, $2, $3) RETURNING id',
      [num(b.vehicle_id), str(b.planned_departure) ?? new Date().toISOString(), str(b.notes)],
    );
    await assignBookings(rows[0].id, b.booking_ids);
    const trip = await recalcTrip(rows[0].id);
    changed();
    res.json(trip);
  }),
);
app.put(
  '/api/trips/:id',
  requireAdmin,
  wrap(async (req, res) => {
    const b = req.body;
    await q('UPDATE trips SET vehicle_id = $1, planned_departure = $2, notes = $3 WHERE id = $4', [
      num(b.vehicle_id), str(b.planned_departure), str(b.notes), req.params.id,
    ]);
    const trip = await recalcTrip(req.params.id);
    changed();
    res.json(trip);
  }),
);
app.post(
  '/api/trips/:id/assign',
  requireAdmin,
  wrap(async (req, res) => {
    await assignBookings(req.params.id, req.body.booking_ids);
    const trip = await recalcTrip(req.params.id);
    changed();
    res.json(trip);
  }),
);
app.post(
  '/api/trips/:id/unassign',
  requireAdmin,
  wrap(async (req, res) => {
    await q(`UPDATE bookings SET trip_id = NULL, status = 'waiting' WHERE id = $1 AND trip_id = $2`, [
      req.body.booking_id, req.params.id,
    ]);
    await syncTripStops(req.params.id);
    const trip = await recalcTrip(req.params.id);
    changed();
    res.json(trip);
  }),
);
app.put(
  '/api/trips/:id/order',
  requireAdmin,
  wrap(async (req, res) => {
    await setTripStopOrder(req.params.id, (req.body.stop_ids ?? []).map(Number));
    const trip = await recalcTrip(req.params.id);
    changed();
    res.json(trip);
  }),
);
app.post(
  '/api/trips/:id/recalc',
  requireAdmin,
  wrap(async (req, res) => {
    const trip = await recalcTrip(req.params.id, { position: await vehiclePosition(req.params.id) });
    changed();
    res.json(trip);
  }),
);

// 出發／到站／回店／取消：客服與司機都可以操作
async function tripAction(tripId, action, stopId) {
  if (action === 'depart') {
    await q(`UPDATE trips SET status = 'en_route', departed_at = now() WHERE id = $1 AND status = 'planned'`, [tripId]);
  } else if (action === 'arrive') {
    await q('UPDATE trip_stops SET arrived_at = COALESCE(arrived_at, now()) WHERE trip_id = $1 AND stop_id = $2', [tripId, stopId]);
  } else if (action === 'finish') {
    await q(`UPDATE trips SET status = 'done', returned_at = now() WHERE id = $1`, [tripId]);
    await q(`UPDATE bookings SET status = 'done' WHERE trip_id = $1 AND status = 'assigned'`, [tripId]);
  } else if (action === 'cancel') {
    await q(`UPDATE trips SET status = 'cancelled' WHERE id = $1`, [tripId]);
    await q(`UPDATE bookings SET trip_id = NULL, status = 'waiting' WHERE trip_id = $1 AND status = 'assigned'`, [tripId]);
  } else {
    throw new Error('未知的操作');
  }
  if (action === 'depart' || action === 'arrive') {
    await recalcTrip(tripId, { position: await vehiclePosition(tripId) });
  }
  changed();
}
for (const action of ['depart', 'arrive', 'finish', 'cancel']) {
  app.post(
    `/api/trips/:id/${action}`,
    requireAdmin,
    wrap(async (req, res) => {
      await tripAction(req.params.id, action, num(req.body?.stop_id));
      res.json(await loadTrip(req.params.id));
    }),
  );
}

async function vehiclePosition(tripId) {
  const { rows } = await q(
    `SELECT d.last_lat AS lat, d.last_lng AS lng FROM trips t
       JOIN devices d ON d.vehicle_id = t.vehicle_id
      WHERE t.id = $1 AND d.last_at > now() - interval '5 minutes'
      ORDER BY d.last_at DESC LIMIT 1`,
    [tripId],
  );
  return rows[0] ?? null;
}

// ---------- 司機端（用裝置專屬連結登入） ----------
async function deviceByToken(token) {
  if (!token) return null;
  const { rows } = await q(
    `SELECT d.*, v.name AS vehicle_name FROM devices d LEFT JOIN vehicles v ON v.id = d.vehicle_id WHERE d.token = $1`,
    [String(token)],
  );
  return rows[0] ?? null;
}
const tokenOf = (req) => req.query.token || req.body?.token || req.get('x-device-token');

async function currentTripForVehicle(vehicleId) {
  if (!vehicleId) return null;
  const { rows } = await q(
    `SELECT id FROM trips WHERE vehicle_id = $1 AND status IN ('en_route', 'planned')
      ORDER BY (status = 'en_route') DESC, planned_departure NULLS LAST LIMIT 1`,
    [vehicleId],
  );
  return rows[0] ? loadTrip(rows[0].id) : null;
}

app.get(
  '/api/driver/me',
  wrap(async (req, res) => {
    const device = await deviceByToken(tokenOf(req));
    if (!device) return res.status(401).json({ error: '連結無效，請向客服索取新的司機連結' });
    const trip = await currentTripForVehicle(device.vehicle_id);
    res.json({
      device: { id: device.id, name: device.name, vehicle_id: device.vehicle_id, vehicle_name: device.vehicle_name },
      trip,
      shop: await getSetting('shop'),
      weather: await currentWeather(),
    });
  }),
);

const lastLiveRecalc = new Map();

async function handleLocation(device, p) {
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) throw new Error('座標格式錯誤');
  await q(
    `UPDATE devices SET last_lat=$1, last_lng=$2, last_speed=$3, last_heading=$4, last_accuracy=$5, last_at=now() WHERE id=$6`,
    [p.lat, p.lng, p.speed, p.heading, p.accuracy, device.id],
  );
  await q(
    `INSERT INTO locations (device_id, vehicle_id, lat, lng, speed, heading, accuracy) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [device.id, device.vehicle_id, p.lat, p.lng, p.speed, p.heading, p.accuracy],
  );
  broadcast({
    type: 'position',
    device_id: device.id,
    vehicle_id: device.vehicle_id,
    lat: p.lat,
    lng: p.lng,
    speed: p.speed,
    heading: p.heading,
    at: new Date().toISOString(),
  });

  const trip = await currentTripForVehicle(device.vehicle_id);
  if (!trip || trip.status !== 'en_route') return;

  // 自動到站：靠近下一個還沒到的停靠點
  const next = trip.stops.find((s) => !s.arrived_at);
  if (next && haversineMeters(p, next) <= ARRIVE_RADIUS_M) {
    await tripAction(trip.id, 'arrive', next.stop_id);
    lastLiveRecalc.set(trip.id, Date.now());
    return;
  }
  // 自動回店：所有停靠點都到過，且回到店舖附近
  const shop = await getSetting('shop');
  if (!next && haversineMeters(p, shop) <= SHOP_RADIUS_M) {
    await tripAction(trip.id, 'finish');
    return;
  }
  // 行駛中定期重算預估時間（節省 Google 呼叫次數）
  const last = lastLiveRecalc.get(trip.id) ?? 0;
  if (Date.now() - last >= LIVE_RECALC_MS) {
    lastLiveRecalc.set(trip.id, Date.now());
    await recalcTrip(trip.id, { position: p });
    changed('trips');
  }
}

app.post(
  '/api/driver/location',
  wrap(async (req, res) => {
    const device = await deviceByToken(tokenOf(req));
    if (!device) return res.status(401).json({ error: '連結無效' });
    const b = req.body;
    await handleLocation(device, {
      lat: Number(b.lat), lng: Number(b.lng),
      speed: num(b.speed), heading: num(b.heading), accuracy: num(b.accuracy),
    });
    res.json({ ok: true });
  }),
);

for (const action of ['depart', 'arrive', 'finish']) {
  app.post(
    `/api/driver/trips/:id/${action}`,
    wrap(async (req, res) => {
      const device = await deviceByToken(tokenOf(req));
      if (!device) return res.status(401).json({ error: '連結無效' });
      const trip = await loadTrip(req.params.id);
      if (!trip || trip.vehicle_id !== device.vehicle_id) throw new Error('這趟不是指派給這台車');
      await tripAction(trip.id, action, num(req.body?.stop_id));
      res.json(await loadTrip(trip.id));
    }),
  );
}

// OwnTracks（iOS 背景定位 App）HTTP 模式：URL 設為 https://網址/api/owntracks?token=裝置密鑰
app.post(
  '/api/owntracks',
  wrap(async (req, res) => {
    const device = await deviceByToken(tokenOf(req));
    if (!device) return res.status(401).json([]);
    const b = req.body ?? {};
    if (b._type === 'location') {
      await handleLocation(device, {
        lat: Number(b.lat), lng: Number(b.lon),
        speed: b.vel != null ? Number(b.vel) / 3.6 : null, // km/h → m/s
        heading: num(b.cog), accuracy: num(b.acc),
      });
    }
    res.json([]);
  }),
);

app.get('/healthz', (req, res) => res.json({ ok: true }));

// ---------- 網頁 ----------
app.use('/vendor/leaflet', express.static(path.join(__dirname, '..', 'node_modules', 'leaflet', 'dist')));
app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

// ---------- 啟動 ----------
async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('缺少 DATABASE_URL 環境變數（Railway 加入 Postgres 後會自動提供）。');
    process.exit(1);
  }
  await migrate();
  // 第一次啟動時用地址校正店舖座標
  const shop = await getSetting('shop');
  if (!shop.geocoded) {
    try {
      const g = await geocode(shop.address, shop);
      // 查到的位置離預設值太遠就不採用，避免查錯地址把店舖搬走
      if (haversineMeters(shop, g) <= 3000) {
        await setSetting('shop', { ...shop, lat: g.lat, lng: g.lng, geocoded: true });
        console.log(`店舖座標已校正：${g.lat}, ${g.lng}`);
      } else {
        console.warn('店舖地址查到的位置離預設值超過 3 公里，未採用。請到「設定」確認店舖座標。');
      }
    } catch (e) {
      console.warn('店舖地址校正失敗：', e.message);
    }
  }
  startWeatherLoop(async () => {
    await recalcPlannedTrips().catch(() => {});
    changed('weather');
  });
  setInterval(() => pruneLocations().catch(() => {}), 6 * 60 * 60 * 1000);
  server.listen(PORT, () => {
    console.log(`接駁車場控系統已啟動：http://localhost:${PORT}`);
    if (!ADMIN_PASSWORD) console.warn('⚠ 尚未設定 ADMIN_PASSWORD，場控畫面不需登入（僅限本機開發）');
  });
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
