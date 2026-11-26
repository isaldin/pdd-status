/**
 * Пункт выдачи из шагов логистики. Достоверный ПВЗ — из шага «прибыла» (IN_CABINET): по дороге Kimigo
 * может перенаправить посылку, и шаг «в пути в kimigo-…» называет другой пункт (видели 10001 → 10002).
 */
import type { OrderState, Step } from './model.js';
import { ruPart } from './parse.js';

export type Pvz = { code?: string; address?: string; phone?: string; plannedCode?: string };

const ARRIVED = /прибыла в \[?(kimigo-\d+)\]?/i;
const PLANNED = /в пути в \[?(kimigo-\d+)\]?/i;
const clean = (s: string) => s.replace(/[\u200b\u00a0]/g, ' ').replace(/\s+/g, ' ').trim();
/** Без области, города и района: в своём городе важна улица. */
const shortAddress = (s: string) =>
  clean(s)
    .split(',')
    .map((p) => p.trim())
    .filter((p) => !/область$|^город\s|район$/i.test(p))
    .join(', ');

export function pvzInfo(o: Pick<OrderState, 'timeline' | 'latestStep'>): Pvz | null {
  const steps: Step[] = [...(o.timeline ?? [])];
  if (o.latestStep && !steps.some((s) => s.text === o.latestStep!.text)) steps.push(o.latestStep);
  const ru = steps.map((s) => ruPart(s.text));

  const ai = ru.findLastIndex((t) => ARRIVED.test(t));
  const before = ai >= 0 ? ru.slice(0, ai) : ru;
  const planned = before.map((t) => PLANNED.exec(t)?.[1]).filter(Boolean).at(-1);

  if (ai < 0) return planned ? { plannedCode: planned } : null;
  const text = ru[ai]!;
  const out: Pvz = { code: ARRIVED.exec(text)![1]! };
  const address = /Адрес:\s*\[([^\]]+)\]/i.exec(text)?.[1];
  const phone = /телефон:\s*\[([^\]]+)\]/i.exec(text)?.[1];
  if (address) out.address = shortAddress(address);
  if (phone) out.phone = clean(phone);
  if (planned && planned !== out.code) out.plannedCode = planned;
  return out;
}
