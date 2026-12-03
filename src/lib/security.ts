import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
  createHmac,
} from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
export const dataDir = path.resolve(/* turbopackIgnore: true */ process.env.DATA_DIR || './data');
let cachedKey: Buffer;
function key() {
  if (cachedKey) return cachedKey;
  if (process.env.ENCRYPTION_KEY) {
    if (!/^[a-f\d]{64}$/i.test(process.env.ENCRYPTION_KEY))
      throw new Error('ENCRYPTION_KEY 必须为 64 位十六进制');
    return (cachedKey = Buffer.from(process.env.ENCRYPTION_KEY, 'hex'));
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const filename = path.join(dataDir, '.encryption-key');
  if (!existsSync(filename)) {
    try {
      writeFileSync(filename, randomBytes(32), { mode: 0o600, flag: 'wx' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  return (cachedKey = readFileSync(filename));
}
export function encrypt(value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}
export function decrypt<T>(value: string): T {
  const b = Buffer.from(value, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
  decipher.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(b.subarray(28)), decipher.final()]).toString());
}
export const MASK = '••••••••';
export function safeEqual(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
export function signSession(expiry: number) {
  const text = String(expiry);
  return (
    text +
    '.' +
    createHmac('sha256', key())
      .update(text + ':' + process.env.ADMIN_PASSWORD)
      .digest('hex')
  );
}
export function validSession(token: string) {
  const expiry = Number(token.split('.')[0]);
  return Number.isFinite(expiry) && expiry > Date.now() && safeEqual(token, signSession(expiry));
}
export function safeError(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  // Provider bodies and request URLs may contain credentials; persist only our own errors.
  if (message.startsWith('APP:')) return message.slice(4).slice(0, 500);
  if (/FLOOD_WAIT_\d+/.test(message)) return 'Telegram 请求频率受限，请稍后重试';
  if (message.includes('PHONE_CODE_INVALID')) return '验证码错误';
  if (message.includes('PHONE_CODE_EXPIRED')) return '验证码已过期，请重新获取';
  if (message.includes('SESSION_PASSWORD_NEEDED')) return '需要两步验证密码';
  if (message.includes('PASSWORD_HASH_INVALID')) return '两步验证密码错误';
  if (message.includes('AUTH_KEY_UNREGISTERED') || message.includes('SESSION_REVOKED'))
    return 'Telegram Session 已失效，请重新登录';
  return '操作失败：请检查网络、凭证与服务配置后重试';
}
export function appError(message: string): never {
  throw new Error('APP:' + message);
}
