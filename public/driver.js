// 司機手機頁面：回傳定位、顯示目前趟次、出發／到站／回店按鈕
const $ = (s) => document.querySelector(s);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (iso) =>
  iso ? new Date(iso).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' }) : '--:--';

const params = new URLSearchParams(location.search);
let token = params.get('token');
try {
  if (token) localStorage.setItem('driverToken', token);
  else token = localStorage.getItem('driverToken');
} catch { /* 私密模式時不保存 */ }

let me = null;
let watchId = null;
let wakeLock = null;
let lastSent = { at: 0, lat: null, lng: null };
const SEND_EVERY_MS = 10000;

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Device-Token': token ?? '' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || '連線錯誤');
  return json;
}

async function load() {
  if (!token) {
    $('#vehicle').innerHTML = '<span class="warn">缺少司機連結，請向客服索取。</span>';
    return;
  }
  try {
    me = await api('GET', '/api/driver/me');
  } catch (e) {
    $('#vehicle').innerHTML = `<span class="warn">${esc(e.message)}</span>`;
    return;
  }
  $('#title').textContent = me.device.vehicle_name ?? '尚未綁定車輛';
  $('#vehicle').textContent = `裝置：${me.device.name}`;
  renderTrip();
  const w = me.weather;
  $('#weather').innerHTML = w.effectiveFactor > 1 ? `<span class="storm">${esc(w.mode.manual ? '風雪模式' : w.level)}・時間 ×${w.effectiveFactor}</span> 請小心駕駛` : '';
}

function renderTrip() {
  const t = me?.trip;
  if (!t) {
    $('#trip').innerHTML = '<div class="box"><div class="big">目前沒有排班</div><div class="sub">客服配對後會自動顯示。</div></div>';
    return;
  }
  const next = t.stops.find((s) => !s.arrived_at);
  const stops = t.stops
    .map((s) => {
      const names = t.bookings.filter((b) => b.stop_id === s.stop_id).map((b) => `${esc(b.customer_name)}(${b.party_size})`).join('、');
      return `<div class="stop ${s.arrived_at ? 'done' : s === next ? 'next' : ''}"><span>${esc(s.name)}<br><small class="sub">${names}</small></span><b>${fmtTime(s.arrived_at ?? s.eta)}</b></div>`;
    })
    .join('');
  let buttons = '';
  if (t.status === 'planned') buttons = `<button class="go" data-act="depart">出發</button>`;
  else if (t.status === 'en_route' && next) buttons = `<button class="ok" data-act="arrive" data-stop="${next.stop_id}">已到 ${esc(next.name)}</button>`;
  if (t.status === 'en_route') buttons += `<button class="gray" data-act="finish">已回到店舖</button>`;
  $('#trip').innerHTML = `<div class="box">
      <div class="sub">#${t.id}・${t.status === 'planned' ? `預定 ${fmtTime(t.planned_departure)} 出發` : '行駛中'}・乘客 ${t.passengers} 人・雪具 ${t.skis}</div>
      ${stops}
      <div class="stop"><span>🏠 回到店舖</span><b>${fmtTime(t.est_return_at)}</b></div>
      ${buttons}
    </div>`;
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act]');
  if (!b || !me?.trip) return;
  b.disabled = true;
  try {
    await api('POST', `/api/driver/trips/${me.trip.id}/${b.dataset.act}`, { stop_id: b.dataset.stop ? Number(b.dataset.stop) : undefined });
    await load();
  } catch (err) {
    alert(err.message);
  } finally {
    b.disabled = false;
  }
});

function distance(a, b) {
  const R = 6371000, r = (x) => (x * Math.PI) / 180;
  const s = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

async function onPosition(pos) {
  const p = { lat: pos.coords.latitude, lng: pos.coords.longitude };
  const now = Date.now();
  const moved = lastSent.lat == null ? Infinity : distance(lastSent, p);
  $('#gps').className = 'status on';
  $('#gps-text').textContent = `定位中（精度 ${Math.round(pos.coords.accuracy)} m）${new Date().toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo' })}`;
  if (now - lastSent.at < SEND_EVERY_MS && moved < 50) return;
  lastSent = { at: now, ...p };
  try {
    await api('POST', '/api/driver/location', {
      ...p,
      speed: pos.coords.speed,
      heading: pos.coords.heading,
      accuracy: pos.coords.accuracy,
    });
  } catch (e) {
    $('#gps').className = 'status off';
    $('#gps-text').textContent = `回傳失敗：${e.message}（會自動重試）`;
  }
}

function onError(err) {
  $('#gps').className = 'status off';
  $('#gps-text').textContent =
    err.code === 1 ? '沒有定位權限：請到「設定 > 隱私權 > 定位服務 > Safari 網站」允許' : `定位錯誤：${err.message}`;
}

async function keepAwake() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch { /* 不支援時略過 */ }
}

function startGps() {
  if (!('geolocation' in navigator)) return onError({ code: 0, message: '此瀏覽器不支援定位' });
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = navigator.geolocation.watchPosition(onPosition, onError, {
    enableHighAccuracy: true,
    maximumAge: 5000,
    timeout: 30000,
  });
  keepAwake();
  $('#start-gps').textContent = '重新開始定位';
  try { localStorage.setItem('gpsOn', '1'); } catch {}
}
$('#start-gps').addEventListener('click', startGps);

// 回到畫面時恢復螢幕常亮與定位、更新趟次
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    keepAwake();
    if (watchId != null) startGps();
    load();
  }
});

let gpsWasOn = false;
try { gpsWasOn = localStorage.getItem('gpsOn') === '1'; } catch {}
if (gpsWasOn) startGps();
load();
setInterval(load, 20000);
