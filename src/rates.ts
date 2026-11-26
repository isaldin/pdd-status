/** Курс CNY→KZT с RSS Национального банка РК, раз в сутки, с кешем в rates.json. */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { config } from './config.js';

const NBK_URL = 'https://nationalbank.kz/rss/get_rates.cfm?fdate=';

/** Тенге за 1 юань из XML НБ РК: description / quant. */
export function parseNbkCny(xml: string): number | null {
  for (const item of xml.match(/<item>[\s\S]*?<\/item>/g) ?? []) {
    if (!/<title>\s*CNY\s*<\/title>/.test(item)) continue;
    const desc = Number(/<description>\s*([\d.]+)\s*<\/description>/.exec(item)?.[1]);
    const quant = Number(/<quant>\s*(\d+)\s*<\/quant>/.exec(item)?.[1] ?? 1);
    if (!(desc > 0) || !(quant > 0)) return null;
    return Math.round((desc / quant) * 10000) / 10000;
  }
  return null;
}

/** Сумма в фэнях → тенге целыми, группы разрядов через узкий неразрывный пробел. */
export function formatKzt(fen: number, rate: number): string {
  return String(Math.round((fen / 100) * rate)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

/** Дата в Алматы (UTC+5): [YYYY-MM-DD, DD.MM.YYYY]. */
function almatyDate(now: Date): [string, string] {
  const iso = new Date(now.getTime() + 5 * 3600_000).toISOString().slice(0, 10);
  const [y, m, d] = iso.split('-');
  return [iso, `${d}.${m}.${y}`];
}

type Cache = { date: string; cny: number };

async function readCache(file: string): Promise<Cache | null> {
  try {
    const c = JSON.parse(await readFile(file, 'utf8')) as Cache;
    return typeof c.cny === 'number' && typeof c.date === 'string' ? c : null;
  } catch {
    return null;
  }
}

export async function getCnyRate(
  now: Date,
  opts: { file?: string; fetchFn?: typeof fetch } = {},
): Promise<number | null> {
  const file = opts.file ?? config.ratesFile;
  const fetchFn = opts.fetchFn ?? fetch;
  const [today, nbkDate] = almatyDate(now);
  const cached = await readCache(file);
  if (cached?.date === today) return cached.cny;
  try {
    const res = await fetchFn(NBK_URL + nbkDate, { signal: AbortSignal.timeout(15_000) });
    const cny = res.ok ? parseNbkCny(await res.text()) : null;
    if (cny === null) throw new Error(`НБ РК: нет курса CNY (HTTP ${res.status})`);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify({ date: today, cny }));
    await rename(`${file}.tmp`, file);
    return cny;
  } catch (e) {
    console.warn('Курс CNY не получен:', (e as Error).message);
    return cached?.cny ?? null;
  }
}
