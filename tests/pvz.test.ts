import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Step } from '../src/model.js';
import { pvzInfo } from '../src/pvz.js';

const sent = (pvz: string): Step => ({
  time: '2026-11-16T10:00:00.000Z',
  code: 'SEND',
  text: `派送中 | Сәлемдемеңіз [${pvz}] бағытында жеткізілуде. Курьер: [kimigowarhouse], телефон: [+7 (700) 000-00-00] | Ваша посылка в пути в ${pvz}. Курьер: [kimigowarhouse], телефон: [+7 (700) 000-00-00]`,
});
const arrivedWithAddress: Step = {
  time: '2026-11-20T15:21:19.000Z',
  code: 'IN_CABINET',
  text: '待取件 | Сіздің сәлемдемеңіз[kimigo-10001] жетті. Мекенжайы: [Примерск, ​улица Абая, 1 (Wildberries)], телефон: [87000000001] | Ваша посылка прибыла в [kimigo-10001]. Адрес: [Примерная область, город Примерск, ​улица Абая, 1 (Wildberries)]. Если у вас есть вопросы, пожалуйста, свяжитесь с [kimigo-10001], телефон: [87000000001]',
};
const arrivedOther: Step = {
  time: '2026-11-12T14:55:18.000Z',
  code: 'IN_CABINET',
  text: '待取件 | Сіздің сәлемдемеңіз[kimigo-10002] жетті. | Ваша посылка прибыла в [kimigo-10002]. Если у вас есть вопросы, пожалуйста, свяжитесь с [kimigo-10002], телефон: [87000000002]',
};

test('arrival step gives the point, address without zero-width spaces, phone; same planned point → no plannedCode', () => {
  assert.deepEqual(pvzInfo({ timeline: [sent('kimigo-10001'), arrivedWithAddress] }), {
    code: 'kimigo-10001',
    address: 'улица Абая, 1 (Wildberries)',
    phone: '87000000001',
  });
});

test('arrived at a different point than it was sent to → plannedCode', () => {
  assert.deepEqual(pvzInfo({ timeline: [sent('kimigo-10001'), arrivedOther] }), {
    code: 'kimigo-10002',
    phone: '87000000002',
    plannedCode: 'kimigo-10001',
  });
});

test('only on the way: planned point, no arrival', () => {
  assert.deepEqual(pvzInfo({ latestStep: sent('kimigo-10001') }), { plannedCode: 'kimigo-10001' });
});

test('latestStep newer than the timeline is used; nothing about kimigo → null', () => {
  assert.deepEqual(pvzInfo({ timeline: [sent('kimigo-10001')], latestStep: arrivedOther })?.code, 'kimigo-10002');
  assert.equal(pvzInfo({ latestStep: { time: '2026-11-01T00:00:00.000Z', text: '运输中 | Посылка в пути' } }), null);
  assert.equal(pvzInfo({}), null);
});

test('address drops region, city and district, keeps the micro-district', () => {
  const step: Step = { time: '2026-11-20T00:00:00.000Z', text: 'Ваша посылка прибыла в [kimigo-1]. Адрес: [Примерная область, город Примерск, Центральный район, Новый м-н, улица Абая, 1]. телефон: [1]' };
  assert.equal(pvzInfo({ latestStep: step })?.address, 'Новый м-н, улица Абая, 1');
});
