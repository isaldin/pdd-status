import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StepVerdict } from '../src/ai.js';
import type { OrderState, Step } from '../src/model.js';
import { forecastFor, stepStageFor } from '../src/stage-of.js';
import { emptyState } from '../src/state.js';

const DAY = 86_400_000;
const at = (d: number) => new Date(Date.parse('2026-10-01T00:00:00.000Z') + d * DAY).toISOString();
const verdicts: Record<string, StepVerdict> = {
  'склад консолидатора': { stage: 'warehouse', summaryRu: '' },
  'таможня': { stage: 'international', summaryRu: '' },
};
const peek = (text: string) => verdicts[text];

const base = (sn: string, p: Partial<OrderState>): OrderState => ({
  sn, titleOrig: sn, thumbUrl: '', qty: 1, amountFen: 0, pddStatus: 4, statusPrompt: '', orderTime: at(0),
  shippingTime: at(0), detailUrl: '', stage: 'received', stageSince: at(10), firstSeenAt: at(0), ...p,
});
const timeline = (offset: number): Step[] => [
  { time: at(offset + 2), text: 'склад консолидатора' },
  { time: at(offset + 4), text: 'таможня' },
  { time: at(offset + 7), text: 'Ваша посылка в пути в kimigo-1', code: 'SEND' },
  { time: at(offset + 8), text: '待取件 | прибыла', code: 'IN_CABINET' },
];

test('stepStageFor: rules first, then cached AI verdict, else null', () => {
  const f = stepStageFor(base('A', {}), peek);
  assert.equal(f({ time: at(1), text: '待取件 | прибыла' }), 'pickup');
  assert.equal(f({ time: at(1), text: 'Ваша посылка в пути в kimigo-1', code: 'SEND' }), 'to_pvz');
  assert.equal(f({ time: at(1), text: 'таможня' }), 'international');
  assert.equal(f({ time: at(1), text: 'неизвестно' }), null);
});

test('stepStageFor ignores order-level status (completed order timeline still staged)', () => {
  assert.equal(stepStageFor(base('A', { pddStatus: 5, shippingTime: undefined }), peek)({ time: at(1), text: 'таможня' }), 'international');
});

test('forecastFor builds stats from delivered timelines and forecasts in-transit orders', () => {
  const s = emptyState();
  for (let i = 0; i < 5; i++) s.orders[`D${i}`] = base(`D${i}`, { timeline: timeline(0) });
  const now = new Date(at(50));
  const transit = base('T', { pddStatus: 3, stage: 'international', stageSince: at(49), shippingTime: at(45) });
  s.orders.T = transit;
  // china 2, warehouse 2, international 3, to_pvz 1; в таможне 1 день: low = 2 + 1 = 3, high = 2 + 1 = 3
  assert.deepEqual(forecastFor(s, now, peek)(transit), { minDays: 3, maxDays: 3, from: at(53).slice(0, 10), to: at(53).slice(0, 10) });
});
