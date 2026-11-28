import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ScrapedOrder, State, Step } from '../src/model.js';
import { applyCheck, emptyState, loadState, markReceived, pickupDue, saveState, unmarkReceived, updateState } from '../src/state.js';

const T0 = new Date('2026-11-20T00:00:00.000Z');
const T1 = new Date('2026-11-22T00:00:00.000Z');

const order = (sn: string, o: Partial<ScrapedOrder> = {}): ScrapedOrder => ({
  sn,
  titleOrig: `Item ${sn}`,
  thumbUrl: 'https://img/x.jpg',
  qty: 1,
  amountFen: 1000,
  pddStatus: 3,
  statusPrompt: '待收货',
  orderTime: '2026-11-01T00:00:00.000Z',
  shippingTime: '2026-11-02T00:00:00.000Z',
  autoReceiveTime: '2026-12-20T00:00:00.000Z',
  detailUrl: `https://mobile.yangkeduo.com/order.html?order_sn=${sn}`,
  ...o,
});
const pickupStep: Step = { time: '2026-11-21T10:00:00.000Z', text: '待取件 | Ваша посылка прибыла в [kimigo-1]', code: 'IN_CABINET' };
const customsStep: Step = { time: '2026-11-21T09:00:00.000Z', text: 'Ваша посылка отправлена на склад таможенного контроля', code: 'DEPARTURE' };

/** Состояние после первой (baseline) проверки. */
function seeded(orders: ScrapedOrder[]): State {
  return applyCheck(emptyState(), orders, {}, {}, {}, T0).next;
}

test('baseline: one event, all orders stored', () => {
  const { next, events } = applyCheck(emptyState(), [order('A', { trackCode: 'GOT' }), order('B', { pddStatus: 5 })], {}, {}, {}, T0);
  assert.deepEqual(events, [{ type: 'baseline', count: 2 }]);
  assert.equal(next.orders.A!.stage, 'china');
  assert.equal(next.orders.B!.stage, 'closed');
  assert.equal(next.orders.A!.firstSeenAt, T0.toISOString());
});

test('no changes → no events', () => {
  const s = seeded([order('A', { trackCode: 'GOT' })]);
  const { next, events } = applyCheck(s, [order('A', { trackCode: 'GOT' })], {}, {}, {}, T1);
  assert.deepEqual(events, []);
  assert.equal(next.orders.A!.stageSince, T0.toISOString());
});

test('new order → new_order', () => {
  const s = seeded([order('A', { trackCode: 'GOT' })]);
  const { events } = applyCheck(s, [order('A', { trackCode: 'GOT' }), order('N', { shippingTime: undefined })], {}, {}, {}, T1);
  assert.deepEqual(events, [{ type: 'new_order', sn: 'N' }]);
});

test('unpaid orders (status 0, 待支付) are not tracked; once paid they arrive as new', () => {
  const base = applyCheck(emptyState(), [order('A', { trackCode: 'GOT' }), order('U', { pddStatus: 0, statusPrompt: '待支付', shippingTime: undefined })], {}, {}, {}, T0);
  assert.deepEqual(base.events, [{ type: 'baseline', count: 1 }]);
  assert.equal(base.next.orders.U, undefined);

  const paid = applyCheck(base.next, [order('U', { pddStatus: 2, statusPrompt: '拼单成功，待发货', shippingTime: undefined })], {}, {}, {}, T1);
  assert.deepEqual(paid.events, [{ type: 'new_order', sn: 'U' }]);
  assert.equal(paid.next.orders.U!.stage, 'awaiting_shipment');
});

test('an order stored before as unpaid is dropped when PDD still shows it unpaid', () => {
  const s = seeded([order('A', { trackCode: 'GOT' })]);
  s.orders.U = { ...order('U', { pddStatus: 0, shippingTime: undefined }), stage: 'awaiting_shipment', stageSince: T0.toISOString(), firstSeenAt: T0.toISOString() };
  const { next, events } = applyCheck(s, [order('U', { pddStatus: 0, shippingTime: undefined })], {}, {}, {}, T1);
  assert.equal(next.orders.U, undefined);
  assert.deepEqual(events, []);
});

test('older finished orders found by a deeper scroll are not reported as new', () => {
  const s = seeded([order('A', { trackCode: 'GOT' })]);
  const { next, events } = applyCheck(s, [order('A', { trackCode: 'GOT' }), order('OLD1', { pddStatus: 5 }), order('OLD2', { pddStatus: 4 })], {}, {}, {}, T1);
  assert.deepEqual(events, []);
  assert.equal(next.orders.OLD1!.stage, 'closed');
  assert.ok(next.orders.OLD2);
});

test('updateState: concurrent read-modify-write calls are serialised, none lost', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'state-')), 'state.json');
  await saveState(emptyState(), file);
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => updateState((st) => void (st.orders[`O${i}`] = { sn: `O${i}` } as State['orders'][string]), file)),
  );
  assert.equal(Object.keys((await loadState(file)).orders).length, 20);
});

test('saveState: concurrent writes to one file do not collide on the temp file', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'state-')), 'state.json');
  await Promise.all(Array.from({ length: 20 }, () => saveState(emptyState(), file)));
  assert.deepEqual(await loadState(file), emptyState());
});

test('new order already at pickup → new_order and arrived_pickup', () => {
  const s = seeded([order('A', { trackCode: 'GOT' })]);
  const { events } = applyCheck(s, [order('N', { latestStep: pickupStep })], {}, {}, {}, T1);
  assert.deepEqual(events, [{ type: 'new_order', sn: 'N' }, { type: 'arrived_pickup', sn: 'N' }]);
});

test('stage change → stage_changed with from/to, stageSince updated', () => {
  const s = seeded([order('A', { trackCode: 'SIGN' })]);
  const { next, events } = applyCheck(s, [order('A', { latestStep: customsStep })], { A: { stage: 'international', summaryRu: 'Едет на таможню' } }, {}, {}, T1);
  assert.deepEqual(events, [{ type: 'stage_changed', sn: 'A', from: 'warehouse', to: 'international' }]);
  assert.equal(next.orders.A!.stageSince, customsStep.time);
  assert.equal(next.orders.A!.summaryRu, 'Едет на таможню');
});

test('to pickup → arrived_pickup only', () => {
  const s = seeded([order('A', { trackCode: 'SIGN' })]);
  const { events } = applyCheck(s, [order('A', { latestStep: pickupStep })], {}, {}, {}, T1);
  assert.deepEqual(events, [{ type: 'arrived_pickup', sn: 'A' }]);
});

test('to closed → silent', () => {
  const s = seeded([order('A', { trackCode: 'GOT' })]);
  const { next, events } = applyCheck(s, [order('A', { pddStatus: 5 })], {}, {}, {}, T1);
  assert.deepEqual(events, []);
  assert.equal(next.orders.A!.stage, 'closed');
});

test('order missing from scrape is kept unchanged', () => {
  const s = seeded([order('A', { trackCode: 'GOT' }), order('B', { trackCode: 'GOT' })]);
  const { next } = applyCheck(s, [order('A', { trackCode: 'GOT' })], {}, {}, {}, T1);
  assert.deepEqual(next.orders.B, s.orders.B);
});

test('titleRu is set once and carried over; summaryRu dropped when step changes without verdict', () => {
  const s0 = seeded([order('A', { latestStep: customsStep })]);
  const s1 = applyCheck(s0, [order('A', { latestStep: customsStep })], { A: { stage: 'international', summaryRu: 'На таможню' } }, { A: 'Щётка' }, {}, T1).next;
  assert.equal(s1.orders.A!.titleRu, 'Щётка');
  assert.equal(s1.orders.A!.summaryRu, 'На таможню');
  const s2 = applyCheck(s1, [order('A', { latestStep: customsStep })], {}, { A: null }, {}, T1).next;
  assert.equal(s2.orders.A!.titleRu, 'Щётка');
  assert.equal(s2.orders.A!.summaryRu, 'На таможню');
  const newer: Step = { time: '2026-11-22T09:00:00.000Z', text: 'Новый непонятный шаг' };
  const s3 = applyCheck(s2, [order('A', { latestStep: newer })], {}, {}, {}, T1).next;
  assert.equal(s3.orders.A!.summaryRu, undefined);
});

test('latestStep and trackCode survive a scrape that lacks them', () => {
  const s = seeded([order('A', { latestStep: customsStep, trackCode: 'DEPARTURE' })]);
  const { next } = applyCheck(s, [order('A')], {}, {}, {}, T1);
  assert.deepEqual(next.orders.A!.latestStep, customsStep);
  assert.equal(next.orders.A!.trackCode, 'DEPARTURE');
});

test('timeline from this check is stored with its key and drives the stage', () => {
  const s = seeded([order('A', { trackCode: 'SIGN' })]);
  const { next, events } = applyCheck(s, [order('A', { trackCode: 'IN_CABINET' })], {}, {}, { A: [customsStep, pickupStep] }, T1);
  assert.deepEqual(next.orders.A!.timeline, [customsStep, pickupStep]);
  assert.equal(next.orders.A!.timelineKey, 'IN_CABINET|');
  assert.deepEqual(events, [{ type: 'arrived_pickup', sn: 'A' }]);
});

test('markReceived then applyCheck keeps received', () => {
  const s = seeded([order('A', { latestStep: pickupStep })]);
  assert.equal(markReceived(s, 'A', T1), true);
  assert.equal(s.orders.A!.stage, 'received');
  assert.deepEqual(s.orders.A!.receivedMark, { at: T1.toISOString(), by: 'user', prevStage: 'pickup' });
  const { next, events } = applyCheck(s, [order('A', { latestStep: pickupStep })], {}, {}, {}, T1);
  assert.equal(next.orders.A!.stage, 'received');
  assert.deepEqual(events, []);
  assert.equal(markReceived(s, 'missing', T1), false);
});

test('unmark restores the previous stage immediately and on next apply', () => {
  const s = seeded([order('A', { latestStep: pickupStep })]);
  markReceived(s, 'A', T1);
  assert.equal(unmarkReceived(s, 'A'), true);
  assert.equal(s.orders.A!.stage, 'pickup');
  assert.equal(s.orders.A!.receivedMark, undefined);
  const { next, events } = applyCheck(s, [order('A', { latestStep: pickupStep })], {}, {}, {}, T1);
  assert.equal(next.orders.A!.stage, 'pickup');
  assert.deepEqual(events, []);
  assert.equal(unmarkReceived(s, 'A'), false);
});

test('PDD early confirmation of a pickup parcel sets pdd_confirmed mark', () => {
  const s = seeded([order('A', { latestStep: pickupStep })]);
  const done = order('A', { pddStatus: 4, receiveTime: '2026-11-21T12:00:00.000Z', latestStep: pickupStep });
  const { next, events } = applyCheck(s, [done], {}, {}, {}, T1);
  assert.equal(next.orders.A!.stage, 'received');
  assert.equal(next.orders.A!.receivedMark?.by, 'pdd_confirmed');
  assert.deepEqual(events, []);
});

test('baseline completed orders are received since their receive time', () => {
  const { next } = applyCheck(emptyState(), [order('A', { pddStatus: 4, receiveTime: '2026-09-01T00:00:00.000Z' })], {}, {}, {}, T0);
  assert.equal(next.orders.A!.stage, 'received');
  assert.equal(next.orders.A!.stageSince, '2026-09-01T00:00:00.000Z');
});

test('pickupDue respects days and last reminder', () => {
  const s = seeded([order('A', { latestStep: pickupStep }), order('B', { trackCode: 'GOT' })]);
  assert.deepEqual(pickupDue(s, new Date('2026-11-22T23:00:00.000Z'), 3), []);
  assert.deepEqual(pickupDue(s, new Date('2026-11-23T00:00:00.000Z'), 3), ['A']);
  s.orders.A!.pickupRemindedAt = '2026-11-23T00:00:00.000Z';
  assert.deepEqual(pickupDue(s, new Date('2026-11-25T00:00:00.000Z'), 3), []);
  assert.deepEqual(pickupDue(s, new Date('2026-11-26T00:00:00.000Z'), 3), ['A']);
});

test('save is atomic and round-trips; missing file loads empty state', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'state-')), 'state.json');
  assert.deepEqual(await loadState(file), emptyState());
  const s = seeded([order('A', { trackCode: 'GOT' })]);
  await saveState(s, file);
  assert.equal(existsSync(`${file}.tmp`), false);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), s);
  assert.deepEqual(await loadState(file), s);
});

test('entering a stage takes its time from the current step, not from the check', () => {
  const { next } = applyCheck(emptyState(), [order('A', { latestStep: pickupStep })], {}, {}, {}, T1);
  assert.equal(next.orders.A!.stageSince, pickupStep.time);
  const future: Step = { ...pickupStep, time: '2030-01-01T00:00:00.000Z' };
  const s = applyCheck(emptyState(), [order('B', { latestStep: future })], {}, {}, {}, T1).next;
  assert.equal(s.orders.B!.stageSince, T1.toISOString());
});

test('kzTrack survives a scrape without the timeline page', () => {
  const s = seeded([order('A', { kzTrack: 'JY1' })]);
  assert.equal(applyCheck(s, [order('A')], {}, {}, {}, T1).next.orders.A!.kzTrack, 'JY1');
});

test('applyCheck remembers when the timeline was taken and keeps it when not refetched', () => {
  const tl: Step[] = [{ time: '2026-11-20T00:00:00.000Z', text: 'Посылка поступила на склад', code: 'INBOUND' }];
  const first = applyCheck(emptyState(), [order('A', { trackCode: 'GOT' })], {}, {}, { A: tl }, T0).next;
  assert.equal(first.orders.A!.timelineAt, T0.toISOString());
  const second = applyCheck(first, [order('A', { trackCode: 'GOT' })], {}, {}, {}, T1).next;
  assert.equal(second.orders.A!.timelineAt, T0.toISOString());
});
