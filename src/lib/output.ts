import type { Message, MessageType } from './types';

const messageTypes: Record<MessageType, string> = {
  text: '文本',
  photo: '图片',
  video: '视频',
  file: '文件',
  voice: '语音',
  audio: '音频',
  sticker: '贴纸',
};

export function directOutput(messages: Message[], source: string): string {
  return messages
    .map((message) =>
      [
        `${message.sender_name || message.sender_id || '未知发送人'} · ${source} · ${new Date(message.date).toISOString()}`,
        ...(message.type === 'text' ? [] : [`[${messageTypes[message.type]}]`]),
        message.text || (message.type === 'text' ? '[无文字内容]' : ''),
        message.link,
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n\n——\n\n');
}

// Shared with the editor and run details. Only a complete, explicit control object can skip a run.
export function skipReason(output: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    return null;
  }
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !Object.hasOwn(value, '__skip')
  )
    return null;
  const control = value as Record<string, unknown>;
  if (
    control.__skip !== true ||
    typeof control.reason !== 'string' ||
    !control.reason.trim() ||
    control.reason.length > 500 ||
    Object.keys(control).some((key) => !['__skip', 'reason'].includes(key))
  ) {
    throw new Error('APP:跳过协议无效，需要完整输出 {"__skip":true,"reason":"具体原因"}');
  }
  return control.reason.trim();
}
