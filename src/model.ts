export type Stage = 'awaiting_shipment' | 'china' | 'warehouse' | 'international' | 'to_pvz' | 'pickup' | 'received' | 'closed';

export const STAGE_ORDER: Stage[] = ['awaiting_shipment', 'china', 'warehouse', 'international', 'to_pvz', 'pickup', 'received'];

export const STAGE_RU: Record<Stage, string> = {
  awaiting_shipment: 'Ждёт отправки',
  china: 'Китай',
  warehouse: 'Склад',
  international: 'Таможня',
  to_pvz: 'Везут в ПВЗ',
  pickup: 'Можно забрать',
  received: 'Получено',
  closed: 'Закрыт',
};

export type Step = { time: string /* ISO */; text: string; code?: string };

export type ScrapedOrder = {
  sn: string;
  titleOrig: string;
  thumbUrl: string;
  qty: number;
  spec?: string;
  amountFen: number;
  pddStatus: number /* combined_order_status: 0 待支付, 2 待发货, 3 待收货, 4 交易成功, 5 交易已取消 */;
  statusPrompt: string;
  orderTime: string;
  shippingTime?: string;
  receiveTime?: string;
  autoReceiveTime?: string;
  tracking?: string;
  detailUrl: string;
  /** goods_express.html: страница полной ленты логистики (кнопка «查看物流»). */
  expressUrl?: string;
  /** Номер консолидатора (JY…): по нему посылку ведут после склада в Китае и в Казахстане. */
  kzTrack?: string;
  trackCode?: string;
  latestStep?: Step;
  pddEta?: string /* PDD's own «N–M business days» text from the detail page, if found */;
};

export type ReceivedMark = { at: string; by: 'user' | 'pdd_confirmed'; prevStage: Stage };

export type OrderState = ScrapedOrder & {
  stage: Stage;
  stageSince: string;
  titleRu?: string;
  summaryRu?: string;
  timeline?: Step[];
  timelineKey?: string /* trackCode|latestStep.time when timeline was taken */;
  timelineAt?: string /* когда лента снята последний раз */;
  receivedMark?: ReceivedMark;
  pickupRemindedAt?: string;
  firstSeenAt: string;
};

export type State = {
  orders: Record<string, OrderState>;
  lastRunAt?: string;
  lastOkAt?: string;
  lastError?: { at: string; message: string };
  session: 'ok' | 'needs_login';
  loginRequestedAt?: string;
  backoffUntil?: string;
  backoffLevel?: number;
  failingSince?: string /* первая ошибка после последней успешной проверки */;
  failingNotifiedAt?: string;
  web: { tokens: { value: string; expiresAt: string }[]; sessions: string[] };
};

export type ScrapeResult =
  | { kind: 'ok'; orders: ScrapedOrder[]; timelines: Record<string, Step[]> }
  | { kind: 'needs_login' }
  | { kind: 'blocked'; reason: 'rawdata_null' | 'captcha'; screenshot: Buffer };

export type CheckEvent =
  | { type: 'new_order'; sn: string }
  | { type: 'stage_changed'; sn: string; from: Stage; to: Stage }
  | { type: 'arrived_pickup'; sn: string }
  | { type: 'pickup_reminder'; sns: string[] }
  | { type: 'baseline'; count: number };

/** Заказ ждёт оплаты (`待支付`): ещё не куплен, не отслеживаем, пока не оплачен. */
export const isUnpaid = (o: Pick<ScrapedOrder, 'pddStatus'>) => o.pddStatus === 0;
