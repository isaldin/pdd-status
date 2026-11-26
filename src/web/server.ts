/** HTTP-сервер страницы на node:http. Наружу его выставляет Nginx Proxy Manager. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Forecast } from '../eta.js';
import type { OrderState, State } from '../model.js';
import { forecastFor } from '../stage-of.js';
import { markReceived, unmarkReceived } from '../state.js';
import { isAuthed, redeemToken, SESSION_COOKIE, SESSION_MAX_AGE_S, startSession, verifyInitData } from './auth.js';
import { renderPage } from './page.js';

export type ServerDeps = {
  load: () => Promise<State>;
  /** Изменить состояние и сохранить (вызовы сериализуются снаружи). */
  update: (fn: (s: State) => void) => Promise<void>;
  runCheck: () => Promise<unknown>;
  rate: () => Promise<number | null>;
  now?: () => Date;
  forecastOf?: (s: State, now: Date) => (o: OrderState) => Forecast | null;
  /** Вход из Telegram Mini App: токен бота для проверки initData и id единственного пользователя. */
  miniApp?: { botToken: string; userId: string };
};

/** Точка входа Mini App: initData есть только в JS, поэтому отдаём его серверу и открываем страницу. */
const MINI_APP_HTML = `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Посылки</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script></head>
<body style="font:15px system-ui;padding:24px;color:#888">Открываю…<script>
const tg = window.Telegram && Telegram.WebApp;
if (tg) { tg.ready(); tg.expand(); }
fetch('/tg/auth', { method: 'POST', body: tg ? tg.initData : '' })
  .then((r) => r.ok ? location.replace('/') : document.body.textContent = 'Нет доступа: открой из бота.')
  .catch(() => document.body.textContent = 'Сервер недоступен.');
</script></body></html>`;

const MAX_BODY = 8_192;
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => {
      body += c;
      if (body.length > MAX_BODY) req.destroy(new Error('Слишком большой запрос'));
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

const sessionCookie = (session: string) =>
  `${SESSION_COOKIE}=${session}; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_S}; Path=/`;
const redirect = (res: ServerResponse, to = '/', headers: Record<string, string> = {}) =>
  res.writeHead(303, { Location: to, ...headers }).end();
const text = (res: ServerResponse, status: number, body: string) =>
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(body);

export function startServer(deps: ServerDeps, port: number): Server {
  const now = () => (deps.now ?? (() => new Date()))();
  const forecastOf = deps.forecastOf ?? forecastFor;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    if (req.method === 'GET' && path === '/healthz') return text(res, 200, 'ok');

    if (req.method === 'GET' && path === '/auth') {
      let session: string | null = null;
      await deps.update((s) => void (session = redeemToken(s, url.searchParams.get('t') ?? '', now())));
      if (!session) return text(res, 401, 'Ссылка устарела. Попроси новую командой /web в Telegram.');
      return redirect(res, '/', { 'Set-Cookie': sessionCookie(session) });
    }

    if (deps.miniApp && req.method === 'GET' && path === '/tg') {
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(MINI_APP_HTML);
    }
    if (deps.miniApp && req.method === 'POST' && path === '/tg/auth') {
      const user = verifyInitData(await readBody(req), deps.miniApp.botToken, now());
      if (!user || user !== deps.miniApp.userId) return text(res, 401, 'Нет доступа');
      let session = '';
      await deps.update((s) => void (session = startSession(s)));
      return res.writeHead(204, { 'Set-Cookie': sessionCookie(session) }).end();
    }

    const state = await deps.load();
    if (!isAuthed(state, req.headers.cookie)) return text(res, 401, 'Нет доступа. Открой ссылку из /web в Telegram.');

    if (req.method === 'GET' && path === '/') {
      const t = now();
      const html = renderPage(state, await deps.rate(), t, forecastOf(state, t));
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(html);
    }
    if (req.method === 'POST') {
      const m = /^\/(received|unreceived)\/([^/]+)$/.exec(path);
      if (m) {
        const sn = decodeURIComponent(m[2]!);
        await deps.update((s) => void (m[1] === 'received' ? markReceived(s, sn, now()) : unmarkReceived(s, sn)));
        return redirect(res);
      }
      if (path === '/refresh') {
        void deps.runCheck().catch((e) => console.error('Проверка из веба упала:', e));
        return redirect(res);
      }
    }
    return text(res, 404, 'Не найдено');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error('Веб-запрос упал:', e);
      if (!res.headersSent) text(res, 500, 'Ошибка сервера');
    });
  });
  server.listen(port);
  return server;
}
