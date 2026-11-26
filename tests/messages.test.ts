import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderEvents, renderSummary } from '../src/messages.js';
import type { OrderState, Stage, State } from '../src/model.js';

const NOW = '2026-11-22T00:00:00.000Z';
const o = (sn: string, stage: Stage, p: Partial<OrderState> = {}): OrderState => ({
  sn, titleOrig: `Original ${sn} long english title that goes on and on`, thumbUrl: '', qty: 1, amountFen: 4113,
  pddStatus: 3, statusPrompt: '', orderTime: NOW, detailUrl: '', stage, stageSince: NOW, firstSeenAt: NOW, ...p,
});
const state = (...orders: OrderState[]): State => ({
  orders: Object.fromEntries(orders.map((x) => [x.sn, x])), session: 'ok', web: { tokens: [], sessions: [] },
});

const S = state(
  o('P', 'pickup', { titleRu: 'Сковорода', latestStep: { time: NOW, text: 'Ваша посылка прибыла в [kimigo-10001]. Адрес …' } }),
  o('T', 'to_pvz', { titleRu: 'Щётка' }),
  o('N', 'china', { titleRu: 'Coca-Cola' }),
  o('Q', 'pickup', { titleRu: 'Губка' }),
);

test('stage change line', () => {
  const m = renderEvents([{ type: 'stage_changed', sn: 'T', from: 'international', to: 'to_pvz' }], S, 68.12);
  assert.deepEqual(m, { text: '📦 Щётка: Таможня → Везут в ПВЗ', buttons: [] });
});

test('arrived pickup line with kimigo point and a button', () => {
  const m = renderEvents([{ type: 'arrived_pickup', sn: 'P' }], S, 68.12);
  assert.deepEqual(m, { text: '✅ Можно забрать: Сковорода · kimigo-10001', buttons: [{ text: '✓ Забрал: Сковорода', data: 'rcv:P' }] });
});

test('arrived pickup without kimigo in the step says ПВЗ', () => {
  assert.equal(renderEvents([{ type: 'arrived_pickup', sn: 'Q' }], S, null)!.text, '✅ Можно забрать: Губка · ПВЗ');
});

test('new order line with yuan and tenge; tenge omitted without rate', () => {
  assert.equal(renderEvents([{ type: 'new_order', sn: 'N' }], S, 68.12)!.text, '🆕 Coca-Cola · ¥41.13 · ≈ 2 802 ₸');
  assert.equal(renderEvents([{ type: 'new_order', sn: 'N' }], S, null)!.text, '🆕 Coca-Cola · ¥41.13');
});

test('several events → one text, pickup first, buttons for pickups', () => {
  const m = renderEvents(
    [
      { type: 'new_order', sn: 'N' },
      { type: 'stage_changed', sn: 'T', from: 'international', to: 'to_pvz' },
      { type: 'arrived_pickup', sn: 'P' },
    ],
    S,
    null,
  );
  assert.equal(m!.text, '✅ Можно забрать: Сковорода · kimigo-10001\n📦 Щётка: Таможня → Везут в ПВЗ\n🆕 Coca-Cola · ¥41.13');
  assert.deepEqual(m!.buttons, [{ text: '✓ Забрал: Сковорода', data: 'rcv:P' }]);
});

test('pickup reminder lists days waiting, with buttons', () => {
  const s = state(o('P', 'pickup', { titleRu: 'Сковорода', stageSince: '2026-11-12T00:00:00.000Z', latestStep: { time: NOW, text: 'Ваша посылка прибыла в [kimigo-10002].' } }));
  const m = renderEvents([{ type: 'pickup_reminder', sns: ['P'] }], s, null, new Date(NOW));
  assert.equal(m!.text, '⏰ Ждут в ПВЗ:\n• Сковорода · kimigo-10002 · 10 дн');
  assert.deepEqual(m!.buttons, [{ text: '✓ Забрал: Сковорода', data: 'rcv:P' }]);
});

test('baseline summary counts pickup and in-transit', () => {
  const s = state(o('P', 'pickup'), o('A', 'china'), o('B', 'awaiting_shipment'), o('R', 'received'), o('C', 'closed'));
  assert.equal(renderEvents([{ type: 'baseline', count: 5 }], s, null)!.text, 'Начал следить за заказами: 5. Можно забрать: 1. В пути: 2.');
});

test('no events → null; title falls back to original cut to 40', () => {
  assert.equal(renderEvents([], S, null), null);
  const s = state(o('X', 'china'));
  assert.equal(renderEvents([{ type: 'new_order', sn: 'X' }], s, null)!.text, '🆕 Original X long english title that goes · ¥41.13');
});

test('summary: pickup then in transit with forecast', () => {
  const text = renderSummary(S, null, (x) => (x.sn === 'T' ? { minDays: 1, maxDays: 2 } : null), new Date(NOW));
  assert.equal(
    text,
    'Можно забрать (2):\n• Сковорода · kimigo-10001 · 0 дн\n• Губка · ПВЗ · 0 дн\n\nВ пути (2):\n• Щётка — Везут в ПВЗ (≈ 1–2 дн)\n• Coca-Cola — Китай',
  );
  assert.equal(renderSummary(state(o('R', 'received')), null), 'Активных посылок нет.');
});

test('arrived pickup: address and phone line, warning when it arrived at another point', () => {
  const arrived = 'Ваша посылка прибыла в [kimigo-10002]. Адрес: [ул. Абая, 1]. Свяжитесь с [kimigo-10002], телефон: [87000000002]';
  const s = state(
    o('M', 'pickup', {
      titleRu: 'Средство',
      timeline: [
        { time: '2026-11-08T00:00:00.000Z', text: 'Ваша посылка в пути в kimigo-10001.' },
        { time: '2026-11-12T00:00:00.000Z', text: arrived },
      ],
    }),
  );
  assert.equal(
    renderEvents([{ type: 'arrived_pickup', sn: 'M' }], s, null)!.text,
    '✅ Можно забрать: Средство · kimigo-10002\n   ул. Абая, 1 · ☎ 87000000002\n   ⚠️ Везли в kimigo-10001, а приехала в kimigo-10002',
  );
});
