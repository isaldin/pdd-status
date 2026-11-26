import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextDelayMs } from '../src/schedule.js';

test('nextDelay stays within ±20 % and actually varies', () => {
  const values = Array.from({ length: 1000 }, () => nextDelayMs(150) / 60_000);
  assert.ok(values.every((v) => v >= 120 && v <= 180));
  assert.ok(Math.max(...values) - Math.min(...values) > 40);
});

test('nextDelay uses the injected random source', () => {
  assert.equal(nextDelayMs(150, () => 0), 120 * 60_000);
  assert.equal(nextDelayMs(150, () => 1), 180 * 60_000);
});
