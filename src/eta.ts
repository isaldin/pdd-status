/** Прогноз прибытия по своей истории: сколько обычно длится каждый этап (25-й и 75-й перцентили). */
import type { OrderState, Stage, Step } from './model.js';

const DAY_MS = 86_400_000;
const ROUTE = ['china', 'warehouse', 'international', 'to_pvz', 'pickup'] as const;
type RouteStage = (typeof ROUTE)[number];
export type TimedStage = Exclude<RouteStage, 'pickup'>;
const TIMED: TimedStage[] = ['china', 'warehouse', 'international', 'to_pvz'];
const MIN_SAMPLES = 5;

export type StageStats = Record<TimedStage, { p25: number; p75: number; n: number }>;
export type Forecast = { minDays: number; maxDays: number; from: string; to: string };

const isRoute = (s: Stage | null): s is RouteStage => s !== null && (ROUTE as readonly string[]).includes(s);

/** Когда посылка впервые вошла в каждый этап маршрута. china — не позже даты отправки продавцом. */
export function stageEntries(o: OrderState, stageOf: (s: Step) => Stage | null): Partial<Record<Stage, string>> {
  const out: Partial<Record<Stage, string>> = {};
  for (const step of o.timeline ?? []) {
    const s = stageOf(step);
    if (isRoute(s) && !out[s]) out[s] = step.time;
  }
  if (o.shippingTime && (!out.china || o.shippingTime < out.china)) out.china = o.shippingTime;
  return out;
}

function percentile(sorted: number[], p: number): number {
  const i = p * (sorted.length - 1);
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (i - lo);
}

/** Длительности этапов по посылкам, дошедшим до ПВЗ (по ленте). */
export function stageStats(orders: OrderState[], stageOf: (s: Step) => Stage | null): StageStats {
  const samples: Record<TimedStage, number[]> = { china: [], warehouse: [], international: [], to_pvz: [] };
  for (const o of orders) {
    if (!o.timeline?.length) continue;
    const e = stageEntries(o, stageOf);
    if (!e.pickup) continue;
    for (const [i, s] of TIMED.entries()) {
      const start = e[s];
      const end = ROUTE.slice(i + 1).map((n) => e[n]).find(Boolean);
      if (start && end) samples[s].push((Date.parse(end) - Date.parse(start)) / DAY_MS);
    }
  }
  const stats = {} as StageStats;
  for (const s of TIMED) {
    const sorted = samples[s].sort((a, b) => a - b);
    stats[s] = sorted.length
      ? { p25: percentile(sorted, 0.25), p75: percentile(sorted, 0.75), n: sorted.length }
      : { p25: 0, p75: 0, n: 0 };
  }
  return stats;
}

/**
 * Прогноз для посылки в пути. null — этап не из маршрута или по какому-то из оставшихся этапов
 * меньше 5 наблюдений. С stageOf время в текущем этапе считается по ленте, иначе по stageSince.
 */
export function forecast(o: OrderState, stats: StageStats, now: Date, stageOf?: (s: Step) => Stage | null): Forecast | null {
  const cur = TIMED.indexOf(o.stage as TimedStage);
  if (cur < 0) return null;
  const remaining = TIMED.slice(cur);
  if (remaining.some((s) => stats[s].n < MIN_SAMPLES)) return null;

  const since = (stageOf && stageEntries(o, stageOf)[o.stage]) || o.stageSince;
  const elapsed = (now.getTime() - Date.parse(since)) / DAY_MS;
  const [first, ...rest] = remaining.map((s) => stats[s]);
  const low = Math.max(0, first!.p25 - elapsed) + rest.reduce((a, s) => a + s.p25, 0);
  const high = (elapsed > first!.p75 ? 1 : first!.p75 - elapsed) + rest.reduce((a, s) => a + s.p75, 0);

  const minDays = Math.max(1, Math.floor(low));
  const maxDays = Math.max(minDays, Math.ceil(high));
  const day = (d: number) => new Date(now.getTime() + d * DAY_MS).toISOString().slice(0, 10);
  return { minDays, maxDays, from: day(minDays), to: day(maxDays) };
}
