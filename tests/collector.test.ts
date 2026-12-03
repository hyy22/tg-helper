import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Api, utils } from 'teleproto';
import bigInt from 'big-integer';
import { BinaryReader } from 'teleproto/extensions/BinaryReader.js';
import { withTelegramLinks } from '../src/lib/links';
const directory = mkdtempSync(join(tmpdir(), 'relay-collector-test-'));
process.env.DATA_DIR = directory;
const { db, sources } = await import('../src/lib/db');
const { ingest } = await import('../src/lib/ingest');
after(() => {
  db().close();
  rmSync(directory, { recursive: true, force: true });
});

test('decoded Telegram messages with null entities are ingested before later linked messages', () => {
  const id = Number(
    db()
      .prepare('INSERT INTO sources(name,peer,kind,created_at) VALUES (?,?,?,?)')
      .run('采集回归测试', '@collector_test', 'group', Date.now()).lastInsertRowid,
  );
  const source = sources().find((s) => s.id === id)!;
  const now = Math.floor(Date.now() / 1000);
  const messages = [
    new Api.Message({
      id: 1,
      peerId: new Api.PeerChannel({ channelId: bigInt(1) }),
      date: now,
      message: '普通消息，没有格式实体',
    }),
    new Api.Message({
      id: 2,
      peerId: new Api.PeerChannel({ channelId: bigInt(1) }),
      date: now,
      message: '购买',
      entities: [
        new Api.MessageEntityTextUrl({ offset: 0, length: 2, url: 'https://short.example/shop' }),
      ],
    }),
  ];
  for (const wireMessage of messages) {
    const decoded = new BinaryReader(wireMessage.getBytes()).tgReadObject() as Api.Message;
    if (decoded.id === 1) assert.equal(decoded.entities, null);
    assert.equal(
      ingest(source, {
        telegram_id: decoded.id,
        sender_id: '42',
        sender_name: '@test',
        type: 'text',
        text: withTelegramLinks(decoded.message, decoded.entities),
        date: decoded.date * 1000,
        link: '',
      }),
      true,
    );
  }
  const saved = db()
    .prepare('SELECT telegram_id,text FROM messages WHERE source_id=? ORDER BY telegram_id')
    .all(id) as { telegram_id: number; text: string }[];
  assert.equal(saved.length, 2);
  assert.equal(saved[0].text, '普通消息，没有格式实体');
  assert.ok(saved[1].text.includes('https://short.example/shop'));
  assert.equal(withTelegramLinks('原文', undefined), '原文');
  assert.equal(withTelegramLinks('原文', []), '原文');
});

test('account sends are excluded during the RPC and in later history for the same account and peer', async (t) => {
  const { TelegramClient } = await import('teleproto');
  const { StringSession } = await import('teleproto/sessions/index.js');
  const { FloodWaitError, ChatWriteForbiddenError } = await import('teleproto/errors/index.js');
  const { sendWithAccount, wasSentByAction } = await import('../src/worker/account-messages');
  const { DeliveryError } = await import('../src/lib/delivery');
  const client = new TelegramClient(new StringSession(''), 123, 'test', {});
  const user = new Api.User({ id: bigInt(123) });
  t.mock.method(client, 'getMe', async () => ({ userId: user.id }));
  t.mock.method(client, 'getEntity', async (name: string) => {
    assert.equal(name, 'target');
    return user;
  });
  const started = Promise.withResolvers<void>();
  const ack = Promise.withResolvers<{ id: number }>();
  const send = t.mock.method(
    client,
    'sendMessage',
    async (
      _entity: unknown,
      options: { message: string; parseMode: string; linkPreview: boolean },
    ) => {
      assert.deepEqual(options, { message: '<b>通知</b>', parseMode: 'html', linkPreview: false });
      started.resolve();
      return ack.promise;
    },
  );
  const sending = sendWithAccount(client, 'https://t.me/target', '<b>通知</b>', 'HTML');
  await started.promise;
  const earlyUpdate = wasSentByAction('123', '123', 7);
  ack.resolve({ id: 7 });
  await sending;
  assert.equal(await earlyUpdate, true);
  assert.equal(await wasSentByAction('123', '123', 7), true);
  assert.equal(await wasSentByAction('123', '123', 8), false);
  assert.equal(await wasSentByAction('123', '456', 7), false);
  assert.equal(await wasSentByAction('456', '123', 7), false);

  const request = new Api.updates.GetState();
  send.mock.mockImplementation(async () => {
    throw new FloodWaitError({ capture: 78, request });
  });
  await assert.rejects(
    sendWithAccount(client, 'target', '通知'),
    (e) => e instanceof DeliveryError && e.retryable && e.retryAfter === 78000,
  );
  send.mock.mockImplementation(async () => {
    throw new ChatWriteForbiddenError({ request });
  });
  await assert.rejects(
    sendWithAccount(client, 'target', '通知'),
    (e) => e instanceof DeliveryError && !e.retryable && e.message.includes('权限'),
  );
});

test('mentions use Telegram entities with UTF-16 offsets, active usernames and numeric IDs', async (t) => {
  const { TelegramClient } = await import('teleproto');
  const { StringSession } = await import('teleproto/sessions/index.js');
  const { mentionsAccount } = await import('../src/worker/message-context');
  const client = new TelegramClient(new StringSession(''), 123, 'test', {});
  const profile = t.mock.method(client, 'getMe', async () => ({
    username: 'hello',
    usernames: [
      { username: 'alias', active: true },
      { username: 'former', active: false },
    ],
  }));
  const check = (text: string, entities: Api.TypeMessageEntity[]) =>
    mentionsAccount(
      client,
      new Api.Message({
        id: 1,
        peerId: new Api.PeerUser({ userId: bigInt(2) }),
        date: 1,
        message: text,
        entities,
        mentioned: true,
      }),
      '123',
    );
  const name = (length: number) => new Api.MessageEntityMention({ offset: 3, length });
  const id = (value: number) =>
    new Api.MessageEntityMentionName({ offset: 0, length: 2, userId: bigInt(value) });
  assert.equal(await check('@hello', []), false);
  assert.equal(await check('显示', [id(123)]), true);
  assert.equal(await check('别人', [id(124)]), false);
  assert.equal(profile.mock.callCount(), 0);
  assert.equal(await check('😀 @HELLO', [name(6)]), true);
  assert.equal(await check('😀 @alias', [name(6)]), true);
  assert.equal(await check('😀 @former', [name(7)]), false);
  assert.equal(await check('😀 @hello_extra', [name(12)]), false);
  assert.equal(profile.mock.callCount(), 1);
});

test('reply routes quote the original DM or forum post, mention by ID, and DM a group sender without a prior dialog', async (t) => {
  const { TelegramClient } = await import('teleproto');
  const { StringSession } = await import('teleproto/sessions/index.js');
  const { originalReplyContext } = await import('../src/worker/message-context');
  const { sendOriginalReply } = await import('../src/worker/reply-message');
  const source = { peer: '@test_group' };
  const client = new TelegramClient(new StringSession(''), 123, 'test', {});
  const user = new Api.PeerUser({ userId: bigInt(42) });
  const channel = new Api.PeerChannel({ channelId: bigInt(42) });
  const peer = new Api.InputPeerChannel({ channelId: bigInt(42), accessHash: bigInt(9) });
  const args = { id: 77, date: 1, message: 'hello', peerId: channel, fromId: user };
  const original = originalReplyContext(
    source,
    new Api.Message({
      ...args,
      replyTo: new Api.MessageReplyHeader({ forumTopic: true, replyToMsgId: 10, replyToTopId: 5 }),
    }),
    '1',
    '小😀',
  )!;
  assert.equal(original.topicId, 5);
  assert.equal(
    originalReplyContext(source, new Api.Message({ ...args, out: true }), '1', 'self'),
    null,
  );
  assert.equal(
    originalReplyContext(source, new Api.Message({ ...args, post: true }), '1', 'channel'),
    null,
  );
  assert.equal(
    originalReplyContext(source, new Api.Message({ ...args, fromId: channel }), '1', 'anonymous'),
    null,
  );
  assert.equal(originalReplyContext(source, new Api.Message(args), '42', 'self'), null);
  const requests: Api.messages.SendMessage[] = [];
  t.mock.method(client, 'invoke', async (req: Api.messages.SendMessage) => {
    await req.resolve(client, utils);
    requests.push(req);
    assert.ok(req.getBytes().length > 0);
    return new Api.Updates({
      updates: [new Api.UpdateMessageID({ id: 90, randomId: req.randomId })],
      users: [],
      chats: [],
      date: 1,
      seq: 1,
    });
  });
  const options = { original, privateReply: false, firstChunk: true };
  assert.equal(await sendOriginalReply(client, peer, '<b>hey</b>', 'HTML', options), 90);
  const group = requests[0];
  assert.ok(group.replyTo instanceof Api.InputReplyToMessage);
  assert.equal(group.replyTo.replyToMsgId, 77);
  assert.equal(group.replyTo.topMsgId, 5);
  assert.equal(group.message, '小😀 hey');
  const mention = group.entities![0];
  assert.ok(mention instanceof Api.InputMessageEntityMentionName);
  assert.ok(mention.userId instanceof Api.InputUserFromMessage);
  assert.equal(mention.userId.userId.toString(), '42');
  assert.equal(mention.length, 3);
  assert.equal(group.entities![1].offset, 4);
  await sendOriginalReply(client, peer, 'next', undefined, { ...options, firstChunk: false });
  assert.equal(requests[1].entities!.length, 0);
  await sendOriginalReply(client, peer, 'hi', undefined, { ...options, privateReply: true });
  assert.ok(requests[2].peer instanceof Api.InputPeerUserFromMessage);
  assert.equal(requests[2].peer.msgId, 77);
  assert.equal(requests[2].replyTo, undefined);
  assert.equal(requests[2].entities!.length, 0);
  const dm = originalReplyContext(
    source,
    new Api.Message({ id: 1, date: 1, message: 'hi', peerId: user }),
    '1',
    'Alice',
  )!;
  await sendOriginalReply(
    client,
    new Api.InputPeerUser({ userId: user.userId, accessHash: bigInt(8) }),
    'hi',
    undefined,
    { original: dm, privateReply: true, firstChunk: true },
  );
  assert.ok(requests[3].peer instanceof Api.InputPeerUser);
  assert.ok(requests[3].replyTo instanceof Api.InputReplyToMessage);
  assert.equal(requests[3].replyTo.replyToMsgId, 1);
  assert.equal(requests[3].entities!.length, 0);
});
