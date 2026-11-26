# pdd-status Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A service that periodically reads my Pinduoduo orders through a real browser, works out each parcel's delivery stage and ETA, shows them on a private mobile page and sends Telegram notifications.

**Architecture:** One long-lived Node process: a jittered timer runs `runCheck` (Playwright → parse → stages (rules + AI) → state diff → events → Telegram), a long-polling Telegram bot handles commands and buttons, and a `node:http` server renders the page from `state.json`. Every module except `scrape.ts`/`session.ts` is pure or I/O-injected and unit-tested with `node:test` on fixtures shaped like the real dumps.

**Tech Stack:** Node 22, TypeScript (tsx, `tsc` typecheck), Playwright 1.65 (Chrome, desktop mode), OpenRouter via `fetch`, Telegram Bot API via `fetch`, `node:http`, `node:test`. No new runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-11-22-pdd-status-design.md` (+ `CLAUDE.md` for principles and discovery facts). Read both before any task.

## Global Constraints

- Only a real browser talks to PDD: no direct HTTP to `/proxy/api`, no `anti_content` work. Data comes from `window.rawData` and `page.on('response')`.
- Browser mode `desktop` (`DEVICE_MODE=desktop`), `headless: false`, `chromiumSandbox: true`, one tab, one profile, `withProfileLock` around every browser use.
- Pauses 1.5–4 s between browser actions (`humanPause()`); check interval `CHECK_INTERVAL_MIN` (150) ±20 %; at most `MAX_SCROLLS` (10) scrolls and `MAX_DETAIL_PAGES` (5) detail pages per check.
- Never solve captchas; captcha / `rawData === null` → screenshot to Telegram, backoff (doubling, reset on success).
- `data/` is never committed. Test fixtures in `tests/fixtures/` are hand-written with real field names and **fake** values (no real names, phones, addresses, order numbers).
- AI: OpenRouter, `AI_MODEL=deepseek/deepseek-v4.1-flash`, `AI_FALLBACK_MODEL=qwen/qwen3.7-flash`, strict JSON output, cached by SHA-256 of input text. Logistics text is sent as-is (user decision).
- Bot answers only `TELEGRAM_CHAT_ID`. One event → at most one message; events of one check are combined into one message.
- Notification copy is fixed by the spec: `📦 <title>: <from> → <to>`, `✅ Можно забрать: <title> · <pvz>`, `🆕 <title> · ¥<cny> · ≈ <kzt> ₸`.
- Money: `display_amount` is in fen (¥ = /100). KZT = CNY × rate from `https://nationalbank.kz/rss/get_rates.cfm?fdate=DD.MM.YYYY` (`<item><title>CNY</title><description>68.12</description><quant>1</quant>`), refreshed once per day, shown with `≈`; no rate → no ₸.
- Russian UI copy; code identifiers in English; files kebab/camel per existing `src/` style; ESM (`.js` import suffixes).
- Tests: `npm test` = `node --import tsx --test tests/**/*.test.ts`; `npm run typecheck` must pass before every commit.

## Review Focus

1. **Parcel auto-completed by PDD while still at the pickup point** — must stay in «Можно забрать» and keep reminding (Task 4 test `auto-completed pickup stays pickup`).
2. **Same check repeated with no changes / timer and `/status` overlapping** — zero messages, no duplicate events, second run gets "проверка уже идёт" (Task 5 test `no changes → no events`, Task 10 test `busy lock`).
3. **AI down, slow or returning junk JSON** — check completes, card shows the raw Russian part of the step, stage falls back to rules/previous (Task 3 tests `invalid json → null`, `http 500 → null`).
4. **Expired session hit on every tick** — exactly one QR message until `/login` or QR expiry (Task 10 test `needs_login twice → one message`).
5. **Order with no logistics text at all (just paid / just shipped)** — gets a sane stage from codes, no AI call, no crash (Task 4 test `no text, code GOT → china`).

---

## File Structure

| File | Responsibility |
|---|---|
| `src/config.ts` (modify) | all env vars |
| `src/model.ts` | shared types: `Stage`, `Step`, `ScrapedOrder`, `OrderState`, `State`, `CheckEvent` |
| `src/parse.ts` | raw PDD JSON → `ScrapedOrder`, track status/latest, detail timeline |
| `src/ai.ts` | OpenRouter client + cache: `classifyStep`, `shortTitle` |
| `src/stages.ts` | stage rules, AI merge, no-regress, PDD-completion rules |
| `src/state.ts` | load/save `state.json`, `applyCheck` (diff → events) |
| `src/eta.ts` | stage durations from timelines, forecast |
| `src/rates.ts` | CNY→KZT from NBK |
| `src/messages.ts` | events → Telegram text (pure) |
| `src/telegram.ts` | Bot API calls, polling loop, command/callback dispatch |
| `src/scrape.ts` | browser flow: orders list, scroll, detail pages |
| `src/session.ts` (modify) | + QR login flow |
| `src/check.ts` | `runCheck` orchestration + CLI entry |
| `src/web/auth.ts`, `src/web/page.ts`, `src/web/server.ts` | magic-link auth, HTML render, routes |
| `src/main.ts` | timer + bot + web |
| `tests/*.test.ts`, `tests/fixtures/*.json` | unit tests |

## Shared types (Task 1 defines them in `src/model.ts`; all later tasks use exactly these)

```ts
export type Stage = 'awaiting_shipment' | 'china' | 'warehouse' | 'international' | 'to_pvz' | 'pickup' | 'received' | 'closed';
export const STAGE_ORDER: Stage[] = ['awaiting_shipment', 'china', 'warehouse', 'international', 'to_pvz', 'pickup', 'received'];
export const STAGE_RU: Record<Stage, string> = { awaiting_shipment: 'Ждёт отправки', china: 'Китай', warehouse: 'Склад', international: 'Таможня', to_pvz: 'Везут в ПВЗ', pickup: 'Можно забрать', received: 'Получено', closed: 'Закрыт' };

export type Step = { time: string /* ISO */; text: string; code?: string };

export type ScrapedOrder = {
  sn: string; titleOrig: string; thumbUrl: string; qty: number; spec?: string;
  amountFen: number; pddStatus: number /* combined_order_status */; statusPrompt: string;
  orderTime: string; shippingTime?: string; receiveTime?: string; autoReceiveTime?: string;
  tracking?: string; detailUrl: string; trackCode?: string; latestStep?: Step;
  pddEta?: string /* PDD's own «N–M business days» text from the detail page, if found */;
};

export type OrderState = ScrapedOrder & {
  stage: Stage; stageSince: string; titleRu?: string; summaryRu?: string;
  timeline?: Step[]; timelineKey?: string /* trackCode|latestStep.time when timeline was taken */;
  receivedMark?: { at: string; by: 'user' | 'pdd_confirmed' };
  pickupRemindedAt?: string; firstSeenAt: string;
};

export type State = {
  orders: Record<string, OrderState>;
  lastRunAt?: string; lastOkAt?: string; lastError?: { at: string; message: string };
  session: 'ok' | 'needs_login'; loginRequestedAt?: string;
  backoffUntil?: string; backoffLevel?: number; failingNotifiedAt?: string;
  web: { tokens: { value: string; expiresAt: string }[]; sessions: string[] };
};

export type CheckEvent =
  | { type: 'new_order'; sn: string }
  | { type: 'stage_changed'; sn: string; from: Stage; to: Stage }
  | { type: 'arrived_pickup'; sn: string }
  | { type: 'pickup_reminder'; sns: string[] }
  | { type: 'baseline'; count: number };
```

---

### Task 1: Discovery of detail pages + model + parsers

Needs the user at the keyboard for Step 1.

**Files:**
- Create: `src/model.ts`, `src/parse.ts`, `tests/parse.test.ts`, `tests/fixtures/rawdata-orders.json`, `tests/fixtures/order-list-v4.json`, `tests/fixtures/track-status.json`, `tests/fixtures/track-latest.json`, `tests/fixtures/detail-timeline.json`
- Modify: `package.json` (add `"test": "node --import tsx --test tests/**/*.test.ts"`), `src/config.ts`, `.env.example`, `CLAUDE.md` (discovery section: detail page API)

**Interfaces:**
- Produces: all types above; `parseRawDataOrders(rawData: unknown): ScrapedOrder[]`, `parseOrderList(body: unknown): ScrapedOrder[]`, `parseTrackStatus(body: unknown): Record<string, string>` (sn → code), `parseTrackLatest(postData: string, body: unknown): { sn: string; step: Step } | null`, `parseTimeline(body: unknown): Step[]` (oldest first), `ruPart(text: string): string`; `config` gains `checkIntervalMin`, `maxDetailPages`, `telegramToken`, `telegramChatId`, `openrouterKey`, `aiModel`, `aiFallbackModel`, `publicUrl`, `httpPort` (default 8080), `pickupReminderDays` (default 3).

- [ ] **Step 1: Capture detail pages.** Ask the user to run `npm run dump`, open in the window one order in `pickup`, one in transit and one completed, pressing Enter on each. Find the response(s) carrying the full logistics list (likely `/proxy/api/api/express/...` or `rawData` of `order.html`). Record endpoint, list path, time and text field names in `CLAUDE.md` discovery section. Also record where PDD's «expected to arrive within N–M business days» text lives (field path) — store it as `ScrapedOrder.pddEta?: string` if found.
- [ ] **Step 2: Write fixtures** with real field names from the dumps and fake values: 2 orders in `rawdata-orders.json` (camelCase, one `combinedOrderStatus: 3`, one `5`), 2 in `order-list-v4.json` (snake_case, `{ orders: [...] }`), `track-status.json` (`{ result_list: [{order_sn, status}] }`), `track-latest.json` (`{ postData: '{"orderSn":"..."}', body: { result: { info, time, status } } }`), `detail-timeline.json` (shape from Step 1, 4 steps).
- [ ] **Step 3: Write failing tests** in `tests/parse.test.ts`:
  - `rawData camelCase and API snake_case give equal ScrapedOrder` — same fake order in both fixtures → `deepStrictEqual`.
  - `amount and times` — `amountFen === 3177`, `orderTime` ISO from unix seconds, `shippingTime` undefined when `0`.
  - `detailUrl is absolute` — `https://mobile.yangkeduo.com/order.html?order_sn=...`.
  - `track status map` — `{ 'SN1': 'IN_CABINET', 'SN2': 'GOT' }`.
  - `track latest` — sn from postData, `step.time` ISO from `'2026-11-21 18:15:48'` interpreted as Asia/Shanghai (`2026-11-21T10:15:48.000Z`), `step.code === 'DEPARTURE'`.
  - `timeline oldest first` — 4 steps, ascending times.
  - `ruPart` — `'运输中 | 阿尔法集运：Сәлемдемеңіз ... | Ваша посылка отправлена'` → `'Ваша посылка отправлена'`; text without `|` returned trimmed as-is.
  - `garbage input` — `parseOrderList({})` → `[]`, `parseTrackLatest('x', null)` → `null`.
- [ ] **Step 4: Run** `npm test` → FAIL (module not found).
- [ ] **Step 5: Implement** `src/model.ts` (verbatim types above) and `src/parse.ts`. One normaliser `toScraped(o)` that reads `o.order_sn ?? o.orderSn` etc. PDD times without zone are China time (+08:00). `ruPart` = last `|`-segment that contains Cyrillic, else whole text.
- [ ] **Step 6: Run** `npm test && npm run typecheck` → PASS.
- [ ] **Step 7: Commit** `feat: order model and PDD response parsers`.

### Task 2: Exchange rates

**Files:** Create `src/rates.ts`, `tests/rates.test.ts`

**Interfaces:**
- Produces: `parseNbkCny(xml: string): number | null` (KZT per 1 CNY = description / quant); `getCnyRate(now: Date, fetchFn?: typeof fetch): Promise<number | null>` — cached in `${dataDir}/rates.json` `{ date: 'YYYY-MM-DD', cny: number }`, refetched when date ≠ today (Asia/Almaty); on fetch error returns cached value even if stale, else `null`. `formatKzt(fen: number, rate: number): string` → `'2 164'` (round to whole tenge, thin-space groups ` `).

- [ ] **Step 1: Failing tests:** `parses CNY` (fixture XML snippet with AUD and CNY, quant 1 → `68.12`; quant 10 / 681.2 → `68.12`), `missing CNY → null`, `formatKzt(3177, 68.12) === '2 164'`, `fetch error uses stale cache` (temp `DATA_DIR`, injected failing fetch).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** (regex over `<item>` blocks is enough). **Step 4: Run** → PASS + typecheck.
- [ ] **Step 5: Commit** `feat: CNY→KZT rate from National Bank RK`.

### Task 3: AI client

**Files:** Create `src/ai.ts`, `tests/ai.test.ts`

**Interfaces:**
- Produces: `type StepVerdict = { stage: Exclude<Stage, 'received' | 'closed' | 'awaiting_shipment'>; summaryRu: string }`; `classifyStep(steps: Step[], opts?: { fetchFn?: typeof fetch }): Promise<StepVerdict | null>` (last element is the current step, up to 3 previous for context); `shortTitle(titleOrig: string, opts?): Promise<string | null>` (≤ 40 chars, Russian). Cache `${dataDir}/ai-cache.json`: key `sha256(kind + '\n' + input)`.
- Request: `POST https://openrouter.ai/api/v1/chat/completions`, headers `Authorization: Bearer ${openrouterKey}`, body `{ models: [aiModel, aiFallbackModel], messages, response_format: { type: 'json_schema', json_schema: { name, strict: true, schema } }, temperature: 0 }`, timeout 30 s (`AbortSignal.timeout`).
- System prompt for `classifyStep` must describe the route (China courier → consolidation warehouse 集运 → export/customs → Kazakhstan courier → pickup point kimigo) and the five stage values with one example each taken from `CLAUDE.md` discovery.

- [ ] **Step 1: Failing tests** (fetch injected, no network): `returns verdict` (mock returns valid JSON content → `{stage:'international', summaryRu:'…'}`), `second call hits cache` (mock called once for two identical calls), `invalid json → null`, `unknown stage value → null`, `http 500 → null`, `timeout → null`, `request uses both models` (asserts `body.models`).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** Errors are logged (`console.warn`) and return `null`, never throw. **Step 4: Run** → PASS + typecheck.
- [ ] **Step 5: Model comparison script** `scripts/compare-models.ts`: reads all `track/latest` and timeline steps from the newest `data/debug/*` run, labels via each model, prints a table `text | modelA | modelB` and writes `data/debug/model-compare.json`. Run it with the real key, label the disagreements by hand in the output, show the table to the user; if the fallback is clearly better, swap defaults in `config.ts`. Record result in `CLAUDE.md`.
- [ ] **Step 6: Commit** `feat: OpenRouter step classifier and title shortener`.

### Task 4: Stage rules

**Files:** Create `src/stages.ts`, `tests/stages.test.ts`

**Interfaces:**
- Consumes: `ScrapedOrder`, `OrderState`, `Step`, `StepVerdict`.
- Produces: `ruleStage(o: ScrapedOrder, steps: Step[]): Stage | null`; `nextStage(prev: OrderState | undefined, o: ScrapedOrder, ai: StepVerdict | null, opts: { baseline: boolean }): Stage`; `stageRank(s: Stage): number` (index in `STAGE_ORDER`, `closed` = 99).

Rules in order (my calls from the spec, implement exactly):
1. `prev.receivedMark` → `received`.
2. `pddStatus === 5` → `closed`.
3. `pddStatus === 4`: baseline → `received`; prev stage `pickup` and `|receiveTime − autoReceiveTime| ≤ 24 h` → `pickup`; prev stage `pickup` and completed earlier → `received` (caller sets `receivedMark {by:'pdd_confirmed'}`); otherwise → `closed`.
4. `!shippingTime` → `awaiting_shipment`.
5. current step text contains `待取件` or code `IN_CABINET` → `pickup`.
6. code `SEND` and text contains `kimigo` → `to_pvz`.
7. AI verdict present → its stage.
8. No text: code `GOT`/`DEPARTURE`/`ARRIVAL` → `china`; `SIGN` → `warehouse`.
9. Fallback: prev stage, else `china`.
Then no-regress: if `prev` and `stageRank(result) < stageRank(prev.stage)` and result ∉ {`closed`,`received`} → keep `prev.stage` (log it).

- [ ] **Step 1: Failing tests:** one test per rule above, plus `auto-completed pickup stays pickup`, `confirmed early → received`, `no text, code GOT → china`, `AI says china after international → stays international`, `receivedMark wins over IN_CABINET`.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS + typecheck.
- [ ] **Step 5: Commit** `feat: delivery stage rules`.

### Task 5: State and diff

**Files:** Create `src/state.ts`, `tests/state.test.ts`

**Interfaces:**
- Consumes: Task 4 `nextStage`, Task 3 verdict type.
- Produces: `emptyState(): State`; `loadState(): Promise<State>`; `saveState(s: State): Promise<void>` (write `state.json.tmp` then `rename`); `applyCheck(prev: State, scraped: ScrapedOrder[], verdicts: Record<string, StepVerdict | null>, titles: Record<string, string | null>, now: Date): { next: State; events: CheckEvent[] }`; `markReceived(s: State, sn: string, now: Date, by?: 'user'|'pdd_confirmed'): boolean`; `unmarkReceived(s: State, sn: string): boolean`; `pickupDue(s: State, now: Date, days: number): string[]` (sns in `pickup` whose `pickupRemindedAt ?? stageSince` is ≥ `days` old).

Behaviour: `prev.orders` empty → one `{type:'baseline'}` event only. Order not in scrape keeps its old state (lists are partial). New sn → `new_order` (+ `arrived_pickup` if it is already in pickup). Stage change → `stage_changed`, except change *to* `pickup` → `arrived_pickup` instead; changes to `closed`/`received` emit nothing. `stageSince` updates only on change. Timeline/titleRu/summaryRu/receivedMark/firstSeenAt carry over.

- [ ] **Step 1: Failing tests:** `baseline`, `no changes → no events`, `new order`, `stage change`, `to pickup → arrived_pickup only`, `to closed → silent`, `missing from scrape → kept`, `markReceived then applyCheck keeps received`, `unmark returns to computed stage on next apply`, `pickupDue respects days`, `save is atomic` (tmp file absent after save, JSON round-trips).
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck.
- [ ] **Step 5: Commit** `feat: state persistence and change detection`.

### Task 6: ETA

**Files:** Create `src/eta.ts`, `tests/eta.test.ts`

**Interfaces:**
- Consumes: `OrderState.timeline`, a step-stage function `(s: Step) => Stage | null` (passed in; at runtime = rules + cached AI verdicts).
- Produces: `stageEntries(o: OrderState, stageOf: (s: Step) => Stage | null): Partial<Record<Stage, string>>` (first time each stage appears; `china` = `shippingTime` if earlier); `stageStats(orders: OrderState[], stageOf): Record<'china'|'warehouse'|'international'|'to_pvz', { p25: number; p75: number; n: number }>` (days; duration = entry of next present stage − entry of this stage; only orders that reached `pickup`); `forecast(o: OrderState, stats, now: Date): { minDays: number; maxDays: number; from: string; to: string } | null` — `null` if any stage from current to `to_pvz` has `n < 5`.

Algorithm: `elapsed` = now − `stageSince` (days). `low = max(0, p25(cur) − elapsed) + Σ p25(next…to_pvz)`, `high` likewise with p75 (if elapsed > p75(cur), add 1 day for current). `minDays = max(1, floor(low))`, `maxDays = max(minDays, ceil(high))`, `from`/`to` = now + days (ISO date).

- [ ] **Step 1: Failing tests:** `entries from timeline`, `stats percentiles` (5 synthetic orders with known durations → exact p25/p75), `forecast sums remaining stages`, `overdue current stage adds 1 day`, `not enough data → null`, `order without timeline ignored in stats`.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck.
- [ ] **Step 5: Commit** `feat: arrival forecast from own history`.

### Task 7: Telegram messages and bot

**Files:** Create `src/messages.ts`, `src/telegram.ts`, `tests/messages.test.ts`, `tests/telegram.test.ts`

**Interfaces:**
- Consumes: `CheckEvent`, `State`, `formatKzt`.
- Produces:
  - `renderEvents(events: CheckEvent[], s: State, rate: number | null): { text: string; buttons: { text: string; data: string }[] } | null` — one message per check; lines in order arrived_pickup, stage_changed, new_order, pickup_reminder; button `✓ Забрал: <title≤20>` with `data = 'rcv:' + sn` per pickup; `baseline` → `Начал следить: N заказов. Можно забрать: K. В пути: M.`; `null` when no events.
  - `renderSummary(s: State, rate): string` (for `/status`, `/orders`): pickup list then in-transit list `• <title> — <STAGE_RU> (≈ a–b дн)`.
  - `title(o) = o.titleRu ?? o.titleOrig.slice(0, 40)`.
  - `class Bot { constructor(token, chatId, fetchFn?); send(text, buttons?): Promise<void>; sendPhoto(png: Buffer, caption): Promise<void>; answerCallback(id, text): Promise<void>; poll(handlers: { command(name: string): Promise<void>; callback(data: string, id: string): Promise<void> }, signal: AbortSignal): Promise<void> }` — long polling `getUpdates?timeout=50&offset=…`; updates from other chats ignored; handler errors logged, loop continues; network error → wait 5 s and retry.
- [ ] **Step 1: Failing tests:** messages — exact strings for each event type (`📦 Щётка: Таможня → Везут в ПВЗ`, `✅ Можно забрать: Сковорода · kimigo-10001`, `🆕 Coca-Cola · ¥41.13 · ≈ 2 802 ₸`), `₸ omitted when rate null`, `several events → one text`, `no events → null`; bot — `ignores foreign chat` (mock fetch returns update from another chat → handler not called), `sendPhoto uses multipart` (body is `FormData` with `photo` Blob), `callback dispatch`.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck.
- [ ] **Step 5: Commit** `feat: Telegram bot and notification texts`.

PVZ name for `✅` line: first `kimigo-\d+` match in the latest step text, else `ПВЗ`.

### Task 8: Scraper

Browser code; verified manually, not unit-tested.

**Files:** Create `src/scrape.ts`; Modify `src/dump.ts` only if helpers move.

**Interfaces:**
- Consumes: `launchBrowser`, `humanPause`, Task 1 parsers, `isLoggedIn`.
- Produces: `type ScrapeResult = { kind: 'ok'; orders: ScrapedOrder[]; timelines: Record<string, Step[]> } | { kind: 'needs_login' } | { kind: 'blocked'; reason: 'rawdata_null' | 'captcha'; screenshot: Buffer }`; `scrape(page: Page, known: State, opts: { maxScrolls: number; maxDetailPages: number }): Promise<ScrapeResult>`.

Flow: register `page.on('response')` collector (order_list_v4, track/status, track/latest, detail-timeline endpoint from Task 1) → `goto(ordersUrl)` → login check → `rawData === null` → blocked → captcha check (URL or page text contains `安全验证`/`验证` — refine with what the dump shows) → collect rawData orders → scroll with `humanPause()` until `maxScrolls`, or a scroll yields no new list response, or every order of the last page is known with stage `received`/`closed` → merge track status/latest into orders → pick detail pages by spec priority (changed `timelineKey`, no timeline, completed without timeline newest first) up to `maxDetailPages` → for each: `goto(detailUrl)` in the same tab, wait for the timeline response (15 s), `humanPause()`; after the last detail page `goto(ordersUrl)` once (spec: return to the list).

- [ ] **Step 1: Implement.**
- [ ] **Step 2: Manual check:** `npx tsx scripts/scrape-once.ts` (prints counts, writes nothing to state) on the Mac profile; expect ≈38 orders, track codes for in-transit ones, ≤ 5 timelines. Paste the summary to the user.
- [ ] **Step 3: Commit** `feat: PDD orders scraper`.

### Task 9: QR login via Telegram

**Files:** Modify `src/session.ts`

**Interfaces:**
- Produces: `qrLogin(page: Page, bot: Bot, opts: { timeoutMs: number }): Promise<boolean>` — `goto(login.html)`, click `扫码登录`, screenshot the QR element, `bot.sendPhoto(png, 'Отсканируй в приложении Pinduoduo')`; poll `isLoggedIn` every 3 s; when the page shows the QR expired (detect via `cupid/login/check_qr_code` response status or the refresh element seen in the dump), click refresh and resend the photo (at most 5 times); on success `logSessionEvent('login', {via:'qr'})` and `bot.send('Вход выполнен ✅')`; on timeout `logSessionEvent('login_timeout')`.
- [ ] **Step 1: Implement**, reading the selectors/response from the Task-1 dump of the login page (`snapshots/001-login.html`) and the `cupid/*` responses.
- [ ] **Step 2: Manual check** on Mac with a throwaway `DATA_DIR`: QR arrives in Telegram, scan, «Вход выполнен» arrives; then confirm the phone app is still logged in and record the answer in `CLAUDE.md` open questions.
- [ ] **Step 3: Commit** `feat: QR login through Telegram`.

### Task 10: runCheck orchestration

**Files:** Create `src/check.ts`, `tests/check.test.ts`; Modify `package.json` (`"check": "tsx src/check.ts"`)

**Interfaces:**
- Consumes: everything above.
- Produces: `type CheckDeps = { scrape: (s: State) => Promise<ScrapeResult>; classify: typeof classifyStep; shortTitle: typeof shortTitle; rate: () => Promise<number | null>; bot: Pick<Bot, 'send' | 'sendPhoto'>; qrLogin: () => Promise<boolean>; load: () => Promise<State>; save: (s: State) => Promise<void>; now: () => Date }`; `runCheck(deps: CheckDeps, opts?: { manual?: boolean }): Promise<'ok' | 'busy' | 'needs_login' | 'blocked' | 'backoff' | 'error'>` — wraps `withProfileLock` (`ProfileBusyError` → `'busy'`). CLI (`src/check.ts` when run directly) builds real deps and prints the result.

Behaviour: skip with `'backoff'` if `backoffUntil > now` and not manual. `needs_login`: if `state.session` was `ok` or `loginRequestedAt` older than 24 h → set `loginRequestedAt`, `logSessionEvent('expired')`, run `qrLogin`; else silent. `blocked`: send screenshot once per backoff level, `backoffLevel++`, `backoffUntil = now + interval × 2^level`. `ok`: classify every order whose current step text (latest or last timeline step) has no cached verdict; shortTitle for orders without `titleRu`; merge timelines (`timelineKey`); `applyCheck`; add `pickup_reminder` from `pickupDue` (then set `pickupRemindedAt`); `renderEvents` → `bot.send`; reset backoff; `lastOkAt`. Any thrown error → `lastError`, `'error'`; if `lastOkAt` older than 24 h and `failingNotifiedAt` not after `lastOkAt` → one message `⚠️ Проверки не проходят больше суток: <message>`.

- [ ] **Step 1: Failing tests** (all deps faked): `ok path sends one message and saves`, `no changes → no message`, `busy lock` (two concurrent `runCheck` → one `'busy'`), `needs_login twice → one message`, `blocked doubles backoff`, `backoff skips unless manual`, `AI null → still ok, summaryRu from ruPart`, `failing >24h → one warning`.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck.
- [ ] **Step 5: Manual:** `npm run check` on the Mac with a temp `TELEGRAM_*` → baseline message arrives; run again → nothing arrives.
- [ ] **Step 6: Commit** `feat: runCheck orchestration`.

### Task 11: Web page

**Files:** Create `src/web/auth.ts`, `src/web/page.ts`, `src/web/server.ts`, `tests/web.test.ts`

**Interfaces:**
- Consumes: `State`, `forecast`, `stageStats`, `formatKzt`, `markReceived`, `unmarkReceived`, `runCheck`.
- Produces: `issueToken(s: State, now: Date): string` (32 random bytes hex, TTL 15 min, one-time); `redeemToken(s: State, token: string, now: Date): string | null` (returns new session id, stores it); `isAuthed(s: State, cookieHeader?: string): boolean` (cookie `pdd_sess`); `renderPage(s: State, rate: number | null, now: Date): string`; `startServer(deps: { load; save; runCheck: () => Promise<unknown>; rate }, port: number): http.Server`.
- Routes: `GET /auth?t=…` → set `pdd_sess` (`HttpOnly; Secure; SameSite=Lax; Max-Age=15552000; Path=/`) and redirect `/`; `GET /` (401 plain text `Нет доступа. Открой ссылку из /web в Telegram.` without cookie); `POST /received/:sn`, `POST /unreceived/:sn` → redirect `/`; `POST /refresh` → start `runCheck` in background, redirect `/`; `GET /healthz` → `ok` (no auth).
- Page = layout B from the spec mockup: green «Можно забрать: N» block with per-parcel `✓ Забрал` forms; «Ждут отправки: N» line if any; «В пути» cards sorted by `stageRank` desc then forecast; 4-segment bar (Китай · Склад · Таможня · ПВЗ; done = green, current = amber; `to_pvz` = ПВЗ current); price `¥29.72 · ≈ 2 025 ₸`; `summaryRu ?? ruPart(latestStep.text)`; forecast `≈ 4–7 дн · 26–29 нояб` or `pddEta`; `<details>` with original title, timeline, tracking, PDD link and a `✓ Забрал` form (for parcels picked up before PDD updated); «Получено недавно» (`received` within 14 days) with «Вернуть» button; footer `Проверено <time>` or `Ошибка <time>: <message>` and «Обновить». Images `referrerpolicy="no-referrer"`. Escape all PDD text. No JS required.
- [ ] **Step 1: Failing tests:** `token one-time and expires`, `401 without cookie`, `auth sets cookie and redirects`, `page shows pickup first and escapes html` (title `<b>x</b>` rendered escaped), `received button marks and hides from pickup`, `bar segments for to_pvz`, `no rate → no ₸`.
- [ ] **Step 2–4:** FAIL → implement → PASS + typecheck.
- [ ] **Step 5: Manual:** run server against a copy of the real state, open `http://localhost:8080/auth?t=…` on the phone (same Wi-Fi) or narrow desktop window, screenshot to the user.
- [ ] **Step 6: Commit** `feat: mobile web page with magic-link auth`.

### Task 12: main process

**Files:** Create `src/main.ts`; Modify `package.json` (`"start": "tsx src/main.ts"`), `.env.example`

**Interfaces:**
- Consumes: `runCheck`, `Bot`, `startServer`, `issueToken`, `markReceived`.
- Produces: process that: starts web server; starts `bot.poll` with commands `/status` (manual `runCheck`, then `renderSummary`; `'busy'` → `Проверка уже идёт`), `/orders` (`renderSummary` from state), `/login` (manual QR login under lock), `/web` (`${publicUrl}/auth?t=${issueToken}`); callback `rcv:<sn>` → `markReceived`, save, `answerCallback('Отмечено ✓')`; timer: first check 1 min after start, then `nextDelay(intervalMin) = intervalMin × (0.8 + 0.4 × random)` minutes; SIGTERM → abort polling, close server, wait for running check, exit.
- [ ] **Step 1: Test** `nextDelay stays within ±20 %` (1000 samples in `[120, 180]` for 150) in `tests/main.test.ts`; run → FAIL → implement → PASS.
- [ ] **Step 2: Manual:** `npm start` on Mac for ~10 min with `CHECK_INTERVAL_MIN=5`: `/web`, `/orders`, `/status` while a timer check runs (expect `Проверка уже идёт`), press «Забрал» in Telegram and see it on the page.
- [ ] **Step 3:** Update `CLAUDE.md` (structure, config, stages list, link to the spec) and commit `feat: long-running service with bot, timer and web`.

### Task 13: Docker (blocked until the user gives server CPU arch and whether NPM runs in Docker)

**Files:** Create `Dockerfile`, `docker-compose.yml`, `docker/seccomp-chrome.json`, `README.md`

- Base `mcr.microsoft.com/playwright:v1.65.1-noble`; amd64 → install Google Chrome (`npx playwright install chrome`), arm64 → bundled Chromium (`channel()` in `browser.ts` already switches). `xvfb-run -a npm start` as entrypoint, non-root `pwuser`.
- Compose: `restart: unless-stopped`, volume `./data:/app/data`, `env_file: .env`, `security_opt: seccomp=docker/seccomp-chrome.json`, no published port when NPM is in Docker (join NPM's network, `expose: 8080`); otherwise `127.0.0.1:8080:8080`.
- README: build/run, NPM proxy host + Let's Encrypt, first QR login, where logs are.
- [ ] **Step 1:** Ask the user the two questions. **Step 2:** Write files. **Step 3:** `docker compose build` locally (`--platform` of the server). **Step 4:** On the server: `docker compose up -d`, `/login`, scan, `/web`. **Step 5:** Commit `feat: docker deployment for home server`.
