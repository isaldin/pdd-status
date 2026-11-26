/**
 * Одна проверка: lock → скрейп → AI → применение и поиск изменений → Telegram → сохранение.
 * Все зависимости передаются снаружи, поэтому логика тестируется без браузера и сети.
 */
import type { classifyStep, shortTitle, StepVerdict } from './ai.js';
import { ProfileBusyError, withProfileLock } from './browser.js';
import { config } from './config.js';
import { renderEvents } from './messages.js';
import { isUnpaid, type CheckEvent, type ScrapeResult, type ScrapedOrder, type State, type Step } from './model.js';
import { ruleStage } from './stages.js';
import { applyCheck, pickupDue } from './state.js';
import type { Bot } from './telegram.js';

const HOUR_MS = 3_600_000;

export type CheckDeps = {
  scrape: (s: State) => Promise<ScrapeResult>;
  classify: typeof classifyStep;
  shortTitle: typeof shortTitle;
  rate: () => Promise<number | null>;
  bot: Pick<Bot, 'send' | 'sendPhoto'>;
  qrLogin: () => Promise<boolean>;
  load: () => Promise<State>;
  /** Записать изменения в state.json: прочитать свежий, применить fn, сохранить — по очереди с ботом и страницей. */
  update: (fn: (s: State) => void) => Promise<void>;
  now: () => Date;
  lockFile?: string;
  intervalMin?: number;
  pickupReminderDays?: number;
};

export type CheckResult = 'ok' | 'busy' | 'needs_login' | 'blocked' | 'backoff' | 'error';

const newest = (...steps: (Step | undefined)[]) =>
  steps.reduce<Step | undefined>((a, b) => (!b ? a : !a || b.time > a.time ? b : a), undefined);

/** Заказ ещё может двигаться (отменённые и завершённые не трогаем, кроме ждущих в ПВЗ). */
const isActive = (o: ScrapedOrder, s: State) => !isUnpaid(o) && o.pddStatus !== 5 && (o.pddStatus !== 4 || s.orders[o.sn]?.stage === 'pickup');

/**
 * Пока шла проверка, пользователь мог отметить «Забрал» / снять отметку (страница, Telegram)
 * или войти на страницу. Переносим эти изменения из свежего state.json в результат проверки.
 */
function mergeConcurrentChanges(fresh: State, before: State, next: State): void {
  next.web = fresh.web;
  for (const [sn, f] of Object.entries(fresh.orders)) {
    const n = next.orders[sn];
    if (!n || JSON.stringify(f.receivedMark) === JSON.stringify(before.orders[sn]?.receivedMark)) continue;
    if (f.receivedMark) {
      n.receivedMark = f.receivedMark;
      n.stage = 'received';
      n.stageSince = f.stageSince;
      delete n.pickupRemindedAt;
    } else if (n.receivedMark) {
      n.stage = n.receivedMark.prevStage;
      delete n.receivedMark;
    }
  }
}

export async function runCheck(deps: CheckDeps, opts: { manual?: boolean } = {}): Promise<CheckResult> {
  const now = deps.now();
  const initial = await deps.load();
  if (!opts.manual && initial.backoffUntil && Date.parse(initial.backoffUntil) > now.getTime()) return 'backoff';

  try {
    return await withProfileLock(() => checkLocked(deps, now), deps.lockFile);
  } catch (e) {
    if (e instanceof ProfileBusyError) return 'busy';
    throw e;
  }
}

async function checkLocked(deps: CheckDeps, now: Date): Promise<CheckResult> {
  const nowIso = now.toISOString();
  const state = await deps.load();
  /** Поля проверки пишем поверх свежего state.json, а не снимка, сделанного до долгого скрейпа. */
  const commit = (fn: (s: State) => void) =>
    deps.update((s) => {
      s.lastRunAt = nowIso;
      fn(s);
    });
  try {
    const r = await deps.scrape(state);

    if (r.kind === 'needs_login') {
      const ask =
        state.session === 'ok' || !state.loginRequestedAt || now.getTime() - Date.parse(state.loginRequestedAt) >= 24 * HOUR_MS;
      await commit((s) => {
        s.session = 'needs_login';
        if (ask) s.loginRequestedAt = nowIso;
      });
      if (ask && (await deps.qrLogin())) await commit((s) => void (s.session = 'ok'));
      return 'needs_login';
    }

    if (r.kind === 'blocked') {
      const level = (state.backoffLevel ?? 0) + 1;
      const until = new Date(now.getTime() + (deps.intervalMin ?? config.checkIntervalMin) * 2 ** level * 60_000);
      await commit((s) => {
        s.backoffLevel = level;
        s.backoffUntil = until.toISOString();
      });
      const what = r.reason === 'captcha' ? 'проверку (капчу)' : 'пустую страницу, возможен бан IP';
      await deps.bot.sendPhoto(r.screenshot, `⚠️ PDD показал ${what}. Следующая попытка не раньше ${until.toISOString().slice(0, 16).replace('T', ' ')} UTC.`);
      return 'blocked';
    }

    const verdicts: Record<string, StepVerdict | null> = {};
    const titles: Record<string, string | null> = {};
    for (const o of r.orders) {
      const p = state.orders[o.sn];
      const timeline = r.timelines[o.sn] ?? p?.timeline;
      if (isActive(o, state)) {
        const step = newest(o.latestStep, p?.latestStep, timeline?.at(-1));
        if (step && ruleStage(o, [step]) === null) {
          const context = timeline?.filter((s) => s.time < step.time).slice(-3) ?? [];
          verdicts[o.sn] = await deps.classify([...context, step]);
        }
      }
      // каждый шаг новой ленты — для статистики прогноза (результат в кеше AI)
      const fresh = r.timelines[o.sn] ?? [];
      await Promise.all(
        fresh.map((s, i) => (ruleStage(o, [s]) === null ? deps.classify(fresh.slice(Math.max(0, i - 3), i + 1)) : null)),
      );
      if (!p?.titleRu && o.pddStatus !== 5 && !isUnpaid(o)) titles[o.sn] = await deps.shortTitle(o.titleOrig);
    }

    const { next, events } = applyCheck(state, r.orders, verdicts, titles, r.timelines, now);
    const justArrived = new Set(events.flatMap((e) => (e.type === 'arrived_pickup' ? [e.sn] : [])));
    const due = pickupDue(next, now, deps.pickupReminderDays ?? config.pickupReminderDays).filter((sn) => !justArrived.has(sn));
    const all: CheckEvent[] = due.length ? [...events, { type: 'pickup_reminder', sns: due }] : events;
    for (const sn of due) next.orders[sn]!.pickupRemindedAt = nowIso;

    next.session = 'ok';
    next.lastOkAt = nowIso;
    delete next.backoffLevel;
    delete next.backoffUntil;
    delete next.lastError;
    delete next.failingSince;
    delete next.failingNotifiedAt;
    await commit((fresh) => {
      mergeConcurrentChanges(fresh, state, next);
      for (const k of Object.keys(fresh) as (keyof State)[]) delete fresh[k];
      Object.assign(fresh, next, { lastRunAt: nowIso });
    });

    // состояние уже сохранено: сбой Telegram не должен откатывать его (иначе события придут повторно)
    try {
      const msg = renderEvents(all, next, await deps.rate(), now);
      if (msg) await deps.bot.send(msg.text, msg.buttons);
    } catch (e) {
      console.error('Уведомление не отправлено:', (e as Error).message);
    }
    return 'ok';
  } catch (e) {
    const message = (e as Error).message;
    console.error('Проверка упала:', e);
    const failingSince = state.failingSince ?? nowIso;
    const longFailing = now.getTime() - Date.parse(failingSince) >= 24 * HOUR_MS;
    const notify = longFailing && !state.failingNotifiedAt;
    await commit((s) => {
      s.lastError = { at: nowIso, message };
      s.failingSince = failingSince;
      if (notify) s.failingNotifiedAt = nowIso;
    });
    if (notify) await deps.bot.send(`⚠️ Проверки не проходят больше суток: ${message}`).catch(() => {});
    return 'error';
  }
}
