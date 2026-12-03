export type MessageType = 'text' | 'photo' | 'video' | 'file' | 'voice' | 'audio' | 'sticker';
export interface Source {
  id: number;
  name: string;
  peer: string;
  kind: 'channel' | 'group' | 'user';
  enabled: number;
  users: string[];
  types: MessageType[];
  exclude: string[];
  last_message_id: number;
  resolved_peer: string | null;
  error: string | null;
  created_at: number;
}
export interface ReplyContext {
  accountId: string;
  sourcePeer: string;
  peerId: string;
  senderId: string;
  senderName: string;
  messageId: number;
  topicId?: number;
}
export interface Message {
  id: number;
  source_id: number;
  telegram_id: number;
  sender_id: string;
  sender_name: string;
  mentioned_me?: number;
  reply_context?: string | null;
  type: MessageType;
  text: string;
  date: number;
  link: string;
  source_name?: string;
}
export type Rule =
  | { type: 'all' }
  | { type: 'mentionedMe' }
  | { type: 'keywords'; include: string[]; exclude: string[]; mode: 'any' | 'all' }
  | { type: 'regex'; pattern: string; flags: string }
  | { type: 'intent'; description: string };
export interface Action {
  id: string;
  type: 'telegram' | 'reply' | 'http';
  groupReply?: 'group' | 'private';
  name: string;
  enabled: boolean;
  sender?: 'bot' | 'account';
  chatId?: string;
  parseMode?: 'plain' | 'Markdown' | 'HTML';
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  authorization?: string;
  body?: string;
  messageTemplate?: string;
}
export interface TaskConfig {
  schedule: 'immediate' | 'interval' | 'daily';
  intervalMinutes: number;
  times: string[];
  timezone: string;
  combine: 'all' | 'any';
  senders?: string[];
  skipAI?: boolean;
  allowSkip?: boolean;
  rules: Rule[];
  prompt: string;
  format: 'text' | 'markdown' | 'json';
  actions: Action[];
}
export interface Task {
  id: number;
  source_id: number;
  name: string;
  enabled: number;
  cursor: number;
  next_run: number;
  config: TaskConfig;
  created_at: number;
  source_name?: string;
}
export interface Run {
  id: number;
  task_id: number;
  task_name: string;
  source_name: string;
  status: 'queued' | 'processing' | 'generated' | 'success' | 'failed' | 'skipped';
  trigger: 'auto' | 'manual' | 'test';
  from_cursor: number;
  to_cursor: number;
  message_count: number;
  matched_count: number;
  output: string | null;
  prompt: string | null;
  error: string | null;
  attempts: number;
  next_attempt: number;
  created_at: number;
  finished_at: number | null;
  duration_ms: number | null;
  config: string;
  input: string;
  match_ids: string | null;
}
export const defaultConfig: TaskConfig = {
  schedule: 'interval',
  intervalMinutes: 30,
  times: ['09:00', '18:00'],
  timezone: 'Asia/Shanghai',
  combine: 'all',
  rules: [{ type: 'all' }],
  prompt:
    '请整理以下 Telegram 消息，提取关键信息、重要动态和可执行事项。保留必要的原文链接，使用简洁的中文输出。',
  format: 'markdown',
  actions: [],
};
