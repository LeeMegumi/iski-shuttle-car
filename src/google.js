// 路線與地點查詢。優先順序：Google（有金鑰時）→ 開放地圖（OpenRouteService／國土地理院，免綁卡）→ 直線粗估。
// Google Maps Platform：Routes API（算路線時間）與 Geocoding API（地址轉座標）。
// 只使用 Essentials 等級的功能：不開 TRAFFIC_AWARE、不開 optimizeWaypointOrder、中途點最多 10 個，
// 這樣每月 10,000 次以內免費。沒有設定金鑰時，改用直線距離粗估，系統仍可運作。

import { hasOrs, orsRoute, orsFindPlace, gsiGeocode } from './openmap.js';

const SERVER_KEY = process.env.GOOGLE_MAPS_SERVER_KEY || '';
const MAX_INTERMEDIATES = 10;

export const hasGoogle = () => Boolean(SERVER_KEY);

let callCount = { day: new Date().toISOString().slice(0, 10), routes: 0, geocode: 0 };
// 預設每天 320 次 × 31 天 ≈ 9,900 次，維持在每月 10,000 次免費額度內
const DAILY_ROUTE_LIMIT = SERVER_KEY
  ? Number(process.env.GOOGLE_ROUTES_DAILY_LIMIT || 320)
  : Number(process.env.ORS_DAILY_LIMIT || 1800); // OpenRouteService 免費方案每天 2,000 次

/** 目前用哪個服務算車程：google / ors / none（直線粗估） */
export const routingProvider = () => (SERVER_KEY ? 'google' : hasOrs() ? 'ors' : 'none');

function bumpCounter(kind) {
  const today = new Date().toISOString().slice(0, 10);
  if (callCount.day !== today) callCount = { day: today, routes: 0, geocode: 0 };
  callCount[kind] += 1;
}
export const googleUsage = () => ({ ...callCount, dailyRouteLimit: DAILY_ROUTE_LIMIT });

function parseDuration(d) {
  // Routes API 回傳 "123s"
  if (!d) return 0;
  return Math.round(parseFloat(String(d).replace('s', '')));
}

export function haversineMeters(a, b) {
  const R = 6371000;
  const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// 沒有 Google 金鑰或額度用完時的粗估：道路距離約直線 1.4 倍、山區平均 30 km/h。
function estimateLegs(points) {
  const legs = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const d = haversineMeters(points[i], points[i + 1]) * 1.4;
    legs.push({ distance_m: Math.round(d), duration_s: Math.round(d / (30000 / 3600)) + 60 });
  }
  return { legs, polyline: null, source: 'estimate' };
}

/**
 * 算一條依序經過 points 的開車路線。停靠點數量不限：
 * 超過 10 個中途點時，自動拆成多段分別呼叫（每段都維持 Essentials 計價），再接起來。
 * @param {{lat:number,lng:number}[]} points 第一個是起點、最後一個是終點
 * @returns {Promise<{legs:{duration_s:number,distance_m:number}[], polyline:string|null, source:string}>}
 *   polyline 若有多段，以換行字元分隔（encoded polyline 本身不含換行）。
 */
export async function computeRoute(points) {
  if (points.length < 2) return { legs: [], polyline: null, source: 'estimate' };
  if (points.some((p) => p.lat == null || p.lng == null)) {
    throw new Error('有停靠點還沒有座標，請先在「停靠點」頁設定地址或座標。');
  }
  const CHUNK = MAX_INTERMEDIATES + 2; // 起點 + 10 個中途點 + 終點
  if (points.length <= CHUNK) return computeRouteSingle(points);

  const legs = [];
  const polylines = [];
  const sources = new Set();
  for (let i = 0; i < points.length - 1; i += CHUNK - 1) {
    const part = points.slice(i, i + CHUNK); // 每段的終點就是下一段的起點
    const r = await computeRouteSingle(part);
    legs.push(...r.legs);
    if (r.polyline) polylines.push(r.polyline);
    sources.add(r.source);
  }
  return {
    legs,
    polyline: polylines.length ? polylines.join('\n') : null,
    source: sources.size === 1 ? [...sources][0] : 'mixed',
  };
}

export function routeChunkCount(pointCount) {
  return pointCount <= MAX_INTERMEDIATES + 2 ? 1 : Math.ceil((pointCount - 1) / (MAX_INTERMEDIATES + 1));
}

async function computeRouteSingle(points) {
  if (routingProvider() === 'none') return estimateLegs(points);
  if (callCount.routes >= DAILY_ROUTE_LIMIT) return estimateLegs(points);
  if (!SERVER_KEY) {
    bumpCounter('routes');
    try {
      return await orsRoute(points);
    } catch (err) {
      console.warn('OpenRouteService 失敗，改用粗估：', err.message);
      return estimateLegs(points);
    }
  }

  const toWaypoint = (p) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
  const body = {
    origin: toWaypoint(points[0]),
    destination: toWaypoint(points[points.length - 1]),
    intermediates: points.slice(1, -1).map(toWaypoint),
    travelMode: 'DRIVE',
    routingPreference: 'TRAFFIC_UNAWARE',
    languageCode: 'ja',
    units: 'METRIC',
  };
  bumpCounter('routes');
  try {
    const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': SERVER_KEY,
        'X-Goog-FieldMask':
          'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.legs.duration,routes.legs.distanceMeters',
      },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    if (!res.ok || !json.routes?.length) {
      console.warn('Routes API 失敗，改用粗估：', res.status, JSON.stringify(json).slice(0, 300));
      return estimateLegs(points);
    }
    const route = json.routes[0];
    return {
      legs: route.legs.map((l) => ({
        duration_s: parseDuration(l.duration),
        distance_m: l.distanceMeters ?? 0,
      })),
      polyline: route.polyline?.encodedPolyline ?? null,
      source: 'google',
    };
  } catch (err) {
    console.warn('Routes API 連線錯誤，改用粗估：', err.message);
    return estimateLegs(points);
  }
}

export async function geocode(address, center) {
  bumpCounter('geocode');
  if (!SERVER_KEY) return gsiGeocode(address, center);
  const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
  url.searchParams.set('address', address);
  url.searchParams.set('language', 'ja');
  url.searchParams.set('region', 'jp');
  url.searchParams.set('key', SERVER_KEY);
  const res = await fetch(url);
  const json = await res.json();
  if (json.status !== 'OK' || !json.results?.length) {
    throw new Error(`找不到這個地址（${json.status}）`);
  }
  const loc = json.results[0].geometry.location;
  return { lat: loc.lat, lng: loc.lng, formatted: json.results[0].formatted_address };
}

/**
 * 用店名找地點（Places API Text Search），優先找 center 附近的結果。
 * 需要在 Google Cloud 啟用「Places API (New)」。
 */
export async function findPlace(query, center) {
  bumpCounter('geocode');
  if (!SERVER_KEY) return orsFindPlace(query, center);
  const body = { textQuery: query, languageCode: 'ja', regionCode: 'JP', pageSize: 1 };
  if (center?.lat != null) {
    body.locationBias = { circle: { center: { latitude: center.lat, longitude: center.lng }, radius: 30000 } };
  }
  const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': SERVER_KEY,
      'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.location',
    },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Places API：${json.error?.status ?? res.status}`);
  const place = json.places?.[0];
  if (!place?.location) throw new Error('找不到這個地點');
  return {
    lat: place.location.latitude,
    lng: place.location.longitude,
    formatted: place.formattedAddress ?? null,
    matchedName: place.displayName?.text ?? null,
  };
}

/** 解析批次匯入的一行：「名稱」、「名稱,地址」或「名稱,緯度,經度」（逗號或 Tab 分隔）。 */
export function parseStopLine(line) {
  const parts = String(line).split(/\t|,|，/).map((x) => x.trim());
  const name = parts.shift();
  if (!name) return null;
  const rest = parts.filter(Boolean);
  if (rest.length >= 2) {
    const lat = Number(rest[rest.length - 2]);
    const lng = Number(rest[rest.length - 1]);
    if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
      return { name, lat, lng, address: rest.slice(0, -2).join(' ') || null };
    }
  }
  return { name, lat: null, lng: null, address: rest.join(' ') || null };
}
