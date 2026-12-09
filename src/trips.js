import { q, getSetting } from './db.js';
import { computeRoute } from './google.js';
import { currentWeather } from './weather.js';

// 每個停靠點上下車、裝卸雪具的時間（秒），可用環境變數調整
const DWELL_S = Number(process.env.STOP_DWELL_SECONDS || 180);

export async function loadTrip(tripId) {
  const { rows } = await q(
    `SELECT t.*, v.name AS vehicle_name, v.seats, v.ski_capacity
       FROM trips t LEFT JOIN vehicles v ON v.id = t.vehicle_id
      WHERE t.id = $1`,
    [tripId],
  );
  if (!rows[0]) return null;
  const trip = rows[0];
  const stops = await q(
    `SELECT ts.*, s.name, s.address, s.lat, s.lng
       FROM trip_stops ts JOIN stops s ON s.id = ts.stop_id
      WHERE ts.trip_id = $1 ORDER BY ts.seq`,
    [tripId],
  );
  const bookings = await q(
    `SELECT * FROM bookings WHERE trip_id = $1 AND status <> 'cancelled' ORDER BY id`,
    [tripId],
  );
  trip.stops = stops.rows;
  trip.bookings = bookings.rows;
  trip.passengers = bookings.rows.reduce((n, b) => n + b.party_size, 0);
  trip.skis = bookings.rows.reduce((n, b) => n + b.ski_count, 0);
  return trip;
}

/** 依目前已指派的客人，重新整理趟次的停靠點（同一個停靠點只停一次，保留原本順序）。 */
export async function syncTripStops(tripId) {
  const trip = await loadTrip(tripId);
  if (!trip) return;
  const needed = [...new Set(trip.bookings.map((b) => b.stop_id).filter(Boolean))];
  const existing = trip.stops.map((s) => s.stop_id);
  const order = existing.filter((id) => needed.includes(id));
  for (const id of needed) if (!order.includes(id)) order.push(id);
  await setTripStopOrder(tripId, order, trip.stops);
}

export async function setTripStopOrder(tripId, stopIds, previous = null) {
  const prev = previous ?? (await loadTrip(tripId))?.stops ?? [];
  const arrived = new Map(prev.map((s) => [s.stop_id, s.arrived_at]));
  await q('DELETE FROM trip_stops WHERE trip_id = $1', [tripId]);
  let seq = 1;
  for (const stopId of stopIds) {
    await q(
      'INSERT INTO trip_stops (trip_id, seq, stop_id, arrived_at) VALUES ($1, $2, $3, $4)',
      [tripId, seq, stopId, arrived.get(stopId) ?? null],
    );
    seq += 1;
  }
}

/**
 * 重新計算趟次時間。
 * - 尚未出發：店舖 → 各停靠點 → 店舖，從預定出發時間起算。
 * - 行駛中且有車輛位置：目前位置 → 還沒到的停靠點 → 店舖，從現在起算。
 */
export async function recalcTrip(tripId, { position = null } = {}) {
  const trip = await loadTrip(tripId);
  if (!trip) return null;
  const shop = await getSetting('shop');
  const weather = await currentWeather();
  const factor = weather.effectiveFactor;

  const live = trip.status === 'en_route' && position;
  const remaining = live ? trip.stops.filter((s) => !s.arrived_at) : trip.stops;
  const start = live ? position : shop;
  const points = [start, ...remaining.map((s) => ({ lat: s.lat, lng: s.lng })), shop];

  const route = await computeRoute(points);
  const startTime = live
    ? new Date()
    : new Date(trip.planned_departure ?? trip.departed_at ?? Date.now());

  let t = startTime.getTime();
  let base = 0;
  let distance = 0;
  for (let i = 0; i < remaining.length; i += 1) {
    const leg = route.legs[i] ?? { duration_s: 0, distance_m: 0 };
    base += leg.duration_s;
    distance += leg.distance_m;
    t += leg.duration_s * factor * 1000;
    await q(
      'UPDATE trip_stops SET leg_duration_s = $1, leg_distance_m = $2, eta = $3 WHERE id = $4',
      [leg.duration_s, leg.distance_m, new Date(t), remaining[i].id],
    );
    t += DWELL_S * 1000;
  }
  const lastLeg = route.legs[remaining.length] ?? { duration_s: 0, distance_m: 0 };
  base += lastLeg.duration_s;
  distance += lastLeg.distance_m;
  t += lastLeg.duration_s * factor * 1000;

  const estDuration = Math.round((t - startTime.getTime()) / 1000);
  const updates = live
    ? // 行駛中只更新回店時間，保留出發前算好的整趟資料
      [`est_return_at = $1, weather_factor = $2, route_source = $3, route_updated_at = now()`, [new Date(t), factor, route.source]]
    : [
        `est_return_at = $1, weather_factor = $2, route_source = $3, route_updated_at = now(),
         base_duration_s = $4, est_duration_s = $5, distance_m = $6, polyline = $7`,
        [new Date(t), factor, route.source, base, estDuration, distance, route.polyline],
      ];
  const [set, params] = updates;
  await q(`UPDATE trips SET ${set} WHERE id = $${params.length + 1}`, [...params, tripId]);
  return loadTrip(tripId);
}

export async function listActiveTrips() {
  const { rows } = await q(
    `SELECT id FROM trips
      WHERE status IN ('planned', 'en_route')
         OR (status = 'done' AND returned_at > now() - interval '12 hours')
      ORDER BY CASE status WHEN 'en_route' THEN 0 WHEN 'planned' THEN 1 ELSE 2 END,
               COALESCE(planned_departure, created_at)`,
  );
  return Promise.all(rows.map((r) => loadTrip(r.id)));
}
