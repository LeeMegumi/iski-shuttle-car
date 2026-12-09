import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.GOOGLE_MAPS_SERVER_KEY = 'test-key';
const calls = [];
globalThis.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  calls.push(body.intermediates.length);
  const legCount = body.intermediates.length + 1;
  return {
    ok: true,
    json: async () => ({
      routes: [{ polyline: { encodedPolyline: `p${calls.length}` }, legs: Array.from({ length: legCount }, () => ({ duration: '60s', distanceMeters: 1000 })) }],
    }),
  };
};
const { computeRoute, routeChunkCount } = await import('../src/google.js');
const pts = (n) => Array.from({ length: n }, (_, i) => ({ lat: 36.9 + i * 0.001, lng: 138.8 }));

test('10 個中途點以內只呼叫一次', async () => {
  calls.length = 0;
  const r = await computeRoute(pts(12));
  assert.deepEqual(calls, [10]);
  assert.equal(r.legs.length, 11);
  assert.equal(r.source, 'google');
});

test('超過 10 個中途點會拆段，每段都不超過 10 個', async () => {
  calls.length = 0;
  const r = await computeRoute(pts(27)); // 店舖 + 25 個停靠點 + 店舖
  assert.ok(calls.every((n) => n <= 10));
  assert.equal(r.legs.length, 26);
  assert.equal(calls.length, routeChunkCount(27));
  assert.equal(r.polyline.split('\n').length, calls.length);
});
