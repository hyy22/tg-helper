import { TelegramClient, Api, utils } from 'teleproto';
import { StringSession } from 'teleproto/sessions/index.js';
import { NewMessage, type NewMessageEvent } from 'teleproto/events/index.js';
import { Logger, LogLevel } from 'teleproto/extensions/Logger.js';
import { db, setting, setSetting, setState, sources } from '../lib/db';
import { decrypt, encrypt, safeError, appError } from '../lib/security';
import { ingest } from '../lib/ingest';
import { resolveTelegramPeer, sendWithAccount, wasSentByAction } from './account-messages';
import { mentionsAccount, originalReplyContext } from './message-context';
import type { TelegramSender } from '../lib/delivery';
import { withTelegramLinks } from '../lib/links';
import type { MessageType, Source } from '../lib/types';
import { TelegramAuthFlow, telegramError } from './auth';
import { authStatus, saveAuthStatus } from '../lib/telegram-auth-status';
let client: TelegramClient | undefined;
let fingerprint = '';
let ready = false;
let initializing: Promise<TelegramClient> | undefined;
const logger = new Logger(LogLevel.NONE);
function credentials() {
  const apiId = Number(setting<string>('telegramApiId', '')),
    apiHash = setting<string>('telegramApiHash', '');
  if (!apiId || !apiHash) appError('请先保存 Telegram API ID 和 API Hash');
  return { apiId, apiHash };
}
async function getClient(): Promise<TelegramClient> {
  if (initializing) return initializing;
  const creds = credentials();
  const current = JSON.stringify(creds);
  if (client && fingerprint === current) {
    if (!client.connected) await client.connect();
    return client;
  }
  initializing = (async () => {
    if (client) await client.destroy();
    ready = false;
    fingerprint = current;
    const next = new TelegramClient(
      new StringSession(setting<string>('telegramSession', '')),
      creds.apiId,
      creds.apiHash,
      { connectionRetries: 5, autoReconnect: true, baseLogger: logger, floodSleepThreshold: 10 },
    );
    next.addEventHandler((event) => onNewMessage(next, event), new NewMessage({}));
    await next.connect();
    client = next;
    return next;
  })();
  try {
    return await initializing;
  } finally {
    initializing = undefined;
  }
}

export const sendAccountMessage: TelegramSender = async (target, text, format, reply) => {
  if (!setting<string>('telegramSession', '')) appError('请先登录 Telegram 用户账号');
  await sendWithAccount(await getClient(), target, text, format, reply);
};

function messageType(m: Api.Message): MessageType {
  if (m.photo) return 'photo';
  if (m.voice) return 'voice';
  if (m.video || m.videoNote) return 'video';
  if (m.audio) return 'audio';
  if (m.sticker) return 'sticker';
  if (m.document) return 'file';
  return 'text';
}
async function saveMessage(c: TelegramClient, source: Source, m: Api.Message) {
  const peer = utils.getPeerId(m.peerId);
  const account = (await c.getMe(true)).userId.toString();
  if (await wasSentByAction(account, peer, m.id)) return;
  const sender = await m.getSender().catch(() => undefined);
  const username = sender && 'username' in sender ? sender.username : undefined;
  const name = username
    ? '@' + username
    : sender && 'firstName' in sender
      ? [sender.firstName, sender.lastName].filter(Boolean).join(' ')
      : sender && 'title' in sender
        ? sender.title
        : '未知发送人';
  // Filters accept Telegram user IDs or usernames; display names are not used as user identifiers.
  const senderId = m.senderId?.toString() || '';
  const normalized = source.users.length
    ? { ...source, users: source.users.map((u) => u.replace(/^@/, '').toLowerCase()) }
    : source;
  const allowed =
    !source.users.length ||
    source.users.some(
      (u) => u === senderId || u.replace(/^@/, '').toLowerCase() === (username || '').toLowerCase(),
    );
  if (!allowed) return;
  const publicName = source.peer.replace(/^https:\/\/t\.me\//, '').replace(/^@/, '');
  const link =
    source.kind === 'user'
      ? ''
      : /^[a-zA-Z]/.test(publicName)
        ? `https://t.me/${publicName}/${m.id}`
        : peer.startsWith('-100')
          ? `https://t.me/c/${peer.slice(4)}/${m.id}`
          : '';
  const reply = originalReplyContext(source, m, account, name || senderId);
  ingest(
    { ...normalized, users: [] },
    {
      telegram_id: m.id,
      sender_id: senderId,
      mentioned_me: (await mentionsAccount(c, m, account)) ? 1 : 0,
      reply_context: reply ? encrypt(reply) : null,
      sender_name: name || senderId,
      type: messageType(m),
      text: withTelegramLinks(m.message || '', m.entities),
      date: m.date * 1000,
      link,
    },
  );
}
async function onNewMessage(c: TelegramClient, event: NewMessageEvent) {
  try {
    const peer = utils.getPeerId(event.message.peerId);
    const source = sources().find((s) => s.enabled && s.resolved_peer === peer);
    if (source) await saveMessage(c, source, event.message);
  } catch {
    /* Durable history polling retries collection without advancing the source checkpoint. */
  }
}
export async function pollTelegram() {
  if (!setting<string>('telegramApiId', '') || !setting<string>('telegramApiHash', '')) {
    setState('telegram', { status: 'unconfigured' });
    return;
  }
  try {
    const c = await getClient();
    if (!c.connected) await c.connect();
    if (!ready) {
      if (!(await c.checkAuthorization())) {
        setState('telegram', { status: 'disconnected' });
        return;
      }
      ready = true;
    }
    setState('telegram', { status: 'connected', updatedAt: Date.now() });
    for (const source of sources().filter((s) => s.enabled)) {
      try {
        const entity = await resolveTelegramPeer(c, source.peer);
        const resolved = utils.getPeerId(entity);
        db().prepare('UPDATE sources SET resolved_peer=? WHERE id=?').run(resolved, source.id);
        source.resolved_peer = resolved;
        const cutoff = Math.floor((Date.now() - setting('retentionDays', 7) * 86400000) / 1000);
        const options = source.last_message_id
          ? { minId: source.last_message_id, reverse: true, limit: 300 }
          : { offsetDate: cutoff, reverse: true, limit: 300 };
        for await (const m of c.iterMessages(entity, options)) {
          if (m instanceof Api.Message) await saveMessage(c, source, m);
          // Advance for filtered/service messages too, but never leap ahead using live events.
          db()
            .prepare(
              'UPDATE sources SET last_message_id=MAX(last_message_id,?),error=NULL WHERE id=?',
            )
            .run(m.id, source.id);
        }
        db().prepare('UPDATE sources SET error=NULL WHERE id=?').run(source.id);
      } catch (e) {
        db().prepare('UPDATE sources SET error=? WHERE id=?').run(safeError(e), source.id);
      }
    }
    setSetting('telegramSession', (c.session as StringSession).save());
  } catch (e) {
    ready = false;
    setState('telegram', { status: 'error', error: safeError(e), updatedAt: Date.now() });
  }
}
const auth = new TelegramAuthFlow(
  getClient,
  async (c) => saveSession(c as TelegramClient),
  (c) => setSetting('telegramSession', (c.session as StringSession).save()),
);
export function recoverTelegramAuth() {
  if (authStatus().mode === 'qr')
    saveAuthStatus({ step: 'idle', message: '后台已重启，请重新生成二维码。' });
}
export async function processCommands() {
  const commands = db()
    .prepare("SELECT * FROM commands WHERE status='pending' ORDER BY id LIMIT 5")
    .all() as { id: number; type: string; payload: string; created_at: number }[];
  for (const command of commands) {
    db().prepare("UPDATE commands SET status='processing' WHERE id=?").run(command.id);
    try {
      if (Date.now() - command.created_at > 300000) appError('登录操作已过期，请重试');
      const p = decrypt<Record<string, string>>(command.payload);
      let result: Record<string, unknown>;
      switch (command.type) {
        case 'sendCode':
          result = { ...(await auth.sendCode(p.phone)) };
          break;
        case 'resendCode':
          result = { ...(await auth.resend()) };
          break;
        case 'signIn':
          result = { ...(await auth.signIn(p.code)) };
          break;
        case 'password':
          result = { ...(await auth.password(p.password)) };
          break;
        case 'qr':
          result = { ...(await auth.startQr()) };
          break;
        case 'cancelQr':
          await auth.cancelQr();
          result = { step: 'phone' };
          break;
        case 'disconnect': {
          await auth.reset();
          const c = await getClient();
          if (await c.checkAuthorization()) await c.invoke(new Api.auth.LogOut());
          await c.destroy();
          client = undefined;
          ready = false;
          setSetting('telegramSession', '');
          setState('telegram', { status: 'disconnected' });
          result = { step: 'disconnected' };
          break;
        }
        default:
          appError('未知操作');
      }
      db()
        .prepare("UPDATE commands SET status='done',result=?,payload='' WHERE id=?")
        .run(JSON.stringify(result), command.id);
    } catch (e) {
      db()
        .prepare("UPDATE commands SET status='failed',result=?,payload='' WHERE id=?")
        .run(JSON.stringify({ error: telegramError(e) }), command.id);
    }
  }
}

async function saveSession(c: TelegramClient) {
  setSetting('telegramSession', (c.session as StringSession).save());
  ready = true;
  setState('telegram', { status: 'connected', updatedAt: Date.now() });
}
export async function stopTelegram() {
  await auth.cancelQr();
  if (client) await client.destroy();
}
