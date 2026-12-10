// 場控畫面
const $ = (sel) => document.querySelector(sel);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (iso) =>
  iso ? new Date(iso).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' }) : '--:--';
const fmtMin = (s) => (s == null ? '-' : `${Math.round(s / 60)} 分`);
const toLocalInput = (d) => {
  const t = new Date(d);
  t.setMinutes(t.getMinutes() - t.getTimezoneOffset());
  return t.toISOString().slice(0, 16);
};
const fromLocalInput = (v) => (v ? new Date(v).toISOString() : null);
const STATUS = { planned: '待出發', en_route: '行駛中', done: '已回店', cancelled: '已取消' };

let state = null;

function toast(msg, isError = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.classList.remove('hidden');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.add('hidden'), 3000);
}

let busyCount = 0;
function setBusy(delta) {
  busyCount = Math.max(0, busyCount + delta);
  $('#busy').classList.toggle('hidden', busyCount === 0);
}

async function api(method, url, body) {
  if (method !== 'GET') setBusy(1);
  try {
    return await apiInner(method, url, body);
  } finally {
    if (method !== 'GET') setBusy(-1);
  }
}

async function apiInner(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && !url.startsWith('/api/login')) {
    showLogin();
    throw new Error('請先登入');
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    toast(json.error || '發生錯誤', true);
    throw new Error(json.error);
  }
  return json;
}
const formData = (form) => Object.fromEntries(new FormData(form).entries());

// ---------- 登入 ----------
function showLogin() { $('#login').classList.remove('hidden'); }
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('POST', '/api/login', formData(e.target));
    $('#login').classList.add('hidden');
    start();
  } catch (err) {
    $('#login-error').textContent = err.message;
  }
});

// ---------- 分頁 ----------
document.querySelectorAll('.tabs button').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('hidden', t.id !== `tab-${b.dataset.tab}`));
  }),
);

// ---------- 載入與即時更新 ----------
async function refresh() {
  state = await api('GET', '/api/state');
  render();
}

let ws;
function connectWs() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => { $('#conn').textContent = '即時連線中'; $('#conn-dot').className = 'pulse'; };
  ws.onclose = () => {
    $('#conn').textContent = '重新連線中…';
    $('#conn-dot').className = 'pulse off';
    setTimeout(connectWs, 3000);
  };
  let pending;
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'position') {
      const d = state?.devices.find((x) => x.id === msg.device_id);
      if (d) Object.assign(d, { last_lat: msg.lat, last_lng: msg.lng, last_speed: msg.speed, last_heading: msg.heading, last_at: msg.at, vehicle_id: msg.vehicle_id });
      updateMapVehicles();
    } else if (msg.type === 'changed') {
      clearTimeout(pending);
      pending = setTimeout(refresh, 200);
    }
  };
}

// ---------- 畫面 ----------
function render() {
  renderWeather();
  renderStopsSelect();
  renderWaiting();
  renderAssignBar();
  renderTrips();
  renderVehicles();
  renderDevices();
  renderStops();
  renderShop();
  renderMap();
}

function renderWeather() {
  const w = state.weather;
  const o = w.owm;
  const cls = w.mode.manual ? 'storm' : w.effectiveFactor >= 1.5 ? 'danger' : w.effectiveFactor > 1 ? 'warn' : 'ok';
  const parts = [`<span class="badge ${cls}">時間係數 ×${w.effectiveFactor}${w.mode.manual ? '（手動）' : ''}</span>`];
  parts.push(`<span>${esc(w.level)}</span>`);
  if (o) parts.push(`<span>${esc(o.description)} ${o.temp ?? '-'}°C 風 ${o.wind ?? '-'} m/s 雪 ${o.snow1h ?? 0} mm/h</span>`);
  for (const x of w.jma?.warnings ?? []) parts.push(`<span class="badge danger">${esc(x.name)}</span>`);
  if (!o && !w.jma) parts.push('<span>（尚未取得天氣資料）</span>');
  $('#weather').innerHTML = parts.join(' ');
  $('#weather').title = (w.reasons ?? []).join('\n') || '無天氣影響';
  $('#storm-manual').checked = w.mode.manual;
  $('#storm-factor').value = w.mode.factor;
}
async function saveStormMode() {
  await api('PUT', '/api/settings/weather_mode', {
    manual: $('#storm-manual').checked,
    factor: Number($('#storm-factor').value),
  });
  toast('已更新天氣係數，未出發的趟次已重新計算');
}
$('#storm-manual').addEventListener('change', saveStormMode);
$('#storm-factor').addEventListener('change', saveStormMode);

const stopName = (id) => state.stops.find((s) => s.id === id)?.name ?? '（未指定）';
const vehicleName = (id) => state.vehicles.find((v) => v.id === id)?.name ?? '（未指定車輛）';

function renderStopsSelect() {
  const sel = $('#booking-form [name=stop_id]');
  const cur = sel.value;
  sel.innerHTML = state.stops.length
    ? state.stops.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')
    : '<option value="">請先到「停靠點」新增</option>';
  if (cur) sel.value = cur;
}

function renderWaiting() {
  const list = state.bookings.filter((b) => b.status === 'waiting');
  $('#waiting-count').textContent = list.length ? `${list.length} 組・${list.reduce((n, b) => n + b.party_size, 0)} 人` : '';
  $('#waiting').innerHTML = list.length
    ? list
        .map(
          (b) => `<div class="row">
        <label class="material-checkbox"><input type="checkbox" class="pick" value="${b.id}"><span class="checkmark"></span></label>
        <div class="grow">
          <div>${esc(b.customer_name)} <span class="badge">${b.party_size} 人</span> <span class="badge">雪具 ${b.ski_count}</span>
          <span class="badge blue">${b.direction === 'from_shop' ? '送回' : '接來'}</span></div>
          <div class="sub">${esc(stopName(b.stop_id))}・希望 ${fmtTime(b.requested_time)}${b.phone ? `・${esc(b.phone)}` : ''}${b.notes ? `・${esc(b.notes)}` : ''}</div>
        </div>
        <button class="small danger" data-cancel-booking="${b.id}">取消</button>
      </div>`,
        )
        .join('')
    : '<p class="hint">目前沒有等待中的客人。</p>';
}

function renderAssignBar() {
  const open = state.trips.filter((t) => t.status === 'planned');
  $('#assign-target').innerHTML =
    '<option value="new">建立新趟次</option>' +
    open.map((t) => `<option value="${t.id}">加入 #${t.id} ${esc(t.vehicle_name ?? '')} ${fmtTime(t.planned_departure)}</option>`).join('');
  const vSel = $('#assign-vehicle');
  const cur = vSel.value;
  vSel.innerHTML = state.vehicles.map((v) => `<option value="${v.id}">${esc(v.name)}</option>`).join('');
  if (cur) vSel.value = cur;
  if (!$('#assign-time').value) $('#assign-time').value = toLocalInput(Date.now() + 10 * 60000);
  const isNew = $('#assign-target').value === 'new';
  vSel.classList.toggle('hidden', !isNew);
  $('#assign-time').classList.toggle('hidden', !isNew);
}
$('#assign-target').addEventListener('change', renderAssignBar);

$('#assign-btn').addEventListener('click', async () => {
  const ids = [...document.querySelectorAll('.pick:checked')].map((c) => Number(c.value));
  if (!ids.length) return toast('請先勾選客人');
  const target = $('#assign-target').value;
  if (target === 'new') {
    if (!$('#assign-vehicle').value) return toast('請先到「車輛」頁新增接駁車');
    await api('POST', '/api/trips', {
      vehicle_id: Number($('#assign-vehicle').value),
      planned_departure: fromLocalInput($('#assign-time').value),
      booking_ids: ids,
    });
  } else {
    await api('POST', `/api/trips/${target}/assign`, { booking_ids: ids });
  }
  toast('已配對，路程時間已計算');
});

function capacityBadges(t) {
  const seatCls = t.seats != null && t.passengers > t.seats ? 'danger' : 'ok';
  const skiCls = t.ski_capacity != null && t.skis > t.ski_capacity ? 'danger' : 'ok';
  return `<span class="badge ${seatCls}">乘客 ${t.passengers}/${t.seats ?? '-'}</span>
          <span class="badge ${skiCls}">雪具 ${t.skis}/${t.ski_capacity ?? '-'}</span>`;
}

function renderTrips() {
  const trips = state.trips;
  if (!trips.length) {
    $('#trips').innerHTML = '<p class="hint">目前沒有趟次。勾選客人後按「配對」建立。</p>';
    return;
  }
  $('#trips').innerHTML = trips
    .map((t) => {
      const device = state.devices.find((d) => d.vehicle_id === t.vehicle_id);
      const seen = device?.last_at ? Math.round((Date.now() - new Date(device.last_at)) / 1000) : null;
      const gps = device
        ? seen != null && seen < 120
          ? `<span class="badge ok"><span class="pulse"></span>定位 ${seen} 秒前</span>`
          : `<span class="badge warn">定位${seen == null ? '尚未回傳' : `已 ${Math.round(seen / 60)} 分鐘未更新`}</span>`
        : '<span class="badge warn">此車未綁定定位裝置</span>';
      const stops = t.stops
        .map((s, i) => {
          const bs = t.bookings.filter((b) => b.stop_id === s.stop_id);
          return `<div class="stop-line ${s.arrived_at ? 'done' : ''}">
            <span class="eta">${s.arrived_at ? fmtTime(s.arrived_at) : fmtTime(s.eta)}</span>
            <span class="grow"><span class="name">${i + 1}. ${esc(s.name)}</span>
              <span class="sub">${bs.map((b) => `${esc(b.customer_name)}(${b.party_size})`).join('、')}</span>
            </span>
            ${t.status === 'planned' ? `<button class="small" data-move="${t.id}:${i}:-1" aria-label="往前">↑</button><button class="small" data-move="${t.id}:${i}:1" aria-label="往後">↓</button>` : ''}
            ${t.status === 'en_route' && !s.arrived_at ? `<button class="small" data-arrive="${t.id}:${s.stop_id}">已到</button>` : ''}
          </div>`;
        })
        .join('');
      const passengers = t.bookings
        .map(
          (b) => `<span class="badge">${esc(b.customer_name)} ${b.party_size}人
            ${t.status === 'planned' ? `<a href="#" data-unassign="${t.id}:${b.id}" title="移出這趟">✕</a>` : ''}</span>`,
        )
        .join(' ');
      const factor = t.weather_factor ?? 1;
      return `<div class="card trip ${t.status}">
        <div class="trip-head">
          <h2>#${t.id} ${esc(t.vehicle_name ?? '未指定車輛')}</h2>
          <span class="badges"><span class="badge ${t.status === 'en_route' ? 'ok' : 'blue'}">${STATUS[t.status]}</span>${['planned', 'en_route'].includes(t.status) ? gps : ''}</span>
        </div>
        <div class="trip-stats">
          <div class="stat"><div class="label">${t.departed_at ? '出發' : '預定出發'}</div><div class="value">${fmtTime(t.departed_at ?? t.planned_departure)}</div></div>
          <div class="stat"><div class="label">${t.returned_at ? '回店' : '預估回店'}</div><div class="value">${fmtTime(t.returned_at ?? t.est_return_at)}</div></div>
          <div class="stat"><div class="label">整趟時間</div><div class="value">${fmtMin(t.est_duration_s)} <small>${t.distance_m ? (t.distance_m / 1000).toFixed(1) + ' km' : ''}</small></div></div>
          <div class="stat"><div class="label">天氣係數</div><div class="value">×${factor} <small>正常 ${fmtMin(t.base_duration_s)}</small></div></div>
        </div>
        <div class="badges">${capacityBadges(t)} ${t.route_source === 'estimate' ? '<span class="badge warn">粗估（直線距離）</span>' : t.route_source === 'mixed' ? '<span class="badge warn">部分路段為粗估</span>' : ''}</div>
        <div class="timeline">
          <div class="stop-line home"><span class="eta">${fmtTime(t.departed_at ?? t.planned_departure)}</span><span class="name">🏠 ${esc(state.shop.name)} 出發</span></div>
          ${stops}
          <div class="stop-line home"><span class="eta">${fmtTime(t.returned_at ?? t.est_return_at)}</span><span class="name">🏠 回到 ${esc(state.shop.name)}</span></div>
        </div>
        <div class="sub" style="margin-top:8px">${passengers}</div>
        <div class="actions">
          ${t.status === 'planned' ? `<button class="primary small" data-trip-action="${t.id}:depart">出發</button>` : ''}
          ${t.status === 'en_route' ? `<button class="primary small" data-trip-action="${t.id}:finish">已回店</button>` : ''}
          ${['planned', 'en_route'].includes(t.status) ? `<button class="small" data-trip-action="${t.id}:recalc">重新計算</button>` : ''}
          ${t.status === 'planned' ? `<button class="small" data-edit-trip="${t.id}">改車／改時間</button>` : ''}
          ${['planned', 'en_route'].includes(t.status) ? `<button class="small danger" data-trip-action="${t.id}:cancel">取消趟次</button>` : ''}
        </div>
      </div>`;
    })
    .join('');
}

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-trip-action],[data-move],[data-arrive],[data-unassign],[data-cancel-booking],[data-edit-trip],[data-edit-vehicle],[data-del-vehicle],[data-edit-stop],[data-del-stop],[data-del-device],[data-reset-token],[data-copy]');
  if (!el) return;
  e.preventDefault();
  const d = el.dataset;
  if (d.tripAction) {
    const [id, action] = d.tripAction.split(':');
    if (action === 'cancel' && !confirm(`確定取消趟次 #${id}？客人會回到等待清單。`)) return;
    await api('POST', `/api/trips/${id}/${action}`);
  } else if (d.move) {
    const [id, idx, dir] = d.move.split(':').map(Number);
    const t = state.trips.find((x) => x.id === id);
    const order = t.stops.map((s) => s.stop_id);
    const j = idx + dir;
    if (j < 0 || j >= order.length) return;
    [order[idx], order[j]] = [order[j], order[idx]];
    await api('PUT', `/api/trips/${id}/order`, { stop_ids: order });
  } else if (d.arrive) {
    const [id, stopId] = d.arrive.split(':').map(Number);
    await api('POST', `/api/trips/${id}/arrive`, { stop_id: stopId });
  } else if (d.unassign) {
    const [id, bookingId] = d.unassign.split(':').map(Number);
    await api('POST', `/api/trips/${id}/unassign`, { booking_id: bookingId });
  } else if (d.cancelBooking) {
    if (!confirm('確定取消這位客人的接駁？')) return;
    await api('POST', `/api/bookings/${d.cancelBooking}/cancel`);
  } else if (d.editTrip) {
    const t = state.trips.find((x) => x.id === Number(d.editTrip));
    const names = state.vehicles.map((v, i) => `${i + 1}. ${v.name}`).join('\n');
    const pick = prompt(`選擇車輛（輸入編號）：\n${names}`, String(state.vehicles.findIndex((v) => v.id === t.vehicle_id) + 1));
    if (pick === null) return;
    const v = state.vehicles[Number(pick) - 1];
    const time = prompt('預定出發時間（HH:MM）', fmtTime(t.planned_departure));
    if (time === null) return;
    const [hh, mm] = time.split(':').map(Number);
    const dep = new Date(t.planned_departure ?? Date.now());
    const jst = new Date(dep.toLocaleString('en-US', { timeZone: 'Asia/Tokyo' }));
    const offset = dep - jst;
    jst.setHours(hh, mm, 0, 0);
    await api('PUT', `/api/trips/${t.id}`, {
      vehicle_id: v?.id ?? t.vehicle_id,
      planned_departure: new Date(jst.getTime() + offset).toISOString(),
      notes: t.notes,
    });
  } else if (d.editVehicle) {
    fillForm($('#vehicle-form'), state.vehicles.find((v) => v.id === Number(d.editVehicle)));
  } else if (d.delVehicle) {
    if (!confirm('確定刪除這台車？')) return;
    await api('DELETE', `/api/vehicles/${d.delVehicle}`);
  } else if (d.editStop) {
    fillForm($('#stop-form'), state.stops.find((s) => s.id === Number(d.editStop)));
  } else if (d.delStop) {
    if (!confirm('確定刪除這個停靠點？')) return;
    await api('DELETE', `/api/stops/${d.delStop}`);
  } else if (d.delDevice) {
    if (!confirm('確定刪除這個裝置？司機連結會失效。')) return;
    await api('DELETE', `/api/devices/${d.delDevice}`);
  } else if (d.resetToken) {
    if (!confirm('重新產生後，舊的司機連結會失效。確定？')) return;
    await api('POST', `/api/devices/${d.resetToken}/token`);
  } else if (d.copy) {
    await navigator.clipboard.writeText(d.copy);
    toast('已複製');
  }
});

function fillForm(form, obj) {
  for (const el of form.elements) if (el.name && obj && el.name in obj) el.value = obj[el.name] ?? '';
  form.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// ---------- 表單 ----------
$('#booking-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const b = formData(e.target);
  b.requested_time = fromLocalInput(b.requested_time);
  await api('POST', '/api/bookings', b);
  e.target.reset();
  toast('已加入等待清單');
});

$('#vehicle-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const b = formData(e.target);
  await api(b.id ? 'PUT' : 'POST', b.id ? `/api/vehicles/${b.id}` : '/api/vehicles', b);
  e.target.reset();
  e.target.elements.id.value = '';
  toast('車輛已儲存');
});

$('#stop-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const b = formData(e.target);
  await api(b.id ? 'PUT' : 'POST', b.id ? `/api/stops/${b.id}` : '/api/stops', b);
  e.target.reset();
  e.target.elements.id.value = '';
  toast('停靠點已儲存');
});

$('#import-btn').addEventListener('click', async () => {
  const lines = $('#import-text').value.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return toast('請先貼上停靠點清單', true);
  const btn = $('#import-btn');
  btn.disabled = true;
  const all = [];
  const LABEL = { added: ['ok', '已新增'], skipped: ['', '已跳過'], failed: ['danger', '失敗'] };
  try {
    for (let i = 0; i < lines.length; i += 10) {
      btn.textContent = `匯入中 ${Math.min(i + 10, lines.length)}/${lines.length}…`;
      const { results } = await api('POST', '/api/stops/import', { lines: lines.slice(i, i + 10) });
      all.push(...results);
      const count = (k) => all.filter((r) => r.status === k).length;
      $('#import-result').innerHTML =
        `<p class="hint">新增 ${count('added')}・跳過 ${count('skipped')}・失敗 ${count('failed')}</p>` +
        all
          .filter((r) => r.status !== 'added' || r.message)
          .map((r) => `<div class="row"><span class="badge ${LABEL[r.status][0]}">${LABEL[r.status][1]}</span><span class="grow">${esc(r.name)}<div class="sub">${esc(r.message ?? '')}</div></span></div>`)
          .join('');
    }
    // 失敗的留在輸入框，方便修改後重試
    $('#import-text').value = all.filter((r) => r.status === 'failed').map((r) => r.name).join('\n');
    toast('匯入完成');
  } finally {
    btn.disabled = false;
    btn.textContent = '開始匯入';
  }
});

$('#shop-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await api('PUT', '/api/settings/shop', formData(e.target));
  toast('店舖已更新');
});

$('#add-device').addEventListener('click', async () => {
  const name = prompt('裝置名稱', '公務 iPhone');
  if (name === null) return;
  await api('POST', '/api/devices', { name, vehicle_id: state.vehicles[0]?.id ?? null });
});

document.addEventListener('change', async (e) => {
  if (e.target.matches('[data-bind-device]')) {
    const id = e.target.dataset.bindDevice;
    const d = state.devices.find((x) => x.id === Number(id));
    await api('PUT', `/api/devices/${id}`, { name: d.name, vehicle_id: e.target.value || null });
    toast('已換綁車輛');
  }
});

function renderVehicles() {
  $('#vehicles').innerHTML = state.vehicles
    .map(
      (v) => `<div class="row"><div class="grow">${esc(v.name)} ${v.plate ? `<span class="sub">${esc(v.plate)}</span>` : ''}
        <div class="sub">座位 ${v.seats}・雪具 ${v.ski_capacity}${v.driver_name ? `・司機 ${esc(v.driver_name)}` : ''}</div></div>
        <button class="small" data-edit-vehicle="${v.id}">編輯</button>
        <button class="small danger" data-del-vehicle="${v.id}">刪除</button></div>`,
    )
    .join('') || '<p class="hint">還沒有車輛，用下面的表單新增。</p>';
}

function renderDevices() {
  const opts = (sel) =>
    '<option value="">（未綁定）</option>' +
    state.vehicles.map((v) => `<option value="${v.id}" ${v.id === sel ? 'selected' : ''}>${esc(v.name)}</option>`).join('');
  $('#devices').innerHTML = state.devices
    .map((d) => {
      const link = `${location.origin}/driver?token=${d.token}`;
      const ot = `${location.origin}/api/owntracks?token=${d.token}`;
      return `<div class="row"><div class="grow">
          <div>${esc(d.name)} 綁定：<select data-bind-device="${d.id}">${opts(d.vehicle_id)}</select></div>
          <div class="sub">最後定位：${d.last_at ? new Date(d.last_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) : '尚無'}</div>
          <div class="sub">司機連結：<span class="code">${esc(link)}</span> <a href="#" data-copy="${esc(link)}">複製</a></div>
          <div class="sub">OwnTracks 網址：<span class="code">${esc(ot)}</span> <a href="#" data-copy="${esc(ot)}">複製</a></div>
        </div>
        <div style="display:flex;flex-direction:column;gap:4px">
          <button class="small" data-reset-token="${d.id}">重設連結</button>
          <button class="small danger" data-del-device="${d.id}">刪除</button>
        </div></div>`;
    })
    .join('') || '<p class="hint">還沒有裝置。新增後，把司機連結在公務 iPhone 的 Safari 打開，並「加入主畫面」。</p>';
}

function renderStops() {
  $('#stops').innerHTML = state.stops
    .map(
      (s) => `<div class="row"><div class="grow">${esc(s.name)}<div class="sub">${esc(s.address ?? '')} (${s.lat?.toFixed(5)}, ${s.lng?.toFixed(5)})${s.notes ? `・${esc(s.notes)}` : ''}</div></div>
        <button class="small" data-edit-stop="${s.id}">編輯</button>
        <button class="small danger" data-del-stop="${s.id}">刪除</button></div>`,
    )
    .join('') || '<p class="hint">還沒有停靠點。</p>';
}

function renderShop() {
  const f = $('#shop-form');
  if (document.activeElement?.form !== f) fillFormQuiet(f, state.shop);
  const r = state.routing;
  const used = `今天已計算 ${r.usage.routes} 次，每日上限 ${r.usage.dailyRouteLimit} 次`;
  $('#google-status').textContent =
    r.provider === 'google' ? `車程計算：Google（${used}）`
    : r.provider === 'ors' ? `車程計算：OpenRouteService 開放地圖（${used}）`
    : '車程計算：尚未設定金鑰，目前用直線距離粗估時間。設定 ORS_API_KEY 後會改用實際道路計算。';
}
function fillFormQuiet(form, obj) {
  for (const el of form.elements) if (el.name && obj && el.name in obj) el.value = obj[el.name] ?? '';
}

// ---------- 地圖（Leaflet + 國土地理院圖資，不需要金鑰） ----------
let map;
let mapReady = false;
const markers = { shop: null, stops: null, lines: null, vehicles: new Map() };

// Google 與 OpenRouteService 的路線都是同一種 encoded polyline（精度 5）
function decodePolyline(str) {
  const out = [];
  let i = 0, lat = 0, lng = 0;
  while (i < str.length) {
    for (const which of [0, 1]) {
      let shift = 0, result = 0, b;
      do {
        b = str.charCodeAt(i++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20 && i < str.length);
      const d = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += d; else lng += d;
    }
    out.push([lat / 1e5, lng / 1e5]);
  }
  return out;
}

const textIcon = (text, cls) => L.divIcon({ className: `map-pin ${cls}`, html: text, iconSize: [28, 28], iconAnchor: [14, 14] });

function renderMap() {
  if (typeof L === 'undefined') {
    $('#map').textContent = '地圖元件載入失敗，請重新整理頁面（其他功能可正常使用）。';
    return;
  }
  const shopPos = [state.shop.lat, state.shop.lng];
  if (!mapReady) {
    $('#map').textContent = '';
    map = L.map('map', { zoomControl: true }).setView(shopPos, 13);
    L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png', {
      minZoom: 5,
      maxZoom: 18,
      attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">国土地理院</a>',
    }).addTo(map);
    markers.stops = L.layerGroup().addTo(map);
    markers.lines = L.layerGroup().addTo(map);
    mapReady = true;
  }
  if (!markers.shop) markers.shop = L.marker(shopPos, { icon: textIcon('店', 'shop'), zIndexOffset: 500 }).addTo(map);
  markers.shop.setLatLng(shopPos).bindTooltip(state.shop.name);

  markers.stops.clearLayers();
  for (const s of state.stops) {
    if (s.lat == null) continue;
    L.circleMarker([s.lat, s.lng], { radius: 6, color: '#fff', weight: 1.5, fillColor: '#1e6fd9', fillOpacity: 1 })
      .bindTooltip(s.name)
      .addTo(markers.stops);
  }

  markers.lines.clearLayers();
  for (const t of state.trips) {
    if (!['planned', 'en_route'].includes(t.status)) continue;
    const color = t.status === 'en_route' ? '#16803c' : '#1e6fd9';
    if (t.polyline) {
      for (const enc of t.polyline.split('\n')) L.polyline(decodePolyline(enc), { color, opacity: 0.75, weight: 4 }).addTo(markers.lines);
    } else {
      // 沒有實際路線（粗估）時，用虛線把各站連起來
      const pts = [shopPos, ...t.stops.filter((s) => s.lat != null).map((s) => [s.lat, s.lng]), shopPos];
      L.polyline(pts, { color, opacity: 0.6, weight: 3, dashArray: '6 8' }).addTo(markers.lines);
    }
  }
  updateMapVehicles();
}

function updateMapVehicles() {
  if (!mapReady) return;
  for (const d of state.devices) {
    if (d.last_lat == null) continue;
    const pos = [d.last_lat, d.last_lng];
    let m = markers.vehicles.get(d.id);
    if (!m) {
      m = L.marker(pos, { icon: textIcon('🚐', 'vehicle'), zIndexOffset: 1000 }).addTo(map);
      markers.vehicles.set(d.id, m);
    }
    m.setLatLng(pos).bindTooltip(`${vehicleName(d.vehicle_id)}（${d.name}）`);
  }
}

// ---------- 啟動 ----------
async function start() {
  await refresh();
  connectWs();
  // 每 30 秒更新「定位幾秒前」的顯示
  setInterval(() => state && renderTrips(), 30000);
}

(async () => {
  const s = await (await fetch('/api/session')).json();
  if (!s.loggedIn) showLogin();
  else start();
})();
