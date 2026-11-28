import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

if (existsSync('.env')) process.loadEnvFile('.env');

const env = process.env;
const dataDir = resolve(env.DATA_DIR || './data');

export const config = {
  dataDir,
  profileDir: join(dataDir, 'profile'),
  debugDir: join(dataDir, 'debug'),
  lockFile: join(dataDir, 'profile.lock'),
  sessionLog: join(dataDir, 'session-log.jsonl'),
  stateFile: join(dataDir, 'state.json'),
  aiCacheFile: join(dataDir, 'ai-cache.json'),
  ratesFile: join(dataDir, 'rates.json'),
  ordersUrl: env.ORDERS_URL || 'https://mobile.yangkeduo.com/orders.html',
  maxScrolls: Number(env.MAX_SCROLLS || 10),
  maxDetailPages: Number(env.MAX_DETAIL_PAGES || 30),
  checkIntervalMin: Number(env.CHECK_INTERVAL_MIN || 150),
  /** desktop — честный Chrome без подмен (есть вход по QR); android — эмуляция Pixel 7 */
  deviceMode: (env.DEVICE_MODE === 'android' ? 'android' : 'desktop') as 'desktop' | 'android',
  telegramToken: env.TELEGRAM_BOT_TOKEN || '',
  telegramChatId: env.TELEGRAM_CHAT_ID || '',
  openrouterKey: env.OPENROUTER_API_KEY || '',
  aiModel: env.AI_MODEL || 'deepseek/deepseek-v4.1-flash',
  aiFallbackModel: env.AI_FALLBACK_MODEL || 'qwen/qwen3.7-flash',
  publicUrl: (env.PUBLIC_URL || 'http://localhost:8080').replace(/\/$/, ''),
  httpPort: Number(env.HTTP_PORT || 8080),
  pickupReminderDays: Number(env.PICKUP_REMINDER_DAYS || 3),
};
