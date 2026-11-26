/**
 * OpenRouter: этап посылки по тексту логистики и короткое русское название товара.
 * Никогда не бросает: при любой ошибке возвращает null, проверка продолжается без AI.
 * Кеш по sha256 текста: один и тот же шаг или название уходит в модель один раз.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from './config.js';
import type { Stage, Step } from './model.js';

export type AiStage = Exclude<Stage, 'received' | 'closed' | 'awaiting_shipment'>;
export type StepVerdict = { stage: AiStage; summaryRu: string };

export type AiOpts = {
  fetchFn?: typeof fetch;
  cacheFile?: string;
  apiKey?: string;
  models?: [string, string];
  timeoutMs?: number;
};

const AI_STAGES: AiStage[] = ['china', 'warehouse', 'international', 'to_pvz', 'pickup'];
const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const TITLE_MAX = 40;

// ───────────── кеш ─────────────

const caches = new Map<string, Record<string, unknown>>();

function loadCache(file: string): Record<string, unknown> {
  let c = caches.get(file);
  if (!c) {
    try {
      c = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      c = {};
    }
    caches.set(file, c);
  }
  return c;
}

function saveCache(file: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(caches.get(file) ?? {}));
  renameSync(`${file}.tmp`, file);
}

const key = (kind: 'step' | 'title', input: string) => createHash('sha256').update(`${kind}\n${input}`).digest('hex');

// ───────────── промпты ─────────────

const STEP_SYSTEM = `Ты разбираешь шаги логистики посылок с Pinduoduo, которые едут покупателю в Казахстан.
Маршрут посылки:
1. china — продавец отправил, посылка едет курьером по Китаю к складу консолидатора. Пример: «已揽收», «运输中» без упоминания 集运, «快件已发往…». «派送中» с китайским курьером — это доставка на склад в Китае, а не в пункт выдачи.
2. warehouse — посылка на складе консолидатора в Китае (阿尔法集运, 贝塔集运 и т.п.), её принимают, взвешивают, упаковывают. Сюда же транзитный склад PDD (拼多多中转仓, 多多仓). Пример: «已签收，集运仓已入库», «Посылка поступила на склад консолидации», «Посылка прибыла на транзитный склад».
3. international — посылка ушла со склада консолидатора и ещё не выпущена таможней Казахстана: едет на таможенный склад, проходит таможню Китая, едет в Казахстан, прибыла в Алматы (阿拉木图) и ждёт казахстанской таможни. Пример: «Ваша посылка отправлена на склад таможенного контроля», «загружена в транспортное средство на складе таможенного контроля», «Посылка отправлена, направление: Алматы», «Посылка прибыла на Алматы».
4. to_pvz — таможня Казахстана пройдена, посылку везёт местная служба или курьер в пункт выдачи (kimigo). Пример: «Посылка прибыла на склад, скоро местная компания осуществит доставку по Казахстану», «Ваша посылка в пути в kimigo-10001».
5. pickup — посылка лежит в пункте выдачи и ждёт получателя. Пример: «待取件», «Ваша посылка прибыла в [kimigo-10002]».
Текст бывает на китайском, казахском и русском одновременно (части разделены «|»).
Определи этап ПОСЛЕДНЕГО шага (предыдущие даны для контекста) и напиши summaryRu — одну короткую фразу по-русски (до 60 символов) о том, что сейчас происходит с посылкой, без телефонов и кодов.`;

const TITLE_SYSTEM = `Сократи название товара с Pinduoduo до короткого понятного русского названия, до ${TITLE_MAX} символов: что это за вещь, без маркетинга, размеров и комплектаций. Пример: «Electric Cleaning Brush, Multifunctional Mini Handheld Model for Home» → «Электрощётка для уборки».`;

const STEP_SCHEMA = {
  type: 'object',
  properties: { stage: { type: 'string', enum: AI_STAGES }, summaryRu: { type: 'string' } },
  required: ['stage', 'summaryRu'],
  additionalProperties: false,
};
const TITLE_SCHEMA = {
  type: 'object',
  properties: { titleRu: { type: 'string' } },
  required: ['titleRu'],
  additionalProperties: false,
};

// ───────────── вызов ─────────────

async function complete(system: string, user: string, schemaName: string, schema: object, o: AiOpts): Promise<unknown> {
  const apiKey = o.apiKey ?? config.openrouterKey;
  if (!apiKey) return null;
  try {
    const res = await (o.fetchFn ?? fetch)(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        models: o.models ?? [config.aiModel, config.aiFallbackModel],
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        response_format: { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema } },
        temperature: 0,
      }),
      signal: AbortSignal.timeout(o.timeoutMs ?? 30_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return JSON.parse(data.choices?.[0]?.message?.content ?? '');
  } catch (e) {
    console.warn(`AI (${schemaName}) не ответил:`, (e as Error).message);
    return null;
  }
}

function asVerdict(v: unknown): StepVerdict | null {
  if (typeof v !== 'object' || v === null) return null;
  const { stage, summaryRu } = v as Record<string, unknown>;
  if (!AI_STAGES.includes(stage as AiStage) || typeof summaryRu !== 'string' || !summaryRu.trim()) return null;
  return { stage: stage as AiStage, summaryRu: summaryRu.trim() };
}

/** Этап по последнему шагу (последний элемент steps), до 3 предыдущих идут как контекст. */
export async function classifyStep(steps: Step[], o: AiOpts = {}): Promise<StepVerdict | null> {
  const current = steps.at(-1);
  if (!current) return null;
  const file = o.cacheFile ?? config.aiCacheFile;
  const cache = loadCache(file);
  const k = key('step', current.text);
  const cached = asVerdict(cache[k]);
  if (cached) return cached;

  const context = steps.slice(-4, -1).map((s) => `${s.time} ${s.text}`);
  const user = `${context.length ? `Предыдущие шаги:\n${context.join('\n')}\n\n` : ''}Последний шаг:\n${current.time} ${current.text}`;
  const verdict = asVerdict(await complete(STEP_SYSTEM, user, 'step_stage', STEP_SCHEMA, o));
  if (verdict) {
    cache[k] = verdict;
    saveCache(file);
  }
  return verdict;
}

/** Синхронно: вердикт из кеша, если этот текст уже классифицировали. */
export function peekStepVerdict(text: string, o: Pick<AiOpts, 'cacheFile'> = {}): StepVerdict | undefined {
  return asVerdict(loadCache(o.cacheFile ?? config.aiCacheFile)[key('step', text)]) ?? undefined;
}

/** Короткое русское название товара (до 40 символов). */
export async function shortTitle(titleOrig: string, o: AiOpts = {}): Promise<string | null> {
  if (!titleOrig.trim()) return null;
  const file = o.cacheFile ?? config.aiCacheFile;
  const cache = loadCache(file);
  const k = key('title', titleOrig);
  if (typeof cache[k] === 'string') return cache[k] as string;

  const r = await complete(TITLE_SYSTEM, titleOrig, 'short_title', TITLE_SCHEMA, o);
  const raw = typeof r === 'object' && r !== null ? (r as Record<string, unknown>).titleRu : undefined;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const title = raw.trim().slice(0, TITLE_MAX).trimEnd();
  cache[k] = title;
  saveCache(file);
  return title;
}
