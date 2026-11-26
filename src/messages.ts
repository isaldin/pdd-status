/** Тексты Telegram-сообщений. Чистые функции: события и состояние → текст и кнопки. */
import { STAGE_ORDER, STAGE_RU, type CheckEvent, type OrderState, type State } from './model.js';
import { pvzInfo } from './pvz.js';
import { formatKzt } from './rates.js';

const DAY_MS = 86_400_000;
export type Button = { text: string; data: string };

export const title = (o: OrderState): string => o.titleRu ?? o.titleOrig.slice(0, 40).trimEnd();

/** Пункт выдачи: из шага «прибыла», иначе куда везут, иначе «ПВЗ». */
export const pvzName = (o: OrderState): string => {
  const p = pvzInfo(o);
  return p?.code ?? p?.plannedCode ?? 'ПВЗ';
};

/** Строки под «Можно забрать»: адрес и телефон пункта, предупреждение о смене пункта по дороге. */
export function pvzDetails(o: OrderState): string[] {
  const p = pvzInfo(o);
  if (!p?.code) return [];
  const lines: string[] = [];
  const contact = [p.address, p.phone && `☎ ${p.phone}`].filter(Boolean).join(' · ');
  if (contact) lines.push(contact);
  if (p.plannedCode) lines.push(`⚠️ Везли в ${p.plannedCode}, а приехала в ${p.code}`);
  return lines;
}

export const priceText = (fen: number, rate: number | null): string =>
  `¥${(fen / 100).toFixed(2)}${rate ? ` · ≈ ${formatKzt(fen, rate)} ₸` : ''}`;

const daysWaiting = (o: OrderState, now: Date) => Math.floor((now.getTime() - Date.parse(o.stageSince)) / DAY_MS);
const receivedButton = (o: OrderState): Button => ({ text: `✓ Забрал: ${title(o).slice(0, 20).trimEnd()}`, data: `rcv:${o.sn}` });

const IN_TRANSIT = STAGE_ORDER.slice(0, STAGE_ORDER.indexOf('pickup'));
const isInTransit = (o: OrderState) => IN_TRANSIT.includes(o.stage);

/** Все события одной проверки → одно сообщение. null — сообщать нечего. */
export function renderEvents(events: CheckEvent[], s: State, rate: number | null, now = new Date()): { text: string; buttons: Button[] } | null {
  const get = (sn: string) => s.orders[sn];
  const lines: string[] = [];
  const buttons: Button[] = [];
  const addButton = (o: OrderState) => {
    if (!buttons.some((b) => b.data === `rcv:${o.sn}`)) buttons.push(receivedButton(o));
  };
  const of = <T extends CheckEvent['type']>(type: T) => events.filter((e): e is Extract<CheckEvent, { type: T }> => e.type === type);

  for (const e of of('baseline')) {
    const all = Object.values(s.orders);
    lines.push(`Начал следить за заказами: ${e.count}. Можно забрать: ${all.filter((o) => o.stage === 'pickup').length}. В пути: ${all.filter(isInTransit).length}.`);
  }
  for (const e of of('arrived_pickup')) {
    const o = get(e.sn);
    if (!o) continue;
    lines.push([`✅ Можно забрать: ${title(o)} · ${pvzName(o)}`, ...pvzDetails(o).map((l) => `   ${l}`)].join('\n'));
    addButton(o);
  }
  for (const e of of('stage_changed')) {
    const o = get(e.sn);
    if (o) lines.push(`📦 ${title(o)}: ${STAGE_RU[e.from]} → ${STAGE_RU[e.to]}`);
  }
  for (const e of of('new_order')) {
    const o = get(e.sn);
    if (o) lines.push(`🆕 ${title(o)} · ${priceText(o.amountFen, rate)}`);
  }
  for (const e of of('pickup_reminder')) {
    const waiting = e.sns.map(get).filter((o): o is OrderState => !!o);
    if (!waiting.length) continue;
    lines.push(['⏰ Ждут в ПВЗ:', ...waiting.map((o) => `• ${title(o)} · ${pvzName(o)} · ${daysWaiting(o, now)} дн`)].join('\n'));
    waiting.forEach(addButton);
  }
  return lines.length ? { text: lines.join('\n'), buttons } : null;
}

/** Сводка для /status и /orders: что можно забрать, потом что в пути. */
export function renderSummary(
  s: State,
  rate: number | null,
  forecastOf?: (o: OrderState) => { minDays: number; maxDays: number } | null,
  now = new Date(),
): string {
  void rate;
  const all = Object.values(s.orders);
  const pickup = all.filter((o) => o.stage === 'pickup');
  const transit = all.filter(isInTransit).sort((a, b) => STAGE_ORDER.indexOf(b.stage) - STAGE_ORDER.indexOf(a.stage));
  if (!pickup.length && !transit.length) return 'Активных посылок нет.';
  const parts: string[] = [];
  if (pickup.length) {
    parts.push([`Можно забрать (${pickup.length}):`, ...pickup.map((o) => `• ${title(o)} · ${pvzName(o)} · ${daysWaiting(o, now)} дн`)].join('\n'));
  }
  if (transit.length) {
    parts.push(
      [
        `В пути (${transit.length}):`,
        ...transit.map((o) => {
          const f = forecastOf?.(o);
          return `• ${title(o)} — ${STAGE_RU[o.stage]}${f ? ` (≈ ${f.minDays}–${f.maxDays} дн)` : ''}`;
        }),
      ].join('\n'),
    );
  }
  return parts.join('\n\n');
}
