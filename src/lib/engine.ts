import { db, tasks, parseTask, sources } from './db';
import { decrypt, encrypt, safeError, appError } from './security';
import type { Message, Run, TaskConfig, Action, Task } from './types';
import { nextRun } from './schedule';
import { matches, buildPrompt } from './matching';
import { complete, judgeIntent } from './llm';
import { skipReason, directOutput } from './output';
export function enqueueTask(id: number, trigger: 'auto' | 'manual' | 'test' = 'manual'): number {
  return db().transaction(() => {
    const raw = db().prepare('SELECT * FROM tasks WHERE id=?').get(id);
    if (!raw) appError('任务不存在');
    const t = parseTask(raw);
    const source = sources().find((s) => s.id === t.source_id)!;
    if (
      db()
        .prepare("SELECT id FROM runs WHERE task_id=? AND status IN ('queued','processing')")
        .get(id)
    )
      appError('任务正在运行或等待重试');
    const single = t.config.schedule === 'immediate';
    const input =
      trigger === 'test'
        ? (db()
            .prepare(
              'SELECT * FROM (SELECT * FROM messages WHERE source_id=? ORDER BY id DESC LIMIT ?) ORDER BY id',
            )
            .all(t.source_id, single ? 1 : 100) as Message[])
        : (db()
            .prepare('SELECT * FROM messages WHERE source_id=? AND id>? ORDER BY id LIMIT ?')
            .all(t.source_id, t.cursor, single ? 1 : 500) as Message[]);
    // Bound prompt size. Remaining messages stay behind the cursor for a subsequent run.
    let chars = 0;
    const batch: Message[] = [];
    for (const m of input) {
      if (batch.length && chars + m.text.length > 90000) break;
      batch.push(m);
      chars += m.text.length;
    }
    const now = Date.now();
    const result = db()
      .prepare(
        'INSERT INTO runs(task_id,task_name,source_name,trigger,from_cursor,to_cursor,message_count,created_at,config,input) VALUES (?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        t.id,
        t.name,
        source.name,
        trigger,
        t.cursor,
        trigger === 'test' ? t.cursor : (batch.at(-1)?.id ?? t.cursor),
        batch.length,
        now,
        encrypt(t.config),
        encrypt(batch),
      );
    if (trigger !== 'test')
      db().prepare('UPDATE tasks SET next_run=? WHERE id=?').run(nextRun(t.config, now), t.id);
    return Number(result.lastInsertRowid);
  })();
}
export function scheduleTasks(now = Date.now()) {
  for (const t of tasks().filter((t) => t.enabled)) {
    if (!sources().find((s) => s.id === t.source_id)?.enabled) continue;
    if (t.config.schedule === 'immediate') {
      if (
        !db()
          .prepare('SELECT id FROM messages WHERE source_id=? AND id>? LIMIT 1')
          .get(t.source_id, t.cursor)
      )
        continue;
    } else if (t.next_run > now) continue;
    try {
      enqueueTask(t.id, 'auto');
    } catch (e) {
      if (!(e instanceof Error && e.message.includes('正在运行'))) throw e;
    }
  }
}
function advance(run: Run) {
  if (run.trigger !== 'test')
    db()
      .prepare('UPDATE tasks SET cursor=MAX(cursor,?) WHERE id=?')
      .run(run.to_cursor, run.task_id);
}
export async function processRun(id: number) {
  const run = db()
    .prepare("SELECT * FROM runs WHERE id=? AND status='queued' AND next_attempt<=?")
    .get(id, Date.now()) as Run | undefined;
  if (!run) return;
  if (
    !db()
      .prepare(
        "UPDATE runs SET status='processing',attempts=attempts+1 WHERE id=? AND status='queued'",
      )
      .run(id).changes
  )
    return;
  const start = Date.now();
  const config = decrypt<TaskConfig>(run.config);
  try {
    const input = decrypt<Message[]>(run.input);
    let matched: Message[];
    // Once the whole matching stage succeeds, persist it so generation retries don't classify again.
    if (run.match_ids) {
      const ids = new Set(JSON.parse(run.match_ids) as number[]);
      matched = input.filter((m) => ids.has(m.id));
    } else {
      matched = [];
      for (const m of input) if (await matches(m, config, judgeIntent)) matched.push(m);
      db()
        .prepare('UPDATE runs SET match_ids=?,matched_count=? WHERE id=?')
        .run(JSON.stringify(matched.map((m) => m.id)), matched.length, id);
    }
    const enabledActions = config.actions.filter((a) => a.enabled);
    const replyContext = matched.length === 1 ? matched[0].reply_context : null;
    const replySkip = '缺少可回复的个人来信上下文（自己的消息、频道署名或旧采集记录）';
    const onlyIneligibleReplies =
      !replyContext &&
      enabledActions.length > 0 &&
      enabledActions.every((action) => action.type === 'reply');
    if (!matched.length || onlyIneligibleReplies) {
      db().transaction(() => {
        advance(run);
        db()
          .prepare(
            "UPDATE runs SET status='skipped',finished_at=?,duration_ms=?,error=? WHERE id=?",
          )
          .run(Date.now(), Date.now() - start, matched.length ? replySkip : null, id);
      })();
      return;
    }
    let output: string;
    if (config.skipAI) {
      output = directOutput(matched, run.source_name);
    } else {
      const prompt = buildPrompt(config.prompt, matched, config.format, config.allowSkip);
      db().prepare('UPDATE runs SET prompt=? WHERE id=?').run(prompt, id);
      output = await complete(prompt, config.format);
    }
    const skipped = !config.skipAI && config.allowSkip && skipReason(output) !== null;
    db().transaction(() => {
      const actions = skipped || run.trigger === 'test' ? [] : enabledActions;
      for (const action of actions) {
        const reply = action.type === 'reply';
        const ineligible = reply && !replyContext;
        db()
          .prepare(
            'INSERT OR IGNORE INTO deliveries(run_id,action_id,action,status,error) VALUES (?,?,?,?,?)',
          )
          .run(
            id,
            action.id,
            encrypt(reply ? { ...action, replyContext } : action),
            ineligible ? 'skipped' : 'pending',
            ineligible ? replySkip : null,
          );
      }
      advance(run);
      db()
        .prepare(
          'UPDATE runs SET status=?,output=?,finished_at=?,duration_ms=?,error=NULL WHERE id=?',
        )
        .run(
          skipped ? 'skipped' : actions.length ? 'generated' : 'success',
          output,
          Date.now(),
          Date.now() - start,
          id,
        );
    })();
  } catch (e) {
    const attempts = run.attempts + 1;
    db().transaction(() => {
      db()
        .prepare(
          'UPDATE runs SET status=?,error=?,next_attempt=?,finished_at=?,duration_ms=? WHERE id=?',
        )
        .run(
          attempts >= 3 ? 'failed' : 'queued',
          safeError(e),
          Date.now() + Math.min(300000, 15000 * 2 ** (attempts - 1)),
          attempts >= 3 ? Date.now() : null,
          Date.now() - start,
          id,
        );
      if (attempts >= 3 && run.trigger !== 'test')
        db().prepare('UPDATE tasks SET enabled=0 WHERE id=?').run(run.task_id);
    })();
  }
}
export function recoverWork() {
  db().prepare("UPDATE runs SET status='queued' WHERE status='processing'").run();
  db().prepare("UPDATE deliveries SET status='pending' WHERE status='sending'").run();
  db()
    .prepare("UPDATE commands SET status='failed',result=? WHERE status='processing'")
    .run(JSON.stringify({ error: '服务已重启，请重新提交操作' }));
}
// Route by the frozen run configuration so later task edits cannot move queued work.
export async function processNextRun(skipAI = false) {
  const pending = db()
    .prepare("SELECT id,config FROM runs WHERE status='queued' AND next_attempt<=? ORDER BY id")
    .all(Date.now()) as { id: number; config: string }[];
  const run = pending.find(
    (candidate) => !!decrypt<TaskConfig>(candidate.config).skipAI === skipAI,
  );
  if (run) await processRun(run.id);
}
export function retryRun(id: number) {
  return db().transaction(() => {
    const r = db().prepare('SELECT * FROM runs WHERE id=?').get(id) as Run | undefined;
    if (!r) appError('执行记录不存在');
    if (r.status !== 'failed' || r.output) appError('只有处理失败的记录可重试');
    const task = db().prepare('SELECT cursor FROM tasks WHERE id=?').get(r.task_id) as Pick<
      Task,
      'cursor'
    >;
    if (r.trigger !== 'test' && task.cursor !== r.from_cursor)
      appError('任务进度已改变，请执行新任务');
    if (!r.input) appError('原始上下文已清理');
    if (
      db()
        .prepare("SELECT id FROM runs WHERE task_id=? AND status IN ('queued','processing')")
        .get(r.task_id)
    )
      appError('已有运行中的任务');
    db()
      .prepare(
        "UPDATE runs SET status='queued',attempts=0,next_attempt=0,error=NULL,finished_at=NULL WHERE id=?",
      )
      .run(id);
  })();
}
export function previewTask(id: number) {
  const t = tasks().find((t) => t.id === id);
  if (!t) appError('任务不存在');
  const limit = t.config.schedule === 'immediate' ? 1 : 5;
  const messages = db()
    .prepare(
      'SELECT * FROM (SELECT * FROM messages WHERE source_id=? ORDER BY id DESC LIMIT ?) ORDER BY id',
    )
    .all(t.source_id, limit) as Message[];
  return {
    skipAI: !!t.config.skipAI,
    prompt: t.config.skipAI
      ? directOutput(messages, t.source_name || '')
      : buildPrompt(t.config.prompt, messages, t.config.format, t.config.allowSkip),
    messageCount: messages.length,
    note: t.config.skipAI
      ? `原文预览使用最近 ${limit} 条消息，尚未按规则筛选；运行测试可查看实际命中内容，不会发送通知。`
      : `预览使用最近 ${limit} 条消息，实际执行会先按规则匹配。`,
  };
}
export function redactActions(actions: Action[]) {
  return actions.map((a) => ({
    ...a,
    authorization: a.authorization ? '••••••••' : undefined,
    headers: a.headers
      ? Object.fromEntries(Object.keys(a.headers).map((k) => [k, '••••••••']))
      : undefined,
  }));
}
