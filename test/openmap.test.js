import { test } from 'node:test';
import assert from 'node:assert/strict';

// 這個檔案模擬「沒有 Google 金鑰、只有 OpenRouteService 金鑰」的設定
delete process.env.GOOGLE_MAPS_SERVER_KEY;
process.env.ORS_API_KEY = 'test-ors-key';

let handler;
const seen = [];
globalThis.fetch = async (url, opts) => {
  seen.push({ url: String(url), opts });
  return handler(String(url), opts);
};
const ok = (data) => ({ ok: true, status: 200, json: async () => data });

const { computeRoute, geocode, findPlace, routingProvider } = await import('../src/google.js');
const pts = (n) => Array.from({ length: n }, (_, i) => ({ lat: 36.93 + i * 0.001, lng: 138.81 }));

test('沒有 Google 金鑰時，車程改用 OpenRouteService', async () => {
  seen.length = 0;
  handler = (url, opts) => {
    const body = JSON.parse(opts.body);
    return ok({
      routes: [{ geometry: 'abc', segments: Array.from({ length: body.coordinates.length - 1 }, () => ({ duration: 120.4, distance: 1500.2 })) }],
    });
  };
  assert.equal(routingProvider(), 'ors');
  const r = await computeRoute(pts(4));
  assert.equal(r.source, 'ors');
  assert.equal(r.legs.length, 3);
  assert.equal(r.legs[0].duration_s, 120);
  assert.equal(r.polyline, 'abc');
  assert.match(seen[0].url, /api\.openrouteservice\.org\/v2\/directions\/driving-car/);
  assert.equal(seen[0].opts.headers.Authorization, 'test-ors-key');
  // OpenRouteService 的座標順序是 [經度, 緯度]
  assert.deepEqual(JSON.parse(seen[0].opts.body).coordinates[0], [138.81, 36.93]);
});

test('OpenRouteService 失敗時退回直線距離粗估，不會讓排班中斷', async () => {
  handler = () => ({ ok: false, status: 429, json: async () => ({ error: { message: 'rate limit' } }) });
  const r = await computeRoute(pts(3));
  assert.equal(r.source, 'estimate');
  assert.equal(r.legs.length, 2);
});

test('日文地址用國土地理院查座標，去掉郵遞區號並選離店舖最近的結果', async () => {
  seen.length = 0;
  handler = () =>
    ok([
      { geometry: { coordinates: [139.7, 35.6], type: 'Point' }, properties: { title: '東京都某處' } },
      { geometry: { coordinates: [138.8168, 36.9357], type: 'Point' }, properties: { title: '新潟県南魚沼郡湯沢町大字湯沢' } },
    ]);
  const g = await geocode('〒949-6101 新潟県南魚沼郡湯沢町大字湯沢2448', { lat: 36.934, lng: 138.816 });
  assert.match(seen[0].url, /msearch\.gsi\.go\.jp/);
  assert.ok(!decodeURIComponent(seen[0].url).includes('949-6101'));
  assert.equal(g.lat, 36.9357);
  assert.equal(g.lng, 138.8168);
});

test('只寫店名時用 OpenRouteService 查，限制在店舖 40 公里內', async () => {
  seen.length = 0;
  handler = () => ok({ features: [{ geometry: { coordinates: [138.81, 36.94] }, properties: { name: 'NASPA', label: 'NASPA, Yuzawa' } }] });
  const p = await findPlace('NASPAスキーガーデン', { lat: 36.934, lng: 138.816 });
  assert.equal(p.lat, 36.94);
  assert.equal(p.matchedName, 'NASPA');
  assert.match(seen[0].url, /geocode\/search/);
  assert.match(seen[0].url, /boundary\.circle\.radius=40/);
});

test('店名查不到時給出可以照做的提示', async () => {
  handler = () => ok({ features: [] });
  await assert.rejects(() => findPlace('不存在的店', { lat: 36.934, lng: 138.816 }), /地址或座標/);
});
