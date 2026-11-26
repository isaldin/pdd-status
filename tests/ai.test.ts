import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { classifyStep, peekStepVerdict, shortTitle } from '../src/ai.js';
import type { Step } from '../src/model.js';

const cacheFile = () => join(mkdtempSync(join(tmpdir(), 'ai-')), 'ai-cache.json');

const step = (text: string): Step => ({ time: '2026-11-21T10:15:48.000Z', text });
const CUSTOMS = '运输中 | 贝塔集运：Сәлемдемеңіз ... | Ваша посылка отправлена на склад таможенного контроля';

type Call = { url: string; body: any };
function mockFetch(content: string | (() => Response), calls: Call[] = []) {
  return (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    if (typeof content === 'function') return content();
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  }) as typeof fetch;
}

test('classifyStep returns the verdict from the model JSON', async () => {
  const v = await classifyStep([step(CUSTOMS)], {
    cacheFile: cacheFile(), apiKey: 'k',
    fetchFn: mockFetch('{"stage":"international","summaryRu":"Едет на таможенный склад"}'),
  });
  assert.deepEqual(v, { stage: 'international', summaryRu: 'Едет на таможенный склад' });
});

test('request: both models, strict json schema, current step last in prompt', async () => {
  const calls: Call[] = [];
  await classifyStep([step('Посылка принята складом'), step(CUSTOMS)], {
    cacheFile: cacheFile(), apiKey: 'k',
    fetchFn: mockFetch('{"stage":"international","summaryRu":"x"}', calls),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.deepEqual(calls[0]!.body.models, ['deepseek/deepseek-v4.1-flash', 'qwen/qwen3.7-flash']);
  assert.equal(calls[0]!.body.response_format.type, 'json_schema');
  assert.equal(calls[0]!.body.temperature, 0);
  const user = calls[0]!.body.messages.at(-1).content as string;
  assert.ok(user.indexOf('Посылка принята складом') < user.indexOf(CUSTOMS));
});

test('second identical call is served from cache; peek sees it', async () => {
  const file = cacheFile();
  const calls: Call[] = [];
  const fetchFn = mockFetch('{"stage":"to_pvz","summaryRu":"Курьер везёт в ПВЗ"}', calls);
  await classifyStep([step('A'), step('Курьер везёт')], { cacheFile: file, apiKey: 'k', fetchFn });
  const again = await classifyStep([step('Курьер везёт')], { cacheFile: file, apiKey: 'k', fetchFn });
  assert.equal(calls.length, 1);
  assert.deepEqual(again, { stage: 'to_pvz', summaryRu: 'Курьер везёт в ПВЗ' });
  assert.deepEqual(peekStepVerdict('Курьер везёт', { cacheFile: file }), again);
  assert.equal(peekStepVerdict('другой текст', { cacheFile: file }), undefined);
});

test('invalid json → null and not cached', async () => {
  const file = cacheFile();
  const calls: Call[] = [];
  assert.equal(await classifyStep([step(CUSTOMS)], { cacheFile: file, apiKey: 'k', fetchFn: mockFetch('not json', calls) }), null);
  await classifyStep([step(CUSTOMS)], { cacheFile: file, apiKey: 'k', fetchFn: mockFetch('not json', calls) });
  assert.equal(calls.length, 2);
});

test('unknown stage value → null', async () => {
  const v = await classifyStep([step(CUSTOMS)], {
    cacheFile: cacheFile(), apiKey: 'k',
    fetchFn: mockFetch('{"stage":"received","summaryRu":"x"}'),
  });
  assert.equal(v, null);
});

test('http 500 → null', async () => {
  const v = await classifyStep([step(CUSTOMS)], {
    cacheFile: cacheFile(), apiKey: 'k',
    fetchFn: mockFetch(() => new Response('boom', { status: 500 })),
  });
  assert.equal(v, null);
});

test('timeout → null', async () => {
  const hang = (async (_u: string | URL, init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof fetch;
  // таймер AbortSignal.timeout не держит event loop, держим его сами на время ожидания
  const keepAlive = setTimeout(() => {}, 5000);
  const v = await classifyStep([step(CUSTOMS)], { cacheFile: cacheFile(), apiKey: 'k', fetchFn: hang, timeoutMs: 50 });
  clearTimeout(keepAlive);
  assert.equal(v, null);
});

test('shortTitle returns Russian title cut to 40 chars and caches', async () => {
  const file = cacheFile();
  const calls: Call[] = [];
  const long = 'Очень длинное название щётки для уборки дома и кухни';
  const fetchFn = mockFetch(JSON.stringify({ titleRu: long }), calls);
  const t = await shortTitle('Electric Cleaning Brush, Multifunctional', { cacheFile: file, apiKey: 'k', fetchFn });
  assert.equal(t, long.slice(0, 40).trimEnd());
  await shortTitle('Electric Cleaning Brush, Multifunctional', { cacheFile: file, apiKey: 'k', fetchFn });
  assert.equal(calls.length, 1);
});

test('no api key → null without request', async () => {
  const calls: Call[] = [];
  const v = await classifyStep([step(CUSTOMS)], { cacheFile: cacheFile(), apiKey: '', fetchFn: mockFetch('{}', calls) });
  assert.equal(v, null);
  assert.equal(calls.length, 0);
});
