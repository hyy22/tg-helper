import { Api, type TelegramClient } from 'teleproto';
import { generateRandomLong, returnBigInt } from 'teleproto/Helpers.js';
import { _parseMessageText } from 'teleproto/client/messageParse.js';
import type { ReplyOptions, TelegramSender } from '../lib/delivery';
import { appError } from '../lib/security';

export async function sendOriginalReply(
  client: TelegramClient,
  source: Api.TypeInputPeer,
  text: string,
  format: Parameters<TelegramSender>[2],
  { original, privateReply, firstChunk }: ReplyOptions,
) {
  const group = original.peerId.startsWith('-');
  const user = { peer: source, msgId: original.messageId, userId: returnBigInt(original.senderId) };
  const toPrivate = group && privateReply;
  const [body, entities] = await _parseMessageText(
    client,
    text,
    format === 'Markdown' ? 'md' : format === 'HTML' ? 'html' : false,
  );
  if (!body.trim()) appError('消息模板格式化后的内容为空');
  let prefix = '';
  if (group && !toPrivate && firstChunk) {
    const label = original.senderName || original.senderId;
    prefix = label + ' ';
    for (const entity of entities) entity.offset += prefix.length;
    entities.unshift(
      new Api.InputMessageEntityMentionName({
        offset: 0,
        length: label.length,
        userId: new Api.InputUserFromMessage(user),
      }),
    );
  }
  // The high-level send helper cannot reconstruct a peer ID from InputPeerUserFromMessage
  // for short acknowledgements. Match the outgoing RPC directly to its acknowledgement.
  const randomId = generateRandomLong();
  const updates = await client.invoke(
    new Api.messages.SendMessage({
      peer: toPrivate ? new Api.InputPeerUserFromMessage(user) : source,
      replyTo: toPrivate
        ? undefined
        : new Api.InputReplyToMessage({
            replyToMsgId: original.messageId,
            topMsgId: original.topicId,
          }),
      message: prefix + body,
      entities,
      noWebpage: true,
      randomId,
    }),
  );
  if (updates instanceof Api.UpdateShortSentMessage) return updates.id;
  if (updates instanceof Api.Updates || updates instanceof Api.UpdatesCombined) {
    for (const update of updates.updates) {
      if (update instanceof Api.UpdateMessageID && update.randomId?.equals(randomId))
        return update.id;
    }
  }
  appError('Telegram 已响应但未返回消息编号，请核对会话后再重试');
}
