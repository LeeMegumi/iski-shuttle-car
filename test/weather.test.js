import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeFactor } from '../src/weather.js';

test('晴天係數為 1', () => {
  assert.equal(computeFactor({ temp: 3, wind: 2 }).factor, 1);
});
test('小雪與結冰', () => {
  assert.equal(computeFactor({ temp: -1, snow1h: 0.5 }).factor, 1.15);
});
test('中雪 1.3、大雪 1.5', () => {
  assert.equal(computeFactor({ temp: 2, snow1h: 2 }).factor, 1.3);
  assert.equal(computeFactor({ temp: 2, snow1h: 4 }).factor, 1.5);
});
test('強風', () => {
  assert.equal(computeFactor({ wind: 11 }).factor, 1.3);
  assert.equal(computeFactor({ wind: 16 }).factor, 1.5);
});
test('氣象廳大雪警報 1.7，多重狀況上限 2', () => {
  assert.equal(computeFactor({ warnings: [{ code: '06', name: '大雪警報' }] }).factor, 1.7);
  const r = computeFactor({ temp: -3, snow1h: 5, wind: 16, warnings: [{ code: '02', name: '暴風雪警報' }] });
  assert.ok(r.factor <= 2 && r.factor >= 1.7);
});
