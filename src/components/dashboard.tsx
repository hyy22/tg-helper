'use client';
import { useEffect, useState, useCallback, useRef } from 'react';
import {
  Radio,
  LayoutDashboard,
  Layers3,
  MessagesSquare,
  Workflow,
  History,
  Settings2,
  Search,
  Plus,
  ArrowUpRight,
  ArrowRight,
  Sun,
  Moon,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  MoreHorizontal,
  Play,
  Pause,
  Pencil,
  Trash2,
  RefreshCw,
  FlaskConical,
  Eye,
  X,
  CheckCircle2,
  CircleAlert,
  FileText,
  Zap,
  Activity,
  Command,
  LogOut,
  Menu,
  Clock3,
  Send,
  Copy,
  Check,
} from 'lucide-react';
import type { Source, Task, Message } from '@/lib/types';
import { SourceEditor, TaskEditor, typeLabels } from './editors';
import { SettingsPanel } from './settings';
import { api, Badge, Empty, Modal, time } from './ui';
import { skipReason } from '@/lib/output';
type Page = 'overview' | 'sources' | 'messages' | 'tasks' | 'runs' | 'settings';
const navs = [
  { id: 'overview', label: '概览', icon: LayoutDashboard },
  { id: 'sources', label: '消息来源', icon: Layers3 },
  { id: 'messages', label: '消息中心', icon: MessagesSquare },
  { id: 'tasks', label: '处理任务', icon: Workflow },
  { id: 'runs', label: '执行记录', icon: History },
  { id: 'settings', label: '系统设置', icon: Settings2 },
] as const;
interface RunRow {
  id: number;
  task_id: number;
  task_name: string;
  source_name: string;
  status: string;
  trigger: string;
  message_count: number;
  matched_count: number;
  duration_ms: number | null;
  created_at: number;
  error?: string;
  delivery_failed?: number;
}
interface Overview {
  messages: number;
  today: number;
  sources: number;
  activeSources: number;
  tasks: number;
  activeTasks: number;
  runs: number;
  success: number;
  pending: number;
  failed: number;
  workerAlive: boolean;
  telegram: { status: string };
  days: { day: string; count: number }[];
  retentionDays: number;
  lastCleanup: number;
  sourceStats: {
    id: number;
    name: string;
    kind: string;
    enabled: number;
    error: string | null;
    count: number;
  }[];
  recentRuns: RunRow[];
}
interface RunDetail extends RunRow {
  skipAI: boolean;
  output: string | null;
  prompt: string | null;
  attempts: number;
  deliveries: {
    id: number;
    action_id: string;
    status: string;
    attempts: number;
    checkpoint: number;
    error: string | null;
    sent_at: number | null;
  }[];
  messages: Message[];
}
export default function Dashboard() {
  const [page, setPage] = useState<Page>('overview');
  const [sources, setSources] = useState<Source[]>([]),
    [tasks, setTasks] = useState<Task[]>([]);
  const [overview, setOverview] = useState<Overview>();
  const [messages, setMessages] = useState<{ items: Message[]; total: number }>({
    items: [],
    total: 0,
  });
  const [runs, setRuns] = useState<{ items: RunRow[]; total: number }>({ items: [], total: 0 });
  const [q, setQ] = useState(''),
    [sourceFilter, setSourceFilter] = useState(''),
    [typeFilter, setTypeFilter] = useState(''),
    [runStatus, setRunStatus] = useState('');
  const [listPage, setListPage] = useState(1);
  const [loading, setLoading] = useState(true),
    [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [sourceEditor, setSourceEditor] = useState<Source | true | null>(null),
    [taskEditor, setTaskEditor] = useState<Task | true | null>(null);
  const [detail, setDetail] = useState<RunDetail | null>(null),
    [preview, setPreview] = useState<{ prompt: string; note: string; skipAI?: boolean } | null>(
      null,
    );
  const detailRequest = useRef(0);
  const [dark, setDark] = useState(false),
    [mobile, setMobile] = useState(false);
  const [busy, setBusy] = useState('');
  const [taskTab, setTaskTab] = useState('all');
  const notify = useCallback((s: string) => {
    setToast(s);
    setTimeout(() => setToast(''), 4000);
  }, []);
  const navigate = useCallback((p: Page) => {
    setPage(p);
    setListPage(1);
    setError('');
    setMobile(false);
    history.replaceState(null, '', '/?page=' + p);
  }, []);
  useEffect(() => {
    const initial = new URLSearchParams(location.search).get('page');
    if (navs.some((n) => n.id === initial)) setPage(initial as Page);
    const saved = localStorage.getItem('relay-theme');
    const useDark =
      saved === 'dark' || (!saved && window.matchMedia('(prefers-color-scheme: dark)').matches);
    setDark(useDark);
    document.documentElement.dataset.theme = useDark ? 'dark' : 'light';
  }, []);
  const refresh = useCallback(async () => {
    try {
      const [s, t, o] = await Promise.all([
        api<Source[]>('sources'),
        api<Task[]>('tasks'),
        api<Overview>('overview'),
      ]);
      setSources(s);
      setTasks(t);
      setOverview(o);
      if (page === 'messages') {
        const params = new URLSearchParams({
          q,
          source: sourceFilter,
          type: typeFilter,
          page: String(listPage),
        });
        setMessages(await api('messages?' + params));
      }
      if (page === 'runs')
        setRuns(
          await api('runs?' + new URLSearchParams({ page: String(listPage), status: runStatus })),
        );
      setError('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [page, q, sourceFilter, typeFilter, listPage, runStatus]);
  useEffect(() => {
    setLoading(true);
    const timer = setTimeout(() => void refresh(), 150);
    const interval = setInterval(() => void refresh(), 10000);
    return () => {
      clearTimeout(timer);
      clearInterval(interval);
    };
  }, [refresh]);
  async function perform(key: string, work: () => Promise<unknown>, message = '操作成功') {
    if (busy) return;
    setBusy(key);
    try {
      await work();
      notify(message);
      await refresh();
    } catch (e) {
      notify((e as Error).message);
    } finally {
      setBusy('');
    }
  }
  async function openRun(id: number) {
    const request = ++detailRequest.current;
    try {
      const run = await api<RunDetail>('runs/' + id);
      if (request === detailRequest.current) setDetail(run);
    } catch (e) {
      if (request === detailRequest.current) notify((e as Error).message);
    }
  }
  function closeRun() {
    detailRequest.current++;
    setDetail(null);
  }
  const detailId = detail?.id;
  useEffect(() => {
    if (!detailId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const run = await api<RunDetail>('runs/' + detailId);
        if (!cancelled) setDetail((current) => (current?.id === detailId ? run : current));
      } catch {}
      if (!cancelled) timer = setTimeout(poll, 3000);
    };
    timer = setTimeout(poll, 3000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [detailId]);
  const active = navs.find((n) => n.id === page)!;
  const descriptions: Record<Page, string> = {
    overview: '消息汇聚于此，重要信息尽在掌握。',
    sources: '连接你的信息渠道，持续捕捉有价值的消息。',
    messages: '所有关注的声音，在这里有序汇聚。',
    tasks: '让重复的信息处理，成为自动运行的工作流。',
    runs: '每一次处理与投递，都有迹可循。',
    settings: '连接服务，配置属于你的自动化工作台。',
  };
  const pageButton =
    page === 'sources' ? (
      <button className="primary" onClick={() => setSourceEditor(true)}>
        <Plus size={17} />
        添加来源
      </button>
    ) : page === 'tasks' || page === 'overview' ? (
      <button
        className="primary"
        onClick={() =>
          sources.length ? setTaskEditor(true) : (navigate('sources'), setSourceEditor(true))
        }
      >
        <Plus size={17} />
        创建任务
      </button>
    ) : null;
  const filteredTasks = tasks.filter(
    (t) => taskTab === 'all' || (taskTab === 'active' ? t.enabled : !t.enabled),
  );
  const successRate = overview?.runs ? Math.round((overview.success / overview.runs) * 100) : 0;
  return (
    <div className="app-shell">
      <aside className={'sidebar ' + (mobile ? 'mobile-open' : '')}>
        <a href="/" className="brand">
          <span className="brand-icon">
            <Radio size={23} />
          </span>
          <span>
            relay<span className="brand-dot">.</span>
          </span>
          <span className="version">BETA</span>
        </a>
        <div className="workspace">
          <span className="workspace-avatar">R</span>
          <div>
            <strong>个人工作空间</strong>
            <small>Telegram Automation</small>
          </div>
          <ChevronDown size={14} />
        </div>
        <div className="nav-label">工作台</div>
        <nav>
          {navs.slice(0, 5).map((n) => (
            <button
              key={n.id}
              className={page === n.id ? 'active' : ''}
              onClick={() => navigate(n.id)}
            >
              <n.icon size={19} />
              <span>{n.label}</span>
              {n.id === 'sources' && sources.length > 0 && (
                <span className="nav-count">{sources.length}</span>
              )}
              {n.id === 'messages' && !!overview?.today && <i className="nav-new" />}
            </button>
          ))}
        </nav>
        <div className="nav-label settings-nav-label">管理</div>
        <nav>
          <button
            className={page === 'settings' ? 'active' : ''}
            onClick={() => navigate('settings')}
          >
            <Settings2 size={19} />
            系统设置
          </button>
        </nav>
        <div className="sidebar-bottom">
          <div className="worker-card">
            <span className={'status-dot ' + (overview?.workerAlive ? 'online' : '')} />
            <div>
              <strong>{overview?.workerAlive ? '后台服务运行中' : '后台服务未连接'}</strong>
              <small>
                {overview?.workerAlive ? '持续监听 · 自动处理' : '请运行 npm run worker'}
              </small>
            </div>
            <Activity size={16} />
          </div>
          <div className="user-row">
            <span className="user-avatar">R</span>
            <div>
              <strong>管理员</strong>
              <small>个人工作空间</small>
            </div>
            <button
              className="icon-button"
              title="退出登录"
              aria-label="退出登录"
              onClick={async () => {
                await api('auth/logout', 'POST', {});
                location.href = '/login';
              }}
            >
              <LogOut size={16} />
            </button>
          </div>
        </div>
      </aside>
      {mobile && <div className="sidebar-shade" onClick={() => setMobile(false)} />}
      <div className="main-shell">
        <header className="topbar">
          <button
            className="icon-button mobile-menu"
            aria-label="打开菜单"
            onClick={() => setMobile(true)}
          >
            <Menu size={21} />
          </button>
          <div className="breadcrumbs">
            <span>工作空间</span>
            <ChevronRight size={13} />
            <strong>{active.label}</strong>
          </div>
          <div className="topbar-right">
            <form
              className="global-search"
              onSubmit={(e) => {
                e.preventDefault();
                navigate('messages');
              }}
            >
              <Search size={16} />
              <input
                aria-label="搜索消息"
                placeholder="搜索消息…"
                value={q}
                onChange={(e) => {
                  setQ(e.target.value);
                  setListPage(1);
                }}
              />
              <button type="submit" aria-label="执行搜索">
                <ArrowRight size={14} />
              </button>
            </form>
            <span className="top-divider" />
            <button
              className="icon-button"
              aria-label={dark ? '切换浅色模式' : '切换深色模式'}
              onClick={() => {
                const value = !dark;
                setDark(value);
                document.documentElement.dataset.theme = value ? 'dark' : 'light';
                localStorage.setItem('relay-theme', value ? 'dark' : 'light');
              }}
            >
              {dark ? <Sun size={18} /> : <Moon size={18} />}
            </button>
            <span className="top-avatar">R</span>
          </div>
        </header>
        <main className="main-content">
          <div className="page-heading">
            <div>
              <div className="eyebrow">YOUR AUTOMATION, IN SYNC</div>
              <h1>
                {page === 'overview' ? '工作台概览' : active.label}
                {page === 'overview' && (
                  <span className="live-pill">
                    <i /> LIVE
                  </span>
                )}
              </h1>
              <p>{descriptions[page]}</p>
            </div>
            <div className="heading-actions">
              {page === 'overview' && (
                <span className="today-date">
                  {new Date().toLocaleDateString('zh-CN', {
                    month: 'long',
                    day: 'numeric',
                    weekday: 'long',
                    timeZone: 'Asia/Shanghai',
                  })}
                </span>
              )}
              {pageButton}
            </div>
          </div>
          {error && (
            <div className="error-banner">
              <CircleAlert size={17} />
              {error}
              <button className="text-button" onClick={() => void refresh()}>
                重试
              </button>
            </div>
          )}
          {page === 'overview' && (
            <>
              <div
                className={
                  'connection-banner ' +
                  (overview?.telegram.status === 'connected' ? 'connected-banner' : '')
                }
              >
                <div className="banner-icon">
                  <Radio size={20} />
                </div>
                <div>
                  <strong>
                    {overview?.telegram.status === 'connected'
                      ? 'Telegram 已连接，信息正在流动'
                      : '让你的信息流，自动运转起来'}
                  </strong>
                  <p>
                    {overview?.telegram.status === 'connected'
                      ? `${overview.activeSources} 个来源正在监听，${overview.activeTasks} 个任务已启用。`
                      : '连接 Telegram 账号，添加消息来源，创建你的第一个自动化任务。'}
                  </p>
                </div>
                <button className="text-button" onClick={() => navigate('settings')}>
                  {overview?.telegram.status === 'connected' ? '管理连接' : '连接 Telegram'}
                  <ArrowRight size={15} />
                </button>
              </div>
              <div className="stats-grid">
                {[
                  {
                    label: '已采集消息',
                    value: overview?.messages || 0,
                    icon: MessagesSquare,
                    sub: `今日新增 ${overview?.today || 0} 条`,
                    color: 'teal',
                    note: `最近 ${overview?.retentionDays || 7} 天`,
                  },
                  {
                    label: '消息来源',
                    value: overview?.sources || 0,
                    icon: Layers3,
                    sub: `${overview?.activeSources || 0} 个来源监听中`,
                    color: 'blue',
                    note: '持续采集',
                  },
                  {
                    label: '处理任务',
                    value: overview?.tasks || 0,
                    icon: Workflow,
                    sub: `${overview?.activeTasks || 0} 个任务已启用`,
                    color: 'violet',
                    note: '独立运行',
                  },
                  {
                    label: '执行成功率',
                    value: successRate + '%',
                    icon: CheckCircle2,
                    sub: `累计执行 ${overview?.runs || 0} 次`,
                    color: 'orange',
                    note: '全部执行',
                  },
                ].map((s, i) => (
                  <div className="stat-card panel" key={s.label}>
                    <div className="stat-top">
                      <span>{s.label}</span>
                      <span className={'stat-icon ' + s.color}>
                        <s.icon size={18} />
                      </span>
                    </div>
                    <div className="stat-value">
                      {loading && !overview
                        ? '—'
                        : typeof s.value === 'number'
                          ? s.value.toLocaleString()
                          : s.value}
                      {i < 3 && <span>{i === 0 ? '条' : '个'}</span>}
                    </div>
                    <div className="stat-bottom">
                      <span>
                        <i className={'mini-dot ' + s.color} />
                        {s.sub}
                      </span>
                      <small>{s.note}</small>
                    </div>
                  </div>
                ))}
              </div>
              <div className="overview-middle">
                <section className="panel chart-panel">
                  <div className="panel-heading">
                    <div>
                      <h3>消息采集趋势</h3>
                      <p>关注的信息，每天都在这里汇聚</p>
                    </div>
                    <span className="period-label">
                      <i /> 最近 7 天
                    </span>
                  </div>
                  <MessageChart days={overview?.days || []} />
                </section>
                <section className="panel flow-panel">
                  <div className="panel-heading">
                    <div>
                      <h3>自动化运行状态</h3>
                      <p>从采集到送达，有序流转</p>
                    </div>
                    <Zap size={18} className="muted" />
                  </div>
                  <div className="flow-steps">
                    {[
                      {
                        icon: Radio,
                        label: '消息采集',
                        note: 'Telegram 用户账号',
                        state: overview?.telegram.status === 'connected' ? '监听中' : '未连接',
                        active: overview?.telegram.status === 'connected',
                      },
                      {
                        icon: SparkIcon,
                        label: '智能处理',
                        note: `${overview?.activeTasks || 0} 个任务已启用`,
                        state: overview?.activeTasks ? '已就绪' : '待配置',
                        active: !!overview?.activeTasks,
                      },
                      {
                        icon: Send,
                        label: '结果投递',
                        note: `${overview?.pending || 0} 条等待投递`,
                        state: overview?.failed ? `${overview.failed} 项异常` : '队列正常',
                        active: !overview?.failed,
                      },
                    ].map((s, i) => (
                      <div className="flow-step" key={s.label}>
                        <span className={'flow-icon flow-' + i}>
                          <s.icon size={19} />
                        </span>
                        <div>
                          <strong>{s.label}</strong>
                          <small>{s.note}</small>
                        </div>
                        <span className={'flow-state ' + (s.active ? 'ok' : 'muted')}>
                          {s.active && <i />}
                          {s.state}
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="flow-footer">
                    <ShieldIcon />
                    <span>处理进度与投递状态自动保存</span>
                  </div>
                </section>
              </div>
              <div className="overview-bottom">
                <section className="panel">
                  <div className="panel-heading">
                    <h3>
                      消息来源<span className="count-label">{sources.length}</span>
                    </h3>
                    <button className="text-button muted" onClick={() => navigate('sources')}>
                      查看全部
                      <ArrowUpRight size={14} />
                    </button>
                  </div>
                  {!sources.length ? (
                    <Empty
                      title="连接你的第一个消息来源"
                      description="把你关注的频道和群组汇聚到这里"
                      action={
                        <button className="secondary" onClick={() => setSourceEditor(true)}>
                          <Plus size={14} />
                          添加来源
                        </button>
                      }
                    />
                  ) : (
                    <div className="source-summary">
                      {overview?.sourceStats.slice(0, 4).map((s, i) => (
                        <div key={s.id}>
                          <Avatar name={s.name} index={i} />
                          <div>
                            <strong>{s.name}</strong>
                            <small>{kindLabel(s.kind)}</small>
                          </div>
                          <span className="source-count">
                            {s.count.toLocaleString()}
                            <small>条消息</small>
                          </span>
                          <Badge
                            status={s.error ? 'error' : s.enabled ? 'enabled' : 'disconnected'}
                            label={s.error ? '异常' : s.enabled ? '监听中' : '已暂停'}
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </section>
                <section className="panel">
                  <div className="panel-heading">
                    <h3>最近执行</h3>
                    <button className="text-button muted" onClick={() => navigate('runs')}>
                      查看全部
                      <ArrowUpRight size={14} />
                    </button>
                  </div>
                  {!overview?.recentRuns.length ? (
                    <Empty
                      title="等待第一条自动化结果"
                      description="创建任务，开始你的自动化工作流"
                      action={
                        <button
                          className="secondary"
                          onClick={() =>
                            sources.length ? setTaskEditor(true) : setSourceEditor(true)
                          }
                        >
                          <Plus size={14} />
                          创建任务
                        </button>
                      }
                    />
                  ) : (
                    <div className="recent-runs">
                      {overview.recentRuns.map((r) => (
                        <button key={r.id} onClick={() => openRun(r.id)}>
                          <span className={'run-icon ' + (r.status === 'success' ? 'ok' : 'muted')}>
                            {r.status === 'success' ? (
                              <CheckCircle2 size={18} />
                            ) : (
                              <Clock3 size={18} />
                            )}
                          </span>
                          <div>
                            <strong>{r.task_name}</strong>
                            <small>
                              {time(r.created_at)} · 命中 {r.matched_count} 条消息
                            </small>
                          </div>
                          <Badge status={r.status} />
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              </div>
              <div className="bottom-note">
                <span className="status-dot online" />
                数据保留最近 {overview?.retentionDays || 7} 天，过期消息每天自动清理。
                <button className="text-button" onClick={() => navigate('settings')}>
                  管理存储策略
                  <ArrowRight size={13} />
                </button>
              </div>
            </>
          )}
          {page === 'sources' && (
            <>
              <div className="page-toolbar">
                <div className="tab-strip">
                  <button className="active">
                    全部来源 <span>{sources.length}</span>
                  </button>
                </div>
                <span className="muted small">
                  {sources.filter((s) => s.enabled).length} 个监听中
                </span>
              </div>
              {!sources.length ? (
                <section className="panel">
                  <Empty
                    title="添加你的第一个消息来源"
                    description="支持 Telegram 频道、群组和个人会话，按用户或消息类型过滤。"
                    action={
                      <button className="primary" onClick={() => setSourceEditor(true)}>
                        <Plus size={16} />
                        添加来源
                      </button>
                    }
                  />
                </section>
              ) : (
                <div className="source-grid">
                  {sources.map((s, i) => (
                    <section className="panel source-card" key={s.id}>
                      <div className="source-card-top">
                        <Avatar name={s.name} index={i} />
                        <Badge
                          status={s.error ? 'error' : s.enabled ? 'enabled' : 'disconnected'}
                          label={s.error ? '采集异常' : s.enabled ? '监听中' : '已暂停'}
                        />
                      </div>
                      <h3>{s.name}</h3>
                      <p className="source-peer">{s.peer}</p>
                      <div className="source-tags">
                        <span>{kindLabel(s.kind)}</span>
                        {s.types.map((t) => (
                          <span key={t}>{typeLabels[t]}</span>
                        ))}
                      </div>
                      <div className="source-info">
                        <span>用户过滤</span>
                        <strong>{s.users.length ? s.users.join(', ') : '全部用户'}</strong>
                      </div>
                      <div className="source-info">
                        <span>关联任务</span>
                        <strong>{tasks.filter((t) => t.source_id === s.id).length} 个</strong>
                      </div>
                      {s.error && <p className="source-error">{s.error}</p>}
                      <div className="card-actions">
                        <button
                          className="text-button"
                          disabled={!!busy}
                          onClick={() =>
                            perform(
                              'source' + s.id,
                              () => api('sources/' + s.id, 'PATCH', { enabled: !s.enabled }),
                              s.enabled ? '来源已暂停' : '来源已启用',
                            )
                          }
                        >
                          {s.enabled ? <Pause size={14} /> : <Play size={14} />}{' '}
                          {s.enabled ? '暂停' : '启用'}
                        </button>
                        <button className="text-button" onClick={() => setSourceEditor(s)}>
                          <Pencil size={14} />
                          编辑
                        </button>
                        <button
                          className="icon-button danger push-right"
                          aria-label={'删除 ' + s.name}
                          onClick={() => {
                            if (confirm('删除此来源及其全部消息、任务和执行记录？'))
                              void perform(
                                'delete-source',
                                () => api('sources/' + s.id, 'DELETE'),
                                '来源已删除',
                              );
                          }}
                        >
                          <Trash2 size={15} />
                        </button>
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </>
          )}
          {page === 'messages' && (
            <section className="panel list-panel">
              <div className="filter-bar">
                <div className="search-field">
                  <Search size={16} />
                  <input
                    aria-label="搜索消息内容或发送人"
                    value={q}
                    onChange={(e) => {
                      setQ(e.target.value);
                      setListPage(1);
                    }}
                    placeholder="搜索消息内容、发送人…"
                  />
                </div>
                <select
                  aria-label="筛选来源"
                  value={sourceFilter}
                  onChange={(e) => {
                    setSourceFilter(e.target.value);
                    setListPage(1);
                  }}
                >
                  <option value="">全部来源</option>
                  {sources.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="筛选消息类型"
                  value={typeFilter}
                  onChange={(e) => {
                    setTypeFilter(e.target.value);
                    setListPage(1);
                  }}
                >
                  <option value="">全部类型</option>
                  {Object.entries(typeLabels).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
                <button
                  className="icon-button"
                  aria-label="刷新消息"
                  onClick={() => void refresh()}
                >
                  <RefreshCw size={16} />
                </button>
              </div>
              {messages.items.length ? (
                <div className="message-list">
                  {messages.items.map((m, i) => (
                    <article key={m.id}>
                      <Avatar name={m.source_name || ''} index={i % 4} />
                      <div className="message-content">
                        <div className="message-meta">
                          <strong>{m.source_name}</strong>
                          <span>·</span>
                          <span>{m.sender_name}</span>
                          <span className="message-type">{typeLabels[m.type]}</span>
                          <time>{time(m.date)}</time>
                        </div>
                        <p>{m.text || `[${typeLabels[m.type]}消息]`}</p>
                        <div className="message-footer">
                          <span>
                            #{m.telegram_id} · 用户 {m.sender_id || '—'}
                          </span>
                          {m.link && (
                            <a href={m.link} target="_blank" rel="noreferrer">
                              查看原文
                              <ExternalLink size={12} />
                            </a>
                          )}
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              ) : (
                <Empty
                  title={q || sourceFilter || typeFilter ? '没有找到匹配消息' : '还没有采集到消息'}
                  description="连接 Telegram 账号并启用消息来源后，消息会自动出现在这里。"
                />
              )}
              <Pagination total={messages.total} page={listPage} onChange={setListPage} />
            </section>
          )}
          {page === 'tasks' && (
            <>
              <div className="page-toolbar">
                <div className="tab-strip">
                  {[
                    ['all', '全部任务', tasks.length],
                    ['active', '运行中', tasks.filter((t) => t.enabled).length],
                    ['paused', '已暂停', tasks.filter((t) => !t.enabled).length],
                  ].map(([key, label, count]) => (
                    <button
                      className={taskTab === key ? 'active' : ''}
                      key={key}
                      onClick={() => setTaskTab(String(key))}
                    >
                      {label}
                      <span>{count}</span>
                    </button>
                  ))}
                </div>
              </div>
              {!filteredTasks.length ? (
                <section className="panel">
                  <Empty
                    title="创建你的自动化任务"
                    description="从信息摘要到意图识别，设置一次，让处理自动发生。"
                    action={
                      <button
                        className="primary"
                        onClick={() =>
                          sources.length ? setTaskEditor(true) : setSourceEditor(true)
                        }
                      >
                        <Plus size={16} />
                        创建任务
                      </button>
                    }
                  />
                </section>
              ) : (
                <div className="task-list">
                  {filteredTasks.map((t) => (
                    <section className="panel task-card" key={t.id}>
                      <div className="task-main">
                        <span className="task-symbol">
                          <Workflow size={23} />
                        </span>
                        <div>
                          <h3>
                            {t.name}
                            <Badge
                              status={t.enabled ? 'enabled' : 'disconnected'}
                              label={t.enabled ? '已启用' : '已暂停'}
                            />
                          </h3>
                          <p>
                            <Radio size={13} />
                            {t.source_name}
                            <span className="dot-divider">·</span>
                            <Clock3 size={13} />
                            {t.config.schedule === 'immediate'
                              ? '立即执行'
                              : t.config.schedule === 'interval'
                                ? `每 ${t.config.intervalMinutes} 分钟`
                                : t.config.times.join('、')}
                            <span className="dot-divider">·</span>
                            {t.config.rules.length} 条匹配规则
                          </p>
                        </div>
                        <button
                          className="icon-button push-right"
                          aria-label={'编辑 ' + t.name}
                          onClick={() => setTaskEditor(t)}
                        >
                          <Pencil size={17} />
                        </button>
                      </div>
                      <p className="task-prompt">
                        {t.config.skipAI
                          ? '直接通知 · 跳过 AI 生成，输出命中的消息原文'
                          : t.config.prompt}
                      </p>
                      <div className="task-bottom">
                        <span className="task-actions-count">
                          <Send size={14} />
                          {t.config.actions.filter((a) => a.enabled).length} 个输出动作{' '}
                          <span className="dot-divider">·</span>
                          <span className="uppercase">
                            {t.config.skipAI ? '原文' : t.config.format}
                          </span>
                        </span>
                        <div className="task-controls">
                          <button
                            className="text-button"
                            disabled={!!busy}
                            onClick={() =>
                              perform(
                                'preview' + t.id,
                                async () => setPreview(await api('tasks/' + t.id + '/preview')),
                                t.config.skipAI ? '通知内容预览已生成' : 'Prompt 预览已生成',
                              )
                            }
                          >
                            <Eye size={14} />
                            预览
                          </button>
                          <button
                            className="text-button"
                            disabled={!!busy}
                            onClick={() =>
                              perform(
                                'test' + t.id,
                                async () => {
                                  const r = await api<{ id: number }>(
                                    'tasks/' + t.id + '/test',
                                    'POST',
                                    {},
                                  );
                                  await openRun(r.id);
                                },
                                '测试任务已加入队列，不会发送输出',
                              )
                            }
                          >
                            <FlaskConical size={14} />
                            测试
                          </button>
                          <button
                            className="text-button"
                            disabled={!!busy}
                            onClick={() =>
                              perform('toggle' + t.id, () =>
                                api('tasks/' + t.id, 'PATCH', { enabled: !t.enabled }),
                              )
                            }
                          >
                            {t.enabled ? <Pause size={14} /> : <Play size={14} />}{' '}
                            {t.enabled ? '暂停' : '恢复'}
                          </button>
                          <button
                            className="secondary small-button"
                            disabled={!!busy}
                            onClick={() =>
                              perform(
                                'run' + t.id,
                                async () => {
                                  const r = await api<{ id: number }>(
                                    'tasks/' + t.id + '/run',
                                    'POST',
                                    {},
                                  );
                                  await openRun(r.id);
                                },
                                '任务已加入执行队列',
                              )
                            }
                          >
                            <Play size={13} />
                            立即执行
                          </button>
                          <button
                            className="icon-button danger"
                            aria-label={'删除任务 ' + t.name}
                            onClick={() => {
                              if (confirm('删除该任务及其执行记录？'))
                                void perform(
                                  'delete-task',
                                  () => api('tasks/' + t.id, 'DELETE'),
                                  '任务已删除',
                                );
                            }}
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      </div>
                      <div className="task-next">
                        下次执行：
                        {t.enabled
                          ? t.config.schedule === 'immediate'
                            ? '新消息到达时'
                            : time(t.next_run)
                          : '已暂停'}
                        <span>已处理至消息 #{t.cursor}</span>
                      </div>
                    </section>
                  ))}
                </div>
              )}
            </>
          )}
          {page === 'runs' && (
            <section className="panel list-panel">
              <div className="filter-bar">
                <strong>
                  执行历史 <span className="count-label">{runs.total}</span>
                </strong>
                <select
                  aria-label="筛选执行状态"
                  className="push-right"
                  value={runStatus}
                  onChange={(e) => {
                    setRunStatus(e.target.value);
                    setListPage(1);
                  }}
                >
                  <option value="">全部状态</option>
                  {['success', 'queued', 'processing', 'generated', 'failed', 'skipped'].map(
                    (v) => (
                      <option key={v} value={v}>
                        {
                          {
                            success: '执行成功',
                            queued: '等待处理',
                            processing: '生成中',
                            generated: '等待投递',
                            failed: '执行失败',
                            skipped: '已跳过',
                          }[v as 'success']
                        }
                      </option>
                    ),
                  )}
                </select>
                <button
                  className="icon-button"
                  onClick={() => void refresh()}
                  aria-label="刷新执行记录"
                >
                  <RefreshCw size={16} />
                </button>
              </div>
              {runs.items.length ? (
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>任务 / 来源</th>
                        <th>状态</th>
                        <th>命中消息</th>
                        <th>耗时</th>
                        <th>执行时间</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {runs.items.map((r) => (
                        <tr key={r.id}>
                          <td>
                            <strong>{r.task_name}</strong>
                            <small>
                              {r.source_name} ·{' '}
                              {r.trigger === 'test'
                                ? '测试'
                                : r.trigger === 'manual'
                                  ? '手动'
                                  : '自动'}
                            </small>
                          </td>
                          <td>
                            <Badge status={r.status} />
                            {!!r.delivery_failed && (
                              <small className="error-text">{r.delivery_failed} 个投递失败</small>
                            )}
                          </td>
                          <td>
                            {r.matched_count}
                            <span className="muted"> / {r.message_count} 条</span>
                          </td>
                          <td>
                            {r.duration_ms !== null ? (r.duration_ms / 1000).toFixed(1) + 's' : '—'}
                          </td>
                          <td className="muted">{time(r.created_at)}</td>
                          <td>
                            <button className="text-button" onClick={() => openRun(r.id)}>
                              查看
                              <ChevronRight size={14} />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty
                  title="还没有执行记录"
                  description="任务运行后，可在这里查看命中消息、生成内容和投递结果。"
                />
              )}
              <Pagination total={runs.total} page={listPage} onChange={setListPage} />
            </section>
          )}
          {page === 'settings' && <SettingsPanel notify={notify} />}
          <footer className="page-footer">
            <span>Relay · 让信息，产生价值。</span>
            <span>
              私人工作空间 <span> / </span> v1.0.0
            </span>
          </footer>
        </main>
      </div>
      {toast && (
        <div className="toast" role="status">
          <CheckCircle2 size={17} />
          {toast}
          <button aria-label="关闭通知" onClick={() => setToast('')}>
            <X size={14} />
          </button>
        </div>
      )}
      {sourceEditor && (
        <SourceEditor
          source={sourceEditor === true ? undefined : sourceEditor}
          onClose={() => setSourceEditor(null)}
          onSaved={() => {
            setSourceEditor(null);
            notify('消息来源已保存');
            void refresh();
          }}
        />
      )}
      {taskEditor && (
        <TaskEditor
          task={taskEditor === true ? undefined : taskEditor}
          sources={sources}
          onClose={() => setTaskEditor(null)}
          onSaved={() => {
            setTaskEditor(null);
            notify('处理任务已保存');
            void refresh();
          }}
        />
      )}
      {preview && (
        <Modal
          wide
          title={preview.skipAI ? '通知内容预览' : 'Prompt 预览'}
          subtitle={preview.note}
          onClose={() => setPreview(null)}
        >
          <div className="form-content">
            <pre className="code-block">
              {preview.prompt || '暂无消息，可在收到新消息后运行测试。'}
            </pre>
          </div>
        </Modal>
      )}
      {detail && (
        <Modal
          wide
          title={'执行记录 #' + detail.id}
          subtitle={detail.task_name + ' · ' + detail.source_name}
          onClose={closeRun}
        >
          <div className="form-content run-detail">
            <div className="detail-stats">
              <Badge status={detail.status} />
              {detail.skipAI && <span>直接通知 · 已跳过 AI 生成</span>}
              <span>
                命中 {detail.matched_count} / {detail.message_count} 条
              </span>
              <span>尝试 {detail.attempts} 次</span>
              <span>{time(detail.created_at)}</span>
            </div>
            {detail.trigger === 'test' && (
              <div className="info-note">
                <FlaskConical size={17} />
                这是一次测试，不执行输出动作，不推进正式处理进度。
              </div>
            )}
            {detail.status === 'skipped' && (
              <div className="info-note">
                <span>
                  {detail.output
                    ? `模型已跳过：${skipReason(detail.output) || '无需处理'}`
                    : detail.error || '没有命中消息，本次已跳过。'}{' '}
                  不运行输出动作。
                </span>
              </div>
            )}
            {detail.trigger === 'test' && ['success', 'generated'].includes(detail.status) && (
              <div className="info-note">
                <span>
                  判断结果：继续投递。正式执行时将运行已启用的输出动作，本次测试仅保存结果。
                </span>
              </div>
            )}
            {detail.error && detail.status !== 'skipped' && (
              <div className="error-banner">
                {detail.error}
                {detail.status === 'failed' && (
                  <button
                    className="text-button"
                    onClick={() =>
                      perform(
                        'retry-run',
                        () => api('runs/' + detail.id + '/retry', 'POST', {}),
                        '已重新加入队列',
                      )
                    }
                  >
                    {detail.skipAI ? '重试处理' : '重试生成'}
                  </button>
                )}
              </div>
            )}
            <div className="result-heading">
              <h3>{detail.skipAI ? '通知内容' : 'LLM 输出'}</h3>
              {detail.output && <CopyButton text={detail.output} />}
            </div>
            <pre className="output-block">
              {detail.output ||
                (detail.status === 'skipped'
                  ? detail.error || '没有命中消息，本次已跳过。'
                  : ['queued', 'processing'].includes(detail.status)
                    ? detail.skipAI
                      ? '等待后台 Worker 匹配消息并整理通知内容…'
                      : '等待后台 Worker 生成结果…'
                    : '暂无输出')}
            </pre>
            {detail.deliveries.length > 0 && (
              <>
                <h3>输出投递</h3>
                <div className="delivery-list">
                  {detail.deliveries.map((d, i) => (
                    <div key={d.id}>
                      <Send size={16} />
                      <div>
                        <strong>输出动作 {i + 1}</strong>
                        <small>
                          {d.attempts} 次尝试 · 已发送 {d.checkpoint} 段
                          {d.error ? ' · ' + d.error : ''}
                        </small>
                      </div>
                      <Badge status={d.status} />
                      {d.status === 'failed' && (
                        <button
                          className="secondary small-button"
                          onClick={() =>
                            perform(
                              'retry-delivery',
                              () => api('deliveries/' + d.id + '/retry', 'POST', {}),
                              '已加入投递队列，不会重新生成',
                            )
                          }
                        >
                          重试投递
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}
            {detail.prompt && (
              <details>
                <summary>查看完整 Prompt 与命中消息上下文</summary>
                <pre className="code-block">{detail.prompt}</pre>
              </details>
            )}
            <p className="field-hint">消息原文按保留策略清理；执行记录与生成结果持续保留。</p>
          </div>
        </Modal>
      )}
    </div>
  );
}
function SparkIcon({ size = 18 }: { size?: number }) {
  return <Zap size={size} />;
}
function ShieldIcon() {
  return <CheckCircle2 size={14} />;
}
function kindLabel(kind: string) {
  return kind === 'channel' ? 'Telegram 频道' : kind === 'group' ? 'Telegram 群组' : '个人会话';
}
function Avatar({ name, index = 0 }: { name: string; index?: number }) {
  return (
    <span className={'source-avatar avatar-' + (index % 4)}>
      {name.slice(0, 1).toUpperCase() || '#'}
    </span>
  );
}
function Pagination({
  total,
  page,
  onChange,
}: {
  total: number;
  page: number;
  onChange: (n: number) => void;
}) {
  return (
    <div className="pagination">
      <span>共 {total.toLocaleString()} 条记录</span>
      <div>
        <button
          className="icon-button"
          disabled={page <= 1}
          aria-label="上一页"
          onClick={() => onChange(page - 1)}
        >
          <ChevronLeft size={16} />
        </button>
        <span>
          {page} / {Math.max(1, Math.ceil(total / 30))}
        </span>
        <button
          className="icon-button"
          disabled={page * 30 >= total}
          aria-label="下一页"
          onClick={() => onChange(page + 1)}
        >
          <ChevronRight size={16} />
        </button>
      </div>
    </div>
  );
}
function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="text-button muted"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        } catch {}
      }}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? '已复制' : '复制'}
    </button>
  );
}
function MessageChart({ days }: { days: { day: string; count: number }[] }) {
  const items = Array.from({ length: 7 }, (_, i) => {
    const day = new Date(Date.now() - (6 - i) * 86400000).toLocaleDateString('sv-SE', {
      timeZone: 'Asia/Shanghai',
    });
    return { day, value: days.find((d) => d.day === day)?.count || 0 };
  });
  const max = Math.max(4, ...items.map((d) => d.value));
  const ceiling = Math.ceil(max / 4) * 4;
  const height = 150;
  const width = 650;
  const coords = items.map((d, i) => [i * (width / 6), height - (d.value / ceiling) * height]);
  const points = coords.map((c) => c.join(',')).join(' ');
  return (
    <div className="chart">
      <div className="chart-y">
        {[4, 3, 2, 1, 0].map((i) => (
          <span key={i}>{Math.round((ceiling * i) / 4)}</span>
        ))}
      </div>
      <div className="chart-area">
        <div className="chart-grid">
          {[0, 1, 2, 3, 4].map((i) => (
            <i key={i} />
          ))}
        </div>
        <svg
          viewBox={`0 -10 ${width} ${height + 20}`}
          preserveAspectRatio="none"
          role="img"
          aria-label="最近7天消息采集数量折线图"
        >
          <defs>
            <linearGradient id="chartFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#189b83" stopOpacity=".18" />
              <stop offset="100%" stopColor="#189b83" stopOpacity=".01" />
            </linearGradient>
          </defs>
          <polygon fill="url(#chartFill)" points={`0,${height} ${points} ${width},${height}`} />
          <polyline
            fill="none"
            stroke="#249e87"
            strokeWidth="2.5"
            vectorEffect="non-scaling-stroke"
            points={points}
          />
          {coords.map(([x, y], i) => (
            <circle
              cx={x}
              cy={y}
              r={3.5}
              fill="#249e87"
              stroke="var(--panel)"
              strokeWidth={2}
              key={i}
            >
              <title>{`${items[i].day}: ${items[i].value} 条`}</title>
            </circle>
          ))}
        </svg>
        <div className="chart-x">
          {items.map((d) => (
            <span key={d.day}>{d.day.slice(5).replace('-', '/')}</span>
          ))}
        </div>
      </div>
    </div>
  );
}
