import { NextRequest, NextResponse } from 'next/server';
import { db, sources, tasks, setting, setSetting, state } from '@/lib/db';
import {
  encrypt,
  decrypt,
  appError,
  safeError,
  MASK,
  safeEqual,
  signSession,
  validSession,
} from '@/lib/security';
import { sourceSchema, taskSchema, settingsSchema } from '@/lib/validation';
import { nextRun } from '@/lib/schedule';
import { enqueueTask, retryRun, previewTask, redactActions } from '@/lib/engine';
import { retryDelivery } from '@/lib/delivery';
import { cleanup } from '@/lib/retention';
import { ZodError } from 'zod';
import type { Action, Task, TaskConfig } from '@/lib/types';
import { authStatus } from '@/lib/telegram-auth-status';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const secretKeys = ['telegramApiHash', 'botToken', 'llmApiKey'];
const loginFailures = new Map<string, { count: number; reset: number }>();
function checkId(x: string) {
  const n = Number(x);
  if (!Number.isSafeInteger(n) || n < 1) appError('无效 ID');
  return n;
}
function mergeActions(actions: Action[], old: Action[]) {
  return actions.map((a) => {
    const previous = old.find((p) => p.id === a.id);
    return {
      ...a,
      authorization: a.authorization === MASK ? previous?.authorization : a.authorization,
      headers: a.headers
        ? Object.fromEntries(
            Object.entries(a.headers).map(([k, v]) => [
              k,
              v === MASK ? previous?.headers?.[k] || '' : v,
            ]),
          )
        : undefined,
    };
  });
}
// Routing snapshots belong to the collector and delivery worker.
const messageColumns =
  'm.id,m.source_id,m.telegram_id,m.sender_id,m.sender_name,m.type,m.text,m.date,m.link,m.created_at,m.mentioned_me';
function publicTask(t: Task) {
  return { ...t, config: { ...t.config, actions: redactActions(t.config.actions) } };
}
async function handler(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const path = (await ctx.params).path;
  const [resource, param, action] = path;
  const method = req.method;
  try {
    if (method !== 'GET') {
      const origin = req.headers.get('origin');
      if (origin && new URL(origin).host !== req.headers.get('host'))
        return NextResponse.json({ error: '跨域请求被拒绝' }, { status: 403 });
      if (
        !['DELETE'].includes(method) &&
        !req.headers.get('content-type')?.includes('application/json')
      )
        return NextResponse.json({ error: '需要 JSON 请求' }, { status: 415 });
      if (Number(req.headers.get('content-length') || 0) > 262144)
        return NextResponse.json({ error: '请求过大' }, { status: 413 });
    }
    if (resource === 'health')
      return NextResponse.json({
        ok: true,
        worker: Date.now() - state<number>('workerHeartbeat', 0) < 20000,
      });
    if (resource === 'auth' && method === 'POST') {
      if (param === 'logout') {
        const response = NextResponse.json({ ok: true });
        response.cookies.delete('tg_session');
        return response;
      }
      const key = req.headers.get('x-forwarded-for')?.split(',')[0] || 'local';
      const now = Date.now();
      const limit = loginFailures.get(key);
      if (limit && limit.reset > now && limit.count >= 10)
        return NextResponse.json({ error: '尝试过多，请 10 分钟后重试' }, { status: 429 });
      const { password } = await req.json();
      if (
        !process.env.ADMIN_PASSWORD ||
        !safeEqual(String(password || ''), process.env.ADMIN_PASSWORD)
      ) {
        loginFailures.set(key, {
          count: (limit && limit.reset > now ? limit.count : 0) + 1,
          reset: now + 600000,
        });
        return NextResponse.json({ error: '管理密码错误' }, { status: 401 });
      }
      loginFailures.delete(key);
      const response = NextResponse.json({ ok: true });
      response.cookies.set('tg_session', signSession(now + 7 * 86400000), {
        httpOnly: true,
        sameSite: 'strict',
        secure:
          req.headers.get('x-forwarded-proto') === 'https' || req.nextUrl.protocol === 'https:',
        path: '/',
        maxAge: 7 * 86400,
      });
      return response;
    }
    if (process.env.NODE_ENV === 'production' && !process.env.ADMIN_PASSWORD)
      return NextResponse.json({ error: '生产环境必须设置 ADMIN_PASSWORD' }, { status: 503 });
    if (process.env.ADMIN_PASSWORD && !validSession(req.cookies.get('tg_session')?.value || ''))
      return NextResponse.json({ error: '请先登录' }, { status: 401 });
    const allowed =
      resource === 'overview' || resource === 'messages'
        ? ['GET']
        : resource === 'sources' || resource === 'tasks'
          ? action
            ? action === 'preview' || action === 'template-sample'
              ? ['GET']
              : ['POST']
            : ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
          : resource === 'runs'
            ? action
              ? ['POST']
              : ['GET']
            : resource === 'deliveries'
              ? ['POST']
              : resource === 'settings'
                ? param
                  ? ['POST']
                  : ['GET', 'PUT']
                : resource === 'telegram'
                  ? ['GET', 'POST']
                  : [];
    if (!allowed.includes(method))
      return NextResponse.json({ error: '请求方法不支持' }, { status: 405 });
    const body = method === 'GET' || method === 'DELETE' ? {} : await req.json();
    if (resource === 'overview' && method === 'GET') {
      const count = (sql: string, ...args: unknown[]) =>
        Number(
          (
            db()
              .prepare(sql)
              .get(...args) as { n: number }
          ).n,
        );
      const days = db()
        .prepare(
          "SELECT strftime('%Y-%m-%d',date/1000,'unixepoch','+8 hours') day, count(*) count FROM messages WHERE date>? GROUP BY day ORDER BY day",
        )
        .all(Date.now() - 7 * 86400000);
      return NextResponse.json({
        messages: count('SELECT count(*) n FROM messages'),
        today: count(
          'SELECT count(*) n FROM messages WHERE date>?',
          Math.floor((Date.now() + 8 * 3600000) / 86400000) * 86400000 - 8 * 3600000,
        ),
        sources: sources().length,
        activeSources: sources().filter((s) => s.enabled).length,
        tasks: tasks().length,
        activeTasks: tasks().filter((t) => t.enabled).length,
        runs: count('SELECT count(*) n FROM runs'),
        success: count("SELECT count(*) n FROM runs WHERE status='success'"),
        pending: count("SELECT count(*) n FROM deliveries WHERE status IN ('pending','sending')"),
        failed:
          count("SELECT count(*) n FROM deliveries WHERE status='failed'") +
          count("SELECT count(*) n FROM runs WHERE status='failed'"),
        workerAlive: Date.now() - state<number>('workerHeartbeat', 0) < 20000,
        telegram: state('telegram', { status: 'unconfigured' }),
        days,
        lastCleanup: state('lastCleanup', 0),
        retentionDays: setting('retentionDays', 7),
        sourceStats: db()
          .prepare(
            'SELECT s.id,s.name,s.kind,s.enabled,s.error,count(m.id) count FROM sources s LEFT JOIN messages m ON m.source_id=s.id GROUP BY s.id ORDER BY count DESC',
          )
          .all(),
        recentRuns: db()
          .prepare(
            'SELECT id,task_name,status,matched_count,created_at,duration_ms FROM runs ORDER BY id DESC LIMIT 5',
          )
          .all(),
      });
    }
    if (resource === 'sources') {
      if (method === 'GET') return NextResponse.json(sources());
      const id = param ? checkId(param) : 0;
      if (method === 'DELETE') {
        db().prepare('DELETE FROM sources WHERE id=?').run(id);
        return NextResponse.json({ ok: true });
      }
      if (method === 'PATCH') {
        db()
          .prepare('UPDATE sources SET enabled=? WHERE id=?')
          .run(body.enabled ? 1 : 0, id);
        return NextResponse.json({ ok: true });
      }
      const s = sourceSchema.parse(body);
      const args = [
        s.name,
        s.peer,
        s.kind,
        s.enabled ? 1 : 0,
        JSON.stringify(s.users),
        JSON.stringify(s.types),
        JSON.stringify(s.exclude),
      ];
      if (method === 'PUT') {
        const current = sources().find((s) => s.id === id);
        if (!current) appError('来源不存在');
        if (current.peer !== s.peer) appError('会话标识不可修改，请创建新来源以保持消息 ID 一致性');
        db()
          .prepare(
            'UPDATE sources SET name=?,peer=?,kind=?,enabled=?,users=?,types=?,exclude=? WHERE id=?',
          )
          .run(...args, id);
      } else
        db()
          .prepare(
            'INSERT INTO sources(name,peer,kind,enabled,users,types,exclude,created_at) VALUES (?,?,?,?,?,?,?,?)',
          )
          .run(...args, Date.now());
      return NextResponse.json({ ok: true });
    }
    if (resource === 'messages' && method === 'GET') {
      const q = req.nextUrl.searchParams;
      const page = Math.max(1, Number(q.get('page')) || 1);
      const where: string[] = ['1=1'];
      const args: unknown[] = [];
      if (q.get('source')) {
        where.push('m.source_id=?');
        args.push(Number(q.get('source')));
      }
      if (q.get('type')) {
        where.push('m.type=?');
        args.push(q.get('type'));
      }
      if (q.get('q')) {
        where.push("(m.text LIKE ? ESCAPE '\\' OR m.sender_name LIKE ? ESCAPE '\\')");
        const pattern = '%' + q.get('q')!.replace(/[\\%_]/g, '\\$&') + '%';
        args.push(pattern, pattern);
      }
      const clause = where.join(' AND ');
      const total = (
        db()
          .prepare(`SELECT count(*) n FROM messages m WHERE ${clause}`)
          .get(...args) as { n: number }
      ).n;
      return NextResponse.json({
        items: db()
          .prepare(
            `SELECT ${messageColumns},s.name source_name FROM messages m JOIN sources s ON s.id=m.source_id WHERE ${clause} ORDER BY m.id DESC LIMIT 30 OFFSET ?`,
          )
          .all(...args, (page - 1) * 30),
        total,
        page,
      });
    }
    if (resource === 'tasks') {
      if (method === 'GET' && !action) return NextResponse.json(tasks().map(publicTask));
      const id = param ? checkId(param) : 0;
      if (action === 'preview') return NextResponse.json(previewTask(id));
      if (action === 'template-sample') {
        if (!tasks().some((task) => task.id === id)) appError('任务不存在');
        const sample = db()
          .prepare(
            "SELECT id,output,task_name,source_name,created_at,matched_count,config FROM runs WHERE task_id=? AND output IS NOT NULL AND status IN ('success','generated') ORDER BY id DESC LIMIT 1",
          )
          .get(id) as { config: string; [key: string]: unknown } | undefined;
        if (!sample) appError('没有可用于预览的结果，请先运行测试');
        const { config, ...result } = sample;
        return NextResponse.json({
          ...result,
          skipAI: config ? !!decrypt<TaskConfig>(config).skipAI : false,
        });
      }
      if (action === 'run' || action === 'test')
        return NextResponse.json({ id: enqueueTask(id, action === 'test' ? 'test' : 'manual') });
      if (method === 'DELETE') {
        if (
          db()
            .prepare("SELECT id FROM runs WHERE task_id=? AND status IN ('queued','processing')")
            .get(id)
        )
          appError('请等待当前任务结束后删除');
        db().prepare('DELETE FROM tasks WHERE id=?').run(id);
        return NextResponse.json({ ok: true });
      }
      if (method === 'PATCH') {
        db()
          .prepare('UPDATE tasks SET enabled=? WHERE id=?')
          .run(body.enabled ? 1 : 0, id);
        return NextResponse.json({ ok: true });
      }
      const old = tasks().find((t) => t.id === id);
      if (old && body.config?.actions)
        body.config.actions = mergeActions(body.config.actions, old.config.actions);
      const t = taskSchema.parse(body);
      if (!sources().some((s) => s.id === t.source_id)) appError('请选择有效来源');
      if (method === 'PUT') {
        if (!old) appError('任务不存在');
        if (old.source_id !== t.source_id) appError('任务来源不可修改，请新建任务');
        db()
          .prepare('UPDATE tasks SET name=?,enabled=?,config=?,next_run=? WHERE id=?')
          .run(t.name, t.enabled ? 1 : 0, encrypt(t.config), nextRun(t.config), id);
      } else {
        const cursor = (
          db()
            .prepare('SELECT COALESCE(MAX(id),0) n FROM messages WHERE source_id=?')
            .get(t.source_id) as { n: number }
        ).n;
        db()
          .prepare(
            'INSERT INTO tasks(source_id,name,enabled,cursor,next_run,config,created_at) VALUES (?,?,?,?,?,?,?)',
          )
          .run(
            t.source_id,
            t.name,
            t.enabled ? 1 : 0,
            cursor,
            nextRun(t.config),
            encrypt(t.config),
            Date.now(),
          );
      }
      return NextResponse.json({ ok: true });
    }
    if (resource === 'runs') {
      const id = param ? checkId(param) : 0;
      if (action === 'retry') {
        retryRun(id);
        return NextResponse.json({ ok: true });
      }
      if (id) {
        const run = db()
          .prepare(
            'SELECT id,task_id,task_name,source_name,status,trigger,from_cursor,to_cursor,message_count,matched_count,output,prompt,error,attempts,created_at,finished_at,duration_ms,config FROM runs WHERE id=?',
          )
          .get(id) as { config: string; [key: string]: unknown } | undefined;
        if (!run) appError('记录不存在');
        const { config, ...result } = run;
        return NextResponse.json({
          ...result,
          skipAI: config ? !!decrypt<TaskConfig>(config).skipAI : false,
          deliveries: db()
            .prepare(
              'SELECT id,action_id,status,attempts,checkpoint,error,sent_at FROM deliveries WHERE run_id=?',
            )
            .all(id),
          messages: db()
            .prepare(
              `SELECT ${messageColumns} FROM messages m JOIN runs r ON m.id>r.from_cursor AND m.id<=r.to_cursor JOIN tasks t ON t.id=r.task_id WHERE r.id=? AND m.source_id=t.source_id ORDER BY m.id`,
            )
            .all(id),
        });
      }
      const page = Math.max(1, Number(req.nextUrl.searchParams.get('page')) || 1);
      const status = req.nextUrl.searchParams.get('status');
      const condition = status ? 'WHERE r.status=?' : '';
      const args = status ? [status] : [];
      return NextResponse.json({
        items: db()
          .prepare(
            `SELECT r.id,r.task_id,r.task_name,r.source_name,r.status,r.trigger,r.message_count,r.matched_count,r.attempts,r.error,r.duration_ms,r.created_at,(SELECT count(*) FROM deliveries d WHERE d.run_id=r.id AND d.status='failed') delivery_failed FROM runs r ${condition} ORDER BY r.id DESC LIMIT 30 OFFSET ?`,
          )
          .all(...args, (page - 1) * 30),
        total: (
          db()
            .prepare(`SELECT count(*) n FROM runs r ${condition}`)
            .get(...args) as { n: number }
        ).n,
        page,
      });
    }
    if (resource === 'deliveries' && action === 'retry') {
      retryDelivery(checkId(param));
      return NextResponse.json({ ok: true });
    }
    if (resource === 'settings') {
      if (method === 'GET') {
        const keys = ['telegramApiId', ...secretKeys, 'llmBaseUrl', 'llmModel', 'retentionDays'];
        return NextResponse.json({
          ...Object.fromEntries(
            keys.map((k) => [
              k,
              secretKeys.includes(k)
                ? setting(k, '')
                  ? MASK
                  : ''
                : setting<unknown>(k, k === 'retentionDays' ? 7 : ''),
            ]),
          ),
          telegram: state('telegram', { status: 'unconfigured' }),
          lastCleanup: state('lastCleanup', 0),
          lastCleanupCount: state('lastCleanupCount', 0),
          authEnabled: !!process.env.ADMIN_PASSWORD,
        });
      }
      if (param === 'cleanup') {
        return NextResponse.json({ deleted: cleanup(Date.now(), true) });
      }
      const settings = settingsSchema.parse(body);
      db().transaction(() => {
        for (const [key, value] of Object.entries(settings))
          if (value !== MASK) setSetting(key, value);
      })();
      return NextResponse.json({ ok: true });
    }
    if (resource === 'telegram') {
      if (method === 'GET') {
        if (param === 'status')
          return NextResponse.json(authStatus(), { headers: { 'Cache-Control': 'no-store' } });
        const command = db()
          .prepare('SELECT id,status,result FROM commands WHERE id=?')
          .get(checkId(param)) as { id: number; status: string; result: string } | undefined;
        return NextResponse.json(
          command ? { ...command, result: command.result ? JSON.parse(command.result) : null } : {},
        );
      }
      if (
        !['sendCode', 'resendCode', 'signIn', 'password', 'disconnect', 'qr', 'cancelQr'].includes(
          param,
        )
      )
        appError('未知 Telegram 操作');
      if (Date.now() - state<number>('workerHeartbeat', 0) > 20000)
        appError('Worker 未运行，请先启动后台服务');
      if (param === 'sendCode' && !/^\+\d{7,15}$/.test(body.phone || ''))
        appError('请输入带国家代码的手机号');
      if (
        param === 'signIn' &&
        (typeof body.code !== 'string' || !body.code.trim() || body.code.length > 100)
      )
        appError('请输入有效验证码');
      if (
        param === 'password' &&
        (typeof body.password !== 'string' || body.password.length > 300 || !body.password)
      )
        appError('请输入两步验证密码');
      const command = db()
        .prepare('INSERT INTO commands(type,payload,created_at) VALUES (?,?,?)')
        .run(param, encrypt(body), Date.now());
      return NextResponse.json({ id: Number(command.lastInsertRowid) });
    }
    return NextResponse.json({ error: '接口不存在' }, { status: 404 });
  } catch (e) {
    const message =
      e instanceof ZodError
        ? e.issues.map((i) => i.message).join('；')
        : String(e).includes('UNIQUE constraint')
          ? '该来源已存在'
          : String(e).includes('FOREIGN KEY')
            ? '存在关联记录，无法执行该操作'
            : safeError(e);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
export { handler as GET, handler as POST, handler as PUT, handler as PATCH, handler as DELETE };
