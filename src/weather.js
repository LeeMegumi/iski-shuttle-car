// 天氣修正：OpenWeather（即時降雪、風速、氣溫）＋ 氣象廳（大雪／暴風雪警報）。
// 兩者都可商用。OpenWeather 需在畫面標示「Weather data © OpenWeather」，
// 氣象廳資料需標示出典「気象庁ホームページ」。

import { q, getSetting } from './db.js';

const OWM_KEY = process.env.OPENWEATHER_API_KEY || '';
// 氣象廳警報：新潟県 = 150000，湯沢町 = 1546100（市町村等をまとめた地域コード）
const JMA_OFFICE = process.env.JMA_OFFICE_CODE || '150000';
const JMA_AREA = process.env.JMA_AREA_CODE || '1546100';
const REFRESH_MS = 10 * 60 * 1000;

// 氣象廳警報・注意報コード
const JMA_CODES = {
  '02': '暴風雪警報', '05': '暴風警報', '06': '大雪警報',
  '32': '暴風雪特別警報', '35': '暴風特別警報', '36': '大雪特別警報',
  '12': '大雪注意報', '13': '風雪注意報', '15': '強風注意報',
  '20': '濃霧注意報', '22': 'なだれ注意報', '25': '着氷注意報', '26': '着雪注意報',
};
const SEVERE = new Set(['02', '05', '06', '32', '35', '36']);
const ADVISORY = new Set(['12', '13', '15', '20', '25', '26']);

let latest = {
  updatedAt: null,
  owm: null,
  jma: null,
  factor: 1,
  level: '資料不足',
  reasons: [],
};

/**
 * 依天氣算出時間係數。規則可依實際經驗調整。
 * snow1h / rain1h 單位為 mm（水量），wind 單位 m/s。
 */
export function computeFactor({ snow1h = 0, rain1h = 0, wind = 0, gust = 0, temp = null, visibility = null, warnings = [] }) {
  let factor = 1.0;
  let level = '正常';
  const reasons = [];
  const bump = (f, lvl, why) => {
    if (f > factor) { factor = f; level = lvl; }
    reasons.push(why);
  };

  if (snow1h > 3) bump(1.5, '大雪', `每小時降雪 ${snow1h} mm`);
  else if (snow1h >= 1) bump(1.3, '中雪', `每小時降雪 ${snow1h} mm`);
  else if (snow1h > 0) bump(1.15, '小雪', `每小時降雪 ${snow1h} mm`);

  if (temp != null && temp <= 0 && (rain1h > 0 || snow1h > 0)) bump(1.15, '路面結冰', `氣溫 ${temp}°C 且有降水`);
  else if (temp != null && temp <= -2) bump(1.1, '路面可能結冰', `氣溫 ${temp}°C`);

  const windMax = Math.max(wind || 0, (gust || 0) * 0.7);
  if (windMax >= 15) bump(1.5, '強風', `風速 ${wind} m/s（陣風 ${gust || '-'}）`);
  else if (windMax >= 10) bump(1.3, '強風', `風速 ${wind} m/s（陣風 ${gust || '-'}）`);

  if (visibility != null && visibility < 200) bump(1.5, '能見度差', `能見度 ${visibility} m`);
  else if (visibility != null && visibility < 1000) bump(1.2, '能見度差', `能見度 ${visibility} m`);

  for (const w of warnings) {
    if (SEVERE.has(w.code)) bump(1.7, '警報', `氣象廳：${w.name}`);
    else if (ADVISORY.has(w.code)) bump(1.2, '注意報', `氣象廳：${w.name}`);
  }

  // 多項同時發生時，最高係數再加一點（上限 2.0）
  const strongCount = reasons.length;
  if (strongCount >= 3 && factor < 2) factor = Math.min(2, factor + 0.1);

  return { factor: Math.round(factor * 100) / 100, level, reasons };
}

async function fetchOpenWeather(shop) {
  if (!OWM_KEY) return null;
  const url = new URL('https://api.openweathermap.org/data/2.5/weather');
  url.searchParams.set('lat', shop.lat);
  url.searchParams.set('lon', shop.lng);
  url.searchParams.set('appid', OWM_KEY);
  url.searchParams.set('units', 'metric');
  url.searchParams.set('lang', 'zh_tw');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`OpenWeather ${res.status}`);
  const j = await res.json();
  return {
    description: j.weather?.[0]?.description ?? '',
    temp: j.main?.temp ?? null,
    wind: j.wind?.speed ?? 0,
    gust: j.wind?.gust ?? 0,
    snow1h: j.snow?.['1h'] ?? 0,
    rain1h: j.rain?.['1h'] ?? 0,
    visibility: j.visibility ?? null,
  };
}

async function fetchJmaWarnings() {
  const res = await fetch(`https://www.jma.go.jp/bosai/warning/data/warning/${JMA_OFFICE}.json`);
  if (!res.ok) throw new Error(`氣象廳 ${res.status}`);
  const j = await res.json();
  const found = [];
  for (const type of j.areaTypes ?? []) {
    for (const area of type.areas ?? []) {
      if (area.code !== JMA_AREA) continue;
      for (const w of area.warnings ?? []) {
        if (!w.code || w.status === '解除' || w.status === '発表警報・注意報はなし') continue;
        if (!found.some((f) => f.code === w.code)) {
          found.push({ code: w.code, name: JMA_CODES[w.code] ?? `コード ${w.code}`, status: w.status });
        }
      }
    }
  }
  return { reportDatetime: j.reportDatetime ?? null, warnings: found };
}

export async function refreshWeather() {
  const shop = await getSetting('shop');
  const [owmR, jmaR] = await Promise.allSettled([fetchOpenWeather(shop), fetchJmaWarnings()]);
  const owm = owmR.status === 'fulfilled' ? owmR.value : null;
  const jma = jmaR.status === 'fulfilled' ? jmaR.value : null;
  if (owmR.status === 'rejected') console.warn('天氣（OpenWeather）取得失敗：', owmR.reason?.message);
  if (jmaR.status === 'rejected') console.warn('天氣（氣象廳）取得失敗：', jmaR.reason?.message);

  const result = computeFactor({ ...(owm ?? {}), warnings: jma?.warnings ?? [] });
  latest = {
    updatedAt: new Date().toISOString(),
    owm,
    jma,
    ...result,
    level: owm || jma ? result.level : '資料不足',
  };
  await q('INSERT INTO weather_snapshots (data, factor) VALUES ($1, $2)', [
    JSON.stringify({ owm, jma, reasons: result.reasons }),
    result.factor,
  ]);
  return latest;
}

/** 目前實際使用的係數：客服開了「風雪模式」就用手動值，否則用自動值。 */
export async function currentWeather() {
  const mode = (await getSetting('weather_mode')) ?? { manual: false, factor: 1.5 };
  const effective = mode.manual ? Number(mode.factor) || 1 : latest.factor;
  return { ...latest, mode, effectiveFactor: effective };
}

export function startWeatherLoop(onUpdate) {
  const run = () =>
    refreshWeather()
      .then((w) => onUpdate?.(w))
      .catch((e) => console.warn('天氣更新失敗：', e.message));
  run();
  return setInterval(run, REFRESH_MS);
}
