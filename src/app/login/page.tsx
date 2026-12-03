'use client';
import { useState } from 'react';
import { Radio, ArrowRight } from 'lucide-react';
export default function Login() {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <main className="login">
      <form
        className="login-card"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            const data = new FormData(e.currentTarget);
            const response = await fetch('/api/auth/login', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ password: data.get('password') }),
            });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error);
            location.href = '/';
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="brand-icon">
          <Radio size={26} />
        </div>
        <h1>欢迎回到 Relay</h1>
        <p className="muted">登录你的 Telegram 自动化工作台</p>
        <label>
          管理密码
          <input
            name="password"
            type="password"
            required
            autoComplete="current-password"
            autoFocus
          />
        </label>
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <button className="primary" disabled={busy}>
          {busy ? '登录中…' : '进入工作台'}
          <ArrowRight size={16} />
        </button>
      </form>
    </main>
  );
}
