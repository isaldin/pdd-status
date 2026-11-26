import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { OrderState, Stage, State } from '../src/model.js';
import { emptyState } from '../src/state.js';
import { createHmac } from 'node:crypto';
import { isAuthed, issueToken, redeemToken, verifyInitData } from '../src/web/auth.js';
import { renderPage } from '../src/web/page.js';
import { startServer } from '../src/web/server.js';

const NOW = new Date('2026-11-22T12:00:00.000Z');
const o = (sn: string, stage: Stage, p: Partial<OrderState> = {}): OrderState => ({
  sn, titleOrig: `Original ${sn}`, thumbUrl: `https://img.pddpic.com/${sn}.jpg`, qty: 1, amountFen: 2972,
  pddStatus: 3, statusPrompt: '', orderTime: '2026-11-01T00:00:00.000Z', detailUrl: `https://mobile.yangkeduo.com/order.html?order_sn=${sn}`,
  stage, stageSince: '2026-11-12T12:00:00.000Z', firstSeenAt: '2026-11-01T00:00:00.000Z', ...p,
});
function stateWith(...orders: OrderState[]): State {
  return { ...emptyState(), orders: Object.fromEntries(orders.map((x) => [x.sn, x])) };
}

// ───────────── auth ─────────────

test('token is one-time and expires after 15 minutes', () => {
  const s = emptyState();
  const t = issueToken(s, NOW);
  assert.match(t, /^[0-9a-f]{64}$/);
  const sess = redeemToken(s, t, new Date(NOW.getTime() + 60_000));
  assert.ok(sess);
  assert.deepEqual(s.web.sessions, [sess]);
  assert.equal(redeemToken(s, t, NOW), null);
  const t2 = issueToken(s, NOW);
  assert.equal(redeemToken(s, t2, new Date(NOW.getTime() + 16 * 60_000)), null);
  assert.equal(redeemToken(s, 'nope', NOW), null);
});

test('isAuthed reads pdd_sess cookie', () => {
  const s = emptyState();
  s.web.sessions.push('abc');
  assert.equal(isAuthed(s, 'x=1; pdd_sess=abc'), true);
  assert.equal(isAuthed(s, 'pdd_sess=zzz'), false);
  assert.equal(isAuthed(s, undefined), false);
});

// ───────────── Telegram Mini App ─────────────

const BOT_TOKEN = '123456:TEST';
/** initData, подписанный как это делает Telegram (core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app). */
function initData(userId: number, authDate: Date, token = BOT_TOKEN): string {
  const fields: Record<string, string> = {
    auth_date: String(Math.floor(authDate.getTime() / 1000)),
    query_id: 'AAE',
    user: JSON.stringify({ id: userId, first_name: 'Test' }),
  };
  const check = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const hash = createHmac('sha256', secret).update(check).digest('hex');
  return new URLSearchParams({ ...fields, hash }).toString();
}

test('verifyInitData: valid signature → user id', () => {
  assert.equal(verifyInitData(initData(42, NOW), BOT_TOKEN, NOW), '42');
});

test('verifyInitData rejects a wrong bot token, tampered user, stale auth_date and missing hash', () => {
  assert.equal(verifyInitData(initData(42, NOW, '999:OTHER'), BOT_TOKEN, NOW), null);
  const tampered = new URLSearchParams(initData(42, NOW));
  tampered.set('user', JSON.stringify({ id: 7, first_name: 'X' }));
  assert.equal(verifyInitData(tampered.toString(), BOT_TOKEN, NOW), null);
  assert.equal(verifyInitData(initData(42, new Date(NOW.getTime() - 25 * 3_600_000)), BOT_TOKEN, NOW), null);
  const noHash = new URLSearchParams(initData(42, NOW));
  noHash.delete('hash');
  assert.equal(verifyInitData(noHash.toString(), BOT_TOKEN, NOW), null);
  assert.equal(verifyInitData('', BOT_TOKEN, NOW), null);
});

// ───────────── page ─────────────

const PAGE_STATE = stateWith(
  o('T', 'to_pvz', { titleRu: 'Бумага A4', summaryRu: 'Курьер везёт в ПВЗ' }),
  o('P', 'pickup', { titleRu: 'Сковорода', latestStep: { time: NOW.toISOString(), text: 'Ваша посылка прибыла в [kimigo-10001]' } }),
  o('X', 'china', { titleRu: '<b>x</b>', latestStep: { time: NOW.toISOString(), text: '运输中 | Передана курьеру' } }),
  o('R', 'received', { titleRu: 'Салфетки', stageSince: '2026-11-21T00:00:00.000Z', receivedMark: { at: '2026-11-21T00:00:00.000Z', by: 'user', prevStage: 'pickup' } }),
  o('OLD', 'received', { titleRu: 'Старое', stageSince: '2026-10-01T00:00:00.000Z' }),
  o('C', 'closed', { titleRu: 'Отменён' }),
);

test('pickup block comes first with a received form and days waiting', () => {
  const html = renderPage(PAGE_STATE, 68.12, NOW);
  assert.ok(html.indexOf('Можно забрать: 1') < html.indexOf('В пути'));
  assert.match(html, /Сковорода[\s\S]*kimigo-10001 · ждёт 10 дн/);
  assert.match(html, /<form method="post" action="\/received\/P">/);
});

test('orders awaiting shipment are listed (newest order first) with title, order date and price', () => {
  const html = renderPage(
    stateWith(
      o('W1', 'awaiting_shipment', { titleRu: 'Лапша', orderTime: '2026-11-20T08:00:00.000Z' }),
      o('W2', 'awaiting_shipment', { titleRu: 'Стиральный порошок', orderTime: '2026-11-22T08:00:00.000Z' }),
    ),
    68.12,
    NOW,
  );
  assert.match(html, /<summary>Ждут отправки: 2<\/summary>/);
  assert.match(html, /Стиральный порошок[\s\S]*заказан 22\.11[\s\S]*Лапша[\s\S]*заказан 20\.11/);
  assert.match(html, /W2\.jpg[\s\S]*¥29\.72/);
});

test('escapes PDD text', () => {
  const html = renderPage(PAGE_STATE, null, NOW);
  assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'));
  assert.ok(!html.includes('<b>x</b>'));
});

test('price in yuan and tenge; no rate → no ₸', () => {
  assert.ok(renderPage(PAGE_STATE, 68.12, NOW).includes('<br>≈ 2\u202F025 ₸'));
  assert.ok(!renderPage(PAGE_STATE, null, NOW).includes('₸'));
});

test('bar: to_pvz has three done segments and the ПВЗ segment current', () => {
  const html = renderPage(stateWith(o('T', 'to_pvz')), null, NOW);
  assert.match(html, /<div class="bar"><i class="on"><\/i><i class="on"><\/i><i class="on"><\/i><i class="cur"><\/i><\/div>/);
});

test('summary falls back to the Russian part of the step; forecast shown when known', () => {
  const html = renderPage(PAGE_STATE, null, NOW, (x) => (x.sn === 'T' ? { minDays: 4, maxDays: 7, from: '2026-11-26', to: '2026-11-29' } : null));
  assert.ok(html.includes('Передана курьеру'));
  assert.ok(html.includes('Курьер везёт в ПВЗ · ≈ 4–7 дн · 26–29 нояб'));
});

test('in transit sorted closest first; recent received listed, old and closed hidden', () => {
  const html = renderPage(PAGE_STATE, null, NOW);
  assert.ok(html.indexOf('Бумага A4') < html.indexOf('&lt;b&gt;x'));
  assert.ok(html.includes('Салфетки'));
  assert.match(html, /action="\/unreceived\/R"/);
  assert.ok(!html.includes('Старое'));
  assert.ok(!html.includes('Отменён'));
});

// ───────────── server ─────────────

async function serve(initial: State) {
  let state = structuredClone(initial);
  let checks = 0;
  const server = startServer(
    {
      load: async () => structuredClone(state),
      update: async (fn) => {
        const s = structuredClone(state);
        fn(s);
        state = s;
      },
      runCheck: async () => void checks++,
      rate: async () => null,
      now: () => NOW,
      miniApp: { botToken: BOT_TOKEN, userId: '42' },
    },
    0,
  );
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, server, get state() { return state; }, get checks() { return checks; } };
}

test('401 without cookie, healthz open', async () => {
  const srv = await serve(PAGE_STATE);
  try {
    const r = await fetch(`${srv.base}/`);
    assert.equal(r.status, 401);
    assert.match(await r.text(), /Нет доступа/);
    assert.equal(await (await fetch(`${srv.base}/healthz`)).text(), 'ok');
  } finally {
    srv.server.close();
  }
});

test('auth link sets the session cookie and redirects; page then loads', async () => {
  const s = structuredClone(PAGE_STATE);
  const token = issueToken(s, NOW);
  const srv = await serve(s);
  try {
    const r = await fetch(`${srv.base}/auth?t=${token}`, { redirect: 'manual' });
    assert.equal(r.status, 303);
    assert.equal(r.headers.get('location'), '/');
    const cookie = r.headers.get('set-cookie')!;
    assert.match(cookie, /^pdd_sess=[0-9a-f]{64}; HttpOnly; Secure; SameSite=Lax; Max-Age=15552000; Path=\//);
    const page = await fetch(`${srv.base}/`, { headers: { cookie: cookie.split(';')[0]! } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Можно забрать: 1/);
    assert.equal((await fetch(`${srv.base}/auth?t=${token}`, { redirect: 'manual' })).status, 401);
  } finally {
    srv.server.close();
  }
});

test('received / unreceived / refresh routes', async () => {
  const s = structuredClone(PAGE_STATE);
  s.web.sessions.push('a1b2');
  const srv = await serve(s);
  const post = (path: string) => fetch(`${srv.base}${path}`, { method: 'POST', redirect: 'manual', headers: { cookie: 'pdd_sess=a1b2' } });
  try {
    assert.equal((await post('/received/P')).status, 303);
    assert.equal(srv.state.orders.P!.stage, 'received');
    assert.equal(srv.state.orders.P!.receivedMark?.by, 'user');
    await post('/unreceived/P');
    assert.equal(srv.state.orders.P!.stage, 'pickup');
    await post('/refresh');
    assert.equal(srv.checks, 1);
    assert.equal((await fetch(`${srv.base}/received/P`, { method: 'POST', redirect: 'manual' })).status, 401);
    assert.equal((await post('/nope')).status, 404);
  } finally {
    srv.server.close();
  }
});

test('price shows yuan and tenge on separate lines', () => {
  const html = renderPage(stateWith(o('T', 'to_pvz')), 68.12, NOW);
  assert.ok(html.includes('<div class="pr">¥29.72<br>≈ 2 025 ₸</div>'));
});

test('pickup row: point from the arrival step with address, phone link, KZ track copy, mismatch warning', () => {
  const html = renderPage(
    stateWith(
      o('M', 'pickup', {
        titleRu: 'Средство',
        kzTrack: 'JY00000000S000002',
        timeline: [
          { time: '2026-11-08T00:00:00.000Z', text: 'Ваша посылка в пути в kimigo-10001.' },
          { time: '2026-11-12T00:00:00.000Z', text: 'Ваша посылка прибыла в [kimigo-10002]. Адрес: [ул. Абая, 1]. телефон: [87000000002]' },
        ],
      }),
    ),
    null,
    NOW,
  );
  assert.match(html, /kimigo-10002 · ждёт/);
  assert.ok(html.includes('ул. Абая, 1'));
  assert.ok(html.includes('<a href="tel:87000000002">87000000002</a>'));
  assert.ok(html.includes('data-copy="JY00000000S000002"'));
  assert.ok(html.includes('Везли в kimigo-10001, а приехала в kimigo-10002'));
});

test('transit card details show the Chinese track and the KZ track with a copy button', () => {
  const html = renderPage(stateWith(o('T', 'international', { tracking: 'YT0000000000002', kzTrack: 'JY1' })), null, NOW);
  assert.ok(html.includes('Китай: YT0000000000002'));
  assert.ok(html.includes('Казахстан: JY1'));
  assert.ok(html.includes('data-copy="JY1"'));
});

test('on the way to a point without an AI summary: short «Везут в kimigo-…» instead of the raw step', () => {
  const step = { time: NOW.toISOString(), text: 'Ваша посылка в пути в kimigo-10001. Курьер: [kimigowarhouse], телефон: [+7 (700) 000-00-00]' };
  const html = renderPage(stateWith(o('T', 'to_pvz', { latestStep: step })), null, NOW);
  assert.ok(html.includes('Везут в kimigo-10001'));
  assert.ok(!html.includes('<div class="st">Ваша посылка в пути'));
});

test('mini app: /tg is open and loads the Telegram script', async () => {
  const srv = await serve(emptyState());
  try {
    const r = await fetch(`${srv.base}/tg`);
    assert.equal(r.status, 200);
    assert.match(await r.text(), /telegram\.org\/js\/telegram-web-app\.js/);
  } finally {
    srv.server.close();
  }
});

test('mini app: signed initData of the owner gives a session cookie; others get 401', async () => {
  const srv = await serve(PAGE_STATE);
  try {
    const stranger = await fetch(`${srv.base}/tg/auth`, { method: 'POST', body: initData(7, NOW) });
    assert.equal(stranger.status, 401);
    await stranger.arrayBuffer();
    const forged = await fetch(`${srv.base}/tg/auth`, { method: 'POST', body: initData(42, NOW, '999:OTHER') });
    assert.equal(forged.status, 401);
    await forged.arrayBuffer();
    assert.deepEqual(srv.state.web.sessions, []);

    const r = await fetch(`${srv.base}/tg/auth`, { method: 'POST', body: initData(42, NOW) });
    assert.equal(r.status, 204);
    const cookie = r.headers.get('set-cookie') ?? '';
    assert.match(cookie, /^pdd_sess=[0-9a-f]{64}; HttpOnly; Secure; SameSite=Lax/);
    assert.equal(srv.state.web.sessions.length, 1);
    const page = await fetch(`${srv.base}/`, { headers: { cookie: cookie.split(';')[0]! } });
    assert.equal(page.status, 200);
    await page.arrayBuffer();
  } finally {
    srv.server.close();
  }
});
