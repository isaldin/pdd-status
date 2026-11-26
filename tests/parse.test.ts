import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseOrderList, parseRawDataOrders, parseExpressRawData, parseShipping, parseShippingNumber, parseShippingSn, traceDataOf, parseTrackLatest, parseTrackStatus, ruPart } from '../src/parse.js';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

test('rawData camelCase and API snake_case give equal ScrapedOrder', () => {
  const fromApi = parseOrderList(fixture('order-list-v4.json'));
  const fromRaw = parseRawDataOrders(fixture('rawdata-orders.json'));
  assert.equal(fromApi.length, 2);
  assert.deepEqual(fromRaw, fromApi);
});

test('order fields: amount, times, goods', () => {
  const [o, cancelled] = parseOrderList(fixture('order-list-v4.json'));
  assert.equal(o!.sn, '260101-111111111110001');
  assert.equal(o!.amountFen, 3177);
  assert.equal(o!.pddStatus, 3);
  assert.equal(o!.statusPrompt, '待收货');
  assert.equal(o!.orderTime, '2026-01-01T00:00:00.000Z');
  assert.equal(o!.shippingTime, '2026-01-02T00:00:00.000Z');
  assert.equal(o!.receiveTime, undefined);
  assert.equal(o!.autoReceiveTime, '2026-02-02T02:40:00.000Z');
  assert.equal(o!.tracking, 'YT0000000000001');
  assert.equal(o!.titleOrig, 'Electric Cleaning Brush, Multifunctional Mini Handheld');
  assert.equal(o!.thumbUrl, 'https://img.pddpic.com/fake/brush.jpeg');
  assert.equal(o!.qty, 1);
  assert.equal(o!.spec, '[Two-speed]');
  assert.equal(cancelled!.shippingTime, undefined);
  assert.equal(cancelled!.tracking, undefined);
  assert.equal(cancelled!.qty, 2);
  assert.equal(cancelled!.spec, undefined);
});

test('detailUrl is absolute', () => {
  const [o] = parseOrderList(fixture('order-list-v4.json'));
  assert.equal(o!.detailUrl, 'https://mobile.yangkeduo.com/order.html?order_sn=260101-111111111110001&page_from=1&main_orders=1');
});

test('track status map', () => {
  assert.deepEqual(parseTrackStatus(fixture('track-status.json')), { SN1: 'IN_CABINET', SN2: 'GOT' });
});

test('track latest: sn from postData, China time to ISO, code', () => {
  const { postData, body } = fixture('track-latest.json');
  const r = parseTrackLatest(postData, body);
  assert.deepEqual(r, {
    sn: '260101-111111111110001',
    step: {
      time: '2026-11-21T10:15:48.000Z',
      code: 'DEPARTURE',
      text: '运输中 | 阿尔法集运：Сәлемдемеңіз кедендік бақылаудағы қоймаға жөнелтілді | Ваша посылка отправлена на склад таможенного контроля',
    },
  });
});

test('ruPart takes the last Cyrillic segment', () => {
  assert.equal(
    ruPart('运输中 | 阿尔法集运：Сәлемдемеңіз жөнелтілді | Ваша посылка отправлена'),
    'Ваша посылка отправлена',
  );
  assert.equal(ruPart('  已签收  '), '已签收');
  assert.equal(ruPart('A | B'), 'A | B');
});

test('garbage input gives empty results', () => {
  assert.deepEqual(parseOrderList({}), []);
  assert.deepEqual(parseOrderList(null), []);
  assert.deepEqual(parseRawDataOrders({ ordersStore: {} }), []);
  assert.deepEqual(parseTrackStatus({ result_list: 'x' }), {});
  assert.equal(parseTrackLatest('x', null), null);
  assert.equal(parseTrackLatest('{"orderSn":"A"}', { success: false, result: null }), null);
});

test('expressUrl comes from the 查看物流 button, absolute; missing without the button', () => {
  const [o, cancelled] = parseOrderList(fixture('order-list-v4.json'));
  assert.equal(
    o!.expressUrl,
    'https://mobile.yangkeduo.com/goods_express.html?tracking_number=YT0000000000001&shipping_id=85&hide_address=1&order_sn=260101-111111111110001&goods_id=100000000001',
  );
  assert.equal(cancelled!.expressUrl, undefined);
  assert.equal(parseRawDataOrders(fixture('rawdata-orders.json'))[0]!.expressUrl, o!.expressUrl);
});

test('shipping traces → steps oldest first, tag prefixed, code kept, time from timeStamp', () => {
  const steps = parseShipping(fixture('shipping.json'));
  assert.equal(steps.length, 6);
  assert.deepEqual(steps[0], { time: '2026-10-29T11:56:44.000Z', text: '您已提交订单，请等待系统确认', code: 'CREATE' });
  assert.deepEqual(steps[1], { time: '2026-10-30T01:50:56.000Z', text: '已发货 | 商家已发货，正在通知邮政快递包裹取件' });
  assert.deepEqual(steps.at(-1), {
    time: '2026-11-20T15:21:19.000Z',
    text: '待取件 | Сіздің сәлемдемеңіз[kimigo-1] жетті. | Ваша посылка прибыла в [kimigo-1].',
    code: 'IN_CABINET',
  });
  assert.deepEqual(parseShipping({ nope: 1 }), []);
});

test('shipping order sn from the response URL', () => {
  assert.equal(parseShippingSn('https://mobile.yangkeduo.com/proxy/api/order/261029-000000000000003/shipping?pdduid=1'), '261029-000000000000003');
  assert.equal(parseShippingSn('https://mobile.yangkeduo.com/proxy/api/api/express/track/latest'), null);
});

test('express page rawData carries the same timeline as the shipping API', () => {
  const body = fixture('shipping.json');
  assert.deepEqual(parseExpressRawData({ store: { traceData: body } }), parseShipping(body));
  assert.deepEqual(parseExpressRawData(null), []);
  assert.deepEqual(parseExpressRawData({ store: {} }), []);
});

test('consolidator tracking number from the shipping API and from express page rawData', () => {
  assert.equal(parseShippingNumber(fixture('shipping.json')), 'JY00000000S000001');
  assert.equal(parseShippingNumber(traceDataOf({ store: { traceData: { shipping: { trackingNumber: 'JY1' } } } })), 'JY1');
  assert.equal(parseShippingNumber({}), undefined);
});
