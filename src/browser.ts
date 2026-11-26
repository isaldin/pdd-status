import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { arch, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { chromium, devices, type BrowserContext, type Page } from 'playwright';
import { config } from './config.js';

const DEVICE = 'Pixel 7';
const ANDROID_VERSION = '14';
const LOCALE = 'zh-CN';
const ACCEPT_LANGUAGE = 'zh-CN,zh';

// ───────────── lock ─────────────

export class ProfileBusyError extends Error {
  constructor(pid: number) {
    super(`Профиль уже занят процессом ${pid}`);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * В lock пишем «PID id-процесса». Одного PID мало: под `init: true` после SIGKILL контейнера новый
 * процесс получает тот же PID, и lock убитого выглядел бы живым навсегда.
 */
const INSTANCE = randomUUID();
const OWN = `${process.pid} ${INSTANCE}`;

function acquireLock(lockFile: string): () => void {
  mkdirSync(dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockFile, OWN, { flag: 'wx' });
      const release = () => {
        process.off('exit', release);
        try {
          if (readFileSync(lockFile, 'utf8') === OWN) unlinkSync(lockFile);
        } catch {
          // lock уже удалён
        }
      };
      process.on('exit', release);
      return release;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const [pidText, instance] = readFileSync(lockFile, 'utf8').split(' ');
      const pid = Number(pidText);
      const holder = pid === process.pid ? instance === INSTANCE : pid > 0 && isAlive(pid);
      if (holder) throw new ProfileBusyError(pid);
      unlinkSync(lockFile); // протухший lock
    }
  }
  throw new Error('Не удалось взять lock профиля');
}

/** Выполнить fn с эксклюзивным доступом к профилю. Бросает ProfileBusyError, если профиль занят. */
export async function withProfileLock<T>(fn: () => Promise<T>, lockFile = config.lockFile): Promise<T> {
  const release = acquireLock(lockFile);
  try {
    return await fn();
  } finally {
    release();
  }
}

// ───────────── браузер ─────────────

/**
 * Chrome держит свой замок профиля (симлинки Singleton*) с hostname и PID. После перезапуска
 * контейнера hostname другой, и Chrome отказывается открывать профиль («in use on another computer»).
 * От параллельного запуска защищает наш profile.lock, поэтому чужие замки Chrome просто удаляем.
 */
export function clearStaleChromeLocks(profileDir: string) {
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) rmSync(join(profileDir, name), { force: true });
}

function channel(): string | undefined {
  // Google Chrome не выпускается для linux/arm64
  return platform() === 'linux' && arch() === 'arm64' ? undefined : 'chrome';
}

type Brand = { brand: string; version: string };

/**
 * Реальные бренды client hints этого браузера. Берём их у самого браузера,
 * чтобы GREASE-бренд и версии совпадали с настоящими. userAgentData есть
 * только в secure context, поэтому открываем подставленную страницу на localhost
 * (route отвечает сам, в сеть запрос не уходит).
 */
async function readRealBrands(page: Page): Promise<{ brands: Brand[]; fullVersionList: Brand[] }> {
  const probeUrl = 'http://localhost/__pdd_status_probe';
  await page.route(probeUrl, (r) => r.fulfill({ contentType: 'text/html', body: '' }));
  try {
    await page.goto(probeUrl);
    return await page.evaluate(async () => {
      const uad = (navigator as any).userAgentData;
      const { fullVersionList } = await uad.getHighEntropyValues(['fullVersionList']);
      return { brands: uad.brands, fullVersionList };
    });
  } finally {
    await page.unroute(probeUrl);
  }
}

/** UA, navigator.platform и client hints как у Chrome на Android с реальной версией движка. */
async function applyAndroidIdentity(page: Page, real: { brands: Brand[]; fullVersionList: Brand[] }, fullVersion: string) {
  const major = fullVersion.split('.')[0]!;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: `Mozilla/5.0 (Linux; Android ${ANDROID_VERSION}; ${DEVICE}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`,
    acceptLanguage: ACCEPT_LANGUAGE,
    platform: 'Linux armv81',
    userAgentMetadata: {
      brands: real.brands,
      fullVersionList: real.fullVersionList,
      fullVersion,
      platform: 'Android',
      platformVersion: `${ANDROID_VERSION}.0.0`,
      architecture: '',
      model: DEVICE,
      mobile: true,
    },
  });
}

const COMMON_LAUNCH = {
  headless: false,
  // по умолчанию Playwright добавляет --no-sandbox: это видимая плашка и дыра в безопасности
  chromiumSandbox: true,
  locale: LOCALE,
  ignoreDefaultArgs: ['--enable-automation'],
  args: ['--disable-blink-features=AutomationControlled'],
};

export async function launchBrowser(): Promise<{ context: BrowserContext; page: Page }> {
  clearStaleChromeLocks(config.profileDir);
  if (config.deviceMode === 'desktop') {
    // Реальный Chrome как есть: без эмуляции устройства и подмены UA
    const context = await chromium.launchPersistentContext(config.profileDir, {
      ...COMMON_LAUNCH,
      channel: channel(),
      viewport: null,
    });
    return { context, page: context.pages()[0] ?? (await context.newPage()) };
  }

  // userAgent из дескриптора не берём: в нём чужая версия Chrome (см. CLAUDE.md, принцип 4)
  const { userAgent: _ua, defaultBrowserType: _bt, ...device } = devices[DEVICE]!;
  const context = await chromium.launchPersistentContext(config.profileDir, {
    ...device,
    ...COMMON_LAUNCH,
    channel: channel(),
  });

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const cdp = await context.newCDPSession(page);
    const { product } = await cdp.send('Browser.getVersion'); // "Chrome/158.0.8127.36"
    await cdp.detach();
    const fullVersion = product.split('/')[1]!;
    const real = await readRealBrands(page);

    await applyAndroidIdentity(page, real, fullVersion);
    // Для новых вкладок оверрайд ставится с гонкой: работаем в одной вкладке
    context.on('page', (p) => void applyAndroidIdentity(p, real, fullVersion).catch(() => {}));

    return { context, page };
  } catch (e) {
    await context.close();
    throw e;
  }
}

export function humanPause(minMs = 1500, maxMs = 4000): Promise<void> {
  return new Promise((r) => setTimeout(r, minMs + Math.random() * (maxMs - minMs)));
}
