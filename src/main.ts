/**
 * Долгоживущий процесс: веб-страница, бот (команды и кнопка «Забрал») и проверки по таймеру с джиттером.
 * Проверки не пересекаются: пока идёт одна, новая отвечает «busy».
 */
import { ProfileBusyError, withProfileLock } from './browser.js';
import { runCheck, type CheckResult } from './check.js';
import { config } from './config.js';
import { realCheckDeps } from './deps.js';
import { renderSummary } from './messages.js';
import type { State } from './model.js';
import { getCnyRate } from './rates.js';
import { nextDelayMs } from './schedule.js';
import { forecastFor } from './stage-of.js';
import { loadState, markReceived, updateState } from './state.js';
import { Bot } from './telegram.js';
import { issueToken } from './web/auth.js';
import { startServer } from './web/server.js';

const FIRST_CHECK_MS = 60_000;
const BUSY_TEXT = 'Проверка уже идёт, пришлю итог, когда закончится.';

const bot = new Bot(config.telegramToken, config.telegramChatId);
const deps = realCheckDeps(bot);
const stop = new AbortController();
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

// состояние меняют бот, страница и проверка — все через одну очередь записи (updateState)
const update = (fn: (s: State) => void) => updateState(fn);

// ───────────── проверки ─────────────

let running: Promise<CheckResult> | null = null;
function check(manual: boolean): Promise<CheckResult> {
  if (running) return Promise.resolve('busy');
  log(`Проверка (${manual ? 'вручную' : 'по таймеру'})`);
  running = runCheck(deps, { manual })
    .catch((e) => {
      console.error('runCheck упал:', e);
      return 'error' as const;
    })
    .then((r) => {
      log('Проверка закончилась:', r);
      return r;
    })
    .finally(() => (running = null));
  return running;
}

async function summary(): Promise<string> {
  const s = await loadState();
  const now = new Date();
  return renderSummary(s, await getCnyRate(now), forecastFor(s, now), now);
}

let timer: NodeJS.Timeout | undefined;
function schedule(ms: number) {
  timer = setTimeout(async () => {
    await check(false);
    if (!stop.signal.aborted) schedule(nextDelayMs(config.checkIntervalMin));
  }, ms);
}

// ───────────── бот ─────────────

const STATUS_REPLY: Partial<Record<CheckResult, string>> = {
  needs_login: 'Нужен вход в PDD: QR отправлен (или повтори /login).',
  blocked: 'PDD не пустил (капча или бан), подробности выше. Следующая попытка позже.',
  error: 'Проверка упала, ошибка записана. Посмотри страницу или логи.',
};

async function onCommand(name: string) {
  switch (name) {
    case 'status': {
      if (running) return void (await bot.send(BUSY_TEXT));
      await bot.send('Проверяю…');
      const r = await check(true);
      if (r === 'busy') return void (await bot.send(BUSY_TEXT));
      return void (await bot.send(STATUS_REPLY[r] ?? (await summary())));
    }
    case 'orders':
      return void (await bot.send(await summary()));
    case 'login': {
      if (running) return void (await bot.send(BUSY_TEXT));
      try {
        const ok = await withProfileLock(() => deps.qrLogin());
        if (ok) await update((s) => void (s.session = 'ok'));
      } catch (e) {
        if (e instanceof ProfileBusyError) return void (await bot.send(BUSY_TEXT));
        throw e;
      }
      return;
    }
    case 'web': {
      let token = '';
      await update((s) => void (token = issueToken(s, new Date())));
      return void (await bot.send(`Ссылка на страницу (действует 15 минут, одноразовая):\n${config.publicUrl}/auth?t=${token}`));
    }
    case 'start':
    case 'help':
      return void (await bot.send('/orders — посылки сейчас\n/status — проверить PDD сейчас\n/web — ссылка на страницу\n/login — войти в PDD по QR'));
  }
}

async function onCallback(data: string, id: string) {
  if (!data.startsWith('rcv:')) return;
  let ok = false;
  await update((s) => void (ok = markReceived(s, data.slice(4), new Date())));
  await bot.answerCallback(id, ok ? 'Отмечено ✓' : 'Уже отмечено');
}

// ───────────── запуск и остановка ─────────────

const server = startServer(
  {
    load: () => loadState(),
    update,
    runCheck: () => check(true),
    rate: () => getCnyRate(new Date()),
    miniApp: { botToken: config.telegramToken, userId: config.telegramChatId },
  },
  config.httpPort,
);
// Mini App открывается только по https (за NPM); локально кнопку не ставим
if (config.publicUrl.startsWith('https://')) {
  bot.setMenuButton('Посылки', `${config.publicUrl}/tg`).catch((e) => console.warn('Кнопка Mini App:', (e as Error).message));
}
log(`Страница на :${config.httpPort}, проверка через ${FIRST_CHECK_MS / 1000} с, дальше ~раз в ${config.checkIntervalMin} мин`);
const polling = bot.poll({ command: onCommand, callback: onCallback }, stop.signal);
schedule(FIRST_CHECK_MS);

async function shutdown(signal: string) {
  if (stop.signal.aborted) return;
  log(`${signal}: останавливаюсь`);
  stop.abort();
  clearTimeout(timer);
  server.close();
  await Promise.allSettled([polling, running]); // poll дожидается начатых обработчиков, а с ними и их записей
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
