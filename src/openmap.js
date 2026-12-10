// 不用 Google、不用綁信用卡的替代方案：
// - 車程：OpenRouteService（OpenStreetMap 資料，免費金鑰，用 email 註冊即可）
// - 店名查位置：OpenRouteService Geocode
// - 日本地址查座標：國土地理院（免金鑰）
// 標示：© OpenStreetMap contributors／openrouteservice.org／出典：国土地理院

const ORS_KEY = process.env.ORS_API_KEY || '';
export const hasOrs = () => Boolean(ORS_KEY);

function parseDurationSafe(n) {
  return Math.max(0, Math.round(Number(n) || 0));
}

/** 依序經過 points 的開車路線。失敗時丟出錯誤，由呼叫端改用粗估。 */
export async function orsRoute(points) {
  const res = await fetch('https://api.openrouteservice.org/v2/directions/driving-car', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: ORS_KEY },
    body: JSON.stringify({
      coordinates: points.map((p) => [p.lng, p.lat]),
      radiuses: points.map(() => 1000), // 座標離道路 1 公里內都接受
      instructions: false,
    }),
  });
  const json = await res.json().catch(() => ({}));
  const route = json.routes?.[0];
  if (!res.ok || !route) {
    throw new Error(`OpenRouteService ${res.status} ${json.error?.message ?? JSON.stringify(json).slice(0, 200)}`);
  }
  const segments = route.segments ?? [];
  if (segments.length !== points.length - 1) throw new Error('OpenRouteService 回傳的路段數不符');
  return {
    legs: segments.map((s) => ({ duration_s: parseDurationSafe(s.duration), distance_m: parseDurationSafe(s.distance) })),
    polyline: typeof route.geometry === 'string' ? route.geometry : null,
    source: 'ors',
  };
}

/** 用店名找地點，只找 center 40 公里內。 */
export async function orsFindPlace(query, center) {
  if (!ORS_KEY) throw new Error('只寫名稱需要 ORS_API_KEY；請改填「名稱,地址」或「名稱,緯度,經度」');
  const url = new URL('https://api.openrouteservice.org/geocode/search');
  url.searchParams.set('api_key', ORS_KEY);
  url.searchParams.set('text', query);
  url.searchParams.set('size', '1');
  url.searchParams.set('boundary.country', 'JP');
  if (center?.lat != null) {
    url.searchParams.set('focus.point.lat', center.lat);
    url.searchParams.set('focus.point.lon', center.lng);
    url.searchParams.set('boundary.circle.lat', center.lat);
    url.searchParams.set('boundary.circle.lon', center.lng);
    url.searchParams.set('boundary.circle.radius', '40');
  }
  const res = await fetch(url);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`OpenRouteService 查詢失敗（${res.status}）`);
  const f = json.features?.[0];
  if (!f) throw new Error('開放地圖裡找不到這個店名，請改填地址或座標');
  return {
    lat: f.geometry.coordinates[1],
    lng: f.geometry.coordinates[0],
    formatted: f.properties?.label ?? null,
    matchedName: f.properties?.name ?? null,
  };
}

/** 日本地址 → 座標（國土地理院 地名・住所検索）。有多筆時選離 center 最近的。 */
export async function gsiGeocode(address, center) {
  const q = String(address).replace(/〒?\s*\d{3}-?\d{4}\s*/, '').trim();
  const url = new URL('https://msearch.gsi.go.jp/address-search/AddressSearch');
  url.searchParams.set('q', q);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`國土地理院查詢失敗（${res.status}）`);
  const list = await res.json().catch(() => []);
  const cands = (Array.isArray(list) ? list : []).filter((x) => Array.isArray(x.geometry?.coordinates));
  if (!cands.length) throw new Error('找不到這個地址，請確認是日文地址，或直接輸入緯度、經度');
  const dist = (c) =>
    center?.lat == null ? 0 : (c.geometry.coordinates[1] - center.lat) ** 2 + (c.geometry.coordinates[0] - center.lng) ** 2;
  const best = cands.slice(0, 20).sort((a, b) => dist(a) - dist(b))[0];
  return { lat: best.geometry.coordinates[1], lng: best.geometry.coordinates[0], formatted: best.properties?.title ?? q };
}
