import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Api, type TelegramClient } from 'teleproto';
const directory = mkdtempSync(join(tmpdir(), 'relay-auth-test-'));
process.env.DATA_DIR = directory;
const { db, setSetting, setting } = await import('../src/lib/db');
const { TelegramAuthFlow, codeDelivery, telegramError } = await import('../src/worker/auth');
const { authStatus } = await import('../src/lib/telegram-auth-status');
import type { TelegramCodeDelivery } from '../src/lib/telegram-auth-types';
beforeEach(() => {
  db().prepare('DELETE FROM settings').run();
  setSetting('telegramApiId', '123456');
  setSetting('telegramApiHash', 'test-only-app-secret');
});
after(() => {
  db().close();
  rmSync(directory, { recursive: true, force: true });
});
function sent(
  type: Api.auth.TypeSentCodeType = new Api.auth.SentCodeTypeApp({ length: 5 }),
  nextType?: Api.auth.TypeCodeType,
) {
  return new Api.auth.SentCode({ type, phoneCodeHash: 'secret-code-hash', nextType, timeout: 30 });
}
function clientFor(result: Api.auth.TypeSentCode) {
  const calls: Api.AnyRequest[] = [];
  let connected = 0;
  const client = {
    session: { save: () => 'test-session' },
    checkAuthorization: async () => false,
    invoke: async (request: Api.AnyRequest) => {
      calls.push(request);
      return result;
    },
    signInWithPassword: async () => ({}),
    signInUserWithQrCode: async () => ({}),
  } as unknown as TelegramClient;
  const flow = new TelegramAuthFlow(
    async () => client,
    async () => {
      connected++;
    },
    () => setSetting('telegramSession', 'test-session'),
  );
  return { flow, client, calls, connected: () => connected };
}
test('delivery metadata distinguishes Telegram app, email and unsupported official-only SMS', () => {
  const app = codeDelivery(sent(undefined, new Api.auth.CodeTypeSms()), 1000);
  assert.equal(app.channel, 'Telegram 应用');
  assert.equal(app.nextChannel, '手机短信');
  assert.equal(app.resendAt, 31000);
  assert.equal(app.acceptsCode, true);
  const email = codeDelivery(
    sent(new Api.auth.SentCodeTypeEmailCode({ emailPattern: 't***@example.com', length: 6 })),
  );
  assert.equal(email.channel, '登录邮箱');
  assert.match(email.message, /t\*\*\*@example.com/);
  const firebase = codeDelivery(sent(new Api.auth.SentCodeTypeFirebaseSms({ length: 6 })));
  assert.equal(firebase.acceptsCode, false);
  assert.match(firebase.message, /扫码登录/);
});
test('send code keeps phone/hash encrypted and returns only channel metadata; duplicate sends respect cooldown', async () => {
  const { flow, calls } = clientFor(sent(undefined, new Api.auth.CodeTypeSms()));
  const result = await flow.sendCode('+15555550123');
  assert.equal(result.step, 'code');
  assert.equal(result.delivery?.channel, 'Telegram 应用');
  assert.ok(!JSON.stringify(result).includes('secret-code-hash'));
  assert.ok(!JSON.stringify(result).includes('+15555550123'));
  const stored = db()
    .prepare("SELECT value FROM settings WHERE key='telegramPendingLogin'")
    .get() as { value: string };
  assert.ok(!stored.value.includes('secret-code-hash'));
  assert.ok(!stored.value.includes('+15555550123'));
  assert.equal(setting<string>('telegramSession', ''), 'test-session');
  await assert.rejects(flow.sendCode('+15555550123'), /冷却/);
  assert.equal(calls.length, 1);
});
test('resend uses Telegram ResendCode with the saved hash and server-offered channel', async () => {
  const { flow, calls } = clientFor(sent(undefined, new Api.auth.CodeTypeSms()));
  await flow.sendCode('+15555550123');
  await assert.rejects(flow.resend(), /冷却/);
  const pending = setting<{ phone: string; hash: string; delivery: TelegramCodeDelivery }>(
    'telegramPendingLogin',
    {} as never,
  );
  pending.delivery.resendAt = Date.now() - 1;
  setSetting('telegramPendingLogin', pending);
  await flow.resend();
  assert.ok(calls[1] instanceof Api.auth.ResendCode);
  assert.equal((calls[1] as Api.auth.ResendCode).phoneCodeHash, 'secret-code-hash');
});
test('no fallback channel does not trigger another external request', async () => {
  const { flow, calls } = clientFor(sent());
  await flow.sendCode('+15555550123');
  await assert.rejects(flow.resend(), /未提供重发渠道/);
  assert.equal(calls.length, 1);
});
test('phone challenge survives controller restart and email codes use emailVerification', async () => {
  const { flow, client, calls } = clientFor(
    sent(new Api.auth.SentCodeTypeEmailCode({ emailPattern: 't***@example.com', length: 6 })),
  );
  await flow.sendCode('+15555550123');
  client.invoke = async (request: Api.AnyRequest) => {
    calls.push(request);
    throw { errorMessage: 'SESSION_PASSWORD_NEEDED' };
  };
  const restarted = new TelegramAuthFlow(
    async () => client,
    async () => {},
    () => {},
  );
  const result = await restarted.signIn('123456');
  assert.equal(result.step, 'password');
  const request = calls.at(-1) as Api.auth.SignIn;
  assert.ok(request.emailVerification instanceof Api.EmailVerificationCode);
  assert.equal(request.phoneCode, undefined);
});
test('payment or unsupported responses are not falsely reported as sent codes', async () => {
  const { flow } = clientFor({
    className: 'auth.SentCodePaymentRequired',
  } as Api.auth.SentCodePaymentRequired);
  await assert.rejects(flow.sendCode('+15555550123'), /额外验证/);
  assert.equal(authStatus().step, 'idle');
});
test('QR login refresh callback is encrypted, command result hides the token, cancellation clears it', async () => {
  const { flow, client } = clientFor(sent());
  client.signInUserWithQrCode = async (_credentials, params) => {
    await params.qrCode!({
      token: Buffer.from('secret-login-token'),
      expires: Math.floor(Date.now() / 1000) + 60,
    });
    return new Promise((_resolve, reject) =>
      params.abortSignal!.addEventListener('abort', () => reject(new Error('aborted')), {
        once: true,
      }),
    );
  };
  const result = await flow.startQr();
  assert.equal(result.step, 'qr');
  assert.equal(result.qrUrl, undefined);
  assert.match(authStatus().qrUrl!, /^tg:\/\/login\?token=/);
  const stored = db().prepare("SELECT value FROM settings WHERE key='telegramChallenge'").get() as {
    value: string;
  };
  assert.ok(!stored.value.includes('tg://'));
  await flow.cancelQr();
  assert.equal(authStatus().step, 'idle');
  assert.equal(authStatus().qrUrl, undefined);
});
test('QR two-step verification finishes on the same flow without leaking the password', async () => {
  const { flow, client, connected } = clientFor(sent());
  let resolvePasswordStage: () => void;
  const passwordStage = new Promise<void>((resolve) => {
    resolvePasswordStage = resolve;
  });
  client.signInUserWithQrCode = async (_credentials, params) => {
    const waiting = params.password!();
    resolvePasswordStage();
    assert.equal(await waiting, 'correct-test-password');
    return {} as Api.TypeUser;
  };
  await flow.startQr();
  await passwordStage;
  assert.equal(authStatus().step, 'password');
  await flow.password('correct-test-password');
  for (let i = 0; i < 10 && authStatus().step !== 'connected'; i++)
    await new Promise((resolve) => setImmediate(resolve));
  assert.equal(authStatus().step, 'connected');
  assert.equal(connected(), 1);
  assert.ok(!JSON.stringify(authStatus()).includes('correct-test-password'));
});
test('known Telegram RPC codes produce useful errors and unknown errors stay redacted', () => {
  assert.match(telegramError({ errorMessage: 'API_ID_INVALID' }), /API ID/);
  assert.match(telegramError({ errorMessage: 'FLOOD_WAIT_42' }), /42 秒/);
  assert.ok(!telegramError(new Error('https://api.example/secret-key')).includes('secret-key'));
});
