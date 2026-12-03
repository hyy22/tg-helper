import { z } from 'zod';
import safeRegex from 'safe-regex2';
import { usesResultTemplate } from './message-template';
function isHttpUrl(value: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}
const httpUrl = z.string().url().refine(isHttpUrl, '只支持 HTTP(S)');
const rule = z.discriminatedUnion('type', [
  z.object({ type: z.literal('all') }),
  z.object({ type: z.literal('mentionedMe') }),
  z.object({
    type: z.literal('keywords'),
    include: z.array(z.string().min(1).max(100)).max(50),
    exclude: z.array(z.string().min(1).max(100)).max(50),
    mode: z.enum(['any', 'all']),
  }),
  z.object({
    type: z.literal('regex'),
    pattern: z
      .string()
      .min(1)
      .max(500)
      .refine((s) => {
        try {
          return safeRegex(s) && !!new RegExp(s);
        } catch {
          return false;
        }
      }, '正则无效或存在高回溯风险'),
    flags: z
      .string()
      .regex(/^[imsu]*$/)
      .refine((s) => new Set(s).size === s.length),
  }),
  z.object({ type: z.literal('intent'), description: z.string().min(1).max(2000) }),
]);
export const actionSchema = z
  .object({
    id: z.string().min(1).max(100),
    type: z.enum(['telegram', 'reply', 'http']),
    name: z.string().min(1).max(100),
    enabled: z.boolean(),
    groupReply: z.enum(['group', 'private']).optional(),
    sender: z.enum(['bot', 'account']).optional(),
    chatId: z.string().trim().max(100).optional(),
    parseMode: z.enum(['plain', 'Markdown', 'HTML']).optional(),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
    url: httpUrl.optional(),
    headers: z.record(z.string(), z.string().max(4000)).optional(),
    authorization: z.string().max(4000).optional(),
    body: z.string().max(20000).optional(),
    messageTemplate: z.string().max(20000).optional(),
  })
  .superRefine((a, ctx) => {
    if (a.type === 'telegram' && !a.chatId)
      ctx.addIssue({ code: 'custom', message: 'Telegram 动作需要 Chat ID' });
    if (a.type === 'http' && !a.url) ctx.addIssue({ code: 'custom', message: 'HTTP 动作需要 URL' });
  });
export const configSchema = z
  .object({
    schedule: z.enum(['immediate', 'interval', 'daily']),
    intervalMinutes: z.number().int().min(1).max(10080),
    times: z
      .array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/))
      .min(1)
      .max(24),
    timezone: z.string().refine((t) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: t });
        return true;
      } catch {
        return false;
      }
    }, '时区无效'),
    combine: z.enum(['all', 'any']),
    senders: z.array(z.string().trim().min(1).max(100)).max(100).optional(),
    skipAI: z.boolean().optional(),
    allowSkip: z.boolean().optional(),
    rules: z.array(rule).min(1).max(20),
    prompt: z.string().max(20000),
    format: z.enum(['text', 'markdown', 'json']),
    actions: z
      .array(actionSchema)
      .max(20)
      .refine((a) => new Set(a.map((v) => v.id)).size === a.length, '动作 ID 不可重复'),
  })
  .superRefine((config, ctx) => {
    if (!config.skipAI && !config.prompt.trim())
      ctx.addIssue({
        code: 'custom',
        path: ['prompt'],
        message: '请填写 Prompt，或选择跳过 AI 生成',
      });
    if (config.schedule !== 'immediate' && config.actions.some((action) => action.type === 'reply'))
      ctx.addIssue({
        code: 'custom',
        path: ['actions'],
        message: '回复原消息仅适用于立即执行任务',
      });
    if (config.skipAI)
      config.actions.forEach((action, index) => {
        if (
          action.enabled &&
          action.type !== 'http' &&
          usesResultTemplate(action.messageTemplate ?? '')
        )
          ctx.addIssue({
            code: 'custom',
            path: ['actions', index, 'messageTemplate'],
            message: '直接输出不提供 result JSON 字段，请改用 {{output}} 或其他通用变量',
          });
      });
  });
export const taskSchema = z.object({
  name: z.string().trim().min(1).max(100),
  source_id: z.number().int().positive(),
  enabled: z.boolean().default(true),
  config: configSchema,
});
export const sourceSchema = z.object({
  name: z.string().trim().min(1).max(100),
  peer: z
    .string()
    .trim()
    .min(1)
    .max(150)
    .regex(
      /^(@?[a-zA-Z][a-zA-Z0-9_]{3,}|-?\d+|https:\/\/t\.me\/[a-zA-Z0-9_]+)$/,
      '请输入用户名、t.me 链接或数字会话 ID',
    ),
  kind: z.enum(['channel', 'group', 'user']),
  enabled: z.boolean().default(true),
  users: z.array(z.string().trim().min(1).max(100)).max(100).default([]),
  types: z.array(z.enum(['text', 'photo', 'video', 'file', 'voice', 'audio', 'sticker'])).min(1),
  exclude: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
});
export const settingsSchema = z.object({
  telegramApiId: z.string().regex(/^\d*$/).optional(),
  telegramApiHash: z.string().max(200).optional(),
  botToken: z.string().max(300).optional(),
  llmBaseUrl: z
    .string()
    .refine((value) => value === '' || isHttpUrl(value), 'LLM Base URL 必须是有效的 HTTP(S) 地址')
    .optional(),
  llmApiKey: z.string().max(1000).optional(),
  llmModel: z.string().max(200).optional(),
  retentionDays: z.number().int().min(1).max(365).optional(),
});
