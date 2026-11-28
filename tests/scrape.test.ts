import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OrderState, ScrapedOrder, Stage, State, Step } from '../src/model.js';
import { listComplete, mergeTracking, pickTimelines } from '../src/scrape.js';
import { emptyState, timelineKey } from '../src/state.js';

const NOW = new Date('2026-11-28T09:00:00.000Z');
const step: Step = { time: '2026-11-21T10:00:00.000Z', text: '运输中 | Ваша посылка отправлена', code: 'DEPARTURE' };
const order = (sn: string, o: Partial<ScrapedOrder> = {}): ScrapedOrder => ({
  sn,
  titleOrig: sn,
  thumbUrl: '',
  qty: 1,
  amountFen: 100,
  pddStatus: 3,
  statusPrompt: '',
  orderTime: '2026-11-01T00:00:00.000Z',
  shippingTime: '2026-11-02T00:00:00.000Z',
  detailUrl: `https://mobile.yangkeduo.com/order.html?order_sn=${sn}`,
  expressUrl: `https://mobile.yangkeduo.com/goods_express.html?order_sn=${sn}`,
  ...o,
});
const known = (...xs: [ScrapedOrder, Stage, Partial<OrderState>?][]): State => ({
  ...emptyState(),
  orders: Object.fromEntries(
    xs.map(([o, stage, p]) => [o.sn, { ...o, stage, stageSince: '2026-11-02T00:00:00.000Z', firstSeenAt: '2026-11-01T00:00:00.000Z', ...p }]),
  ),
});

test('mergeTracking adds codes and latest steps by order number', () => {
  const [a, b] = mergeTracking([order('A'), order('B')], { A: 'DEPARTURE' }, { A: step }, {});
  assert.equal(a!.trackCode, 'DEPARTURE');
  assert.deepEqual(a!.latestStep, step);
  assert.equal(b!.trackCode, undefined);
  assert.equal('latestStep' in b!, false);
});

test('pickTimelines: changed active first, then active without timeline, then completed newest first', () => {
  const changed = order('CH', { trackCode: 'ARRIVAL', latestStep: step });
  const same = order('SAME', { trackCode: 'DEPARTURE', latestStep: step });
  const fresh = order('NEW');
  const doneOld = order('D1', { pddStatus: 4, orderTime: '2026-09-01T00:00:00.000Z' });
  const doneNew = order('D2', { pddStatus: 4, orderTime: '2026-10-01T00:00:00.000Z' });
  const s = known(
    [changed, 'international', { timeline: [step], timelineKey: 'DEPARTURE|2026-11-20T00:00:00.000Z', kzTrack: 'JY0' }],
    [same, 'international', { timeline: [step], timelineKey: timelineKey(same), kzTrack: 'JY0', timelineAt: NOW.toISOString() }],
  );
  const picked = pickTimelines([doneOld, fresh, same, doneNew, changed], s, 10).map((o) => o.sn);
  assert.deepEqual(picked, ['CH', 'NEW', 'SAME', 'D2', 'D1']);
  assert.deepEqual(pickTimelines([doneOld, fresh, changed], s, 2).map((o) => o.sn), ['CH', 'NEW']);
});

test('pickTimelines skips orders without the logistics link, cancelled, not shipped, and completed with a timeline', () => {
  const s = known([order('DT', { pddStatus: 4 }), 'received', { timeline: [step] }]);
  const picked = pickTimelines(
    [order('NOLINK', { expressUrl: undefined }), order('X', { pddStatus: 5 }), order('W', { shippingTime: undefined }), order('DT', { pddStatus: 4 })],
    s,
    5,
  );
  assert.deepEqual(picked, []);
});

test('pickTimelines: an active order without a latest step in this scrape is not treated as changed, only refetched in turn', () => {
  const a = order('A');
  const b = order('B', { latestStep: step });
  const s = known(
    [a, 'china', { timeline: [step], timelineKey: 'GOT|2026-11-20T00:00:00.000Z', timelineAt: NOW.toISOString() }],
    [b, 'china', { timeline: [step], timelineKey: 'GOT|2026-11-20T00:00:00.000Z', timelineAt: NOW.toISOString() }],
  );
  assert.deepEqual(pickTimelines([a, b], s, 5).map((o) => o.sn), ['B', 'A']);
});

test('pickTimelines: received by user is not active', () => {
  const a = order('A', { latestStep: step, trackCode: 'IN_CABINET' });
  const s = known([a, 'received', { timeline: [step], timelineKey: 'x', receivedMark: { at: '', by: 'user', prevStage: 'pickup' } }]);
  assert.deepEqual(pickTimelines([a], s, 5), []);
});

test('mergeTracking: consolidator number kept only when it differs from the Chinese one', () => {
  const [a, b] = mergeTracking([order('A', { tracking: 'YT1' }), order('B', { tracking: 'YT2' })], {}, {}, { A: 'JY1', B: 'YT2' });
  assert.equal(a!.kzTrack, 'JY1');
  assert.equal(b!.kzTrack, undefined);
});

test('pickTimelines: past the consolidator but no KZ track yet → refetch (after changed, before missing)', () => {
  const a = order('A', { latestStep: step, trackCode: 'DEPARTURE' });
  const c = order('C', { latestStep: step, trackCode: 'DEPARTURE' });
  const n = order('N');
  const s = known(
    [a, 'international', { timeline: [step], timelineKey: timelineKey(a), timelineAt: NOW.toISOString() }],
    [c, 'china', { timeline: [step], timelineKey: timelineKey(c), timelineAt: NOW.toISOString() }],
  );
  assert.deepEqual(pickTimelines([n, c, a], s, 5).map((o) => o.sn), ['A', 'N', 'C']);
  s.orders.A!.kzTrack = 'JY1';
  assert.deepEqual(pickTimelines([n, c, a], s, 5).map((o) => o.sn), ['N', 'C', 'A']);
});

test('pickTimelines: every active timeline is refetched each check, oldest first — PDD gives latest steps only for a few orders', () => {
  // реальный случай: track/latest пришёл для 5 заказов из 18, у остальных лента застряла на неделю
  const h = (n: number) => new Date(NOW.getTime() - n * 3_600_000).toISOString();
  const stale = order('STALE');
  const older = order('OLDER');
  const never = order('NEVER');
  const recent = order('RECENT');
  const done = order('D', { pddStatus: 4 });
  const s = known(
    [stale, 'international', { timeline: [step], kzTrack: 'JY0', timelineAt: h(7) }],
    [older, 'international', { timeline: [step], kzTrack: 'JY0', timelineAt: h(30) }],
    [never, 'international', { timeline: [step], kzTrack: 'JY0' }],
    [recent, 'international', { timeline: [step], kzTrack: 'JY0', timelineAt: h(1) }],
  );
  assert.deepEqual(pickTimelines([done, recent, stale, older, never], s, 10).map((o) => o.sn), ['NEVER', 'OLDER', 'STALE', 'RECENT', 'D']);
  assert.deepEqual(pickTimelines([done, recent, stale, older, never], s, 2).map((o) => o.sn), ['NEVER', 'OLDER']);
});

test('listComplete: a page of finished orders does not stop scrolling while a known active order is still below', () => {
  // реальный случай: «Бумага А4» от 7.11 лежит ниже страницы завершённых и не обновлялась неделю
  const doneA = order('DA', { pddStatus: 4 });
  const doneB = order('DB', { pddStatus: 4 });
  const old = order('OLD');
  const s = known([doneA, 'received'], [doneB, 'closed'], [old, 'to_pvz']);
  assert.equal(listComplete([doneA, doneB], [order('NEW'), doneA, doneB], s), false);
  assert.equal(listComplete([doneA, doneB], [order('NEW'), doneA, doneB, old], s), true);
  assert.equal(listComplete([doneA, order('X')], [doneA], s), false); // на странице есть незавершённый
});
