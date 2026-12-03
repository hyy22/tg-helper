import { db, setting } from './db';
import { decrypt, appError, safeError } from './security';
import type { Run, Action, TaskConfig, ReplyContext } from './types';
import { renderMessageTemplate } from './message-template';

export class DeliveryError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly retryAfter = 0,
  ) {
    super('APP:' + message);
  }
}
export function telegramFailure(
  status: number,
  result: { description?: string; parameters?: { retry_after?: number } },
) {
  const description = result.description || '';
  const detail = /can't parse entities|parse entities|entity.*(?:end|offset)/i.test(description)
    ? '消息格式解析失败，请改用纯文本或检查 Markdown/HTML'
    : /chat not found/i.test(description)
      ? '找不到目标会话，请检查 Chat ID，并确认机器人可以访问'
      : /blocked|kicked|forbidden|not enough rights|chat_write_forbidden/i.test(description)
        ? '机器人没有发送权限、已被移除或被屏蔽'
        : status === 401
          ? 'Bot Token 无效'
          : status === 429
            ? '请求频率受限，稍后自动重试'
            : status >= 500
              ? 'Telegram 服务暂时异常'
              : '请求参数无效，请检查 Chat ID 和消息配置';
  const retryAfter = Number(result.parameters?.retry_after);
  return new DeliveryError(
    `Telegram 投递失败（HTTP ${status}）：${detail}`,
    status === 429 || status >= 500 || status === 408,
    Number.isFinite(retryAfter) ? Math.max(0, Math.min(86400000, retryAfter * 1000)) : 0,
  );
}
interface Delivery {
  id: number;
  run_id: number;
  action: string;
  status: string;
  attempts: number;
  checkpoint: number;
  next_attempt: number;
}
export function splitMessage(text: string, max = 3500): string[] {
  const chars = Array.from(text);
  const chunks: string[] = [];
  let chunk = '',
    units = 0;
  for (const char of chars) {
    if (units + char.length > max) {
      chunks.push(chunk);
      chunk = '';
      units = 0;
    }
    chunk += char;
    units += char.length;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}
export function interpolate(template: string, variables: Record<string, string>): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (full, key) => variables[key] ?? full);
}
export function renderBody(template: string, variables: Record<string, string>): string {
  // JSON string leaves are substituted after parsing, preserving quotes/newlines in LLM output.
  try {
    const value = JSON.parse(template);
    const walk = (v: unknown): unknown =>
      typeof v === 'string'
        ? interpolate(v, variables)
        : Array.isArray(v)
          ? v.map(walk)
          : v && typeof v === 'object'
            ? Object.fromEntries(Object.entries(v).map(([k, val]) => [k, walk(val)]))
            : v;
    return JSON.stringify(walk(value));
  } catch {
    return interpolate(template, variables);
  }
}
export interface ReplyOptions {
  original: ReplyContext;
  privateReply: boolean;
  firstChunk: boolean;
}
export type TelegramSender = (
  chatId: string,
  text: string,
  parseMode?: 'Markdown' | 'HTML',
  reply?: ReplyOptions,
) => Promise<void>;

const sendBotMessage: TelegramSender = async (chatId, text, parseMode) => {
  const token = setting<string>('botToken', '');
  if (!token) appError('请先配置 Telegram Bot Token');
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: parseMode,
      link_preview_options: { is_disabled: true },
    }),
    signal: AbortSignal.timeout(30000),
  });
  const result = (await response.json()) as {
    ok?: boolean;
    description?: string;
    parameters?: { retry_after?: number };
  };
  if (!response.ok || !result.ok) throw telegramFailure(response.status, result);
};

export async function processDelivery(id: number, sendAccountMessage?: TelegramSender) {
  const delivery = db()
    .prepare("SELECT * FROM deliveries WHERE id=? AND status='pending' AND next_attempt<=?")
    .get(id, Date.now()) as Delivery | undefined;
  if (!delivery) return;
  if (
    !db()
      .prepare(
        "UPDATE deliveries SET status='sending',attempts=attempts+1 WHERE id=? AND status='pending'",
      )
      .run(id).changes
  )
    return;
  const run = db().prepare('SELECT * FROM runs WHERE id=?').get(delivery.run_id) as Run;
  const action = decrypt<Action & { replyContext?: string }>(delivery.action);
  const variables = {
    output: run.output || '',
    task: run.task_name,
    source: run.source_name,
    runId: String(run.id),
    date: new Date(run.created_at).toISOString(),
    count: String(run.matched_count),
  };
  try {
    if (action.type !== 'http') {
      const original =
        action.type === 'reply' && action.replyContext
          ? decrypt<ReplyContext>(action.replyContext)
          : undefined;
      if (action.type === 'reply' && !original) appError('缺少原消息回复上下文');
      const send = original || action.sender === 'account' ? sendAccountMessage : sendBotMessage;
      if (!send) appError('Worker 未配置账号发送功能');
      const text = renderMessageTemplate(
        action.messageTemplate ?? '{{output}}',
        run.output || '',
        variables,
      );
      const chunks = splitMessage(text);
      const skipAI = !!decrypt<TaskConfig>(run.config).skipAI;
      for (let i = delivery.checkpoint; i < chunks.length; i++) {
        // A formatted message cannot safely be split through arbitrary Markdown/HTML entities.
        // Long results are sent as plain text; short messages retain the requested parse mode.
        const parse_mode =
          !skipAI && chunks.length === 1 && action.parseMode !== 'plain'
            ? action.parseMode
            : undefined;
        await send(
          original?.sourcePeer ?? action.chatId!,
          chunks[i],
          parse_mode,
          original
            ? {
                original,
                privateReply: action.groupReply === 'private',
                firstChunk: i === 0,
              }
            : undefined,
        );
        db()
          .prepare('UPDATE deliveries SET checkpoint=? WHERE id=?')
          .run(i + 1, id);
      }
    } else {
      const method = action.method || 'POST';
      const url = interpolate(
        action.url!,
        Object.fromEntries(Object.entries(variables).map(([k, v]) => [k, encodeURIComponent(v)])),
      );
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...Object.fromEntries(
          Object.entries(action.headers || {}).map(([k, v]) => [k, interpolate(v, variables)]),
        ),
        'Idempotency-Key': `tg-helper-${run.id}-${id}`,
      };
      if (action.authorization)
        headers.Authorization = interpolate(action.authorization, variables);
      const response = await fetch(url, {
        method,
        headers,
        body: ['GET', 'HEAD'].includes(method)
          ? undefined
          : renderBody(
              action.body || '{"output":"{{output}}","task":"{{task}}","runId":"{{runId}}"}',
              variables,
            ),
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      });
      await response.body?.cancel();
      if (!response.ok)
        throw new DeliveryError(
          `HTTP 投递失败（状态码 ${response.status}）`,
          response.status >= 500 || [408, 425, 429].includes(response.status),
        );
    }
    db()
      .prepare("UPDATE deliveries SET status='sent',error=NULL,sent_at=? WHERE id=?")
      .run(Date.now(), id);
  } catch (e) {
    const attempts = delivery.attempts + 1;
    const code =
      e instanceof Error && e.cause && typeof e.cause === 'object' && 'code' in e.cause
        ? e.cause.code
        : undefined;
    const error =
      code === 'ECONNREFUSED'
        ? '目标服务拒绝连接，请检查端口与监听地址；容器内 localhost 指向容器自身'
        : code === 'ENOTFOUND' || code === 'EAI_AGAIN'
          ? '目标域名无法解析，请检查地址与 DNS'
          : e instanceof Error && ['TimeoutError', 'AbortError'].includes(e.name)
            ? '投递请求超时，请检查目标服务与网络'
            : safeError(e);
    const terminal =
      e instanceof DeliveryError
        ? !e.retryable
        : e instanceof Error && e.message.startsWith('APP:');
    db()
      .prepare('UPDATE deliveries SET status=?,error=?,next_attempt=? WHERE id=?')
      .run(
        terminal || attempts >= 5 ? 'failed' : 'pending',
        error,
        Date.now() +
          Math.max(
            e instanceof DeliveryError ? e.retryAfter : 0,
            Math.min(3600000, 30000 * 2 ** (attempts - 1)),
          ),
        id,
      );
  }
  if (
    !db()
      .prepare("SELECT id FROM deliveries WHERE run_id=? AND status NOT IN ('sent','skipped')")
      .get(run.id)
  )
    db().prepare("UPDATE runs SET status='success' WHERE id=?").run(run.id);
}
export function retryDelivery(id: number) {
  const result = db()
    .prepare(
      "UPDATE deliveries SET status='pending',attempts=0,next_attempt=0,error=NULL WHERE id=? AND status='failed'",
    )
    .run(id);
  if (!result.changes) appError('该投递尚未失败或不存在');
}
