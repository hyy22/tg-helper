import { db, setting } from './db';
import type { Message, Source } from './types';
export function normalizeText(value: string) {
  return value
    .replace(/\r\n/g, '\n')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\t ]+\n/g, '\n')
    .trim()
    .slice(0, 30000);
}
export function ingest(source: Source, message: Omit<Message, 'id' | 'source_id'>): boolean {
  const text = normalizeText(message.text);
  const cutoff = Date.now() - setting('retentionDays', 7) * 86400000;
  if (!source.enabled || message.date < cutoff || !source.types.includes(message.type))
    return false;
  if (message.type === 'text' && !text) return false;
  if (
    source.users.length &&
    !source.users.some(
      (u) =>
        u.replace(/^@/, '').toLowerCase() === message.sender_name.replace(/^@/, '').toLowerCase() ||
        u === message.sender_id,
    )
  )
    return false;
  if (source.exclude.some((x) => text.toLowerCase().includes(x.toLowerCase()))) return false;
  return (
    db()
      .prepare(
        'INSERT OR IGNORE INTO messages(source_id,telegram_id,sender_id,sender_name,type,text,date,link,created_at,mentioned_me,reply_context) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        source.id,
        message.telegram_id,
        message.sender_id,
        message.sender_name,
        message.type,
        text,
        message.date,
        message.link,
        Date.now(),
        message.mentioned_me ?? 0,
        message.reply_context ?? null,
      ).changes > 0
  );
}
