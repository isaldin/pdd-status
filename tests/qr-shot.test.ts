import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { qrScreenshot } from '../src/session.js';

let browser: Browser;
let page: Page;
before(async () => {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  page = await browser.newPage({ viewport: { width: 400, height: 300 } });
});
after(() => browser.close());

/** Ширина и высота PNG из заголовка IHDR. */
const size = (png: Buffer) => ({ w: png.readUInt32BE(16), h: png.readUInt32BE(20) });

test('qrScreenshot: the QR below the fold is captured whole, with a margin', async () => {
  await page.setContent(`
    <body style="margin:0">
      <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="40" height="20">
      <div style="height:600px">шапка</div>
      <canvas width="200" height="200" style="display:block;margin-left:50px"></canvas>
      <div style="height:600px">подвал</div>
    </body>`);
  const png = await qrScreenshot(page);
  assert.deepEqual(size(png), { w: 232, h: 232 });
});

test('qrScreenshot: without a square image the whole page is captured', async () => {
  await page.setContent(`<body style="margin:0"><div style="height:900px;width:400px">нет QR</div></body>`);
  const png = await qrScreenshot(page);
  assert.equal(size(png).h, 900);
});
