/** Настоящие зависимости проверки: браузер, OpenRouter, курс НБК, state.json. Общие для CLI и main.ts. */
import { classifyStep, shortTitle } from './ai.js';
import { launchBrowser } from './browser.js';
import type { CheckDeps } from './check.js';
import { config } from './config.js';
import { getCnyRate } from './rates.js';
import { scrape } from './scrape.js';
import { logSessionEvent, qrLogin } from './session.js';
import { loadState, updateState } from './state.js';
import type { Bot } from './telegram.js';

const QR_TIMEOUT_MS = 10 * 60_000;

/** Браузер открывается на время одного шага и закрывается. Lock на профиль держит runCheck. */
async function withBrowser<T>(fn: (b: Awaited<ReturnType<typeof launchBrowser>>) => Promise<T>): Promise<T> {
  const b = await launchBrowser();
  try {
    return await fn(b);
  } finally {
    await b.context.close();
  }
}

export function realCheckDeps(bot: Bot): CheckDeps {
  return {
    scrape: (s) =>
      withBrowser(async ({ context, page }) => {
        const r = await scrape(page, s, { maxScrolls: config.maxScrolls, maxDetailPages: config.maxDetailPages });
        if (r.kind === 'needs_login') await logSessionEvent(context, 'expired');
        return r;
      }),
    classify: classifyStep,
    shortTitle,
    rate: () => getCnyRate(new Date()),
    bot,
    qrLogin: () => withBrowser(({ page }) => qrLogin(page, bot, { timeoutMs: QR_TIMEOUT_MS })),
    load: () => loadState(),
    update: (fn) => updateState(fn),
    now: () => new Date(),
  };
}
