/** npm run check: одна проверка из терминала (как по таймеру, но без учёта backoff). */
import { runCheck } from './check.js';
import { config } from './config.js';
import { realCheckDeps } from './deps.js';
import { Bot } from './telegram.js';

const result = await runCheck(realCheckDeps(new Bot(config.telegramToken, config.telegramChatId)), { manual: true });
console.log('Результат проверки:', result);
process.exitCode = result === 'ok' ? 0 : 1;
