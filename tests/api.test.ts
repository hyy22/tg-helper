import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
const directory = mkdtempSync(join(tmpdir(), 'relay-api-test-'));
process.env.DATA_DIR = directory;
process.env.ADMIN_PASSWORD = 'only-for-isolated-test';
const { GET, POST, PUT } = await import('../src/app/api/[...path]/route');
const { db, setting, setSetting, setState } = await import('../src/lib/db');
const { MASK } = await import('../src/lib/security');
const { defaultConfig } = await import('../src/lib/types');
let cookie = '';
async function request(
  path: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const req = new NextRequest('http://localhost:3000/api/' + path, {
    method,
    headers: {
      host: 'localhost:3000',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return (method === 'GET' ? GET : method === 'PUT' ? PUT : POST)(req, {
    params: Promise.resolve({ path: path.split('?')[0].split('/') }),
  });
}
after(() => {
  db().close();
  rmSync(directory, { recursive: true, force: true });
});
test('API requires authentication and sets an HttpOnly signed session', async () => {
  assert.equal((await request('settings')).status, 401);
  assert.equal((await request('auth/login', 'POST', { password: 'wrong' })).status, 401);
  const response = await request('auth/login', 'POST', { password: process.env.ADMIN_PASSWORD });
  assert.equal(response.status, 200);
  const setCookie = response.headers.get('set-cookie')!;
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=strict/i);
  cookie = setCookie.split(';')[0];
  assert.equal((await request('settings')).status, 200);
});
test('settings never return secrets and masked saves preserve credentials', async () => {
  assert.equal(
    (
      await request('settings', 'PUT', {
        botToken: 'secret-token',
        llmApiKey: 'secret-key',
        llmBaseUrl: 'http://localhost:1234/v1',
        llmModel: 'test',
      })
    ).status,
    200,
  );
  const values = await (await request('settings')).json();
  assert.equal(values.botToken, MASK);
  assert.equal(values.llmApiKey, MASK);
  await request('settings', 'PUT', { botToken: MASK, llmApiKey: MASK });
  assert.equal(setting<string>('botToken', ''), 'secret-token');
});
test('Telegram credentials save successfully when optional LLM configuration is empty', async () => {
  const response = await request('settings', 'PUT', {
    telegramApiId: '123456',
    telegramApiHash: 'isolated-test-api-hash',
    botToken: MASK,
    llmBaseUrl: '',
    llmApiKey: MASK,
    llmModel: '',
    retentionDays: 7,
  });
  assert.equal(response.status, 200);
  assert.equal(setting<string>('telegramApiId', ''), '123456');
  assert.equal(setting<string>('telegramApiHash', ''), 'isolated-test-api-hash');
  assert.equal(setting<string>('llmBaseUrl', 'unset'), '');
  const saved = await (await request('settings')).json();
  assert.equal(saved.telegramApiHash, MASK);
});
test('malformed and non-HTTP LLM URLs return a validation error without changing settings', async () => {
  for (const url of ['not a URL', 'https://', 'file:///etc/passwd']) {
    const response = await request('settings', 'PUT', { llmBaseUrl: url });
    assert.equal(response.status, 400);
    const result = await response.json();
    assert.ok(result.error);
    assert.ok(!result.error.includes('请检查网络、凭证与服务配置'));
    assert.equal(setting<string>('llmBaseUrl', 'unset'), '');
  }
});
test('source/task creation, duplicate validation and encrypted output headers', async () => {
  const s = {
    name: 'API 测试',
    peer: '@api_test',
    kind: 'group',
    enabled: false,
    types: ['text'],
    users: ['@alice'],
    exclude: ['广告'],
  };
  assert.equal((await request('sources', 'POST', s)).status, 200);
  assert.equal((await request('sources', 'POST', s)).status, 400);
  const source = (await (await request('sources')).json())[0];
  const config = {
    ...defaultConfig,
    actions: [
      {
        id: 'webhook',
        name: 'test',
        enabled: true,
        type: 'http',
        url: 'http://localhost/hook',
        headers: { 'X-Secret': 'header-secret' },
        authorization: 'Bearer secret',
      },
    ],
  };
  assert.equal(
    (await request('tasks', 'POST', { name: 'API task', source_id: source.id, config })).status,
    200,
  );
  const task = (await (await request('tasks')).json())[0];
  assert.equal(task.config.actions[0].authorization, MASK);
  assert.equal(task.config.actions[0].headers['X-Secret'], MASK);
  assert.ok(
    !(
      db().prepare('SELECT config FROM tasks WHERE id=?').get(task.id) as { config: string }
    ).config.includes('header-secret'),
  );
  assert.equal(
    (
      await request('tasks/' + task.id, 'PUT', {
        name: task.name,
        source_id: source.id,
        config: task.config,
      })
    ).status,
    200,
  );
});
test('prompt preview returns prompt and note even without source messages', async () => {
  const task = (await (await request('tasks')).json())[0];
  const response = await request('tasks/' + task.id + '/preview');
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.equal(Array.isArray(preview), false);
  assert.ok(preview.prompt.startsWith(task.config.prompt));
  assert.match(preview.prompt, /<telegram_messages>\n\[\]\n<\/telegram_messages>/);
  assert.equal(preview.messageCount, 0);
  assert.equal(preview.note, '预览使用最近 5 条消息，实际执行会先按规则匹配。');
});
test('prompt preview validates task IDs and reports missing tasks', async () => {
  for (const id of ['invalid', '0', '999999']) {
    const response = await request('tasks/' + id + '/preview');
    assert.equal(response.status, 400);
    assert.ok((await response.json()).error);
  }
});
test('GET cannot enqueue/retry; cross-origin mutations are rejected', async () => {
  const task = (await (await request('tasks')).json())[0];
  assert.equal((await request('tasks/' + task.id + '/run')).status, 405);
  assert.equal((await request('runs/1/retry')).status, 405);
  assert.equal(
    (await request('settings', 'PUT', { retentionDays: 10 }, { origin: 'https://evil.example' }))
      .status,
    403,
  );
  assert.equal((await request('tasks/' + task.id + '/test', 'POST', {})).status, 200);
});
test('message search escapes wildcard characters and pagination works', async () => {
  const source = (await (await request('sources')).json())[0];
  for (const [i, text] of ['100% match', '1000 match', 'underscore_value'].entries())
    db()
      .prepare(
        'INSERT INTO messages(source_id,telegram_id,sender_id,sender_name,type,text,date,link,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      )
      .run(source.id, i + 1, '1', 'alice', 'text', text, Date.now(), '', Date.now());
  const result = await (await request('messages?q=' + encodeURIComponent('%'))).json();
  assert.equal(result.total, 1);
  assert.equal(result.items[0].text, '100% match');
});

test('prompt preview includes messages from the task source', async () => {
  const task = (await (await request('tasks')).json())[0];
  const response = await request('tasks/' + task.id + '/preview');
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.equal(preview.messageCount, 3);
  assert.ok(preview.prompt.startsWith(task.config.prompt));
  assert.match(preview.prompt, /100% match/);
  assert.match(preview.prompt, /underscore_value/);
});

test('QR auth status is administrator-only and never cached', async () => {
  setSetting('telegramChallenge', {
    step: 'qr',
    mode: 'qr',
    qrUrl: 'tg://login?token=test-only',
    expiresAt: Date.now() + 60000,
  });
  const original = cookie;
  cookie = '';
  assert.equal((await request('telegram/status')).status, 401);
  cookie = original;
  const result = await request('telegram/status');
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  assert.equal((await result.json()).step, 'qr');
  setState('workerHeartbeat', Date.now());
  assert.equal((await request('telegram/qr', 'POST', {})).status, 200);
  assert.equal((await request('telegram/cancelQr', 'POST', {})).status, 200);
});

test('task options round-trip and template samples select the latest usable result for that task', async () => {
  const sourceResponse = await request('sources', 'POST', {
    name: '模板预览来源',
    peer: '@template_sample',
    kind: 'group',
    enabled: true,
    users: [],
    types: ['text'],
    exclude: [],
  });
  assert.equal(sourceResponse.status, 200);
  const allSources = await (await request('sources')).json();
  const s = allSources.find((item: { peer: string }) => item.peer === '@template_sample');
  assert.equal(
    (
      await request('tasks', 'POST', {
        name: '模板任务',
        source_id: s.id,
        enabled: false,
        config: {
          ...defaultConfig,
          senders: ['@alice', '42'],
          allowSkip: true,
          rules: [{ type: 'regex', pattern: '\\b(?:https?:\\/\\/|www\\.)[^\\s<>]+', flags: 'i' }],
          actions: [
            {
              id: 'tg-template',
              type: 'telegram',
              sender: 'account',
              name: '通知',
              enabled: true,
              chatId: '42',
              parseMode: 'plain',
              messageTemplate: '{{result.url}}',
            },
          ],
        },
      })
    ).status,
    200,
  );
  const task = (await (await request('tasks')).json()).find(
    (item: { name: string }) => item.name === '模板任务',
  );
  assert.deepEqual(task.config.senders, ['@alice', '42']);
  assert.equal(task.config.allowSkip, true);
  assert.equal(task.config.actions[0].sender, 'account');
  assert.equal(task.config.actions[0].messageTemplate, '{{result.url}}');
  assert.match((await (await request('tasks/' + task.id + '/preview')).json()).prompt, /管道控制/);
  assert.equal((await request('tasks/' + task.id + '/template-sample')).status, 400);
  assert.equal((await request('tasks/' + task.id + '/template-sample', 'POST', {})).status, 405);
  const insert = db().prepare(
    'INSERT INTO runs(task_id,task_name,source_name,status,trigger,from_cursor,to_cursor,created_at,config,input,output) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  );
  insert.run(
    task.id,
    task.name,
    s.name,
    'success',
    'test',
    0,
    0,
    Date.now(),
    '',
    '',
    '{"url":"https://example.com"}',
  );
  insert.run(
    task.id,
    task.name,
    s.name,
    'skipped',
    'test',
    0,
    0,
    Date.now(),
    '',
    '',
    '{"__skip":true,"reason":"skip"}',
  );
  const preview = await (await request('tasks/' + task.id + '/template-sample')).json();
  assert.equal(preview.output, '{"url":"https://example.com"}');
  assert.ok(!Object.hasOwn(preview, 'config'));
  assert.ok(!Object.hasOwn(preview, 'input'));
});

test('direct mode round-trips, previews raw messages and keeps run mode after restoring AI', async () => {
  const s = (await (await request('sources')).json())[0];
  const config = {
    ...defaultConfig,
    skipAI: true,
    prompt: '保留原来的分析要求',
    format: 'json',
    allowSkip: true,
    senders: ['1'],
    actions: [
      {
        id: 'direct-hook',
        name: '通知',
        enabled: true,
        type: 'http',
        url: 'http://localhost/hook',
        headers: { 'X-Secret': 'private-direct-header' },
      },
    ],
  };
  assert.equal(
    (
      await request('tasks', 'POST', {
        name: '直接通知 API 测试',
        source_id: s.id,
        enabled: false,
        config,
      })
    ).status,
    200,
  );
  const t = (await (await request('tasks')).json()).find(
    (item: { name: string }) => item.name === '直接通知 API 测试',
  );
  assert.equal(t.config.skipAI, true);
  assert.equal(t.config.prompt, config.prompt);
  assert.equal(t.config.format, 'json');
  const preview = await (await request('tasks/' + t.id + '/preview')).json();
  assert.equal(preview.skipAI, true);
  assert.match(preview.prompt, /100% match/);
  assert.ok(!preview.prompt.includes('<telegram_messages>'));
  assert.match(preview.note, /尚未按规则筛选/);
  const run = await (await request('tasks/' + t.id + '/test', 'POST', {})).json();
  const { processRun } = await import('../src/lib/engine');
  await processRun(run.id);
  const detail = await (await request('runs/' + run.id)).json();
  assert.equal(detail.skipAI, true);
  assert.equal(detail.status, 'success');
  assert.equal(detail.prompt, null);
  assert.match(detail.output, /100% match/);
  assert.deepEqual(detail.deliveries, []);
  assert.ok(!JSON.stringify(detail).includes('private-direct-header'));
  assert.ok(!Object.hasOwn(detail, 'config'));
  const sample = await (await request('tasks/' + t.id + '/template-sample')).json();
  assert.equal(sample.skipAI, true);
  assert.equal(sample.output, detail.output);
  assert.ok(!Object.hasOwn(sample, 'config'));
  assert.equal(
    (
      await request('tasks/' + t.id, 'PUT', {
        name: t.name,
        source_id: s.id,
        enabled: false,
        config: { ...t.config, skipAI: false },
      })
    ).status,
    200,
  );
  const restored = (await (await request('tasks')).json()).find(
    (item: { id: number }) => item.id === t.id,
  );
  assert.equal(restored.config.skipAI, false);
  assert.equal(restored.config.prompt, config.prompt);
  assert.equal(restored.config.allowSkip, true);
  assert.equal((await (await request('runs/' + run.id)).json()).skipAI, true);
  const incompatible = await request('tasks/' + t.id, 'PUT', {
    name: t.name,
    source_id: s.id,
    enabled: false,
    config: {
      ...config,
      actions: [
        {
          id: 'tg',
          name: '通知',
          type: 'telegram',
          enabled: true,
          chatId: '42',
          messageTemplate: '{{result.url}}',
        },
      ],
    },
  });
  assert.equal(incompatible.status, 400);
  assert.match((await incompatible.json()).error, /直接输出不提供 result/);
});
