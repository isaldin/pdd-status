import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { BrowserContext, Cookie, Page } from 'playwright';
import { config } from './config.js';

const PDD_ORIGIN = 'https://mobile.yangkeduo.com';
const SESSION_COOKIE = 'PDDAccessToken';

async function sessionCookie(context: BrowserContext): Promise<Cookie | undefined> {
  const cookies = await context.cookies(PDD_ORIGIN);
  return cookies.find((c) => c.name === SESSION_COOKIE && c.value);
}

/** Признак страницы входа по URL. Точный путь уточнить на этапе 0. */
export function looksLikeLoginPage(url: string): boolean {
  try {
    return /login/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

export async function isLoggedIn(page: Page): Promise<boolean> {
  return !looksLikeLoginPage(page.url()) && (await sessionCookie(page.context())) !== undefined;
}

/** Ждать, пока человек сам войдёт в открытом окне. true, если кука сессии появилась. */
export async function waitForManualLogin(context: BrowserContext, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await sessionCookie(context)) return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

export type SessionEvent = 'login' | 'login_timeout' | 'expired' | 'session_seen';

/** Записать событие сессии в session-log.jsonl вместе со сроком жизни куки, чтобы измерить реальный срок. */
export async function logSessionEvent(context: BrowserContext, event: SessionEvent, extra: Record<string, unknown> = {}) {
  const cookie = await sessionCookie(context);
  const record = {
    at: new Date().toISOString(),
    event,
    cookieExpires: cookie && cookie.expires > 0 ? new Date(cookie.expires * 1000).toISOString() : null,
    ...extra,
  };
  await mkdir(dirname(config.sessionLog), { recursive: true });
  await appendFile(config.sessionLog, JSON.stringify(record) + '\n');
}

// ───────────── вход по QR через Telegram ─────────────

const QR_MAX_SENDS = 5;
const QR_ERR_EXPIRED = 60020; // «二维码已过期，请重新扫码»

const QR_MARGIN = 16; // белое поле вокруг QR, без него сканер хуже ловит код

/**
 * Снимок QR для Telegram. Окно под Xvfb ниже страницы входа, и обычный скриншот обрезает код,
 * поэтому ищем самый крупный квадратный canvas/img (это QR), прокручиваем к нему и снимаем с полем.
 * Не нашли — вся страница целиком.
 */
export async function qrScreenshot(page: Page): Promise<Buffer> {
  const box = await page.evaluate(() => {
    let best: Element | null = null;
    let bestSide = 0;
    for (const el of document.querySelectorAll('canvas, img')) {
      const r = el.getBoundingClientRect();
      const side = Math.min(r.width, r.height);
      if (side >= 100 && Math.abs(r.width - r.height) <= 4 && side > bestSide) [best, bestSide] = [el, side];
    }
    if (!best) return null;
    best.scrollIntoView({ block: 'center', inline: 'center' });
    const r = best.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  if (!box) return page.screenshot({ fullPage: true });
  const x = Math.max(0, box.x - QR_MARGIN);
  const y = Math.max(0, box.y - QR_MARGIN);
  return page.screenshot({ clip: { x, y, width: box.x + box.width + QR_MARGIN - x, height: box.y + box.height + QR_MARGIN - y } });
}

type PhotoBot ={ send(text: string): Promise<void>; sendPhoto(png: Buffer, caption: string): Promise<void> };

/**
 * Открыть страницу входа, нажать «扫码登录» и присылать QR в Telegram, пока не войдём.
 * QR живёт около минуты: на истёкший код (check_qr_code → 60020) открываем страницу заново.
 * Успех — check_qr_code вернул result: true или появилась новая кука PDDAccessToken.
 */
export async function qrLogin(page: Page, bot: PhotoBot, opts: { timeoutMs: number }): Promise<boolean> {
  const context = page.context();
  const initialToken = (await sessionCookie(context))?.value;
  let qrUrl: string | undefined;
  let fresh = false;
  let expired = false;
  let confirmed = false;

  const onResponse = async (res: import('playwright').Response) => {
    const url = res.url();
    if (!url.includes('/proxy/api/api/cupid/')) return;
    try {
      const body = (await res.json()) as { data?: string; result?: boolean; error_code?: number };
      if (url.includes('query_qr_code') && typeof body.data === 'string') {
        qrUrl = body.data;
        fresh = true;
      } else if (url.includes('check_qr_code')) {
        if (body.error_code === QR_ERR_EXPIRED) expired = true;
        if (body.result === true) confirmed = true;
      }
    } catch {
      // не JSON
    }
  };
  page.on('response', onResponse);

  const openQr = async () => {
    await page.goto(`${PDD_ORIGIN}/login.html`, { waitUntil: 'domcontentloaded' });
    await new Promise((r) => setTimeout(r, 1500 + Math.random() * 2000));
    await page.getByText('扫码登录', { exact: true }).click();
  };

  try {
    await openQr();
    let sent = 0;
    const deadline = Date.now() + opts.timeoutMs;
    while (Date.now() < deadline) {
      const token = (await sessionCookie(context))?.value;
      if (confirmed || (token && token !== initialToken)) {
        await page.waitForTimeout(3000); // дать странице дописать куки после подтверждения
        await logSessionEvent(context, 'login', { via: 'qr', qrSent: sent });
        await bot.send('Вход в PDD выполнен ✅');
        return true;
      }
      if (fresh && qrUrl) {
        fresh = false;
        if (sent >= QR_MAX_SENDS) break;
        await page.waitForTimeout(1000); // QR дорисовывается
        sent++;
        // Ссылку из QR (down_scan.html) не шлём: её понимает только сканер приложения, браузер не откроет.
        await bot.sendPhoto(
          await qrScreenshot(page),
          `Вход в PDD (${sent}/${QR_MAX_SENDS}). Pinduoduo на телефоне → значок сканера справа вверху → наведи на этот QR. Код живёт около минуты, новый пришлю сам.`,
        );
      }
      if (expired) {
        expired = false;
        if (sent >= QR_MAX_SENDS) break;
        await openQr();
      }
      await page.waitForTimeout(2000);
    }
    await logSessionEvent(context, 'login_timeout', { via: 'qr' });
    await bot.send('QR-вход в PDD не удался: время вышло. Команда /login — попробовать снова.');
    return false;
  } finally {
    page.off('response', onResponse);
  }
}
