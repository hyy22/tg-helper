import { createHash } from 'node:crypto';
import { Api, type TelegramClient } from 'teleproto';
import { setting, setSetting } from '../lib/db';
import { appError, safeError } from '../lib/security';
import { authStatus, saveAuthStatus } from '../lib/telegram-auth-status';
import type { TelegramAuthStatus, TelegramCodeDelivery } from '../lib/telegram-auth-types';

type AuthClient = Pick<
  TelegramClient,
  'invoke' | 'checkAuthorization' | 'signInWithPassword' | 'signInUserWithQrCode' | 'session'
>;
interface PendingLogin {
  phone: string;
  hash: string;
  expires: number;
  signature: string;
  delivery: TelegramCodeDelivery;
}
const channels: Record<string, string> = {
  App: 'Telegram 应用',
  Sms: '手机短信',
  FirebaseSms: '官方客户端短信验证',
  Call: '语音电话',
  FlashCall: '来电号码',
  MissedCall: '未接来电',
  EmailCode: '登录邮箱',
  SetUpEmailRequired: '需设置登录邮箱',
  FragmentSms: 'Fragment',
  SmsWord: '短信单词',
  SmsPhrase: '短信短语',
};
function channel(name: string) {
  return channels[name.replace(/^auth\.(?:SentCodeType|CodeType)/, '')] || '未知验证方式';
}
export function codeDelivery(sent: Api.auth.SentCode, now = Date.now()): TelegramCodeDelivery {
  const type = sent.type;
  const kind = type.className.replace('auth.SentCodeType', '');
  const acceptsCode = !['FirebaseSms', 'SetUpEmailRequired'].includes(kind) && kind in channels;
  const message =
    kind === 'App'
      ? 'Telegram 返回的投递方式为应用内消息，请查看该手机号已登录设备中的官方 Telegram 服务对话。'
      : kind === 'EmailCode'
        ? `验证码投递到登录邮箱${'emailPattern' in type ? '（' + type.emailPattern + '）' : ''}，请检查该邮箱。`
        : kind === 'FirebaseSms'
          ? 'Telegram 要求官方客户端完成短信设备验证。此网页无法代为完成，请使用扫码登录。'
          : kind === 'SetUpEmailRequired'
            ? 'Telegram 要求先设置登录邮箱，请在官方应用中完成，或使用扫码登录。'
            : kind === 'Sms'
              ? 'Telegram 返回的投递方式为手机短信，请检查此手机号的短信。'
              : `Telegram 返回的验证方式：${channel(type.className)}。如仍无法收到，请使用扫码登录。`;
  return {
    channel: channel(type.className),
    message,
    length: 'length' in type ? type.length : undefined,
    nextChannel: sent.nextType ? channel(sent.nextType.className) : undefined,
    canResend: !!sent.nextType,
    resendAt: now + Math.max(1, sent.timeout ?? 60) * 1000,
    expiresAt: now + 300000,
    acceptsCode,
  };
}
export function telegramError(error: unknown): string {
  const rpc =
    error && typeof error === 'object' && 'errorMessage' in error ? String(error.errorMessage) : '';
  const messages: Record<string, string> = {
    API_ID_INVALID: 'Telegram API ID 或 API Hash 无效，请核对应用凭证。',
    API_ID_PUBLISHED_FLOOD: '该 Telegram API 应用凭证被限制，请使用自己的 API 应用。',
    PHONE_NUMBER_INVALID: 'Telegram 判定手机号无效，请核对国家代码及号码。',
    PHONE_NUMBER_BANNED: '该手机号被 Telegram 限制登录，请先在官方应用中处理。',
    PHONE_NUMBER_FLOOD: '该手机号请求验证码过于频繁，请稍后再试。',
    SEND_CODE_UNAVAILABLE: 'Telegram 当前没有可用的验证码投递方式，请使用扫码登录。',
    PHONE_CODE_EMPTY: '请输入验证码。',
    EMAIL_VERIFY_EXPIRED: '邮箱验证码已过期，请重新获取。',
    UPDATE_APP_TO_LOGIN: 'Telegram 要求更新登录客户端，请稍后重试或使用扫码登录。',
  };
  if (messages[rpc]) return messages[rpc];
  if (/^FLOOD_WAIT_\d+$/.test(rpc)) return `Telegram 要求等待 ${rpc.slice(11)} 秒后重试。`;
  return safeError(error);
}
export class TelegramAuthFlow {
  private qrAbort?: AbortController;
  private qrPromise?: Promise<void>;
  private passwordWaiter?: { resolve: (password: string) => void; reject: (error: Error) => void };
  constructor(
    private getClient: () => Promise<AuthClient>,
    private onConnected: (client: AuthClient) => Promise<void>,
    private onPendingSession: (client: AuthClient) => void,
  ) {}
  private credentials() {
    const apiId = Number(setting<string>('telegramApiId', '')),
      apiHash = setting<string>('telegramApiHash', '');
    if (!apiId || !apiHash) appError('请先保存 Telegram API ID 和 API Hash');
    return { apiId, apiHash };
  }
  private signature() {
    return createHash('sha256').update(JSON.stringify(this.credentials())).digest('hex');
  }
  private pending() {
    const p = setting<PendingLogin | null>('telegramPendingLogin', null);
    if (!p || p.expires <= Date.now() || p.signature !== this.signature())
      appError('登录已过期，请重新获取验证码');
    return p;
  }
  private async finish(client: AuthClient) {
    await this.onConnected(client);
    setSetting('telegramPendingLogin', null);
    saveAuthStatus({ step: 'connected' });
  }
  private async received(
    client: AuthClient,
    phone: string,
    result: Api.auth.TypeSentCode,
  ): Promise<TelegramAuthStatus> {
    if (result instanceof Api.auth.SentCodeSuccess) {
      await this.finish(client);
      return authStatus();
    }
    if (!(result instanceof Api.auth.SentCode))
      appError('Telegram 要求在官方客户端完成额外验证，请使用扫码登录。');
    if (!result.phoneCodeHash) appError('Telegram 未返回有效的验证请求，请使用扫码登录。');
    const delivery = codeDelivery(result);
    this.onPendingSession(client);
    setSetting('telegramPendingLogin', {
      phone,
      hash: result.phoneCodeHash,
      expires: delivery.expiresAt,
      signature: this.signature(),
      delivery,
    } satisfies PendingLogin);
    const status: TelegramAuthStatus = {
      step: 'code',
      mode: 'phone',
      delivery,
      expiresAt: delivery.expiresAt,
    };
    saveAuthStatus(status);
    return status;
  }
  async sendCode(phone: string) {
    await this.cancelQr();
    const c = await this.getClient();
    if (await c.checkAuthorization()) appError('账号已连接，请先断开连接');
    const old = setting<PendingLogin | null>('telegramPendingLogin', null);
    if (
      old &&
      old.phone === phone &&
      old.signature === this.signature() &&
      old.delivery.resendAt > Date.now()
    )
      appError('请等待当前验证码投递冷却时间结束，或使用扫码登录。');
    let result: Api.auth.TypeSentCode;
    try {
      result = await c.invoke(
        new Api.auth.SendCode({
          ...this.credentials(),
          phoneNumber: phone,
          settings: new Api.CodeSettings({}),
        }),
      );
    } catch (e) {
      if ((e as { errorMessage?: string }).errorMessage !== 'AUTH_RESTART') throw e;
      result = await c.invoke(
        new Api.auth.SendCode({
          ...this.credentials(),
          phoneNumber: phone,
          settings: new Api.CodeSettings({}),
        }),
      );
    }
    return this.received(c, phone, result);
  }
  async resend() {
    const p = this.pending();
    if (!p.delivery.canResend) appError('Telegram 未提供重发渠道，请使用扫码登录。');
    if (Date.now() < p.delivery.resendAt) appError('请等待 Telegram 指定的冷却时间结束。');
    const c = await this.getClient();
    return this.received(
      c,
      p.phone,
      await c.invoke(new Api.auth.ResendCode({ phoneNumber: p.phone, phoneCodeHash: p.hash })),
    );
  }
  async signIn(code: string) {
    const p = this.pending();
    if (!p.delivery.acceptsCode) appError(p.delivery.message);
    const c = await this.getClient();
    try {
      const authorization = await c.invoke(
        new Api.auth.SignIn({
          phoneNumber: p.phone,
          phoneCodeHash: p.hash,
          ...(p.delivery.channel === '登录邮箱'
            ? { emailVerification: new Api.EmailVerificationCode({ code }) }
            : { phoneCode: code }),
        }),
      );
      if (!(authorization instanceof Api.auth.Authorization))
        appError('该手机号尚未完成 Telegram 注册，请先在官方客户端登录。');
    } catch (e) {
      if ((e as { errorMessage?: string }).errorMessage !== 'SESSION_PASSWORD_NEEDED') throw e;
      const status: TelegramAuthStatus = { step: 'password', mode: 'phone', expiresAt: p.expires };
      saveAuthStatus(status);
      return status;
    }
    await this.finish(c);
    return authStatus();
  }
  async password(value: string) {
    if (this.passwordWaiter) {
      this.passwordWaiter.resolve(value);
      this.passwordWaiter = undefined;
      return { step: 'qr', mode: 'qr' } as TelegramAuthStatus;
    }
    if (this.qrAbort) return { step: 'qr', mode: 'qr' } as TelegramAuthStatus;
    this.pending();
    const c = await this.getClient();
    await c.signInWithPassword(this.credentials(), {
      password: async () => value,
      onError: async (e) => {
        throw e;
      },
    });
    await this.finish(c);
    return authStatus();
  }
  async startQr() {
    await this.cancelQr();
    const c = await this.getClient();
    if (await c.checkAuthorization()) appError('账号已连接，请先断开连接');
    setSetting('telegramPendingLogin', null);
    this.onPendingSession(c);
    const controller = new AbortController();
    this.qrAbort = controller;
    saveAuthStatus({ step: 'qr', mode: 'qr', expiresAt: Date.now() + 300000 });
    controller.signal.addEventListener(
      'abort',
      () => this.passwordWaiter?.reject(new Error('APP:扫码登录已结束')),
      { once: true },
    );
    const deadline = setTimeout(() => controller.abort(), 300000);
    deadline.unref();
    this.qrPromise = c
      .signInUserWithQrCode(this.credentials(), {
        abortSignal: controller.signal,
        qrCode: async ({ token, expires }) => {
          if (controller.signal.aborted) return;
          saveAuthStatus({
            step: 'qr',
            mode: 'qr',
            qrUrl: 'tg://login?token=' + token.toString('base64url'),
            expiresAt: expires * 1000,
          });
        },
        password: async () => {
          if (controller.signal.aborted) appError('扫码登录已取消');
          saveAuthStatus({ step: 'password', mode: 'qr', expiresAt: Date.now() + 300000 });
          return new Promise<string>((resolve, reject) => {
            this.passwordWaiter = { resolve, reject };
          });
        },
        onError: async (error) => {
          throw error;
        },
      })
      .then(async () => {
        if (!controller.signal.aborted) await this.finish(c);
      })
      .catch((error) => {
        saveAuthStatus(
          controller.signal.aborted
            ? { step: 'idle', message: '扫码登录已结束，请重新生成二维码。' }
            : { step: 'error', mode: 'qr', error: telegramError(error) },
        );
      })
      .finally(() => {
        clearTimeout(deadline);
        if (this.qrAbort === controller) {
          this.qrAbort = undefined;
          this.passwordWaiter = undefined;
        }
      });
    return { step: 'qr', mode: 'qr' } as TelegramAuthStatus;
  }
  async cancelQr() {
    const active = this.qrAbort;
    active?.abort();
    this.passwordWaiter?.reject(new Error('APP:扫码登录已取消'));
    this.passwordWaiter = undefined;
    if (active) {
      await this.qrPromise;
      saveAuthStatus({ step: 'idle' });
    }
  }
  async reset() {
    await this.cancelQr();
    setSetting('telegramPendingLogin', null);
    saveAuthStatus({ step: 'idle' });
  }
}
