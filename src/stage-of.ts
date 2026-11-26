/** Этап отдельного шага ленты (правила + кеш AI) и прогноз для всех заказов состояния. */
import { peekStepVerdict, type StepVerdict } from './ai.js';
import { forecast, stageStats, type Forecast } from './eta.js';
import type { OrderState, Stage, State, Step } from './model.js';
import { ruleStage } from './stages.js';

type Peek = (text: string) => StepVerdict | undefined;

/** Этап шага по его тексту и коду. Статус заказа в PDD (отменён, завершён) здесь не важен. */
export function stepStageFor(o: OrderState, peek: Peek = (t) => peekStepVerdict(t)): (s: Step) => Stage | null {
  const asShipped = { ...o, pddStatus: 3, shippingTime: o.shippingTime ?? o.orderTime };
  return (s) => ruleStage(asShipped, [s]) ?? peek(s.text)?.stage ?? null;
}

/** Функция прогноза по истории всех заказов из состояния. */
export function forecastFor(s: State, now: Date, peek?: Peek): (o: OrderState) => Forecast | null {
  const orders = Object.values(s.orders);
  const owner = new Map<Step, OrderState>();
  for (const o of orders) for (const step of o.timeline ?? []) owner.set(step, o);
  const stats = stageStats(orders, (step) => {
    const o = owner.get(step);
    return o ? stepStageFor(o, peek)(step) : null;
  });
  return (o) => forecast(o, stats, now, stepStageFor(o, peek));
}
