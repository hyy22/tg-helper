'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Loader2, QrCode, Smartphone, RefreshCw } from 'lucide-react';
import type { TelegramAuthStatus } from '@/lib/telegram-auth-types';
import { api, ErrorText } from './ui';
export function TelegramLogin({
  connected,
  onStatusChange,
  notify,
}: {
  connected: boolean;
  onStatusChange: () => void;
  notify: (message: string) => void;
}) {
  const [auth, setAuth] = useState<TelegramAuthStatus>({ step: 'idle' }),
    [mode, setMode] = useState<'phone' | 'qr'>('phone');
  const [phone, setPhone] = useState(''),
    [code, setCode] = useState(''),
    [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [qrImage, setQrImage] = useState(''),
    [now, setNow] = useState(0);
  const callbacks = useRef({ onStatusChange, notify });
  useEffect(() => {
    callbacks.current = { onStatusChange, notify };
  }, [onStatusChange, notify]);
  const notified = useRef(false);
  const receive = useCallback((value: TelegramAuthStatus) => {
    setAuth(value);
    if (value.mode) setMode(value.mode);
    if (value.step === 'connected' && !notified.current) {
      setError('');
      notified.current = true;
      callbacks.current.onStatusChange();
      callbacks.current.notify('Telegram 账号已连接');
    }
  }, []);
  const refresh = useCallback(async () => {
    try {
      receive(await api<TelegramAuthStatus>('telegram/status'));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [receive]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!['code', 'password', 'qr'].includes(auth.step)) return;
    const timer = setInterval(() => void refresh(), 2000);
    return () => clearInterval(timer);
  }, [auth.step, refresh]);
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    let active = true;
    setQrImage('');
    if (auth.qrUrl)
      void import('qrcode')
        .then((QRCode) =>
          QRCode.toDataURL(auth.qrUrl!, { width: 240, margin: 2, errorCorrectionLevel: 'M' }),
        )
        .then((value) => {
          if (active) setQrImage(value);
        })
        .catch(() => {
          if (active) setError('二维码渲染失败，请重新生成。');
        });
    return () => {
      active = false;
    };
  }, [auth.qrUrl]);
  async function command(type: string, body: unknown = {}) {
    if (busy) return;
    setBusy(true);
    setError('');
    notified.current = false;
    try {
      const { id } = await api<{ id: number }>('telegram/' + type, 'POST', body);
      for (let i = 0; i < 180; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const result = await api<{
          status: string;
          result: TelegramAuthStatus & { error?: string };
        }>('telegram/' + id);
        if (result.status === 'failed') throw new Error(result.result.error || 'Telegram 操作失败');
        if (result.status === 'done') {
          setCode('');
          setPassword('');
          if (type === 'disconnect' || type === 'cancelQr') {
            receive({ step: 'idle' });
            setMode('phone');
            callbacks.current.onStatusChange();
          } else {
            receive(result.result);
            await refresh();
            callbacks.current.onStatusChange();
          }
          return;
        }
      }
      throw new Error('后台仍在处理，请稍后查看状态。');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (connected)
    return (
      <div className="connection-box">
        <div className="connection-connected">
          <Check size={18} />
          <span>账号已连接，Session 已加密保存</span>
          <button
            type="button"
            className="text-button danger"
            disabled={busy}
            onClick={() => void command('disconnect')}
          >
            断开连接
          </button>
        </div>
        <ErrorText error={error} />
      </div>
    );
  const delivery = auth.delivery;
  const countdown = delivery ? Math.max(0, Math.ceil((delivery.resendAt - now) / 1000)) : 0;
  const qrPassword = auth.step === 'password' && auth.mode === 'qr';
  return (
    <div className="connection-box">
      <div className="login-methods">
        <button
          type="button"
          className={mode === 'phone' ? 'active' : ''}
          disabled={busy}
          onClick={() => {
            if (mode === 'qr') void command('cancelQr');
            else setMode('phone');
          }}
        >
          <Smartphone size={14} />
          手机号登录
        </button>
        <button
          type="button"
          className={mode === 'qr' ? 'active' : ''}
          disabled={busy}
          onClick={() => {
            setMode('qr');
            void command('qr');
          }}
        >
          <QrCode size={14} />
          扫码登录
        </button>
      </div>
      {mode === 'qr' && !qrPassword ? (
        <div className="qr-login">
          <p>在已登录的手机 Telegram 中打开「设置 → 设备」，扫描下方二维码并确认登录。</p>
          {qrImage ? (
            <img src={qrImage} width={240} height={240} alt="Telegram 登录二维码" />
          ) : auth.step === 'qr' ? (
            <div className="qr-loading">
              <Loader2 className="spin" size={24} />
              <span>正在生成二维码…</span>
            </div>
          ) : (
            <div className="qr-loading">
              <QrCode size={35} />
              <span>
                {auth.error || auth.message || '点击生成二维码后，用手机 Telegram 扫描。'}
              </span>
            </div>
          )}
          <small>二维码会自动更新，整个扫码流程最长等待 5 分钟。</small>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => void command('qr')}
          >
            <RefreshCw size={14} />
            重新生成二维码
          </button>
        </div>
      ) : (
        <>
          <div className="field-row">
            {auth.step === 'password' ? (
              <label>
                两步验证密码
                <input
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="请输入 Telegram 两步验证密码"
                />
              </label>
            ) : auth.step === 'code' ? (
              delivery?.acceptsCode !== false ? (
                <label>
                  {delivery?.channel === '登录邮箱' ? '邮箱验证码' : 'Telegram 验证码'}
                  <input
                    autoComplete="one-time-code"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    placeholder={
                      delivery?.length ? `请输入 ${delivery.length} 位验证码` : '请输入验证码'
                    }
                    maxLength={100}
                  />
                </label>
              ) : null
            ) : (
              <label>
                手机号
                <input
                  type="tel"
                  autoComplete="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+86 13800138000"
                />
              </label>
            )}
            {(auth.step !== 'code' || delivery?.acceptsCode !== false) && (
              <button
                type="button"
                className="secondary"
                disabled={
                  busy ||
                  (auth.step === 'password' ? !password : auth.step === 'code' ? !code : !phone)
                }
                onClick={() =>
                  void command(
                    auth.step === 'password'
                      ? 'password'
                      : auth.step === 'code'
                        ? 'signIn'
                        : 'sendCode',
                    auth.step === 'password'
                      ? { password }
                      : auth.step === 'code'
                        ? { code: code.trim() }
                        : { phone: phone.replace(/\s/g, '') },
                  )
                }
              >
                {busy && <Loader2 size={14} className="spin" />}
                {auth.step === 'password' || auth.step === 'code' ? '确认登录' : '获取验证码'}
              </button>
            )}
          </div>
          {delivery && auth.step === 'code' && (
            <div className="delivery-notice">
              <strong>Telegram 返回渠道：{delivery.channel}</strong>
              <p>{delivery.message}</p>
              {delivery.canResend ? (
                <button
                  type="button"
                  className="text-button"
                  disabled={busy || countdown > 0}
                  onClick={() => void command('resendCode')}
                >
                  {countdown > 0
                    ? `${countdown} 秒后可重发`
                    : `按 Telegram 允许的${delivery.nextChannel || '下一'}方式重发`}
                </button>
              ) : (
                <small>Telegram 没有提供重发渠道，可以切换为扫码登录。</small>
              )}
            </div>
          )}
          {mode === 'phone' && auth.step !== 'idle' && (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => {
                receive({ step: 'idle' });
              }}
            >
              更换手机号 / 重新发起
            </button>
          )}
          {auth.step === 'idle' && (
            <p className="field-hint">
              收不到验证码时可直接使用扫码登录。验证码的投递方式由 Telegram 决定。
            </p>
          )}
        </>
      )}
      {(auth.message || auth.error) && (
        <p className={auth.error ? 'error-text' : 'field-hint'}>{auth.error || auth.message}</p>
      )}
      <ErrorText error={error} />
    </div>
  );
}
