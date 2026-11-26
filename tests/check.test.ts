import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { StepVerdict } from '../src/ai.js';
import { runCheck, type CheckDeps } from '../src/check.js';
import type { ScrapeResult, ScrapedOrder, State, Step } from '../src/model.js';
import { emptyState } from '../src/state.js';

const T0 = new Date('2026-11-22T00:00:00.000Z');
const HOUR = 3_600_000;

const order = (sn: string, o: Partial<ScrapedOrder> = {}): ScrapedOrder => ({
  sn, titleOrig: `Item ${sn}`, thumbUrl: '', qty: 1, amountFen: 1000, pddStatus: 3, statusPrompt: '待收货',
  orderTime: '2026-11-01T00:00:00.000Z', shippingTime: '2026-11-02T00:00:00.000Z', detailUrl: '', ...o,
});
const customs: Step = { time: '2026-11-21T09:00:00.000Z', text: 'Ваша посылка отправлена на склад таможенного контроля', code: 'DEPARTURE' };
/** Шаг, который правилами не разобрать — решает AI. */
const vague: Step = { time: '2026-11-21T09:00:00.000Z', text: '运输中 | 包裹正在运输途中', code: 'DEPARTURE' };

type Harness = {
  deps: CheckDeps;
  sent: { text: string; buttons?: unknown[] }[];
  photos: string[];
  qr: number;
  classified: string[];
  saved: () => State;
  setNow: (d: Date) => void;
  setScrape: (r: ScrapeResult | (() => Promise<ScrapeResult>)) => void;
};

function harness(initial: State = emptyState(), verdict: StepVerdict | null = { stage: 'international', summaryRu: 'На таможню' }): Harness {
  let state: State = structuredClone(initial);
  let now = T0;
  let scrape: () => Promise<ScrapeResult> = async () => ({ kind: 'ok', orders: [order('A', { trackCode: 'GOT' })], timelines: {} });
  const h: Harness = {
    sent: [],
    photos: [],
    qr: 0,
    classified: [],
    saved: () => state,
    setNow: (d) => void (now = d),
    setScrape: (r) => void (scrape = typeof r === 'function' ? r : async () => r),
    deps: {
      scrape: () => scrape(),
      classify: async (steps) => (h.classified.push(steps.at(-1)!.text), verdict),
      shortTitle: async (t) => `RU ${t}`,
      rate: async () => 68.12,
      bot: {
        send: async (text, buttons) => void h.sent.push({ text, buttons }),
        sendPhoto: async (_png, caption) => void h.photos.push(caption),
      },
      qrLogin: async () => (h.qr++, false),
      load: async () => structuredClone(state),
      update: async (fn) => {
        const s = structuredClone(state);
        fn(s);
        state = s;
      },
      now: () => now,
      lockFile: join(mkdtempSync(join(tmpdir(), 'lock-')), 'profile.lock'),
      intervalMin: 150,
      pickupReminderDays: 3,
    },
  };
  return h;
}

test('ok path: baseline message, state saved with titles and lastOkAt', async () => {
  const h = harness();
  assert.equal(await runCheck(h.deps), 'ok');
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!.text, /^Начал следить за заказами: 1\./);
  const s = h.saved();
  assert.equal(s.orders.A!.titleRu, 'RU Item A');
  assert.equal(s.lastOkAt, T0.toISOString());
  assert.equal(s.session, 'ok');
});

test('no changes → no message', async () => {
  const h = harness();
  await runCheck(h.deps);
  h.setNow(new Date(T0.getTime() + 3 * HOUR));
  assert.equal(await runCheck(h.deps), 'ok');
  assert.equal(h.sent.length, 1);
});

test('stage change is classified by AI and notified', async () => {
  const h = harness();
  await runCheck(h.deps);
  h.setScrape({ kind: 'ok', orders: [order('A', { latestStep: vague })], timelines: {} });
  await runCheck(h.deps);
  assert.deepEqual(h.classified, [vague.text]);
  assert.equal(h.sent[1]!.text, '📦 RU Item A: Китай → Таможня');
  assert.equal(h.saved().orders.A!.summaryRu, 'На таможню');
});

test('steps decided by rules are not sent to AI', async () => {
  const h = harness();
  await runCheck(h.deps);
  h.setScrape({ kind: 'ok', orders: [order('A', { latestStep: customs })], timelines: {} });
  await runCheck(h.deps);
  assert.deepEqual(h.classified, []);
  assert.equal(h.saved().orders.A!.stage, 'international');
});

test('closed orders are not sent to AI', async () => {
  const h = harness();
  h.setScrape({ kind: 'ok', orders: [order('C', { pddStatus: 5, latestStep: customs, shippingTime: undefined })], timelines: {} });
  await runCheck(h.deps);
  assert.deepEqual(h.classified, []);
});

test('unpaid orders cost no AI calls', async () => {
  const h = harness();
  h.setScrape({ kind: 'ok', orders: [order('U', { pddStatus: 0, statusPrompt: '待支付', shippingTime: undefined, latestStep: customs })], timelines: {} });
  await runCheck(h.deps);
  assert.deepEqual(h.classified, []);
  assert.equal(h.saved().orders.U, undefined);
});

test('busy lock: concurrent runs → one busy', async () => {
  const h = harness();
  let release!: () => void;
  h.setScrape(() => new Promise((r) => (release = () => r({ kind: 'ok', orders: [], timelines: {} }))));
  const first = runCheck(h.deps);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await runCheck(h.deps), 'busy');
  release();
  assert.equal(await first, 'ok');
});

test('needs_login twice → one QR flow', async () => {
  const h = harness();
  h.setScrape({ kind: 'needs_login' });
  assert.equal(await runCheck(h.deps), 'needs_login');
  h.setNow(new Date(T0.getTime() + 3 * HOUR));
  assert.equal(await runCheck(h.deps), 'needs_login');
  assert.equal(h.qr, 1);
  assert.equal(h.saved().session, 'needs_login');
  h.setNow(new Date(T0.getTime() + 25 * HOUR));
  await runCheck(h.deps);
  assert.equal(h.qr, 2);
});

test('blocked: screenshot sent, backoff doubles, timer skips until it ends', async () => {
  const h = harness();
  h.setScrape({ kind: 'blocked', reason: 'captcha', screenshot: Buffer.from('png') });
  assert.equal(await runCheck(h.deps), 'blocked');
  assert.equal(h.photos.length, 1);
  assert.equal(h.saved().backoffLevel, 1);
  assert.equal(h.saved().backoffUntil, new Date(T0.getTime() + 300 * 60_000).toISOString());

  h.setNow(new Date(T0.getTime() + HOUR));
  assert.equal(await runCheck(h.deps), 'backoff');
  assert.equal(h.photos.length, 1);

  assert.equal(await runCheck(h.deps, { manual: true }), 'blocked');
  assert.equal(h.saved().backoffLevel, 2);
  assert.equal(h.saved().backoffUntil, new Date(T0.getTime() + HOUR + 600 * 60_000).toISOString());

  h.setScrape({ kind: 'ok', orders: [], timelines: {} });
  assert.equal(await runCheck(h.deps, { manual: true }), 'ok');
  assert.equal(h.saved().backoffLevel, undefined);
  assert.equal(h.saved().backoffUntil, undefined);
});

test('AI null → still ok, stage by rules, no summary', async () => {
  const h = harness(emptyState(), null);
  h.setScrape({ kind: 'ok', orders: [order('A', { latestStep: vague })], timelines: {} });
  assert.equal(await runCheck(h.deps), 'ok');
  assert.equal(h.saved().orders.A!.stage, 'china');
  assert.equal(h.saved().orders.A!.summaryRu, undefined);
});

test('failing more than 24h → exactly one warning; success resets', async () => {
  const h = harness();
  h.setScrape(async () => {
    throw new Error('page crashed');
  });
  assert.equal(await runCheck(h.deps), 'error');
  h.setNow(new Date(T0.getTime() + 12 * HOUR));
  await runCheck(h.deps);
  assert.equal(h.sent.length, 0);
  h.setNow(new Date(T0.getTime() + 25 * HOUR));
  await runCheck(h.deps);
  h.setNow(new Date(T0.getTime() + 28 * HOUR));
  await runCheck(h.deps);
  assert.deepEqual(h.sent.map((m) => m.text), ['⚠️ Проверки не проходят больше суток: page crashed']);
  assert.equal(h.saved().lastError?.message, 'page crashed');

  h.setScrape({ kind: 'ok', orders: [], timelines: {} });
  await runCheck(h.deps);
  assert.equal(h.saved().failingSince, undefined);
  assert.equal(h.saved().lastError, undefined);
});

test('pickup reminder after 3 days, then every 3 days', async () => {
  const pickup: Step = { time: '2026-11-21T10:00:00.000Z', text: '待取件 | Ваша посылка прибыла в [kimigo-1]', code: 'IN_CABINET' };
  const h = harness();
  await runCheck(h.deps);
  h.setScrape({ kind: 'ok', orders: [order('A', { latestStep: pickup })], timelines: {} });
  await runCheck(h.deps);
  assert.match(h.sent[1]!.text, /^✅ Можно забрать/);
  h.setNow(new Date(T0.getTime() + 72 * HOUR));
  await runCheck(h.deps);
  assert.match(h.sent[2]!.text, /^⏰ Ждут в ПВЗ:/);
  h.setNow(new Date(T0.getTime() + 100 * HOUR));
  await runCheck(h.deps);
  assert.equal(h.sent.length, 3);
});

test('telegram failure after save does not revert the new state', async () => {
  const h = harness();
  h.deps.bot.send = async () => {
    throw new Error('telegram down');
  };
  assert.equal(await runCheck(h.deps), 'ok');
  assert.equal(h.saved().orders.A?.stage, 'china');
  assert.equal(h.saved().lastOkAt, T0.toISOString());
});

test('a «Забрал» mark and a web session made during a check survive its save', async () => {
  const pickup: Step = { time: '2026-11-21T10:00:00.000Z', text: '待取件 | Ваша посылка прибыла в [kimigo-1]', code: 'IN_CABINET' };
  const h = harness();
  h.setScrape({ kind: 'ok', orders: [order('A', { latestStep: pickup })], timelines: {} });
  await runCheck(h.deps);
  h.setScrape(async () => {
    // пока идёт проверка, пользователь жмёт «Забрал» и входит на страницу
    const s = h.saved();
    s.orders.A!.stage = 'received';
    s.orders.A!.receivedMark = { at: T0.toISOString(), by: 'user', prevStage: 'pickup' };
    s.web.sessions.push('sess1');
    await h.deps.update((st) => Object.assign(st, s));
    return { kind: 'ok', orders: [order('A', { latestStep: pickup })], timelines: {} };
  });
  await runCheck(h.deps);
  assert.equal(h.saved().orders.A!.stage, 'received');
  assert.equal(h.saved().orders.A!.receivedMark?.by, 'user');
  assert.deepEqual(h.saved().web.sessions, ['sess1']);
});

for (const [name, scrape] of [
  ['needs_login', async (): Promise<ScrapeResult> => ({ kind: 'needs_login' })],
  ['blocked', async (): Promise<ScrapeResult> => ({ kind: 'blocked', reason: 'captcha', screenshot: Buffer.from('') })],
  ['error', async (): Promise<ScrapeResult> => { throw new Error('page crashed'); }],
] as const) {
  test(`${name}: a «Забрал» mark and a web session made during the check survive its save`, async () => {
    const h = harness();
    await runCheck(h.deps);
    h.setScrape(async () => {
      await h.deps.update((s) => {
        s.web.sessions.push('sess1');
        s.orders.A!.stage = 'received';
        s.orders.A!.receivedMark = { at: T0.toISOString(), by: 'user', prevStage: 'china' };
      });
      return scrape();
    });
    h.setNow(new Date(T0.getTime() + 3 * HOUR));
    assert.equal(await runCheck(h.deps), name);
    assert.deepEqual(h.saved().web.sessions, ['sess1']);
    assert.equal(h.saved().orders.A!.receivedMark?.by, 'user');
    assert.equal(h.saved().lastRunAt, new Date(T0.getTime() + 3 * HOUR).toISOString());
  });
}
