import { setting, setSetting } from './db';
import type { TelegramAuthStatus } from './telegram-auth-types';
export function authStatus(): TelegramAuthStatus {
  const status = setting<TelegramAuthStatus>('telegramChallenge', { step: 'idle' });
  if (status.expiresAt && status.expiresAt <= Date.now() && status.step === 'qr')
    return { step: 'qr', mode: 'qr', message: '二维码刷新中，请稍候。' };
  if (status.expiresAt && status.expiresAt <= Date.now())
    return { step: 'idle', message: '登录请求已过期，请重新获取验证码或二维码。' };
  return status;
}
export function saveAuthStatus(status: TelegramAuthStatus) {
  // QR login tokens are credentials; never store them in the public state or command result.
  setSetting('telegramChallenge', status);
}
