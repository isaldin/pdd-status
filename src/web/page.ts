/** HTML страницы посылок (макет B из дизайна): «Можно забрать», «В пути» с полоской этапов, «Получено недавно». */
import type { Forecast } from '../eta.js';
import { pvzName, title } from '../messages.js';
import { pvzInfo } from '../pvz.js';
import { formatKzt } from '../rates.js';
import { STAGE_RU, type OrderState, type Stage, type State } from '../model.js';
import { ruPart } from '../parse.js';
import { stageRank } from '../stages.js';

const DAY_MS = 86_400_000;
const RECENT_DAYS = 14;
const BAR: Stage[] = ['china', 'warehouse', 'international', 'to_pvz'];
const BAR_LABELS = ['Китай', 'Склад', 'Таможня', 'ПВЗ'];
const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'нояб', 'дек'];

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]!);

/** «22.11 17:41» по Алматы (UTC+5). */
function localTime(iso: string): string {
  const d = new Date(Date.parse(iso) + 5 * 3_600_000).toISOString();
  return `${d.slice(8, 10)}.${d.slice(5, 7)} ${d.slice(11, 16)}`;
}

/** «26–29 нояб» или «30 нояб – 2 дек». */
function dateRange(from: string, to: string): string {
  const [, fm, fd] = from.split('-').map(Number);
  const [, tm, td] = to.split('-').map(Number);
  if (from === to) return `${td} ${MONTHS[tm! - 1]}`;
  return fm === tm ? `${fd}–${td} ${MONTHS[tm! - 1]}` : `${fd} ${MONTHS[fm! - 1]} – ${td} ${MONTHS[tm! - 1]}`;
}

const price = (fen: number, rate: number | null) =>
  `<div class="pr">¥${(fen / 100).toFixed(2)}${rate ? `<br>≈ ${formatKzt(fen, rate)} ₸` : ''}</div>`;
const daysSince = (iso: string, now: Date) => Math.floor((now.getTime() - Date.parse(iso)) / DAY_MS);
const img = (o: OrderState) => `<img src="${esc(o.thumbUrl)}" referrerpolicy="no-referrer" alt="" loading="lazy">`;
const copy = (v: string) => `<button type="button" class="cp" data-copy="${esc(v)}">копировать</button>`;
/** Треки: китайский действует до склада консолидатора, казахстанский (JY…) — дальше, его и копируют. */
const tracks = (o: OrderState) =>
  [o.tracking && `Китай: ${esc(o.tracking)}`, o.kzTrack && `Казахстан: ${esc(o.kzTrack)} ${copy(o.kzTrack)}`].filter(Boolean).join(' · ');
const form = (action: string, label: string, cls = 'btn') =>
  `<form method="post" action="${action}"><button class="${cls}">${label}</button></form>`;

function statusLine(o: OrderState, f: Forecast | null): string {
  const planned = o.stage === 'to_pvz' ? pvzInfo(o)?.plannedCode : undefined;
  const what = o.summaryRu ?? (planned ? `Везут в ${planned}` : o.latestStep ? ruPart(o.latestStep.text) : STAGE_RU[o.stage]);
  const when = f ? `≈ ${f.minDays}–${f.maxDays} дн · ${dateRange(f.from, f.to)}` : o.pddEta;
  return esc(when ? `${what} · ${when}` : what);
}

function bar(o: OrderState): string {
  const cur = BAR.indexOf(o.stage);
  if (cur < 0) return '';
  const segs = BAR.map((_, i) => `<i class="${i < cur ? 'on' : i === cur ? 'cur' : ''}"></i>`).join('');
  return `<div class="bar">${segs}</div><div class="lbl">${BAR_LABELS.map((l) => `<span>${l}</span>`).join('')}</div>`;
}

function details(o: OrderState): string {
  const steps = [...(o.timeline ?? (o.latestStep ? [o.latestStep] : []))].reverse();
  return `<div class="more">
  <p class="orig">${esc(o.titleOrig)}${o.qty > 1 ? ` × ${o.qty}` : ''}</p>
  ${steps.length ? `<ol class="steps">${steps.map((s) => `<li><time>${localTime(s.time)}</time> ${esc(ruPart(s.text))}</li>`).join('')}</ol>` : ''}
  <p class="meta">${tracks(o) ? `${tracks(o)}<br>` : ''}<a href="${esc(o.detailUrl)}" rel="noreferrer">Заказ в PDD</a></p>
  ${form(`/received/${encodeURIComponent(o.sn)}`, '✓ Забрал', 'btn ghost')}
</div>`;
}

function pickupRow(o: OrderState, rate: number | null, now: Date): string {
  const p = pvzInfo(o);
  const where = [p?.address && esc(p.address), p?.phone && `<a href="tel:${esc(p.phone.replace(/[^\d+]/g, ''))}">${esc(p.phone)}</a>`]
    .filter(Boolean)
    .join(' · ');
  return `<div class="row">${img(o)}<div class="m"><div class="nm">${esc(title(o))}</div>
  <div class="st">${esc(pvzName(o))} · ждёт ${daysSince(o.stageSince, now)} дн</div>
  ${where ? `<div class="st">${where}</div>` : ''}
  ${p?.plannedCode && p.code ? `<div class="alert">⚠️ Везли в ${esc(p.plannedCode)}, а приехала в ${esc(p.code)}</div>` : ''}
  ${o.kzTrack ? `<div class="st">Трек: ${esc(o.kzTrack)} ${copy(o.kzTrack)}</div>` : ''}
  ${form(`/received/${encodeURIComponent(o.sn)}`, '✓ Забрал')}</div>${price(o.amountFen, rate)}</div>`;
}

function card(o: OrderState, rate: number | null, f: Forecast | null): string {
  return `<details class="card"><summary><div class="top">${img(o)}<div class="m"><div class="nm">${esc(title(o))}</div>
  <div class="st">${statusLine(o, f)}</div></div>${price(o.amountFen, rate)}</div>${bar(o)}</summary>${details(o)}</details>`;
}

export function renderPage(s: State, rate: number | null, now: Date, forecastOf: (o: OrderState) => Forecast | null = () => null): string {
  const all = Object.values(s.orders);
  const pickup = all.filter((o) => o.stage === 'pickup').sort((a, b) => a.stageSince.localeCompare(b.stageSince));
  const waiting = all.filter((o) => o.stage === 'awaiting_shipment').sort((a, b) => b.orderTime.localeCompare(a.orderTime));
  const fc = new Map(all.map((o) => [o.sn, forecastOf(o)]));
  const transit = all
    .filter((o) => BAR.includes(o.stage))
    .sort((a, b) => stageRank(b.stage) - stageRank(a.stage) || (fc.get(a.sn)?.minDays ?? 99) - (fc.get(b.sn)?.minDays ?? 99));
  const recent = all
    .filter((o) => o.stage === 'received' && daysSince(o.stageSince, now) <= RECENT_DAYS)
    .sort((a, b) => b.stageSince.localeCompare(a.stageSince));
  const nearest = transit.map((o) => fc.get(o.sn)).filter((f): f is Forecast => !!f).sort((a, b) => a.minDays - b.minDays)[0];

  const failed = s.lastError && (!s.lastOkAt || s.lastError.at > s.lastOkAt);
  const footer = failed
    ? `Ошибка ${localTime(s.lastError!.at)}: ${esc(s.lastError!.message)}`
    : s.lastOkAt
      ? `Проверено ${localTime(s.lastOkAt)}`
      : 'Ещё не проверялось';

  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Посылки</title><style>${CSS}</style></head><body><main>
${s.session === 'needs_login' ? '<p class="warn">Нужен вход в PDD: QR отправлен в Telegram (или команда /login).</p>' : ''}
${pickup.length ? `<section class="hero"><h1>Можно забрать: ${pickup.length}</h1>${pickup.map((o) => pickupRow(o, rate, now)).join('')}</section>` : '<section class="hero empty"><h1>Забирать нечего</h1></section>'}
${waiting.length ? `<details class="recent"><summary>Ждут отправки: ${waiting.length}</summary>${waiting.map((o) => `<div class="row small">${img(o)}<div class="m"><div class="nm">${esc(title(o))}</div><div class="st">заказан ${localTime(o.orderTime)}</div></div>${price(o.amountFen, rate)}</div>`).join('')}</details>` : ''}
${transit.length ? `<h2>В пути <span>${transit.length}</span>${nearest ? ` · ближайшая ≈ через ${nearest.minDays}–${nearest.maxDays} дн` : ''}</h2>${transit.map((o) => card(o, rate, fc.get(o.sn) ?? null)).join('')}` : ''}
${recent.length ? `<details class="recent"><summary>Получено недавно: ${recent.length}</summary>${recent.map((o) => `<div class="row small">${img(o)}<div class="m"><div class="nm">${esc(title(o))}</div><div class="st">${localTime(o.stageSince)}</div></div>${form(`/unreceived/${encodeURIComponent(o.sn)}`, 'Вернуть', 'btn ghost')}</div>`).join('')}</details>` : ''}
<footer><span>${footer}</span>${form('/refresh', 'Обновить', 'btn ghost')}</footer>
</main><script>${COPY_JS}</script></body></html>`;
}

const COPY_JS = `document.addEventListener('click',function(e){var b=e.target.closest('[data-copy]');if(!b)return;e.preventDefault();
navigator.clipboard.writeText(b.dataset.copy).then(function(){b.textContent='скопировано ✓';setTimeout(function(){b.textContent='копировать'},2000)})})`;

const CSS = `
:root{--bg:#f6f6f7;--card:#fff;--text:#1c1c1e;--muted:#6b6b70;--line:#dcdce0;--green:#1f9d55;--amber:#f5a623}
@media (prefers-color-scheme:dark){:root{--bg:#111113;--card:#1d1d20;--text:#f2f2f4;--muted:#9a9aa2;--line:#34343a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.35 -apple-system,system-ui,sans-serif}
main{max-width:480px;margin:0 auto;padding:12px 16px 32px}
h1{font-size:18px;margin:0 0 6px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin:18px 4px 6px}h2 span{color:var(--text)}
.hero{background:var(--green);color:#fff;border-radius:16px;padding:12px}.hero.empty{background:var(--card);color:var(--muted)}
.row,.top{display:flex;gap:10px;align-items:center}.row{background:var(--card);border-radius:12px;padding:8px;margin:6px 0}
.hero .row{background:rgba(255,255,255,.14)}.row.small img{width:40px;height:40px}
img{width:52px;height:52px;border-radius:8px;object-fit:cover;background:var(--line);flex:none}
.m{flex:1;min-width:0}.nm{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.st{font-size:12px;color:var(--muted);margin-top:2px}.hero .st{color:#e7ffe9}.pr{font-size:12px;font-weight:600;text-align:right;flex:none;max-width:90px}
.card{background:var(--card);border-radius:14px;padding:10px;margin:8px 0}.card summary{list-style:none;cursor:pointer}.card summary::-webkit-details-marker{display:none}
.bar{display:flex;gap:3px;margin-top:8px}.bar i{flex:1;height:4px;border-radius:2px;background:var(--line)}.bar i.on{background:var(--green)}.bar i.cur{background:var(--amber)}
.lbl{display:flex;justify-content:space-between;font-size:10px;color:var(--muted);margin-top:2px}
.more{border-top:1px solid var(--line);margin-top:10px;padding-top:8px;font-size:13px}.orig{color:var(--muted);margin:0 0 6px}
.steps{margin:0;padding-left:18px}.steps li{margin:4px 0}.steps time{color:var(--muted);font-size:12px}.meta{font-size:12px}
.btn{margin-top:4px;font:600 12px system-ui;background:#fff;color:var(--green);border:0;border-radius:8px;padding:5px 10px}
.btn.ghost{background:transparent;color:var(--green);border:1px solid var(--line)}form{margin:0}
.warn{background:var(--card);border-radius:12px;padding:8px 12px;margin:8px 0;font-size:13px}.warn{border:1px solid var(--amber)}
.recent{margin-top:16px}.recent summary{color:var(--muted);font-size:13px;cursor:pointer;padding:4px}
.hero a{color:#fff}.alert{font-size:12px;margin-top:2px;font-weight:600}
.cp{font:600 11px system-ui;border:1px solid var(--line);background:transparent;color:inherit;border-radius:6px;padding:1px 6px;margin-left:4px}
footer{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:20px;font-size:12px;color:var(--muted)}
`;
