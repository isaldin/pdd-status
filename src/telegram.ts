/** Telegram Bot API через fetch: отправка сообщений и long polling команд. Отвечает только своему чату. */
import type { Button } from './messages.js';

type Update = {
  update_id: number;
  message?: { chat: { id: number }; text?: string };
  callback_query?: { id: string; data?: string; message?: { chat: { id: number } } };
};

export type BotHandlers = {
  command(name: string): Promise<void>;
  callback(data: string, id: string): Promise<void>;
};

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

export class Bot {
  constructor(
    private readonly token: string,
    private readonly chatId: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private async call<T = unknown>(method: string, body: object | FormData, signal?: AbortSignal): Promise<T> {
    const isForm = body instanceof FormData;
    const res = await this.fetchFn(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: 'POST',
      headers: isForm ? undefined : { 'Content-Type': 'application/json' },
      body: isForm ? body : JSON.stringify(body),
      signal,
    });
    const data = (await res.json()) as { ok: boolean; result: T; description?: string };
    if (!data.ok) throw new Error(`Telegram ${method}: ${data.description ?? res.status}`);
    return data.result;
  }

  /** Кнопка меню в чате бота открывает Mini App (url должен быть https). */
  async setMenuButton(text: string, url: string): Promise<void> {
    await this.call('setChatMenuButton', { chat_id: this.chatId, menu_button: { type: 'web_app', text, web_app: { url } } });
  }

  async send(text: string, buttons: Button[] = []): Promise<void> {
    await this.call('sendMessage', {
      chat_id: this.chatId,
      text,
      link_preview_options: { is_disabled: true },
      ...(buttons.length ? { reply_markup: { inline_keyboard: buttons.map((b) => [{ text: b.text, callback_data: b.data }]) } } : {}),
    });
  }

  async sendPhoto(png: Buffer, caption: string): Promise<void> {
    const form = new FormData();
    form.set('chat_id', this.chatId);
    form.set('caption', caption);
    form.set('photo', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'image.png');
    await this.call('sendPhoto', form);
  }

  async answerCallback(id: string, text: string): Promise<void> {
    // ответ на кнопку — только всплывашка; на старое нажатие (бот был выключен) Telegram отвечает ошибкой
    await this.call('answerCallbackQuery', { callback_query_id: id, text }).catch((e: Error) => console.warn('answerCallback:', e.message));
  }

  /**
   * Long polling до abort. Обработчики идут параллельно: /status (минуты) или /login (до 10 минут)
   * не должны задерживать «Забрал» и следующие команды. Ошибки обработчиков пишутся в лог,
   * сетевые ошибки — пауза 5 с и повтор. Перед выходом дожидается начатых обработчиков.
   */
  async poll(handlers: BotHandlers, signal: AbortSignal): Promise<void> {
    let offset = 0;
    const inflight = new Set<Promise<void>>();
    try {
      while (!signal.aborted) {
        let updates: Update[];
        try {
          updates = await this.call<Update[]>('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] }, signal);
        } catch (e) {
          if (signal.aborted) return;
          console.warn('Telegram getUpdates:', (e as Error).message);
          await sleep(5000, signal);
          continue;
        }
        for (const u of updates) {
          offset = u.update_id + 1;
          const job = this.dispatch(u, handlers).catch((e) => console.error('Обработчик Telegram упал:', e));
          inflight.add(job);
          void job.finally(() => inflight.delete(job));
        }
      }
    } finally {
      await Promise.allSettled(inflight);
    }
  }

  private async dispatch(u: Update, h: BotHandlers): Promise<void> {
    const mine = (chat?: { id: number }) => chat !== undefined && String(chat.id) === this.chatId;
    if (u.message && mine(u.message.chat) && u.message.text?.startsWith('/')) {
      const name = u.message.text.slice(1).split(/[\s@]/)[0];
      if (name) await h.command(name);
    }
    const cq = u.callback_query;
    if (cq?.data && mine(cq.message?.chat)) await h.callback(cq.data, cq.id);
  }
}
