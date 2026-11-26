import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bot } from '../src/telegram.js';

type Call = { method: string; body: unknown };

/** fetch, который отдаёт заданные апдейты один раз, а затем останавливает polling. */
function telegramMock(updates: unknown[], stop: AbortController, calls: Call[] = []) {
  let served = false;
  return (async (url: string | URL, init?: RequestInit) => {
    const method = String(url).split('/').pop()!;
    const body = init?.body instanceof FormData ? init.body : JSON.parse(String(init?.body ?? '{}'));
    calls.push({ method, body });
    if (method === 'getUpdates') {
      const result = served ? [] : updates;
      if (served) stop.abort();
      served = true;
      return Response.json({ ok: true, result });
    }
    return Response.json({ ok: true, result: {} });
  }) as typeof fetch;
}

const msg = (chatId: number, text: string, id = 1) => ({ update_id: id, message: { message_id: 1, chat: { id: chatId }, text } });

test('commands from my chat are dispatched, @botname stripped', async () => {
  const stop = new AbortController();
  const seen: string[] = [];
  const bot = new Bot('TOKEN', '42', telegramMock([msg(42, '/status@PddBot'), msg(42, '/web', 2), msg(42, 'привет', 3)], stop));
  await bot.poll({ command: async (c) => void seen.push(c), callback: async () => {} }, stop.signal);
  assert.deepEqual(seen, ['status', 'web']);
});

test('ignores foreign chat', async () => {
  const stop = new AbortController();
  const seen: string[] = [];
  const bot = new Bot('TOKEN', '42', telegramMock([msg(7, '/status')], stop));
  await bot.poll({ command: async (c) => void seen.push(c), callback: async () => {} }, stop.signal);
  assert.deepEqual(seen, []);
});

test('callback dispatch only for my chat; offset advances', async () => {
  const stop = new AbortController();
  const calls: Call[] = [];
  const seen: [string, string][] = [];
  const cb = (chatId: number, id: number) => ({
    update_id: id,
    callback_query: { id: `cq${id}`, data: 'rcv:SN1', message: { message_id: 5, chat: { id: chatId } } },
  });
  const bot = new Bot('TOKEN', '42', telegramMock([cb(42, 10), cb(9, 11)], stop, calls));
  await bot.poll({ command: async () => {}, callback: async (d, id) => void seen.push([d, id]) }, stop.signal);
  assert.deepEqual(seen, [['rcv:SN1', 'cq10']]);
  const polls = calls.filter((c) => c.method === 'getUpdates').map((c) => (c.body as { offset?: number }).offset);
  assert.deepEqual(polls, [0, 12]);
});

test('handler error does not stop polling', async () => {
  const stop = new AbortController();
  const seen: string[] = [];
  const bot = new Bot('TOKEN', '42', telegramMock([msg(42, '/a', 1), msg(42, '/b', 2)], stop));
  await bot.poll(
    {
      command: async (c) => {
        seen.push(c);
        if (c === 'a') throw new Error('boom');
      },
      callback: async () => {},
    },
    stop.signal,
  );
  assert.deepEqual(seen, ['a', 'b']);
});

test('send with buttons builds an inline keyboard', async () => {
  const calls: Call[] = [];
  const bot = new Bot('TOKEN', '42', telegramMock([], new AbortController(), calls));
  await bot.send('hi', [{ text: '✓ Забрал: X', data: 'rcv:X' }]);
  assert.equal(calls[0]!.method, 'sendMessage');
  assert.deepEqual(calls[0]!.body, {
    chat_id: '42',
    text: 'hi',
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [[{ text: '✓ Забрал: X', callback_data: 'rcv:X' }]] },
  });
});

test('sendPhoto uses multipart with a png blob', async () => {
  const calls: Call[] = [];
  const bot = new Bot('TOKEN', '42', telegramMock([], new AbortController(), calls));
  await bot.sendPhoto(Buffer.from([137, 80, 78, 71]), 'QR');
  const form = calls[0]!.body as FormData;
  assert.equal(calls[0]!.method, 'sendPhoto');
  assert.equal(form.get('chat_id'), '42');
  assert.equal(form.get('caption'), 'QR');
  const photo = form.get('photo') as File;
  assert.equal(photo.type, 'image/png');
  assert.equal(photo.size, 4);
});

test('api error is thrown with description', async () => {
  const bad = (async () => Response.json({ ok: false, description: 'Bad Request: chat not found' })) as typeof fetch;
  await assert.rejects(new Bot('TOKEN', '42', bad).send('x'), /chat not found/);
});

test('answerCallback swallows Telegram errors (old button press after restart)', async () => {
  const fetchFn = (async () => Response.json({ ok: false, description: 'Bad Request: query is too old' })) as unknown as typeof fetch;
  await new Bot('TOKEN', '42', fetchFn).answerCallback('q1', 'Отмечено ✓');
});

test('a slow handler does not hold up the next update', { timeout: 2000 }, async () => {
  const stop = new AbortController();
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  const seen: string[] = [];
  const bot = new Bot('TOKEN', '42', telegramMock([msg(42, '/status', 1), msg(42, '/orders', 2)], stop));
  await bot.poll(
    {
      command: async (c) => {
        seen.push(c);
        if (c === 'status') await released; // долгая проверка
        else release();
      },
      callback: async () => {},
    },
    stop.signal,
  );
  assert.deepEqual(seen, ['status', 'orders']);
});

test('setMenuButton opens the mini app from the chat menu', async () => {
  const calls: Call[] = [];
  const bot = new Bot('TOKEN', '42', telegramMock([], new AbortController(), calls));
  await bot.setMenuButton('Посылки', 'https://pdd.example.com/tg');
  assert.deepEqual(calls, [
    {
      method: 'setChatMenuButton',
      body: { chat_id: '42', menu_button: { type: 'web_app', text: 'Посылки', web_app: { url: 'https://pdd.example.com/tg' } } },
    },
  ]);
});
