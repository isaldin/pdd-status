import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forecast, stageEntries, stageStats, type StageStats } from '../src/eta.js';
import type { OrderState, Stage, Step } from '../src/model.js';

const DAY = 86_400_000;
const at = (base: string, days: number) => new Date(Date.parse(base) + days * DAY).toISOString();

// этап шага кодируется в тексте: «stage:international»
const stageOf = (s: Step): Stage | null => (s.text.startsWith('stage:') ? (s.text.slice(6) as Stage) : null);

/** Заказ с лентой: durations — дни в china, warehouse, international, to_pvz; потом pickup. */
function delivered(sn: string, durations: [number, number, number, number]): OrderState {
  const start = '2026-10-01T00:00:00.000Z';
  const names: Stage[] = ['china', 'warehouse', 'international', 'to_pvz', 'pickup'];
  let t = 0;
  const timeline: Step[] = names.map((n, i) => {
    const step = { time: at(start, t), text: `stage:${n}` };
    t += durations[i] ?? 0;
    return step;
  });
  return {
    sn, titleOrig: sn, thumbUrl: '', qty: 1, amountFen: 0, pddStatus: 4, statusPrompt: '',
    orderTime: start, shippingTime: start, detailUrl: '', stage: 'received', stageSince: at(start, t), firstSeenAt: start, timeline,
  };
}

const inTransit = (stage: Stage, since: string, o: Partial<OrderState> = {}): OrderState => ({
  sn: 'X', titleOrig: 'X', thumbUrl: '', qty: 1, amountFen: 0, pddStatus: 3, statusPrompt: '',
  orderTime: since, shippingTime: since, detailUrl: '', stage, stageSince: since, firstSeenAt: since, ...o,
});

const full = (p25: number, p75: number, n = 5) => ({ p25, p75, n });
const STATS: StageStats = { china: full(2, 4), warehouse: full(1, 2), international: full(3, 5), to_pvz: full(1, 2) };

test('entries: first time each stage appears; china from shippingTime if earlier', () => {
  const o = inTransit('international', '2026-11-01T00:00:00.000Z', {
    shippingTime: '2026-10-30T00:00:00.000Z',
    timeline: [
      { time: '2026-11-01T00:00:00.000Z', text: 'stage:china' },
      { time: '2026-11-03T00:00:00.000Z', text: 'stage:warehouse' },
      { time: '2026-11-04T00:00:00.000Z', text: 'шум' },
      { time: '2026-11-05T00:00:00.000Z', text: 'stage:warehouse' },
      { time: '2026-11-06T00:00:00.000Z', text: 'stage:international' },
    ],
  });
  assert.deepEqual(stageEntries(o, stageOf), {
    china: '2026-10-30T00:00:00.000Z',
    warehouse: '2026-11-03T00:00:00.000Z',
    international: '2026-11-06T00:00:00.000Z',
  });
});

test('stats: p25/p75 over delivered orders only', () => {
  const orders = [
    delivered('a', [1, 1, 3, 1]),
    delivered('b', [2, 1, 3, 1]),
    delivered('c', [3, 2, 4, 2]),
    delivered('d', [4, 2, 5, 2]),
    delivered('e', [5, 3, 5, 3]),
    inTransit('international', '2026-11-01T00:00:00.000Z', { timeline: [{ time: '2026-11-01T00:00:00.000Z', text: 'stage:china' }] }),
    inTransit('china', '2026-11-01T00:00:00.000Z'),
  ];
  const s = stageStats(orders, stageOf);
  assert.deepEqual(s.china, { p25: 2, p75: 4, n: 5 });
  assert.deepEqual(s.warehouse, { p25: 1, p75: 2, n: 5 });
  assert.deepEqual(s.international, { p25: 3, p75: 5, n: 5 });
  assert.deepEqual(s.to_pvz, { p25: 1, p75: 2, n: 5 });
});

test('stats: skipped stage counts until the next present stage', () => {
  const o = delivered('a', [2, 0, 3, 1]);
  o.timeline = o.timeline!.filter((s) => s.text !== 'stage:warehouse');
  assert.deepEqual(stageStats([o], stageOf).china, { p25: 2, p75: 2, n: 1 });
  assert.equal(stageStats([o], stageOf).warehouse.n, 0);
});

test('forecast sums remaining stages', () => {
  const now = new Date('2026-11-22T12:00:00.000Z');
  const o = inTransit('warehouse', '2026-11-22T00:00:00.000Z');
  // low = (1 − 0.5) + 3 + 1 = 4.5 → 4; high = (2 − 0.5) + 5 + 2 = 8.5 → 9
  assert.deepEqual(forecast(o, STATS, now), { minDays: 4, maxDays: 9, from: '2026-11-26', to: '2026-12-01' });
});

test('overdue current stage adds 1 day', () => {
  const now = new Date('2026-11-22T00:00:00.000Z');
  const o = inTransit('warehouse', '2026-11-19T00:00:00.000Z');
  // elapsed 3 > p75 2: low = 0 + 3 + 1 = 4; high = 1 + 5 + 2 = 8
  assert.deepEqual(forecast(o, STATS, now), { minDays: 4, maxDays: 8, from: '2026-11-26', to: '2026-11-30' });
});

test('forecast uses the timeline entry of the current stage when stageOf is given', () => {
  const now = new Date('2026-11-22T00:00:00.000Z');
  const o = inTransit('warehouse', '2026-11-22T00:00:00.000Z', {
    timeline: [{ time: '2026-11-21T00:00:00.000Z', text: 'stage:warehouse' }],
  });
  // elapsed 1 по ленте: low = 0 + 3 + 1 = 4; high = 1 + 5 + 2 = 8
  assert.deepEqual(forecast(o, STATS, now, stageOf), { minDays: 4, maxDays: 8, from: '2026-11-26', to: '2026-11-30' });
});

test('not enough data → null; non-route stage → null', () => {
  const now = new Date('2026-11-22T00:00:00.000Z');
  assert.equal(forecast(inTransit('china', '2026-11-22T00:00:00.000Z'), { ...STATS, international: full(3, 5, 4) }, now), null);
  assert.equal(forecast(inTransit('pickup', '2026-11-22T00:00:00.000Z'), STATS, now), null);
  assert.equal(forecast(inTransit('awaiting_shipment', '2026-11-22T00:00:00.000Z'), STATS, now), null);
});

test('last stage to_pvz: minimum 1 day', () => {
  const now = new Date('2026-11-22T00:00:00.000Z');
  const o = inTransit('to_pvz', '2026-11-20T00:00:00.000Z');
  // elapsed 2 = p75: low = 0 → 1; high = 0 → max(1, 0) = 1
  assert.deepEqual(forecast(o, STATS, now), { minDays: 1, maxDays: 1, from: '2026-11-23', to: '2026-11-23' });
});
