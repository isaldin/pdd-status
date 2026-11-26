/**
 * Сравнение моделей OpenRouter на реальных шагах логистики из последнего дампа data/debug/*.
 * Классифицирует только шаги, которые не решают правила. Кеш у каждой модели свой и временный.
 * Запуск: npm run compare-models [-- модель1 модель2 ...]  (по умолчанию AI_MODEL и AI_FALLBACK_MODEL)
 * Результат: таблица в консоли и data/debug/model-compare.json (содержит тексты логистики, не коммитить).
 */
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyStep } from '../src/ai.js';
import { config } from '../src/config.js';
import type { ScrapedOrder, Step } from '../src/model.js';
import { parseShipping } from '../src/parse.js';
import { ruleStage } from '../src/stages.js';

const models = process.argv.slice(2).length ? process.argv.slice(2) : [config.aiModel, config.aiFallbackModel];
const runs = readdirSync(config.debugDir).filter((d) => /^\d{4}-/.test(d)).sort();
const run = runs.at(-1);
if (!run) throw new Error(`Нет дампов в ${config.debugDir}`);
const dir = join(config.debugDir, run, 'responses');

const shipped = { pddStatus: 3, shippingTime: '2000-01-01T00:00:00.000Z' } as ScrapedOrder;
/** текст шага → до 4 шагов с контекстом (последний — сам шаг) */
const cases = new Map<string, Step[]>();
for (const f of readdirSync(dir)) {
  const raw: unknown = JSON.parse(readFileSync(join(dir, f), 'utf8'));
  const body = (raw as { body?: unknown }).body ?? raw;
  if (f.endsWith('_shipping.json')) {
    const steps = parseShipping(body);
    steps.forEach((s, i) => {
      if (!ruleStage(shipped, [s]) && !cases.has(s.text)) cases.set(s.text, steps.slice(Math.max(0, i - 3), i + 1));
    });
  } else if (f.includes('express_track_latest')) {
    const r = (body as { result?: { info?: string; status?: string } }).result;
    const s: Step = { time: '2000-01-01T00:00:00.000Z', text: r?.info ?? '', code: r?.status };
    if (s.text && !ruleStage(shipped, [s]) && !cases.has(s.text)) cases.set(s.text, [s]);
  }
}

console.log(`Дамп ${run}: шагов для AI ${cases.size}, модели: ${models.join(', ')}\n`);
const rows: Record<string, string>[] = [...cases.keys()].map((text) => ({ text }));
for (const m of models) {
  const cacheFile = join(mkdtempSync(join(tmpdir(), 'cmp-')), 'cache.json');
  const started = Date.now();
  let failed = 0;
  await Promise.all(
    [...cases.values()].map(async (steps, i) => {
      const v = await classifyStep(steps, { models: [m, m], cacheFile });
      if (!v) failed++;
      rows[i]![m] = v ? `${v.stage}: ${v.summaryRu}` : 'ОШИБКА';
    }),
  );
  console.log(`${m}: ${((Date.now() - started) / 1000).toFixed(1)} с, без ответа ${failed}`);
}

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s).padEnd(n);
console.log(`\n${short('шаг', 60)} | ${models.map((m) => short(m, 44)).join(' | ')}`);
for (const r of rows) {
  const stages = models.map((m) => r[m]!.split(':')[0]);
  const mark = new Set(stages).size > 1 ? '≠' : ' ';
  console.log(`${mark}${short(r.text!.replace(/\s+/g, ' '), 59)} | ${models.map((m) => short(r[m]!, 44)).join(' | ')}`);
}
writeFileSync(join(config.debugDir, 'model-compare.json'), JSON.stringify(rows, null, 2));
