import { utils, type TelegramClient } from 'teleproto';
import { sendOriginalReply } from './reply-message';
import { RPCError } from 'teleproto/errors/index.js';
import { db } from '../lib/db';
import { DeliveryError, type TelegramSender, type ReplyOptions } from '../lib/delivery';
import { appError } from '../lib/security';

export async function resolveTelegramPeer(client: TelegramClient, target: string) {
  const peer = target.trim().replace(/^https:\/\/t\.me\//, '');
  if (!/^-?\d+$/.test(peer)) return client.getEntity(peer);
  // A bare numeric ID needs the user's dialog access hash.
  const dialogs = await client.getDialogs({ limit: 500 });
  const dialog = dialogs.find((d) => d.entity && utils.getPeerId(d.entity) === peer);
  if (!dialog?.entity) appError('会话 ID 不在最近 500 个对话中，请使用公开用户名');
  return dialog.entity;
}

// A live update or history poll can observe a message before the send RPC returns its ID.
const pendingSends = new Map<string, Set<Promise<void>>>();

export async function wasSentByAction(account: string, peer: string, messageId: number) {
  const pending = pendingSends.get(account + ':' + peer);
  if (pending) await Promise.allSettled(pending);
  return !!db()
    .prepare('SELECT 1 FROM account_sent_messages WHERE account_id=? AND peer=? AND telegram_id=?')
    .get(account, peer, messageId);
}

function accountSendError(error: unknown) {
  if (error instanceof RPCError) {
    if (error.code === 420 || error.code === 429) {
      const seconds = 'seconds' in error && typeof error.seconds === 'number' ? error.seconds : 0;
      return new DeliveryError('Telegram 限流，请稍后重试', true, seconds * 1000);
    }
    if (error.code === 401 || (error.code === 406 && error.errorMessage === 'AUTH_KEY_DUPLICATED'))
      return new DeliveryError('Telegram 登录已失效，请重新登录', false);
    if (error.code === 403 || /WRITE_FORBIDDEN|ADMIN_REQUIRED|USER_BANNED/.test(error.errorMessage))
      return new DeliveryError('当前账号没有向该会话发消息的权限', false);
    if (error.code === 400 || error.code === 404)
      return new DeliveryError('Telegram 拒绝发送，请检查目标会话和消息格式', false);
  }
  if (
    error instanceof Error &&
    /^(No user has |Cannot find any entity |Could not find the input entity)/.test(error.message)
  )
    return new DeliveryError('找不到目标会话，请检查用户名或会话 ID', false);
  return error;
}

export async function sendWithAccount(
  client: TelegramClient,
  target: string,
  text: string,
  format?: Parameters<TelegramSender>[2],
  reply?: ReplyOptions,
) {
  try {
    const account = (await client.getMe(true)).userId.toString();
    if (reply && reply.original.accountId !== account) appError('当前账号与原消息采集账号不同');
    const entity = await resolveTelegramPeer(client, target);
    const sourceId = utils.getPeerId(entity);
    if (reply && reply.original.peerId !== sourceId) appError('原消息会话已变更，无法回复');
    const peer =
      reply?.privateReply && sourceId.startsWith('-') ? reply.original.senderId : sourceId;
    const key = account + ':' + peer;
    const pending = pendingSends.get(key) ?? new Set<Promise<void>>();
    const request = reply
      ? sendOriginalReply(client, utils.getInputPeer(entity), text, format, reply)
      : client
          .sendMessage(entity, {
            message: text,
            parseMode: format === 'Markdown' ? 'md' : format === 'HTML' ? 'html' : false,
            linkPreview: false,
          })
          .then((sent) => sent.id);
    const send = request.then((messageId) => {
      db()
        .prepare(
          'INSERT OR IGNORE INTO account_sent_messages(account_id,peer,telegram_id) VALUES (?,?,?)',
        )
        .run(account, peer, messageId);
    });
    pending.add(send);
    pendingSends.set(key, pending);
    try {
      await send;
    } finally {
      pending.delete(send);
      if (!pending.size) pendingSends.delete(key);
    }
  } catch (error) {
    throw accountSendError(error);
  }
}
