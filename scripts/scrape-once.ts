/** Ручная проверка скрейпера: один проход по PDD, печать сводки. В state.json ничего не пишет. */
import { launchBrowser, withProfileLock } from '../src/browser.js';
import { config } from '../src/config.js';
import { scrape } from '../src/scrape.js';
import { loadState } from '../src/state.js';

const r = await withProfileLock(async () => {
  const { context, page } = await launchBrowser();
  try {
    return await scrape(page, await loadState(), { maxScrolls: config.maxScrolls, maxDetailPages: config.maxDetailPages });
  } finally {
    await context.close();
  }
});
if (r.kind !== 'ok') {
  console.log('Результат:', r.kind, r.kind === 'blocked' ? r.reason : '');
} else {
  const orders = r.orders;
  const by = (f: (o: (typeof orders)[number]) => unknown) => orders.filter(f).length;
  console.log(`Заказов: ${r.orders.length} (в пути ${by((o) => o.pddStatus === 3)}, завершено ${by((o) => o.pddStatus === 4)}, отменено ${by((o) => o.pddStatus === 5)})`);
  console.log(`С кодом: ${by((o) => o.trackCode)}, с последним шагом: ${by((o) => o.latestStep)}, со ссылкой на ленту: ${by((o) => o.expressUrl)}`);
  console.log('Лент снято:', Object.entries(r.timelines).map(([sn, t]) => `${sn.slice(-6)}:${t.length}`).join(', ') || '—');
}
