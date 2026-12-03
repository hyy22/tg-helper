import { Api, type TelegramClient, utils } from 'teleproto';
import type { ReplyContext, Source } from '../lib/types';

const profiles = new WeakMap<TelegramClient, { expires: number; names: Promise<string[]> }>();

// Fetch the full profile only for username mentions. getMe(true) only contains the numeric ID.
async function accountUsernames(client: TelegramClient) {
  const cached = profiles.get(client);
  if (cached && cached.expires > Date.now()) return cached.names;
  const names = client
    .getMe()
    .then((me) =>
      [me.username, ...(me.usernames ?? []).filter((u) => u.active).map((u) => u.username)]
        .filter((name): name is string => !!name)
        .map((name) => '@' + name.toLowerCase()),
    );
  profiles.set(client, { expires: Date.now() + 60000, names });
  try {
    return await names;
  } catch (error) {
    profiles.delete(client);
    throw error;
  }
}

export async function mentionsAccount(client: TelegramClient, m: Api.Message, account: string) {
  const entities = m.entities ?? [];
  if (
    entities.some(
      (e) => e instanceof Api.MessageEntityMentionName && e.userId.toString() === account,
    )
  )
    return true;
  const mentions = entities.filter((e) => e instanceof Api.MessageEntityMention);
  if (!mentions.length) return false;
  const names = await accountUsernames(client);
  return mentions.some((e) =>
    names.includes(m.message.slice(e.offset, e.offset + e.length).toLowerCase()),
  );
}

export function originalReplyContext(
  source: Pick<Source, 'peer'>,
  m: Api.Message,
  account: string,
  name: string,
): ReplyContext | null {
  if (m.out || m.post) return null;
  // Incoming DMs may omit from_id. In groups an explicit user peer is required.
  const sender = m.fromId ?? (m.peerId instanceof Api.PeerUser ? m.peerId : undefined);
  if (!(sender instanceof Api.PeerUser) || sender.userId.toString() === account) return null;
  const header = m.replyTo;
  return {
    accountId: account,
    sourcePeer: source.peer,
    peerId: utils.getPeerId(m.peerId),
    senderId: sender.userId.toString(),
    senderName: name,
    messageId: m.id,
    topicId:
      header instanceof Api.MessageReplyHeader && header.forumTopic
        ? (header.replyToTopId ?? header.replyToMsgId)
        : undefined,
  };
}
