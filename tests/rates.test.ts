import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { formatKzt, getCnyRate, parseNbkCny } from '../src/rates.js';

const xml = (cnyDesc: string, quant: string) => `<?xml version="1.0" encoding="utf-8"?>
<rates>
  <date>22.11.2026</date>
  <item><fullname>АВСТРАЛИЙСКИЙ ДОЛЛАР</fullname><title>AUD</title><description>303.03</description><quant>1</quant></item>
  <item><fullname>ЮАНЬ</fullname><title>CNY</title><description>${cnyDesc}</description><quant>${quant}</quant><index></index></item>
</rates>`;

test('parses CNY rate, divided by quant', () => {
  assert.equal(parseNbkCny(xml('68.12', '1')), 68.12);
  assert.equal(parseNbkCny(xml('681.2', '10')), 68.12);
});

test('missing CNY → null', () => {
  assert.equal(parseNbkCny('<rates><item><title>AUD</title><description>303.03</description><quant>1</quant></item></rates>'), null);
  assert.equal(parseNbkCny('not xml'), null);
});

test('formatKzt rounds to whole tenge with narrow-space groups', () => {
  assert.equal(formatKzt(3177, 68.12), '2 164');
  assert.equal(formatKzt(2972, 68.12), '2 025');
  assert.equal(formatKzt(100, 68.12), '68');
  assert.equal(formatKzt(200000, 68.12), '136 240');
});

const okFetch = (body: string, urls: string[] = []) =>
  (async (url: string | URL) => {
    urls.push(String(url));
    return new Response(body, { status: 200 });
  }) as typeof fetch;
const failFetch = (async () => {
  throw new Error('network down');
}) as typeof fetch;

test('fetches NBK for today (Almaty date) and caches', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'rates-')), 'rates.json');
  const urls: string[] = [];
  const now = new Date('2026-11-22T20:30:00Z'); // 23.11 01:30 в Алматы (UTC+5)
  assert.equal(await getCnyRate(now, { file, fetchFn: okFetch(xml('68.12', '1'), urls) }), 68.12);
  assert.deepEqual(urls, ['https://nationalbank.kz/rss/get_rates.cfm?fdate=23.11.2026']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { date: '2026-11-23', cny: 68.12 });
  // тот же день: из кеша, без запроса
  assert.equal(await getCnyRate(now, { file, fetchFn: failFetch }), 68.12);
});

test('fetch error uses stale cache, no cache → null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rates-'));
  const file = join(dir, 'rates.json');
  writeFileSync(file, JSON.stringify({ date: '2026-11-01', cny: 67.5 }));
  assert.equal(await getCnyRate(new Date('2026-11-22T10:00:00Z'), { file, fetchFn: failFetch }), 67.5);
  assert.equal(await getCnyRate(new Date('2026-11-22T10:00:00Z'), { file: join(dir, 'none.json'), fetchFn: failFetch }), null);
});
