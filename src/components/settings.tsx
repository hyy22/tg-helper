'use client';
import { useEffect, useState } from 'react';
import { Radio, Bot, Sparkles, Database, ShieldCheck } from 'lucide-react';
import { api, Badge, Submit, ErrorText, time } from './ui';
import { TelegramLogin } from './telegram-login';
interface Settings {
  telegramApiId: string;
  telegramApiHash: string;
  botToken: string;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  retentionDays: number;
  telegram: { status: string; error?: string };
  lastCleanup: number;
  lastCleanupCount: number;
  authEnabled: boolean;
}
export function SettingsPanel({ notify }: { notify: (s: string) => void }) {
  const [data, setData] = useState<Settings>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    api<Settings>('settings')
      .then(setData)
      .catch((e) => setError(e.message));
  }, []);
  if (!data) return <div className="panel loading">{error || '正在加载设置…'}</div>;
  const input = (key: keyof Settings, type = 'text', placeholder = '') => (
    <input
      type={type}
      value={String(data[key] ?? '')}
      onChange={(e) => setData({ ...data, [key]: e.target.value })}
      placeholder={placeholder}
      autoComplete={type === 'password' ? 'new-password' : undefined}
    />
  );
  return (
    <div className="settings-grid">
      <form
        className="settings-main"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            const {
              telegramApiId,
              telegramApiHash,
              botToken,
              llmBaseUrl,
              llmApiKey,
              llmModel,
              retentionDays,
            } = data;
            await api('settings', 'PUT', {
              telegramApiId,
              telegramApiHash,
              botToken,
              llmBaseUrl,
              llmApiKey,
              llmModel,
              retentionDays: Number(retentionDays),
            });
            setData(await api<Settings>('settings'));
            notify('系统配置已保存');
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <section className="panel settings-section">
          <div className="section-title">
            <span className="section-icon">
              <Radio size={20} />
            </span>
            <div>
              <h3>Telegram 用户账号</h3>
              <p>使用当前账号监听消息，也可在任务动作中选择该账号发送消息</p>
            </div>
            <Badge status={data.telegram.status} />
          </div>
          <div className="field-row">
            <label>API ID{input('telegramApiId', 'text', '例如：12345678')}</label>
            <label>API Hash{input('telegramApiHash', 'password', 'Telegram API Hash')}</label>
          </div>
          <p className="field-hint">
            从{' '}
            <a href="https://my.telegram.org/apps" target="_blank" rel="noreferrer">
              my.telegram.org ↗
            </a>{' '}
            获取应用凭证。修改后先保存，再连接账号。
          </p>
          <TelegramLogin
            connected={data.telegram.status === 'connected'}
            notify={notify}
            onStatusChange={() => {
              void api<Settings>('settings')
                .then((updated) =>
                  setData((current) =>
                    current ? { ...current, telegram: updated.telegram } : updated,
                  ),
                )
                .catch((e) => setError(e.message));
            }}
          />
          {data.telegram.error && <p className="error-text">{data.telegram.error}</p>}
        </section>
        <section className="panel settings-section">
          <div className="section-title">
            <span className="section-icon violet">
              <Sparkles size={20} />
            </span>
            <div>
              <h3>语言模型</h3>
              <p>用于消息处理与自然语言意图识别</p>
            </div>
            <span className="subtle-label">OPENAI COMPATIBLE</span>
          </div>
          <label>Base URL{input('llmBaseUrl', 'url', 'https://your-provider.com/v1')}</label>
          <div className="field-row">
            <label>API Key{input('llmApiKey', 'password', 'sk-…')}</label>
            <label>模型名称{input('llmModel', 'text', '输入服务商提供的模型 ID')}</label>
          </div>
        </section>
        <section className="panel settings-section">
          <div className="section-title">
            <span className="section-icon blue">
              <Bot size={20} />
            </span>
            <div>
              <h3>Telegram Bot</h3>
              <p>将处理结果推送到个人、群组或频道</p>
            </div>
          </div>
          <label>Bot Token{input('botToken', 'password', '从 @BotFather 获取 Bot Token')}</label>
          <p className="field-hint">
            推送到个人前，用户需先向 Bot 发送 /start；推送到频道时需授予 Bot 发消息权限。
          </p>
        </section>
        <section className="panel settings-section">
          <div className="section-title">
            <span className="section-icon amber-icon">
              <Database size={20} />
            </span>
            <div>
              <h3>数据保留</h3>
              <p>每天清理过期消息与临时上下文</p>
            </div>
          </div>
          <label>
            消息保留天数
            <input
              type="number"
              min={1}
              max={365}
              value={data.retentionDays}
              onChange={(e) => setData({ ...data, retentionDays: Number(e.target.value) })}
            />
          </label>
          <div className="retention-line">
            <small>
              上次清理：{time(data.lastCleanup)} · 删除 {data.lastCleanupCount} 条
            </small>
            <button
              type="button"
              className="secondary"
              onClick={async () => {
                if (!confirm('立即按已保存的保留策略清理过期消息？')) return;
                try {
                  const r = await api<{ deleted: number }>('settings/cleanup', 'POST', {});
                  notify(`已清理 ${r.deleted} 条过期消息`);
                  setData(await api<Settings>('settings'));
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
            >
              立即清理
            </button>
          </div>
        </section>
        <ErrorText error={error} />
        <div className="settings-save">
          <Submit busy={busy}>保存系统设置</Submit>
        </div>
      </form>
      <aside>
        <div className="panel settings-note">
          <ShieldCheck size={25} />
          <h3>凭证安全</h3>
          <p>API Key、Bot Token 和 Telegram Session 使用 AES-256-GCM 加密保存。</p>
          <p>已保存的凭证会显示为掩码。留存掩码不会覆盖原值，清空字段可移除凭证。</p>
          <div className="note-divider" />
          <Badge
            status={data.authEnabled ? 'enabled' : 'disconnected'}
            label={data.authEnabled ? '管理密码已启用' : '开发模式 · 未设置密码'}
          />
          <p>使用环境变量 ADMIN_PASSWORD 配置管理密码。生产环境必须设置后才能访问。</p>
        </div>
        <div className="side-caption">
          配置一次，持续运转。
          <br />
          Worker 在页面关闭后依然运行。
        </div>
      </aside>
    </div>
  );
}
