/** Вход на страницу: одноразовая ссылка из /web или подписанный initData Telegram Mini App → httpOnly-cookie сессии. */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { State } from '../model.js';

const TOKEN_TTL_MS = 15 * 60_000;
const INIT_DATA_MAX_AGE_MS = 24 * 3_600_000;
const MAX_SESSIONS = 20;
export const SESSION_COOKIE = 'pdd_sess';
export const SESSION_MAX_AGE_S = 180 * 86_400;

const random = () => randomBytes(32).toString('hex');

export function issueToken(s: State, now: Date): string {
  const value = random();
  s.web.tokens = s.web.tokens.filter((t) => Date.parse(t.expiresAt) > now.getTime());
  s.web.tokens.push({ value, expiresAt: new Date(now.getTime() + TOKEN_TTL_MS).toISOString() });
  return value;
}

/** Погасить токен и завести сессию. null — токена нет, он использован или истёк. */
export function redeemToken(s: State, token: string, now: Date): string | null {
  const t = s.web.tokens.find((x) => x.value === token);
  s.web.tokens = s.web.tokens.filter((x) => x.value !== token && Date.parse(x.expiresAt) > now.getTime());
  if (!t || Date.parse(t.expiresAt) <= now.getTime()) return null;
  return startSession(s);
}

export function startSession(s: State): string {
  const session = random();
  s.web.sessions = [...s.web.sessions, session].slice(-MAX_SESSIONS);
  return session;
}

/**
 * Проверить initData Mini App (core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app):
 * HMAC-SHA256 отсортированных полей ключом HMAC("WebAppData", токен бота), не старше суток.
 * Возвращает id пользователя или null.
 */
export function verifyInitData(initData: string, botToken: string, now: Date): string | null {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  params.delete('hash');
  const check = [...params.entries()]
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = createHmac('sha256', secret).update(check).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) return null;

  const authMs = Number(params.get('auth_date')) * 1000;
  if (!authMs || now.getTime() - authMs > INIT_DATA_MAX_AGE_MS) return null;
  try {
    const id = (JSON.parse(params.get('user') ?? '') as { id?: unknown }).id;
    return typeof id === 'number' ? String(id) : null;
  } catch {
    return null;
  }
}

export function isAuthed(s: State, cookieHeader: string | undefined): boolean {
  const m = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([0-9a-f]+)`).exec(cookieHeader ?? '');
  return !!m && s.web.sessions.includes(m[1]!);
}
