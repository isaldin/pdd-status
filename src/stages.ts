/** Этап доставки: правила по однозначным признакам (им можно откатывать этап назад), AI для остального (по AI назад не откатываемся). */
import type { StepVerdict } from './ai.js';
import { STAGE_ORDER, type OrderState, type ScrapedOrder, type Stage, type Step } from './model.js';
import { ruPart } from './parse.js';

const DAY_MS = 86_400_000;
const TERMINAL: Stage[] = ['received', 'closed'];
/** Коды шагов ленты goods_express, по которым этап однозначен (из дампа 2026-11-22). */
const CODE_STAGE: Record<string, Stage> = {
  CREATE: 'awaiting_shipment', CONFIRM: 'awaiting_shipment', PRINT: 'awaiting_shipment',
  PICK: 'awaiting_shipment', CHECK: 'awaiting_shipment', PACKAGE: 'awaiting_shipment',
  INBOUND: 'warehouse', UNPACKING: 'warehouse', FORWARD_PACK_OUT: 'warehouse',
  CLEARANCE_START: 'international', CLEARANCE_FINISH: 'to_pvz', // FINISH — выпуск таможней Казахстана
};

const CYRILLIC = /[А-Яа-яЁё]/;
/**
 * Китайский курьер уже сдал посылку на транзитный склад PDD / консолидатора (бывает с тегом 待取件).
 * Просто «集运仓» в тексте мало: так называются и отделения курьера по дороге к складу.
 */
const TRANSIT_WAREHOUSE = /换单发往目的地|已送达集运仓/;
/** Пункт выдачи Kimigo: «прибыла в [kimigo-…]». */
const AT_PVZ = /прибыла в \[?kimigo/i;
/** После выпуска таможней Казахстана: сортировка, местная служба, Kimigo. */
const AFTER_KZ_RELEASE = /прошла таможенное оформление в Казахстане|отправлена с таможни|отправлена из\s|местная компания|kimigo/i;
const CONSOLIDATOR_WAREHOUSE = /транзитный склад|поступила на склад|отправлена со склада/i;
/** От приёмки консолидатором до выпуска таможней Казахстана (Нур-Жолы и Алматы — пункты таможни). */
const INTERNATIONAL = /таможенн|направление:|Нур-Жол|прибыла на (Алматы|阿拉木图)|^Ваша посылка принята\.?$/i;

export function stageRank(s: Stage): number {
  return s === 'closed' ? 99 : STAGE_ORDER.indexOf(s);
}

/** Самый свежий шаг логистики: из ленты деталей или из track/latest. */
export function currentStep(prev: OrderState | undefined, o: ScrapedOrder): Step | undefined {
  const fromTimeline = prev?.timeline?.at(-1);
  const latest = o.latestStep;
  if (!fromTimeline) return latest;
  if (!latest) return fromTimeline;
  return latest.time >= fromTimeline.time ? latest : fromTimeline;
}

/** Правила, которым не нужно прошлое состояние. null — решить по ним нельзя (тогда AI). */
export function ruleStage(o: ScrapedOrder, steps: Step[]): Stage | null {
  const step = steps.at(-1);
  const code = step?.code ?? o.trackCode;
  if (o.pddStatus === 5) return 'closed';
  if (!o.shippingTime) return 'awaiting_shipment';
  if (!step) {
    if (code === 'IN_CABINET') return 'pickup';
    if (code === 'GOT' || code === 'DEPARTURE' || code === 'ARRIVAL') return 'china';
    if (code === 'SIGN') return 'warehouse';
    return code && CODE_STAGE[code] ? CODE_STAGE[code] : null;
  }

  const text = step.text;
  const ru = ruPart(text);
  const kz = CYRILLIC.test(ru);
  if (TRANSIT_WAREHOUSE.test(text) && !kz) return 'warehouse';
  if (AT_PVZ.test(ru) || (kz && (code === 'IN_CABINET' || text.includes('待取件')))) return 'pickup';
  if (AFTER_KZ_RELEASE.test(ru)) return 'to_pvz';
  if (code && CODE_STAGE[code]) return CODE_STAGE[code];
  if (kz && CONSOLIDATOR_WAREHOUSE.test(ru)) return 'warehouse';
  if (kz && INTERNATIONAL.test(ru)) return 'international';
  return null;
}

/** Завершён ли заказ PDD автоматически по таймеру (а не подтверждён пользователем). */
function autoCompleted(o: ScrapedOrder, prev: OrderState): boolean {
  const auto = o.autoReceiveTime ?? prev.autoReceiveTime;
  // без срока автозавершения считаем автоматическим: лучше лишнее напоминание, чем молчание
  if (!auto || !o.receiveTime) return true;
  return Math.abs(Date.parse(o.receiveTime) - Date.parse(auto)) <= DAY_MS;
}

export function nextStage(prev: OrderState | undefined, o: ScrapedOrder, ai: StepVerdict | null, opts: { baseline: boolean }): Stage {
  if (prev?.receivedMark) return 'received';
  if (o.pddStatus === 5) return 'closed';
  if (o.pddStatus === 4) {
    if (opts.baseline) return 'received';
    if (prev?.stage === 'pickup') return autoCompleted(o, prev) ? 'pickup' : 'received';
    return 'closed';
  }

  const step = currentStep(prev, o);
  // Правилам верим: они могут вернуть этап назад и так исправить прошлую ошибку.
  // Не откатываемся только по AI — он иногда ошибается на отдельном шаге.
  const ruled = ruleStage(o, step ? [step] : []);
  if (ruled) return ruled;
  const result = (step && ai ? ai.stage : null) ?? prev?.stage ?? 'china';

  if (prev && !TERMINAL.includes(prev.stage) && !TERMINAL.includes(result) && stageRank(result) < stageRank(prev.stage)) {
    console.warn(`Этап ${o.sn}: ${prev.stage} → ${result} отклонён (назад не откатываемся)`);
    return prev.stage;
  }
  return result;
}
