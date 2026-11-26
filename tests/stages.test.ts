import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OrderState, ScrapedOrder, Stage, Step } from '../src/model.js';
import { nextStage, ruleStage, stageRank } from '../src/stages.js';

const order = (o: Partial<ScrapedOrder> = {}): ScrapedOrder => ({
  sn: 'SN1',
  titleOrig: 'Brush',
  thumbUrl: 'https://img/x.jpg',
  qty: 1,
  amountFen: 1000,
  pddStatus: 3,
  statusPrompt: '待收货',
  orderTime: '2026-11-01T00:00:00.000Z',
  shippingTime: '2026-11-02T00:00:00.000Z',
  autoReceiveTime: '2026-12-20T00:00:00.000Z',
  detailUrl: 'https://mobile.yangkeduo.com/order.html?order_sn=SN1',
  ...o,
});
const prev = (stage: Stage, o: Partial<OrderState> = {}): OrderState => ({
  ...order(),
  stage,
  stageSince: '2026-11-10T00:00:00.000Z',
  firstSeenAt: '2026-11-01T00:00:00.000Z',
  ...o,
});
const step = (text: string, code?: string, time = '2026-11-21T10:00:00.000Z'): Step => (code ? { time, text, code } : { time, text });
const NOT_BASELINE = { baseline: false };

test('rule 1: receivedMark wins over IN_CABINET', () => {
  const p = prev('received', { receivedMark: { at: '2026-11-20T00:00:00.000Z', by: 'user', prevStage: 'pickup' } });
  const o = order({ trackCode: 'IN_CABINET', latestStep: step('待取件 | Ваша посылка прибыла в [kimigo-1]', 'IN_CABINET') });
  assert.equal(nextStage(p, o, null, NOT_BASELINE), 'received');
});

test('rule 2: combined status 5 → closed', () => {
  assert.equal(nextStage(prev('china'), order({ pddStatus: 5 }), null, NOT_BASELINE), 'closed');
});

test('rule 3: completed at baseline → received', () => {
  assert.equal(nextStage(undefined, order({ pddStatus: 4, receiveTime: '2026-10-01T00:00:00.000Z' }), null, { baseline: true }), 'received');
});

test('auto-completed pickup stays pickup', () => {
  const o = order({ pddStatus: 4, receiveTime: '2026-12-20T05:00:00.000Z', autoReceiveTime: '2026-12-20T00:00:00.000Z' });
  assert.equal(nextStage(prev('pickup'), o, null, NOT_BASELINE), 'pickup');
});

test('auto-completed pickup without autoReceiveTime uses the previous one', () => {
  const o = order({ pddStatus: 4, receiveTime: '2026-12-20T05:00:00.000Z', autoReceiveTime: undefined });
  assert.equal(nextStage(prev('pickup'), o, null, NOT_BASELINE), 'pickup');
});

test('confirmed early → received', () => {
  const o = order({ pddStatus: 4, receiveTime: '2026-11-25T00:00:00.000Z', autoReceiveTime: '2026-12-20T00:00:00.000Z' });
  assert.equal(nextStage(prev('pickup'), o, null, NOT_BASELINE), 'received');
});

test('completed while not in pickup → closed', () => {
  const o = order({ pddStatus: 4, receiveTime: '2026-11-25T00:00:00.000Z' });
  assert.equal(nextStage(prev('international'), o, null, NOT_BASELINE), 'closed');
});

test('rule 4: not shipped → awaiting_shipment', () => {
  assert.equal(nextStage(undefined, order({ shippingTime: undefined }), null, NOT_BASELINE), 'awaiting_shipment');
});

test('rule 5: 待取件 text or IN_CABINET code → pickup', () => {
  assert.equal(nextStage(prev('to_pvz'), order({ latestStep: step('待取件 | Ваша посылка прибыла') }), null, NOT_BASELINE), 'pickup');
  assert.equal(nextStage(prev('to_pvz'), order({ trackCode: 'IN_CABINET' }), null, NOT_BASELINE), 'pickup');
});

test('rule 6: SEND with kimigo → to_pvz', () => {
  const o = order({ latestStep: step('贝塔集运：Ваша посылка в пути в kimigo-10001', 'SEND') });
  assert.equal(nextStage(prev('international'), o, null, NOT_BASELINE), 'to_pvz');
});

test('rule 7: AI verdict decides other text', () => {
  const o = order({ latestStep: step('运输中 | Ваша посылка отправлена на склад таможенного контроля', 'DEPARTURE') });
  assert.equal(nextStage(prev('warehouse'), o, { stage: 'international', summaryRu: 'x' }, NOT_BASELINE), 'international');
});

test('rule 8: no text, code GOT → china; SIGN → warehouse', () => {
  assert.equal(nextStage(undefined, order({ trackCode: 'GOT' }), null, NOT_BASELINE), 'china');
  assert.equal(nextStage(undefined, order({ trackCode: 'SIGN' }), null, NOT_BASELINE), 'warehouse');
});

test('rule 9: text but no AI → previous stage, else china', () => {
  const o = order({ latestStep: step('непонятный шаг') });
  assert.equal(nextStage(prev('warehouse'), o, null, NOT_BASELINE), 'warehouse');
  assert.equal(nextStage(undefined, o, null, NOT_BASELINE), 'china');
});

test('no regress: AI says china after international → stays international', () => {
  const o = order({ latestStep: step('运输中') });
  assert.equal(nextStage(prev('international'), o, { stage: 'china', summaryRu: 'x' }, NOT_BASELINE), 'international');
});

test('no regress does not apply to received/closed previous stage (unmark)', () => {
  const o = order({ trackCode: 'IN_CABINET' });
  assert.equal(nextStage(prev('received'), o, null, NOT_BASELINE), 'pickup');
});

test('newer timeline step beats an older latestStep', () => {
  const p = prev('to_pvz', { timeline: [step('Ваша посылка прибыла в [kimigo-1]', 'IN_CABINET', '2026-11-22T10:00:00.000Z')] });
  const o = order({ latestStep: step('Ваша посылка в пути в kimigo-1', 'SEND', '2026-11-21T10:00:00.000Z') });
  assert.equal(nextStage(p, o, null, NOT_BASELINE), 'pickup');
});

test('ruleStage returns null when only AI could decide', () => {
  assert.equal(ruleStage(order(), [step('运输中 | 包裹正在运输途中', 'DEPARTURE')]), null);
});

test('stageRank orders the route, closed last', () => {
  assert.ok(stageRank('china') < stageRank('warehouse'));
  assert.ok(stageRank('to_pvz') < stageRank('pickup'));
  assert.ok(stageRank('received') < stageRank('closed'));
});

test('timeline codes: pre-shipment → awaiting_shipment, warehouse and customs codes', () => {
  const at = (code: string): Stage | null => ruleStage(order(), [{ time: '2026-11-03T00:00:00.000Z', text: 'x', code }]);
  for (const c of ['CREATE', 'CONFIRM', 'PRINT', 'PICK', 'CHECK', 'PACKAGE']) assert.equal(at(c), 'awaiting_shipment', c);
  for (const c of ['INBOUND', 'UNPACKING', 'FORWARD_PACK_OUT']) assert.equal(at(c), 'warehouse', c);
  assert.equal(at('CLEARANCE_START'), 'international');
  assert.equal(at('CLEARANCE_FINISH'), 'to_pvz');
  assert.equal(at('DEPARTURE'), null);
});

// ───────────── реальные шаги (state.json сервера, 2026-11-26) ─────────────

const rule = (text: string, code?: string) => ruleStage(order(), [step(text, code)]);

test('Chinese courier delivering to the PDD transit warehouse is not «можно забрать»', () => {
  const t = '待取件 | 您的包裹已送达【拼多多中转仓】，将由中转仓换单发往目的地，如有疑问请联系13300000000，客服电话18500000000。感谢使用圆通速递，期待再次为您服务！';
  assert.equal(rule(t, 'IN_CABINET'), 'warehouse');
  assert.equal(rule('您的包裹已送达【拼多多中转仓】，将由中转仓换单发往目的地', 'SIGN'), 'warehouse');
  assert.equal(rule('已签收 | 包裹已送达集运仓，将自动集包后为您发出，请耐心等待。', 'SIGN'), 'warehouse');
});

test('a Chinese courier still on the way to the consolidator warehouse is not «склад»', () => {
  assert.equal(rule('运输中 | 已离开 四川乐至枢纽中心；发往 四川简阳市公司集运仓中转空港仓分部', 'DEPARTURE'), null);
  assert.equal(rule('派送中 | 四川简阳市公司集运仓中转空港仓分部 派件员 正在为您派件', 'SEND'), null);
});

test('arrival at a Kimigo point is «можно забрать»', () => {
  const t = '待取件 | 贝塔集运：Сәлемдемеңіз [kimigo-10002] жетті | Ваша посылка прибыла в [kimigo-10002]. Если у вас есть вопросы, пожалуйста, свяжитесь с [kimigo], телефон: [+7 700 000 00 00]';
  assert.equal(rule(t, 'IN_CABINET'), 'pickup');
});

test('consolidator steps before Kazakh customs release → warehouse / international', () => {
  assert.equal(rule('运输中 | Ваша посылка прибыла на транзитный склад. После объединения она будет отправлена вам. Пожалуйста, подождите', 'SIGN'), 'warehouse');
  assert.equal(rule('运输中 | Ваша посылка прибыла на транзитный склад. После объединения она будет отправлена вам.', 'PART_SIGN'), 'warehouse');
  for (const [t, code] of [
    ['已揽件 | Сәлемдемеңіз қабылданды | Ваша посылка принята', 'GOT'],
    ['运输中 | Ваша посылка отправлена на склад таможенного контроля', 'DEPARTURE'],
    ['运输中 | Ваша посылка загружена в транспортное средство на складе таможенного контроля, в ближайшее время начнётся таможенное оформление', 'ARRIVAL'],
    ['清关中 | Посылка успешно прошла таможенное оформление в Китае', 'CLEARANCE_START'],
    ['运输中 | Посылка отправлена, направление: Алматы', 'DEPARTURE'],
    ['运输中 | Посылка отправлена, направление: Нур-Жолы', 'DEPARTURE'],
    ['运输中 | Посылка прибыла на Нур-Жолы', 'ARRIVAL'],
    ['运输中 | Посылка прибыла на Алматы жер жүк терминалы', 'ARRIVAL'],
    ['运输中 | Посылка прибыла на 阿拉木图', 'ARRIVAL'],
    ['问题件 | Ваша посылка проходит таможенную проверку, пожалуйста, подождите.', 'FAIL'],
    ['清关中 | Посылка проходит таможенное оформление в Казахстане', 'CLEARANCE_START'],
  ] as const) assert.equal(rule(t, code), 'international', t);
});

test('released by Kazakh customs and everything after it → «везут в ПВЗ»', () => {
  for (const [t, code] of [
    ['已清关 | Посылка успешно прошла таможенное оформление в Казахстане', 'CLEARANCE_FINISH'],
    ['运输中 | Посылка отправлена с таможни, следует в следующий сортировочный центр', 'DEPARTURE'],
    ['运输中 | Посылка отправлена из  [分拨中心]', 'DEPARTURE'],
    ['运输中 | Посылка прибыла на склад, скоро местная компания осуществит доставку по Казахстану', 'ARRIVAL'],
    ['运输中 | Посылка принята курьерской службой [kimigo]', 'ARRIVAL'],
    ['派送中 | Ваша посылка в пути в kimigo-10001. Курьер: [kimigowarhouse], телефон: [+7 700 000 00 00]', 'SEND'],
  ] as const) assert.equal(rule(t, code), 'to_pvz', t);
});

test('a stage set by a wrong rule is corrected: rules may move back, AI may not', () => {
  // щупы: ложный «pickup» от китайского 待取件, дальше консолидатор принял посылку
  const o = order({ latestStep: step('已揽件 | Сәлемдемеңіз қабылданды | Ваша посылка принята', 'GOT', '2026-11-26T11:42:00.000Z') });
  assert.equal(nextStage(prev('pickup'), o, null, NOT_BASELINE), 'international');
  const vague = order({ latestStep: step('运输中 | 包裹正在运输途中', 'DEPARTURE') });
  assert.equal(nextStage(prev('pickup'), vague, { stage: 'china', summaryRu: 'x' }, NOT_BASELINE), 'pickup');
});
