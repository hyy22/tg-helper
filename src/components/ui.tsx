'use client';
import { useEffect, useRef } from 'react';
import { X, Loader2 } from 'lucide-react';
export async function api<T = Record<string, unknown>>(
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  const response = await fetch('/api/' + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const value = await response.json();
  if (response.status === 401) {
    location.href = '/login';
    throw new Error('请先登录');
  }
  if (!response.ok) throw new Error(value.error || '请求失败');
  return value;
}
export const time = (value: number | null | undefined) =>
  value
    ? new Date(value).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : '—';
export const statusLabels: Record<string, string> = {
  queued: '等待处理',
  processing: '生成中',
  generated: '等待投递',
  success: '执行成功',
  failed: '执行失败',
  skipped: '已跳过',
  pending: '等待重试',
  sending: '投递中',
  sent: '已投递',
  connected: '已连接',
  disconnected: '未连接',
  unconfigured: '未配置',
  error: '连接异常',
};
export function Badge({ status, label }: { status: string; label?: string }) {
  return (
    <span
      className={
        'badge ' +
        (['success', 'sent', 'connected', 'enabled'].includes(status)
          ? 'green'
          : ['failed', 'error'].includes(status)
            ? 'red'
            : ['queued', 'pending', 'generated', 'processing', 'sending'].includes(status)
              ? 'amber'
              : 'gray')
      }
    >
      <i />
      {label || statusLabels[status] || status}
    </span>
  );
}
export function Empty({
  title = '还没有数据',
  description = '完成配置后，数据会自动出现在这里。',
  action,
}: {
  title?: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="empty">
      <div className="empty-orbit">✧</div>
      <h3>{title}</h3>
      <p>{description}</p>
      {action}
    </div>
  );
}
export function Modal({
  title,
  subtitle,
  children,
  onClose,
  wide = false,
}: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement;
    const listener = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeRef.current();
      if (e.key === 'Tab') {
        const nodes = ref.current?.querySelectorAll<HTMLElement>(
          'button,input,select,textarea,a[href]',
        );
        if (!nodes?.length) return;
        const first = nodes[0],
          last = nodes[nodes.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', listener);
    ref.current?.querySelector<HTMLElement>('input,button')?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', listener);
      document.body.style.overflow = overflow;
      previous?.focus();
    };
  }, []);
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={'modal ' + (wide ? 'wide' : '')}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        ref={ref}
      >
        <header>
          <div>
            <h2>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <button className="icon-button" onClick={onClose} aria-label="关闭">
            <X size={19} />
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}
export function Submit({
  busy,
  children = '保存配置',
}: {
  busy: boolean;
  children?: React.ReactNode;
}) {
  return (
    <button type="submit" className="primary" disabled={busy}>
      {busy && <Loader2 size={15} className="spin" />}
      {children}
    </button>
  );
}
export function ErrorText({ error }: { error: string }) {
  return error ? (
    <p className="error-text" role="alert">
      {error}
    </p>
  ) : null;
}
