import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type ServerResponse } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
const directory = mkdtempSync(join(tmpdir(), 'relay-worker-test-'));
process.env.DATA_DIR = directory;
const children = new Set<ChildProcess>();
const { db, setSetting, sources } = await import('../src/lib/db');
const { encrypt } = await import('../src/lib/security');
const { defaultConfig } = await import('../src/lib/types');
const { ingest } = await import('../src/lib/ingest');
const { enqueueTask } = await import('../src/lib/engine');
after(() => {
  for (const child of children) child.kill('SIGKILL');
  db().close();
  rmSync(directory, { recursive: true, force: true });
});
async function startWorker() {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/worker/index.ts'], {
    env: { ...process.env, DATA_DIR: directory },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Worker startup timed out')), 10000);
    child.once('error', reject);
    child.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error('Worker exited before ready: ' + code));
    });
    child.stdout!.on('data', (chunk) => {
      if (chunk.toString().includes('worker started')) {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
  return child;
}
async function stopWorker(child: ChildProcess) {
  const start = Date.now();
  const exit = new Promise<number | null>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('Worker failed to shut down promptly')),
      5000,
    );
    child.once('exit', (code) => {
      clearTimeout(timeout);
      resolve(code);
    });
  });
  child.kill('SIGTERM');
  assert.equal(await exit, 0);
  children.delete(child);
  assert.ok(Date.now() - start < 5000);
  assert.equal(db().prepare("SELECT name FROM leases WHERE name='worker'").get(), undefined);
}
test('SIGTERM interrupts idle waits, releases the lease and allows immediate restart', async () => {
  await stopWorker(await startWorker());
  await stopWorker(await startWorker());
});

async function waitUntil(predicate: () => boolean) {
  const deadline = Date.now() + 8000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for worker progress');
    await pause(25);
  }
}

test('direct notifications are delivered while an earlier AI request is still blocked', async () => {
  let pendingAI: ServerResponse | undefined;
  const notifications: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/chat/completions') pendingAI = res;
      else {
        notifications.push(JSON.parse(body).output);
        res.end('{"ok":true}');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  setSetting('llmBaseUrl', url + '/v1');
  setSetting('llmModel', 'mock-model');
  const now = Date.now();
  const sourceId = Number(
    db()
      .prepare('INSERT INTO sources(name,peer,kind,created_at) VALUES (?,?,?,?)')
      .run('并行测试', '@worker_parallel', 'group', now).lastInsertRowid,
  );
  const s = sources().find((item) => item.id === sourceId)!;
  const insertTask = (skipAI: boolean) =>
    Number(
      db()
        .prepare(
          'INSERT INTO tasks(source_id,name,enabled,next_run,config,created_at) VALUES (?,?,?,?,?,?)',
        )
        .run(
          sourceId,
          skipAI ? '原文提醒' : 'AI分析',
          0,
          now,
          encrypt({
            ...defaultConfig,
            skipAI,
            schedule: 'immediate',
            senders: ['42'],
            actions: [
              { id: 'hook', type: 'http', name: '通知', enabled: true, url: url + '/hook' },
            ],
          }),
          now,
        ).lastInsertRowid,
    );
  const aiTask = insertTask(false);
  const directTask = insertTask(true);
  ingest(s, {
    telegram_id: 1,
    sender_id: '42',
    sender_name: '@alice',
    type: 'text',
    text: '原文通知',
    date: now,
    link: '',
  });
  const aiRun = enqueueTask(aiTask);
  const directRun = enqueueTask(directTask);
  let child: ChildProcess | undefined;
  try {
    child = await startWorker();
    await waitUntil(() => !!pendingAI);
    await waitUntil(() => notifications.length > 0);
    await waitUntil(
      () =>
        (
          db().prepare('SELECT status FROM deliveries WHERE run_id=?').get(directRun) as
            { status: string } | undefined
        )?.status === 'sent',
    );
    assert.match(notifications[0], /原文通知/);
    assert.equal(
      (db().prepare('SELECT status FROM runs WHERE id=?').get(aiRun) as { status: string }).status,
      'processing',
    );
    assert.equal(
      (db().prepare('SELECT cursor FROM tasks WHERE id=?').get(aiTask) as { cursor: number })
        .cursor,
      0,
    );
    assert.equal(
      (
        db().prepare('SELECT status FROM deliveries WHERE run_id=?').get(directRun) as {
          status: string;
        }
      ).status,
      'sent',
    );
    pendingAI!.end(
      JSON.stringify({
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'AI分析结果' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
    await waitUntil(() => notifications.length === 2);
    assert.equal(notifications[1], 'AI分析结果');
    await stopWorker(child);
    child = undefined;
  } finally {
    pendingAI?.end();
    if (child) {
      child.kill('SIGKILL');
      children.delete(child);
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
