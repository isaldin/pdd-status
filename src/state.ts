/** state.json: чтение и атомарная запись, применение результатов проверки и поиск изменений. */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { StepVerdict } from './ai.js';
import { config } from './config.js';
import { isUnpaid, type CheckEvent, type OrderState, type ScrapedOrder, type Stage, type State, type Step } from './model.js';
import { nextStage } from './stages.js';

const DAY_MS = 86_400_000;

export function emptyState(): State {
  return { orders: {}, session: 'ok', web: { tokens: [], sessions: [] } };
}

export async function loadState(file = config.stateFile): Promise<State> {
  try {
    return { ...emptyState(), ...(JSON.parse(await readFile(file, 'utf8')) as State) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
    throw e;
  }
}

export async function saveState(s: State, file = config.stateFile): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`; // свой файл на каждую запись: параллельные не перетирают друг друга
  await writeFile(tmp, JSON.stringify(s, null, 2));
  await rename(tmp, file);
}

let writes: Promise<unknown> = Promise.resolve();
/**
 * Единственный способ менять state.json в работающем сервисе: прочитать, изменить, записать — строго
 * по очереди (бот, страница, проверка). Иначе запись одного затирает изменения другого.
 */
export function updateState(fn: (s: State) => void, file = config.stateFile): Promise<void> {
  const p = writes.then(async () => {
    const s = await loadState(file);
    fn(s);
    await saveState(s, file);
  });
  writes = p.catch(() => {});
  return p;
}

/** Ключ снятой ленты: последний код и время шага из списка. Изменился — ленту пора снять заново. */
export const timelineKey = (o: ScrapedOrder): string => `${o.trackCode ?? ''}|${o.latestStep?.time ?? ''}`;

const newest = (...steps: (Step | undefined)[]): Step | undefined =>
  steps.reduce<Step | undefined>((a, b) => (!b ? a : !a || b.time > a.time ? b : a), undefined);

/** Когда посылка вошла в новый этап: дата получения в PDD, время текущего шага (если не в будущем и не раньше прошлого этапа) или момент проверки. */
function enteredAt(stage: Stage, o: ScrapedOrder, step: Step | undefined, prevSince: string | undefined, nowIso: string): string {
  if (stage === 'received' && o.receiveTime) return o.receiveTime;
  if (step && step.time <= nowIso && (!prevSince || step.time >= prevSince)) return step.time;
  return nowIso;
}

/**
 * Применить результат проверки. Заказы, которых нет в выдаче, остаются как были (список частичный).
 * verdicts — ответ AI для текущего шага заказа, titles — русские названия, timelines — ленты, снятые в этой проверке.
 */
export function applyCheck(
  prev: State,
  scraped: ScrapedOrder[],
  verdicts: Record<string, StepVerdict | null>,
  titles: Record<string, string | null>,
  timelines: Record<string, Step[]>,
  now: Date,
): { next: State; events: CheckEvent[] } {
  const nowIso = now.toISOString();
  const baseline = Object.keys(prev.orders).length === 0;
  const orders: Record<string, OrderState> = { ...prev.orders };
  const events: CheckEvent[] = [];

  const tracked = scraped.filter((o) => !isUnpaid(o));
  for (const o of scraped) if (isUnpaid(o)) delete orders[o.sn]; // не куплено — не отслеживаем; оплатят — придёт как новый

  for (const o of tracked) {
    const p = prev.orders[o.sn];
    const timeline = timelines[o.sn] ?? p?.timeline;
    const merged: ScrapedOrder = {
      ...o,
      latestStep: newest(o.latestStep, p?.latestStep, timeline?.at(-1)),
      trackCode: o.trackCode ?? p?.trackCode,
      autoReceiveTime: o.autoReceiveTime ?? p?.autoReceiveTime,
      pddEta: o.pddEta ?? p?.pddEta,
      kzTrack: o.kzTrack ?? p?.kzTrack,
    };
    const verdict = verdicts[o.sn] ?? null;
    const stage = nextStage(p, merged, verdict, { baseline });
    const changed = !p || p.stage !== stage;

    let receivedMark = p?.receivedMark;
    if (stage === 'received' && !receivedMark && !baseline && o.pddStatus === 4) {
      receivedMark = { at: nowIso, by: 'pdd_confirmed', prevStage: p?.stage ?? 'pickup' };
    }

    const sameStep = p?.latestStep?.text === merged.latestStep?.text;
    const next: OrderState = {
      ...merged,
      stage,
      stageSince: !changed ? p!.stageSince : enteredAt(stage, o, merged.latestStep, p?.stageSince, nowIso),
      titleRu: p?.titleRu ?? titles[o.sn] ?? undefined,
      summaryRu: verdict ? verdict.summaryRu : sameStep ? p?.summaryRu : undefined,
      timeline,
      timelineKey: timelines[o.sn] ? timelineKey(o) : p?.timelineKey,
      timelineAt: timelines[o.sn] ? nowIso : p?.timelineAt,
      receivedMark,
      pickupRemindedAt: stage === 'pickup' ? p?.pickupRemindedAt : undefined,
      firstSeenAt: p?.firstSeenAt ?? nowIso,
    };
    for (const k of Object.keys(next) as (keyof OrderState)[]) if (next[k] === undefined) delete next[k];
    orders[o.sn] = next;

    if (baseline || !changed) continue;
    if (!p) {
      // старые завершённые заказы, до которых список докрутил глубже прошлого раза, — не новости
      if (stage === 'closed' || stage === 'received') continue;
      events.push({ type: 'new_order', sn: o.sn });
      if (stage === 'pickup') events.push({ type: 'arrived_pickup', sn: o.sn });
    } else if (stage === 'pickup') {
      events.push({ type: 'arrived_pickup', sn: o.sn });
    } else if (stage !== 'closed' && stage !== 'received') {
      events.push({ type: 'stage_changed', sn: o.sn, from: p.stage, to: stage });
    }
  }

  if (baseline) events.push({ type: 'baseline', count: tracked.length });
  return { next: { ...prev, orders }, events };
}

/** Отметить «Забрал». false — заказа нет или он уже отмечен. */
export function markReceived(s: State, sn: string, now: Date, by: 'user' | 'pdd_confirmed' = 'user'): boolean {
  const o = s.orders[sn];
  if (!o || o.stage === 'received') return false;
  o.receivedMark = { at: now.toISOString(), by, prevStage: o.stage };
  o.stage = 'received';
  o.stageSince = now.toISOString();
  delete o.pickupRemindedAt;
  return true;
}

/** Снять отметку «Забрал»: этап возвращается к тому, что был до отметки. */
export function unmarkReceived(s: State, sn: string): boolean {
  const o = s.orders[sn];
  if (!o?.receivedMark) return false;
  const prevStage: Stage = o.receivedMark.prevStage;
  delete o.receivedMark;
  o.stage = prevStage;
  return true;
}

/** Посылки в ПВЗ, о которых пора напомнить: лежат (или с прошлого напоминания прошло) не меньше days дней. */
export function pickupDue(s: State, now: Date, days: number): string[] {
  return Object.values(s.orders)
    .filter((o) => o.stage === 'pickup' && now.getTime() - Date.parse(o.pickupRemindedAt ?? o.stageSince) >= days * DAY_MS)
    .map((o) => o.sn);
}
