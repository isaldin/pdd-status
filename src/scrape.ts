/**
 * Один проход по PDD в уже открытой вкладке: список заказов (rawData + XHR при скролле), коды и последние шаги
 * логистики, затем до maxDetailPages страниц полной ленты (goods_express.html) и возврат на список.
 * Никаких своих запросов к /proxy/api: только читаем ответы, которые делает сама страница.
 */
import type { Page, Response } from 'playwright';
import { humanPause } from './browser.js';
import { config } from './config.js';
import type { ScrapedOrder, ScrapeResult, State, Step } from './model.js';
import {
  parseOrderList,
  parseRawDataOrders,
  parseShipping,
  parseShippingNumber,
  parseShippingSn,
  parseTrackLatest,
  parseTrackStatus,
  traceDataOf,
} from './parse.js';
import { isLoggedIn } from './session.js';
import { timelineKey } from './state.js';

const TIMELINE_TIMEOUT_MS = 15_000;
/** Сколько ждать ответа списка после скролла. */
const LIST_WAIT_MS = 6_000;
const DONE: string[] = ['received', 'closed'];
const PAST_WAREHOUSE: string[] = ['international', 'to_pvz', 'pickup'];

/** Добавить к заказам коды (track/status), последние шаги (track/latest) и номера консолидатора (со страниц лент). */
export function mergeTracking(
  orders: ScrapedOrder[],
  codes: Record<string, string>,
  latest: Record<string, Step>,
  numbers: Record<string, string>,
): ScrapedOrder[] {
  return orders.map((o) => {
    const out = { ...o };
    const code = codes[o.sn];
    const step = latest[o.sn];
    const number = numbers[o.sn];
    if (code) out.trackCode = code;
    if (step) out.latestStep = step;
    if (number && number !== o.tracking) out.kzTrack = number; // до склада консолидатора там китайский номер
    return out;
  });
}

/**
 * Чьи ленты снимать в этой проверке: 1) активные, у которых изменился последний шаг или код
 * (или посылка уже за складом консолидатора, а его номера JY… у нас нет); 2) активные без ленты;
 * 3) остальные активные, давно не перечитанные первыми: track/latest страница запрашивает лишь
 *    для нескольких заказов, поэтому ленты всех активных перечитываются в каждой проверке;
 * 4) завершённые без ленты, новые первыми. Не больше max.
 */
export function pickTimelines(orders: ScrapedOrder[], known: State, max: number): ScrapedOrder[] {
  const changed: ScrapedOrder[] = [];
  const missing: ScrapedOrder[] = [];
  const stale: { o: ScrapedOrder; at: string }[] = [];
  const history: ScrapedOrder[] = [];
  for (const o of orders) {
    if (!o.expressUrl || !o.shippingTime) continue;
    const k = known.orders[o.sn];
    const active = o.pddStatus === 3 && !(k && DONE.includes(k.stage));
    if (active) {
      if (!k?.timeline) missing.push(o);
      else if (o.latestStep && k.timelineKey !== timelineKey(o)) changed.push(o);
      else if (!k.kzTrack && PAST_WAREHOUSE.includes(k.stage)) changed.push(o); // номер JY… появился после снятия ленты
      else stale.push({ o, at: k.timelineAt ?? '' });
    } else if (o.pddStatus === 4 && !k?.timeline) {
      history.push(o);
    }
  }
  history.sort((a, b) => b.orderTime.localeCompare(a.orderTime));
  stale.sort((a, b) => a.at.localeCompare(b.at));
  return [...changed, ...missing, ...stale.map((x) => x.o), ...history].slice(0, max);
}

/**
 * Можно ли перестать листать список: последняя порция целиком из завершённых, и все незавершённые заказы
 * из state.json уже встретились. Старый активный заказ бывает ниже страницы завершённых.
 */
export function listComplete(lastPage: ScrapedOrder[], listed: ScrapedOrder[], known: State): boolean {
  if (!lastPage.every((o) => DONE.includes(known.orders[o.sn]?.stage ?? ''))) return false;
  const seen = new Set(listed.map((o) => o.sn));
  return Object.values(known.orders).every((k) => DONE.includes(k.stage) || seen.has(k.sn));
}

/** Признак проверки безопасности вместо страницы. Уточнить, когда встретится живьём. */
async function looksLikeCaptcha(page: Page): Promise<boolean> {
  if (/verify|captcha/i.test(new URL(page.url()).pathname)) return true;
  const text = await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '');
  return text.includes('安全验证') || text.includes('滑动验证');
}

export async function scrape(page: Page, known: State, opts: { maxScrolls: number; maxDetailPages: number }): Promise<ScrapeResult> {
  const listed: ScrapedOrder[] = [];
  const codes: Record<string, string> = {};
  const latest: Record<string, Step> = {};
  const timelines: Record<string, Step[]> = {};
  const numbers: Record<string, string> = {};
  let listResponses = 0;
  let lastPage: ScrapedOrder[] = [];
  const pending: Promise<void>[] = [];

  const onResponse = (res: Response) => {
    const url = res.url();
    const read = async () => {
      if (url.includes('/aristotle/order_list_v4')) {
        lastPage = parseOrderList(await res.json());
        listed.push(...lastPage);
        listResponses++;
      } else if (url.includes('/express/track/status')) {
        Object.assign(codes, parseTrackStatus(await res.json()));
      } else if (url.includes('/express/track/latest')) {
        const r = parseTrackLatest(res.request().postData() ?? '', await res.json());
        if (r) latest[r.sn] = r.step;
      } else {
        const sn = parseShippingSn(url);
        if (sn) {
          const body: unknown = await res.json();
          const steps = parseShipping(body);
          if (steps.length) timelines[sn] = steps;
          const number = parseShippingNumber(body);
          if (number) numbers[sn] = number;
        }
      }
    };
    pending.push(read().catch((e) => console.warn(`Не разобрал ответ ${new URL(url).pathname}:`, (e as Error).message)));
  };

  page.on('response', onResponse);
  try {
    await page.goto(config.ordersUrl, { waitUntil: 'domcontentloaded' });
    await humanPause();
    if (!(await isLoggedIn(page))) return { kind: 'needs_login' };

    const rawData = await page.evaluate(() => (window as unknown as { rawData?: unknown }).rawData);
    if (rawData === null) return { kind: 'blocked', reason: 'rawdata_null', screenshot: await page.screenshot() };
    if (await looksLikeCaptcha(page)) return { kind: 'blocked', reason: 'captcha', screenshot: await page.screenshot() };
    listed.push(...parseRawDataOrders(rawData));

    let misses = 0;
    for (let i = 0; i < opts.maxScrolls; i++) {
      const before = listResponses;
      // Следующую порцию PDD грузит только у низа списка, а он растёт с каждой порцией: крутим до конца.
      const toBottom = await page.evaluate(() => document.documentElement.scrollHeight - window.scrollY - window.innerHeight);
      await page.mouse.wheel(0, Math.max(0, toBottom) + 500 + Math.random() * 1_000);
      await page.waitForResponse((r) => r.url().includes('/aristotle/order_list_v4'), { timeout: LIST_WAIT_MS }).catch(() => null);
      await humanPause();
      await Promise.allSettled(pending);
      if (listResponses === before) {
        if (++misses >= 2) break; // дважды докрутили до низа, а новой порции нет — список кончился
        continue;
      }
      misses = 0;
      if (lastPage.length === 0) break; // список кончился
      if (listComplete(lastPage, listed, known)) break; // дальше только старые завершённые
    }
    await Promise.allSettled(pending);

    const bySn = new Map<string, ScrapedOrder>();
    for (const o of listed) if (!bySn.has(o.sn)) bySn.set(o.sn, o);
    const merged = mergeTracking([...bySn.values()], codes, latest, {});

    const picked = pickTimelines(merged, known, opts.maxDetailPages);
    for (const o of picked) {
      // Ленту страница то вшивает в rawData, то догружает запросом /shipping (его ловит onResponse).
      const got = page.waitForResponse((r) => parseShippingSn(r.url()) === o.sn, { timeout: TIMELINE_TIMEOUT_MS }).catch(() => null);
      await page.goto(o.expressUrl!, { waitUntil: 'domcontentloaded' });
      await humanPause();
      const trace = traceDataOf(await page.evaluate(() => (window as unknown as { rawData?: unknown }).rawData));
      const embedded = parseShipping(trace);
      if (embedded.length) timelines[o.sn] = embedded;
      const number = parseShippingNumber(trace);
      if (number) numbers[o.sn] = number;
      else if (!(await got)) console.warn(`Лента ${o.sn} не пришла за ${TIMELINE_TIMEOUT_MS / 1000} с`);
    }
    if (picked.length) {
      await page.goto(config.ordersUrl, { waitUntil: 'domcontentloaded' });
      await humanPause();
    }
    await Promise.allSettled(pending);

    return { kind: 'ok', orders: mergeTracking(merged, {}, {}, numbers), timelines };
  } finally {
    page.off('response', onResponse);
  }
}
