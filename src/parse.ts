/**
 * Сырые ответы PDD → наша модель. Поля взяты из дампов (см. CLAUDE.md, «Результаты discovery»).
 * window.rawData отдаёт заказы в camelCase, API order_list_v4 — те же поля в snake_case.
 */
import type { ScrapedOrder, Step } from './model.js';

const PDD_ORIGIN = 'https://mobile.yangkeduo.com';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Значение поля по snake_case-имени или его camelCase-варианту. */
function field(o: Obj, snake: string): unknown {
  if (snake in o) return o[snake];
  return o[snake.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase())];
}
const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const unixToIso = (v: unknown) => {
  const n = num(v);
  return n && n > 0 ? new Date(n * 1000).toISOString() : undefined;
};

/** «2026-11-21 18:15:48» — время Китая (UTC+8). */
function chinaTimeToIso(s: string): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(s.trim());
  if (!m) return undefined;
  return new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+08:00`).toISOString();
}

function toScraped(o: Obj): ScrapedOrder | null {
  const sn = str(field(o, 'order_sn'));
  const goods = field(o, 'order_goods');
  const g = Array.isArray(goods) && isObj(goods[0]) ? goods[0] : {};
  const link = str(field(o, 'order_link_url'));
  const orderTime = unixToIso(field(o, 'order_time'));
  if (!sn || !orderTime) return null;
  return {
    sn,
    titleOrig: str(field(g, 'goods_name')) ?? '',
    thumbUrl: str(field(g, 'thumb_url')) ?? '',
    qty: num(field(g, 'goods_number')) ?? 1,
    spec: str(field(g, 'spec')),
    amountFen: num(field(o, 'display_amount')) ?? 0,
    pddStatus: num(field(o, 'combined_order_status')) ?? 0,
    statusPrompt: str(field(o, 'order_status_prompt')) ?? '',
    orderTime,
    shippingTime: unixToIso(field(o, 'shipping_time')),
    receiveTime: unixToIso(field(o, 'receive_time')),
    autoReceiveTime: unixToIso(field(o, 'expect_auto_receive_time')),
    tracking: str(field(o, 'tracking_number')),
    detailUrl: link ? new URL(link, `${PDD_ORIGIN}/`).toString() : `${PDD_ORIGIN}/order.html?order_sn=${sn}`,
    expressUrl: expressUrl(field(o, 'order_buttons')),
  };
}

/** Ссылка кнопки «查看物流» (goods_express.html): страница полной ленты логистики. */
function expressUrl(buttons: unknown): string | undefined {
  if (!Array.isArray(buttons)) return undefined;
  for (const b of buttons) {
    const tv = isObj(b) ? field(b, 'type_value') : undefined;
    const url = isObj(tv) ? str(tv.url) : undefined;
    if (url?.startsWith('goods_express.html')) return new URL(url, `${PDD_ORIGIN}/`).toString();
  }
  return undefined;
}

function toScrapedList(list: unknown): ScrapedOrder[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((o) => {
    const s = isObj(o) ? toScraped(o) : null;
    return s ? [s] : [];
  });
}

/** window.rawData со страницы orders.html. */
export function parseRawDataOrders(rawData: unknown): ScrapedOrder[] {
  const store = isObj(rawData) ? rawData.ordersStore : undefined;
  return toScrapedList(isObj(store) ? store.orders : undefined);
}

/** Тело ответа /proxy/api/api/aristotle/order_list_v4. */
export function parseOrderList(body: unknown): ScrapedOrder[] {
  return toScrapedList(isObj(body) ? body.orders : undefined);
}

/** Тело ответа express/track_status: order_sn → код (GOT, DEPARTURE, IN_CABINET, …). */
export function parseTrackStatus(body: unknown): Record<string, string> {
  const list = isObj(body) ? body.result_list : undefined;
  const out: Record<string, string> = {};
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    if (!isObj(item)) continue;
    const sn = str(item.order_sn);
    const status = str(item.status);
    if (sn && status) out[sn] = status;
  }
  return out;
}

/** express/track/latest: номер заказа есть только в теле запроса. */
export function parseTrackLatest(postData: string, body: unknown): { sn: string; step: Step } | null {
  let sn: string | undefined;
  try {
    const req: unknown = JSON.parse(postData);
    sn = isObj(req) ? str(req.orderSn) : undefined;
  } catch {
    return null;
  }
  const result = isObj(body) ? body.result : undefined;
  if (!sn || !isObj(result)) return null;
  const text = str(result.info);
  const time = typeof result.time === 'string' ? chinaTimeToIso(result.time) : undefined;
  if (!text || !time) return null;
  const step: Step = { time, text };
  const code = str(result.status);
  if (code) step.code = code;
  return { sn, step };
}

/** Номер заказа из URL ответа /proxy/api/order/<sn>/shipping, иначе null. */
export function parseShippingSn(url: string): string | null {
  return /\/proxy\/api\/order\/([^/?]+)\/shipping(?:[?#]|$)/.exec(url)?.[1] ?? null;
}

/** Полная лента со страницы goods_express.html. PDD отдаёт её от новых шагов к старым, мы — от старых. */
export function parseShipping(body: unknown): Step[] {
  const shipping = isObj(body) ? body.shipping : undefined;
  const traces = isObj(shipping) ? shipping.traces : undefined;
  if (!Array.isArray(traces)) return [];
  const steps: Step[] = [];
  for (const t of traces) {
    if (!isObj(t)) continue;
    const info = str(t.info);
    const time = unixToIso(t.timeStamp);
    if (!info || !time) continue;
    const tag = str(t.statusTag);
    const step: Step = { time, text: tag ? `${tag} | ${info}` : info };
    const code = str(t.status);
    if (code) step.code = code;
    steps.push(step);
  }
  return steps.reverse();
}

/** Лента, вшитая сервером в window.rawData страницы goods_express.html: та же форма, что у ответа /shipping. */
export function traceDataOf(rawData: unknown): unknown {
  const store = isObj(rawData) ? rawData.store : undefined;
  return isObj(store) ? store.traceData : undefined;
}

export function parseExpressRawData(rawData: unknown): Step[] {
  return parseShipping(traceDataOf(rawData));
}

/** Номер, под которым PDD показывает ленту: у посылок после склада консолидатора это его номер (JY…). */
export function parseShippingNumber(body: unknown): string | undefined {
  const shipping = isObj(body) ? body.shipping : undefined;
  return isObj(shipping) ? str(field(shipping, 'tracking_number')) : undefined;
}

/** Русская часть шага логистики: последний сегмент через «|», в котором есть кириллица. */
export function ruPart(text: string): string {
  const segments = text.split('|').map((s) => s.trim());
  for (let i = segments.length - 1; i >= 0; i--) {
    if (/[А-Яа-яЁё]/.test(segments[i]!)) return segments[i]!;
  }
  return text.trim();
}
