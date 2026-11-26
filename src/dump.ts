/**
 * Этап 0, discovery. Сохраняет всё сырое в data/debug/<run>/:
 *   responses/NNN-<path>.json    все JSON-ответы доменов PDD (включая /proxy/api/...)
 *   snapshots/NNN-<name>.*       URL, window.rawData, нестандартные глобальные переменные, HTML, скриншот
 *
 * npm run dump               страница заказов из ORDERS_URL
 * npm run dump -- <url>      другая стартовая страница
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Page, Response } from 'playwright';
import { humanPause, launchBrowser, ProfileBusyError, withProfileLock } from './browser.js';
import { config } from './config.js';
import { isLoggedIn, logSessionEvent, looksLikeLoginPage, waitForManualLogin } from './session.js';

const PDD_HOST = /(^|\.)(yangkeduo|pinduoduo)\.com$/;
const LOGIN_TIMEOUT_MS = 10 * 60_000;

const runDir = join(config.debugDir, new Date().toISOString().replace(/[:.]/g, '-'));
const responsesDir = join(runDir, 'responses');
const snapshotsDir = join(runDir, 'snapshots');

const slug = (s: string) => s.replace(/^\/+/, '').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'root';
const seq = (n: number) => String(n).padStart(3, '0');

let responseCount = 0;
async function saveResponse(res: Response) {
  const url = new URL(res.url());
  if (!PDD_HOST.test(url.hostname)) return;
  const contentType = res.headers()['content-type'] ?? '';
  if (!url.pathname.startsWith('/proxy/api') && !contentType.includes('json')) return;

  let text: string;
  try {
    text = await res.text();
  } catch {
    return; // у редиректов и прерванных запросов нет тела
  }
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // не JSON, сохраняем как есть
  }
  const file = `${seq(++responseCount)}-${slug(url.pathname)}.json`;
  const record = {
    url: res.url(),
    method: res.request().method(),
    status: res.status(),
    at: new Date().toISOString(),
    postData: res.request().postData(),
    body,
  };
  await writeFile(join(responsesDir, file), JSON.stringify(record, null, 2));
  console.log(`  ← ${res.status()} ${url.pathname}  →  responses/${file}`);
}

let snapshotCount = 0;
async function snapshot(page: Page, name: string) {
  const base = join(snapshotsDir, `${seq(++snapshotCount)}-${slug(name)}`);
  const data = await page.evaluate(() => {
    // глобальные переменные страницы — это ключи window, которых нет в чистом iframe
    const iframe = document.createElement('iframe');
    iframe.style.display = 'none';
    document.documentElement.appendChild(iframe);
    const standard = new Set(Object.keys(iframe.contentWindow!));
    iframe.remove();
    const globals = Object.keys(window).filter((k) => !standard.has(k));
    const w = window as any;
    const rawData = w.rawData === undefined ? '__undefined__' : w.rawData;
    return { url: location.href, title: document.title, globals, rawData };
  });
  await writeFile(`${base}.json`, JSON.stringify({ at: new Date().toISOString(), ...data }, null, 2));
  await writeFile(`${base}.html`, await page.content());
  await page.screenshot({ path: `${base}.png` });

  const rawState = data.rawData === null ? 'null (возможен бан IP!)' : data.rawData === '__undefined__' ? 'нет' : 'есть';
  console.log(`📸 ${base}.{json,html,png}\n   url: ${data.url}\n   rawData: ${rawState}\n   globals: ${data.globals.join(', ') || '—'}`);
}

async function scroll(page: Page, times: number) {
  for (let i = 0; i < times; i++) {
    await page.mouse.wheel(0, 600 + Math.random() * 600);
    await humanPause();
  }
}

async function run(startUrl: string) {
  await mkdir(responsesDir, { recursive: true });
  await mkdir(snapshotsDir, { recursive: true });
  console.log(`Дамп в ${runDir}`);

  const { context, page } = await launchBrowser();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    context.on('response', (res) => void saveResponse(res).catch((e) => console.warn('  ! ответ не сохранён:', e.message)));

    await page.goto(startUrl, { waitUntil: 'domcontentloaded' });
    await humanPause();

    if (!(await isLoggedIn(page))) {
      await snapshot(page, looksLikeLoginPage(page.url()) ? 'login' : 'not-logged-in');
      console.log('\nСессии нет. Войдите в открытом окне (по возможности через QR). Жду до 10 минут…');
      const ok = await waitForManualLogin(context, LOGIN_TIMEOUT_MS);
      await logSessionEvent(context, ok ? 'login' : 'login_timeout', { via: 'manual', from: 'dump' });
      if (!ok) {
        console.log('Вход не дождался, выхожу.');
        return;
      }
      await humanPause();
      await page.goto(startUrl, { waitUntil: 'domcontentloaded' });
      await humanPause();
    } else {
      await logSessionEvent(context, 'session_seen', { from: 'dump' });
    }

    await snapshot(page, 'start');
    const scrolls = Math.min(3, config.maxScrolls);
    console.log(`Скроллю ${scrolls} раза, чтобы поймать подгрузку…`);
    await scroll(page, scrolls);
    await snapshot(page, 'start-scrolled');

    console.log('\nОткрывайте в окне нужные страницы (детали заказа, логистика).');
    console.log('Enter — снимок текущей страницы, s — проскроллить, q — выход.');
    for (;;) {
      const cmd = (await rl.question('> ')).trim().toLowerCase();
      if (cmd === 'q') break;
      if (cmd === 's') await scroll(page, 2);
      else await snapshot(page, new URL(page.url()).pathname);
    }
  } finally {
    rl.close();
    await context.close();
    console.log(`Готово. Ответов: ${responseCount}, снимков: ${snapshotCount}. Папка: ${runDir}`);
  }
}

try {
  await withProfileLock(() => run(process.argv[2] || config.ordersUrl));
} catch (e) {
  if (e instanceof ProfileBusyError) console.error(e.message);
  else throw e;
  process.exitCode = 1;
}
