import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
const directory = mkdtempSync(join(tmpdir(), 'relay-test-'));
process.env.DATA_DIR = directory;
const { db, setting, setSetting, sources, acquireLease } = await import('../src/lib/db');
const { encrypt, decrypt } = await import('../src/lib/security');
const { ingest, normalizeText } = await import('../src/lib/ingest');
const { matches, buildPrompt } = await import('../src/lib/matching');
const { withTelegramLinks } = await import('../src/lib/links');
const { skipReason, directOutput } = await import('../src/lib/output');
const { renderMessageTemplate } = await import('../src/lib/message-template');
const { nextRun } = await import('../src/lib/schedule');
const { enqueueTask, processRun, recoverWork, retryRun, scheduleTasks } =
  await import('../src/lib/engine');
const { processDelivery, retryDelivery, renderBody, splitMessage, telegramFailure } =
  await import('../src/lib/delivery');
const { cleanup } = await import('../src/lib/retention');
const { defaultConfig } = await import('../src/lib/types');
const { configSchema } = await import('../src/lib/validation');
let llmCalls = 0,
  deliveries = 0,
  failLLM = false,
  failDelivery = false;
let lastKey = '';
let lastBody = '';
let mockOutput: string | undefined;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/chat/completions') {
      llmCalls++;
      if (failLLM) {
        res.statusCode = 503;
        res.end('{"error":{"message":"secret-token-should-never-be-logged"}}');
        return;
      }
      res.end(
        JSON.stringify({
          id: 'mock',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'test-model',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content:
                  mockOutput ?? JSON.stringify({ summary: '生成结果 "引用"\n下一行', match: true }),
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        }),
      );
    } else {
      deliveries++;
      lastKey = String(req.headers['idempotency-key']);
      lastBody = body;
      res.statusCode = failDelivery ? 500 : 200;
      res.end('{"ok":true}');
    }
  });
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address() as { port: number };
const url = `http://127.0.0.1:${address.port}`;
setSetting('llmBaseUrl', url + '/v1');
setSetting('llmApiKey', 'test-secret');
setSetting('llmModel', 'test-model');
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db().close();
  rmSync(directory, { recursive: true, force: true });
});
function source() {
  const row = db()
    .prepare('INSERT INTO sources(name,peer,kind,created_at) VALUES (?,?,?,?)')
    .run('测试来源', '@test' + Math.random().toString().slice(2), 'channel', Date.now());
  return sources().find((s) => s.id === Number(row.lastInsertRowid))!;
}
function message(
  s: ReturnType<typeof source>,
  telegram_id = 1,
  text = 'AI 发布了新模型',
  date = Date.now(),
) {
  ingest(s, {
    telegram_id,
    sender_id: '42',
    sender_name: '@alice',
    text,
    date,
    type: 'text',
    link: 'https://t.me/test/' + telegram_id,
  });
}
function task(s: ReturnType<typeof source>, overrides: Record<string, unknown> = {}) {
  const config = { ...structuredClone(defaultConfig), ...overrides };
  const r = db()
    .prepare('INSERT INTO tasks(source_id,name,next_run,config,created_at) VALUES (?,?,?,?,?)')
    .run(s.id, '测试任务', Date.now(), encrypt(config), Date.now());
  return Number(r.lastInsertRowid);
}
function row(table: string, id: number) {
  return db().prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) as Record<string, unknown>;
}
test('SQLite WAL, encrypted credentials and exclusive lease', () => {
  assert.equal(db().pragma('journal_mode', { simple: true }), 'wal');
  const secret = encrypt({ token: 'private' });
  assert.ok(!secret.includes('private'));
  assert.deepEqual(decrypt(secret), { token: 'private' });
  assert.ok(acquireLease('test', 'first'));
  assert.equal(acquireLease('test', 'second'), false);
});
test('preprocessing, deduplication, source filters and retention', () => {
  const s = source();
  message(s);
  message(s);
  message(s, 2, '   ');
  message(s, 3, 'old', Date.now() - 8 * 86400000);
  assert.equal(
    (db().prepare('SELECT count(*) n FROM messages WHERE source_id=?').get(s.id) as { n: number })
      .n,
    1,
  );
  message({ ...s, users: ['99'] }, 4);
  message({ ...s, types: ['photo'] }, 5);
  message({ ...s, exclude: ['AI'] }, 6);
  assert.equal(
    (db().prepare('SELECT count(*) n FROM messages WHERE source_id=?').get(s.id) as { n: number })
      .n,
    1,
  );
  assert.equal(normalizeText('  hi\u200B\r\n  '), 'hi');
});
test('AND/OR keyword, exclusion, regex and semantic short circuit', async () => {
  const s = source();
  message(s);
  const m = db()
    .prepare('SELECT * FROM messages WHERE source_id=?')
    .get(s.id) as import('../src/lib/types').Message;
  let calls = 0;
  const judge = async () => {
    calls++;
    return true;
  };
  assert.ok(
    await matches(
      m,
      {
        combine: 'all',
        rules: [
          { type: 'keywords', include: ['ai', '模型'], exclude: ['广告'], mode: 'all' },
          { type: 'regex', pattern: '发布', flags: 'i' },
          { type: 'intent', description: '新产品' },
        ],
      },
      judge,
    ),
  );
  assert.equal(calls, 1);
  assert.equal(
    await matches(
      m,
      {
        combine: 'all',
        rules: [
          { type: 'intent', description: 'test' },
          { type: 'keywords', include: ['not found'], exclude: [], mode: 'any' },
        ],
      },
      judge,
    ),
    false,
  );
  assert.equal(calls, 1);
  assert.ok(
    await matches(
      m,
      { combine: 'any', rules: [{ type: 'all' }, { type: 'intent', description: 'test' }] },
      judge,
    ),
  );
  assert.equal(calls, 1);
  assert.throws(() =>
    configSchema.parse({
      ...defaultConfig,
      rules: [{ type: 'regex', pattern: '(a+)+$', flags: '' }],
    }),
  );
});
test('daily scheduling honors timezone and multiple time slots', () => {
  const config = {
    ...defaultConfig,
    schedule: 'daily' as const,
    times: ['09:00', '18:00'],
    timezone: 'Asia/Shanghai',
  };
  assert.equal(
    new Date(nextRun(config, Date.parse('2026-10-16T00:00:00Z'))).toISOString(),
    '2026-10-16T01:00:00.000Z',
  );
  assert.equal(
    new Date(nextRun(config, Date.parse('2026-10-16T01:00:00Z'))).toISOString(),
    '2026-10-16T10:00:00.000Z',
  );
  const dst = { ...config, times: ['02:30'], timezone: 'America/New_York' };
  const next = nextRun(dst, Date.parse('2026-03-08T05:00:00Z'));
  assert.equal(new Date(next).toISOString(), '2026-03-09T06:30:00.000Z');
});
test('independent task cursors, frozen windows and no duplicate active execution', async () => {
  const s = source();
  message(s);
  const a = task(s),
    b = task(s);
  const r = enqueueTask(a);
  assert.throws(() => enqueueTask(a));
  message(s, 2);
  const before = llmCalls;
  await processRun(r);
  assert.equal(llmCalls, before + 1);
  assert.equal(row('runs', r).status, 'success');
  const cursor = Number(row('tasks', a).cursor);
  assert.ok(cursor > 0);
  assert.equal(row('tasks', b).cursor, 0);
  assert.equal(row('runs', r).message_count, 1);
  const next = enqueueTask(a);
  await processRun(next);
  assert.equal(row('runs', next).message_count, 1);
  const other = enqueueTask(b);
  await processRun(other);
  assert.equal(row('runs', other).message_count, 2);
});
test('test runs neither advance production cursors nor dispatch actions', async () => {
  const s = source();
  message(s);
  const t = task(s, {
    actions: [
      { id: 'a', type: 'http', name: 'webhook', enabled: true, url: url + '/hook', method: 'POST' },
    ],
  });
  const r = enqueueTask(t, 'test');
  await processRun(r);
  assert.equal(row('tasks', t).cursor, 0);
  assert.equal(
    (db().prepare('SELECT count(*) n FROM deliveries WHERE run_id=?').get(r) as { n: number }).n,
    0,
  );
  assert.equal(row('runs', r).status, 'success');
});
test('no matched messages skip LLM while advancing only that task', async () => {
  const s = source();
  message(s);
  const t = task(s, {
    rules: [{ type: 'keywords', include: ['missing'], exclude: [], mode: 'any' }],
  });
  const calls = llmCalls;
  const r = enqueueTask(t);
  await processRun(r);
  assert.equal(row('runs', r).status, 'skipped');
  assert.equal(llmCalls, calls);
  assert.ok(Number(row('tasks', t).cursor) > 0);
});
test('generation retry freezes input and pauses after exhausted failures', async () => {
  const s = source();
  message(s);
  const t = task(s);
  const r = enqueueTask(t);
  failLLM = true;
  for (let i = 0; i < 3; i++) {
    db().prepare('UPDATE runs SET next_attempt=0 WHERE id=?').run(r);
    await processRun(r);
  }
  assert.equal(row('runs', r).status, 'failed');
  assert.equal(row('tasks', t).enabled, 0);
  assert.equal(row('tasks', t).cursor, 0);
  assert.ok(!String(row('runs', r).error).includes('secret-token'));
  message(s, 2);
  failLLM = false;
  retryRun(r);
  await processRun(r);
  assert.equal(row('runs', r).message_count, 1);
  assert.equal(row('runs', r).status, 'success');
});
test('delivery retries reuse durable output and stable idempotency key', async () => {
  const s = source();
  message(s);
  const t = task(s, {
    actions: [
      {
        id: 'http-1',
        type: 'http',
        name: 'webhook',
        enabled: true,
        url: url + '/hook',
        method: 'POST',
        body: '{"output":"{{output}}","task":"{{task}}"}',
      },
    ],
  });
  const r = enqueueTask(t);
  await processRun(r);
  assert.equal(row('runs', r).status, 'generated');
  const d = db().prepare('SELECT id FROM deliveries WHERE run_id=?').get(r) as { id: number };
  const calls = llmCalls;
  failDelivery = true;
  for (let i = 0; i < 5; i++) {
    db().prepare('UPDATE deliveries SET next_attempt=0 WHERE id=?').run(d.id);
    await processDelivery(d.id);
  }
  assert.equal(row('deliveries', d.id).status, 'failed');
  const key = lastKey;
  failDelivery = false;
  retryDelivery(d.id);
  await processDelivery(d.id);
  assert.equal(lastKey, key);
  assert.equal(llmCalls, calls);
  assert.equal(row('runs', r).status, 'success');
  assert.equal(typeof JSON.parse(lastBody).output, 'string');
});
test('cleanup removes old messages and temporary input, preserving tasks, records and sessions', () => {
  const s = source();
  message(s);
  const t = task(s);
  const r = enqueueTask(t);
  db()
    .prepare("UPDATE runs SET status='success',created_at=? WHERE id=?")
    .run(Date.now() - 8 * 86400000, r);
  db()
    .prepare('UPDATE messages SET date=? WHERE source_id=?')
    .run(Date.now() - 8 * 86400000, s.id);
  setSetting('telegramSession', 'encrypted-session');
  const count = cleanup(Date.now(), true);
  assert.ok(count >= 1);
  assert.ok(row('tasks', t));
  assert.ok(row('runs', r));
  assert.equal(row('runs', r).input, '');
  assert.ok(db().prepare("SELECT value FROM settings WHERE key='telegramSession'").get());
});
test('recovery requeues interrupted work; schedule respects paused sources', () => {
  const s = source();
  message(s);
  const t = task(s, { schedule: 'immediate' });
  const r = enqueueTask(t);
  db().prepare("UPDATE runs SET status='processing' WHERE id=?").run(r);
  recoverWork();
  assert.equal(row('runs', r).status, 'queued');
  db().prepare("UPDATE runs SET status='skipped' WHERE id=?").run(r);
  db().prepare('UPDATE sources SET enabled=0 WHERE id=?').run(s.id);
  const before = (
    db().prepare('SELECT count(*) n FROM runs WHERE task_id=?').get(t) as { n: number }
  ).n;
  scheduleTasks();
  assert.equal(
    (db().prepare('SELECT count(*) n FROM runs WHERE task_id=?').get(t) as { n: number }).n,
    before,
  );
});
test('HTTP JSON templates preserve quotes and Unicode splitting respects Telegram limits', () => {
  const text = 'hello "world"\n中文';
  const body = renderBody('{"result":"{{output}}"}', { output: text });
  assert.deepEqual(JSON.parse(body), { result: text });
  const long = '🛰️'.repeat(3000);
  const chunks = splitMessage(long);
  assert.equal(chunks.join(''), long);
  assert.ok(chunks.every((c) => c.length <= 3500 && !/[\uD800-\uDBFF]$/.test(c)));
});

test('sender scope is mandatory before OR rules and accepts multiple usernames or IDs', async () => {
  const s = source();
  message(s);
  const m = db()
    .prepare('SELECT * FROM messages WHERE source_id=?')
    .get(s.id) as import('../src/lib/types').Message;
  let judgments = 0;
  const judge = async () => {
    judgments++;
    return true;
  };
  const config = {
    combine: 'any' as const,
    rules: [{ type: 'all' as const }, { type: 'intent' as const, description: 'any' }],
    senders: ['@bob', '99'],
  };
  assert.equal(await matches(m, config, judge), false);
  assert.equal(judgments, 0);
  assert.equal(await matches(m, { ...config, senders: ['@bob', '@ALICE'] }, judge), true);
  assert.equal(await matches(m, { ...config, senders: ['42'] }, judge), true);
  assert.equal(await matches(m, { ...config, senders: [] }, judge), true);
});

test('regex matching accepts all domains and short links but ignores the Telegram source permalink', async () => {
  const s = source();
  message(s);
  const m = db()
    .prepare('SELECT * FROM messages WHERE source_id=?')
    .get(s.id) as import('../src/lib/types').Message;
  const config = {
    combine: 'all' as const,
    rules: [
      { type: 'regex' as const, pattern: '\\b(?:https?:\\/\\/|www\\.)[^\\s<>]+', flags: 'i' },
    ],
  };
  for (const text of [
    'https://xhslink.cn/m/example',
    '购买 https://short.example/a',
    'www.example.com/shop',
  ]) {
    assert.equal(await matches({ ...m, text }, config, async () => false), true);
  }
  assert.equal(await matches(m, config, async () => false), false);
  const text = withTelegramLinks('🛒 点击购买', [
    { className: 'MessageEntityTextUrl', url: 'https://short.example/b' },
  ]);
  assert.ok(text.includes('https://short.example/b'));
  assert.equal(await matches({ ...m, text }, config, async () => false), true);
  assert.match(
    withTelegramLinks('🛒 example.com', [{ className: 'MessageEntityUrl', offset: 3, length: 11 }]),
    /https:\/\/example\.com/,
  );
});

test('model skip freezes the decision, advances production progress and dispatches no actions', async () => {
  const s = source();
  message(s, 1, 'https://xhslink.cn/m/example');
  const t = task(s, {
    allowSkip: true,
    format: 'json',
    actions: [
      { id: 'hook', name: 'Webhook', enabled: true, type: 'http', url: url + '/hook' },
      { id: 'tg', name: 'Telegram', enabled: true, type: 'telegram', chatId: '42' },
    ],
  });
  mockOutput = '{"__skip":true,"reason":"只有无关链接"}';
  try {
    const r = enqueueTask(t);
    await processRun(r);
    assert.equal(row('runs', r).status, 'skipped');
    assert.equal(row('runs', r).error, null);
    assert.equal(skipReason(String(row('runs', r).output)), '只有无关链接');
    assert.ok(Number(row('tasks', t).cursor) > 0);
    assert.equal(
      (db().prepare('SELECT count(*) n FROM deliveries WHERE run_id=?').get(r) as { n: number }).n,
      0,
    );
    assert.match(String(row('runs', r).prompt), /管道控制/);
    message(s, 2);
    const previousCursor = row('tasks', t).cursor;
    const testRun = enqueueTask(t, 'test');
    await processRun(testRun);
    assert.equal(row('runs', testRun).status, 'skipped');
    assert.equal(row('tasks', t).cursor, previousCursor);
    const legacy = task(s, { format: 'json' });
    const legacyRun = enqueueTask(legacy);
    await processRun(legacyRun);
    assert.equal(row('runs', legacyRun).status, 'success');
  } finally {
    mockOutput = undefined;
  }
});

test('skip protocol requires the exact control object and malformed decisions never dispatch', async () => {
  assert.equal(skipReason('正文提到 {"__skip":true,"reason":"引用"}'), null);
  assert.equal(skipReason('{"summary":"提到 __skip"}'), null);
  assert.throws(() => skipReason('{"__skip":true,"reason":""}'));
  assert.throws(() =>
    skipReason('{"__skip":true,"reason":"skip","store_url":"https://example.com"}'),
  );
  assert.throws(() => skipReason('{"__skip":"true","reason":"skip"}'));
  assert.ok(!buildPrompt('任务', [], 'json').includes('管道控制'));
  const s = source();
  message(s);
  const t = task(s, {
    allowSkip: true,
    actions: [{ id: 'hook', name: 'hook', enabled: true, type: 'http', url: url + '/hook' }],
  });
  mockOutput = '{"__skip":true,"reason":""}';
  try {
    const r = enqueueTask(t);
    await processRun(r);
    assert.equal(row('runs', r).status, 'queued');
    assert.match(String(row('runs', r).error), /跳过协议无效/);
    assert.equal(row('tasks', t).cursor, 0);
    assert.equal(
      (db().prepare('SELECT count(*) n FROM deliveries WHERE run_id=?').get(r) as { n: number }).n,
      0,
    );
  } finally {
    mockOutput = undefined;
  }
});

test('Telegram templates resolve JSON fields without execution and preserve legacy output', () => {
  const output =
    '{"store_url":"https://short.example/a","order":{"interval":5},"enabled":false,"items":["first"]}';
  assert.equal(renderMessageTemplate('{{output}}', output, {}), output);
  assert.equal(
    renderMessageTemplate(
      '{{task}}\n{{ result.store_url }} / {{result.order.interval}} / {{result.enabled}} / {{result.items.0}}',
      output,
      { task: '抢购' },
    ),
    '抢购\nhttps://short.example/a / 5 / false / first',
  );
  assert.throws(() => renderMessageTemplate('{{result.missing}}', output, {}), /字段不存在/);
  assert.throws(() => renderMessageTemplate('{{result.constructor}}', output, {}));
  assert.throws(() => renderMessageTemplate('{{result.__proto__}}', output, {}));
  assert.throws(() => renderMessageTemplate('{{result.url}}', '普通文本', {}), /不是有效 JSON/);
  assert.throws(() => renderMessageTemplate('{{unknown}}', output, {}), /未知变量/);
  assert.throws(() => renderMessageTemplate('   ', output, {}), /为空/);
});

test('Telegram delivery sends the rendered template and terminal parse errors do not retry', async () => {
  const s = source();
  message(s);
  const t = task(s, {
    actions: [
      {
        id: 'tg',
        name: '通知',
        type: 'telegram',
        enabled: true,
        chatId: '42',
        parseMode: 'plain',
        messageTemplate: '{{task}}：{{result.summary}}',
      },
    ],
  });
  const r = enqueueTask(t);
  await processRun(r);
  const d = db().prepare('SELECT id FROM deliveries WHERE run_id=?').get(r) as { id: number };
  setSetting('botToken', 'mock-only');
  const originalFetch = globalThis.fetch;
  let captured: Record<string, unknown> = {};
  try {
    globalThis.fetch = async (input, init) => {
      assert.ok(String(input).startsWith('https://api.telegram.org/'));
      captured = JSON.parse(String(init?.body));
      return new Response(
        '{"ok":false,"description":"Bad Request: can\'t parse entities: secret-token"}',
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    };
    await processDelivery(d.id);
    assert.equal(captured.text, '测试任务：生成结果 "引用"\n下一行');
    assert.equal(captured.parse_mode, undefined);
    assert.equal(row('deliveries', d.id).status, 'failed');
    assert.equal(row('deliveries', d.id).attempts, 1);
    assert.match(String(row('deliveries', d.id).error), /消息格式解析失败/);
    assert.ok(!String(row('deliveries', d.id).error).includes('secret-token'));
    retryDelivery(d.id);
    globalThis.fetch = async () => new Response('{"ok":true}', { status: 200 });
    await processDelivery(d.id);
    assert.equal(row('deliveries', d.id).checkpoint, 1);
    assert.equal(row('runs', r).status, 'success');
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(telegramFailure(429, { parameters: { retry_after: 60 } }).retryAfter, 60000);
  assert.equal(telegramFailure(429, {}).retryable, true);
  assert.equal(telegramFailure(403, { description: 'blocked' }).retryable, false);
});

test('direct output and AI tasks on the same source keep independent progress and deliveries', async () => {
  const s = source();
  const action = { id: 'same-hook', type: 'http', name: '通知', enabled: true, url: url + '/hook' };
  const options = { senders: ['42'], actions: [action] };
  const direct = task(s, { ...options, skipAI: true, allowSkip: true, format: 'json', prompt: '' });
  const ai = task(s, options);
  message(s, 1, '原文 "引用"\n第二行');
  const directRun = enqueueTask(direct);
  const aiRun = enqueueTask(ai);
  const calls = llmCalls;
  const previousBaseURL = setting('llmBaseUrl', '');
  try {
    setSetting('llmBaseUrl', '');
    await processRun(directRun);
  } finally {
    setSetting('llmBaseUrl', previousBaseURL);
  }
  assert.equal(llmCalls, calls);
  assert.equal(row('runs', directRun).status, 'generated');
  assert.equal(row('runs', directRun).prompt, null);
  assert.match(String(row('runs', directRun).output), /@alice · 测试来源/);
  assert.match(String(row('runs', directRun).output), /原文 "引用"\n第二行/);
  assert.match(String(row('runs', directRun).output), /https:\/\/t.me\/test\/1/);
  assert.ok(Number(row('tasks', direct).cursor) > 0);
  assert.equal(row('tasks', ai).cursor, 0);
  await processRun(aiRun);
  assert.equal(llmCalls, calls + 1);
  assert.equal(row('tasks', direct).cursor, row('tasks', ai).cursor);
  assert.notEqual(row('runs', aiRun).output, row('runs', directRun).output);
  const delivery = (run: number) =>
    db().prepare('SELECT id FROM deliveries WHERE run_id=?').get(run) as { id: number };
  const directDelivery = delivery(directRun);
  failDelivery = true;
  try {
    await processDelivery(directDelivery.id);
  } finally {
    failDelivery = false;
  }
  const key = lastKey;
  message(s, 2, '下一条消息');
  db().prepare('UPDATE deliveries SET next_attempt=0 WHERE id=?').run(directDelivery.id);
  await processDelivery(directDelivery.id);
  assert.equal(lastKey, key);
  assert.equal(JSON.parse(lastBody).output, row('runs', directRun).output);
  assert.ok(!lastBody.includes('下一条消息'));
  await processDelivery(delivery(aiRun).id);
  assert.notEqual(lastKey, key);
  assert.equal(llmCalls, calls + 1);
  assert.equal(row('runs', directRun).status, 'success');
  assert.equal(row('runs', aiRun).status, 'success');
});

test('direct output preserves matching, test isolation and semantic classification', async () => {
  const s = source();
  message(s, 1, '需要通知');
  const scoped = task(s, { skipAI: true, senders: ['99'] });
  const missed = enqueueTask(scoped);
  const calls = llmCalls;
  await processRun(missed);
  assert.equal(row('runs', missed).status, 'skipped');
  assert.equal(llmCalls, calls);
  assert.ok(Number(row('tasks', scoped).cursor) > 0);
  const t = task(s, {
    skipAI: true,
    rules: [{ type: 'intent', description: '需要提醒的消息' }],
    actions: [{ id: 'test', type: 'http', name: '通知', enabled: true, url: url + '/hook' }],
  });
  const r = enqueueTask(t, 'test');
  await processRun(r);
  assert.equal(llmCalls, calls + 1); // Matching still uses AI, generation does not.
  assert.equal(row('runs', r).status, 'success');
  assert.equal(row('runs', r).prompt, null);
  assert.equal(row('tasks', t).cursor, 0);
  assert.equal(db().prepare('SELECT id FROM deliveries WHERE run_id=?').get(r), undefined);
  assert.match(String(row('runs', r).output), /需要通知/);
});

test('direct output keeps media metadata and never interprets raw text as a skip protocol', async () => {
  const s = source();
  const t = task(s, { skipAI: true, allowSkip: true });
  message(s, 1, '{"__skip":true,"reason":"消息里的文本"}');
  const date = Date.now();
  ingest(s, {
    telegram_id: 2,
    sender_id: '42',
    sender_name: '',
    type: 'photo',
    text: '',
    date,
    link: '',
  });
  const r = enqueueTask(t);
  await processRun(r);
  assert.equal(row('runs', r).status, 'success');
  assert.equal(row('runs', r).matched_count, 2);
  assert.match(String(row('runs', r).output), /消息里的文本/);
  assert.match(String(row('runs', r).output), /42 · 测试来源/);
  assert.match(String(row('runs', r).output), /\[图片\]/);
  assert.equal(directOutput([], s.name), '');
});

test('direct Telegram delivery stays plain text using the frozen run mode', async () => {
  const s = source();
  message(s, 1, '<b>原文</b> [文字](链接)');
  const t = task(s, {
    skipAI: true,
    actions: [
      {
        id: 'tg-direct',
        name: '通知',
        type: 'telegram',
        enabled: true,
        chatId: '42',
        parseMode: 'HTML',
      },
    ],
  });
  const r = enqueueTask(t);
  db().prepare('UPDATE tasks SET config=? WHERE id=?').run(encrypt(defaultConfig), t);
  await processRun(r);
  const d = db().prepare('SELECT id FROM deliveries WHERE run_id=?').get(r) as { id: number };
  const originalFetch = globalThis.fetch;
  setSetting('botToken', 'mock-only');
  try {
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.parse_mode, undefined);
      assert.match(body.text, /<b>原文<\/b> \[文字\]\(链接\)/);
      return new Response('{"ok":true}', { status: 200 });
    };
    await processDelivery(d.id);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(row('runs', r).status, 'success');
});

test('skipAI accepts an empty prompt and rejects incompatible enabled result templates', () => {
  assert.equal(configSchema.parse({ ...defaultConfig, prompt: '', skipAI: true }).skipAI, true);
  assert.throws(() => configSchema.parse({ ...defaultConfig, prompt: '' }), /请填写 Prompt/);
  assert.equal(configSchema.parse(defaultConfig).skipAI, undefined);
  const action = {
    id: 'tg',
    name: '通知',
    type: 'telegram',
    enabled: true,
    chatId: '42',
    messageTemplate: '{{ result.url }}',
  };
  assert.throws(
    () => configSchema.parse({ ...defaultConfig, skipAI: true, actions: [action] }),
    /直接输出不提供 result/,
  );
  assert.ok(configSchema.parse({ ...defaultConfig, actions: [action] }));
  assert.ok(
    configSchema.parse({
      ...defaultConfig,
      skipAI: true,
      actions: [{ ...action, enabled: false }],
    }),
  );
});

test('account delivery resumes at the failed chunk without a Bot Token and test runs never send', async () => {
  const s = source();
  message(s);
  const content = '甲'.repeat(3500) + '尾段';
  const action = {
    id: 'account',
    type: 'telegram',
    name: '账号通知',
    enabled: true,
    sender: 'account',
    chatId: 'me',
    parseMode: 'HTML',
    messageTemplate: content,
  };
  const t = task(s, { skipAI: true, actions: [action] });
  assert.equal(
    configSchema.parse({ ...defaultConfig, actions: [action] }).actions[0].sender,
    'account',
  );
  const testRun = enqueueTask(t, 'test');
  await processRun(testRun);
  assert.equal(db().prepare('SELECT id FROM deliveries WHERE run_id=?').get(testRun), undefined);
  const r = enqueueTask(t);
  await processRun(r);
  const { id } = db().prepare('SELECT id FROM deliveries WHERE run_id=?').get(r) as { id: number };
  setSetting('botToken', '');
  setSetting('telegramSession', '');
  const { sendAccountMessage } = await import('../src/worker/telegram');
  await processDelivery(id, sendAccountMessage);
  assert.equal(row('deliveries', id).status, 'failed');
  assert.match(String(row('deliveries', id).error), /请先登录/);
  retryDelivery(id);
  const calls: string[] = [];
  const send = async (target: string, text: string, format?: string) => {
    assert.equal(target, 'me');
    assert.equal(format, undefined);
    calls.push(text);
    if (calls.length === 2) throw new Error('temporary network failure');
  };
  await processDelivery(id, send);
  assert.equal(row('deliveries', id).status, 'pending');
  assert.equal(row('deliveries', id).checkpoint, 1);
  db().prepare('UPDATE deliveries SET next_attempt=0 WHERE id=?').run(id);
  await processDelivery(id, send);
  assert.deepEqual(calls, ['甲'.repeat(3500), '尾段', '尾段']);
  assert.equal(row('runs', r).status, 'success');
});

test('immediate runs isolate queued messages and test the latest one; interval and daily still aggregate', async () => {
  const s = source();
  const immediate = task(s, { schedule: 'immediate' });
  message(s, 1, 'first-only');
  ingest(s, {
    telegram_id: 2,
    sender_id: '55',
    sender_name: '@bob',
    text: 'second-only',
    date: Date.now(),
    type: 'text',
    link: '',
  });
  const first = enqueueTask(immediate, 'auto');
  await processRun(first);
  const firstRow = row('runs', first);
  assert.equal(firstRow.message_count, 1);
  assert.match(String(firstRow.prompt), /first-only/);
  assert.doesNotMatch(String(firstRow.prompt), /second-only/);
  const cursor = row('tasks', immediate).cursor;
  const dry = enqueueTask(immediate, 'test');
  await processRun(dry);
  assert.equal(row('runs', dry).message_count, 1);
  assert.match(String(row('runs', dry).prompt), /second-only/);
  assert.equal(row('tasks', immediate).cursor, cursor);
  const second = enqueueTask(immediate);
  await processRun(second);
  assert.equal(row('runs', second).message_count, 1);
  assert.doesNotMatch(String(row('runs', second).prompt), /first-only/);
  assert.ok(Number(row('tasks', immediate).cursor) > Number(cursor));
  for (const schedule of ['interval', 'daily']) {
    const batch = enqueueTask(task(s, { schedule }));
    await processRun(batch);
    assert.equal(row('runs', batch).matched_count, 2);
    assert.match(String(row('runs', batch).prompt), /first-only[\s\S]*second-only/);
  }
});

test('reply targets survive cleanup, skip unaddressable messages, and remain private on retry', async () => {
  const s = source();
  const action = { type: 'reply', enabled: true, id: 'r', name: '回复', groupReply: 'private' };
  const config = {
    ...defaultConfig,
    schedule: 'immediate',
    actions: [action],
    rules: [{ type: 'mentionedMe' }],
    skipAI: true,
  };
  assert.equal(configSchema.parse(config).actions[0].type, 'reply');
  assert.throws(() => configSchema.parse({ ...config, schedule: 'daily' }), /仅适用于立即执行/);
  const id = task(s, config);
  const original = {
    sourcePeer: s.peer,
    peerId: '-123',
    accountId: '1',
    senderId: '42',
    senderName: 'Alice',
    messageId: 2,
  };
  const msg = {
    sender_id: '42',
    sender_name: 'Alice',
    type: 'text' as const,
    text: 'hi',
    date: Date.now(),
    link: '',
  };
  ingest(s, { ...msg, telegram_id: 1 });
  ingest(s, { ...msg, telegram_id: 2, mentioned_me: 1, reply_context: encrypt(original) });
  ingest(s, { ...msg, telegram_id: 3, mentioned_me: 1 });
  const miss = enqueueTask(id);
  await processRun(miss);
  assert.equal(row('runs', miss).matched_count, 0);
  const run = enqueueTask(id);
  await processRun(run);
  const delivery = db().prepare('SELECT id FROM deliveries WHERE run_id=?').get(run) as {
    id: number;
  };
  const third = enqueueTask(id);
  await processRun(third);
  assert.equal(row('runs', third).status, 'skipped');
  assert.match(String(row('runs', third).error), /缺少可回复/);
  const noInput = db().prepare("UPDATE runs SET input='' WHERE id=?");
  noInput.run(run);
  await processDelivery(delivery.id, async (_target, _text, _format, reply) => {
    assert.deepEqual(reply?.original, original);
    assert.equal(reply?.privateReply, true);
    throw new Error('APP:没有私聊权限');
  });
  assert.equal(row('deliveries', delivery.id).status, 'failed');
  retryDelivery(delivery.id);
  let retried = false;
  await processDelivery(delivery.id, async (_target, _text, _format, reply) => {
    assert.deepEqual(reply?.original, original);
    assert.equal(reply?.privateReply, true);
    retried = true;
  });
  assert.ok(retried);
  assert.equal(row('runs', run).status, 'success');
});
