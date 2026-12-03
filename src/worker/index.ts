import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { db, acquireLease, setState } from '../lib/db';
import { recoverWork, scheduleTasks, processNextRun } from '../lib/engine';
import { processDelivery } from '../lib/delivery';
import { cleanup } from '../lib/retention';
import {
  pollTelegram,
  processCommands,
  stopTelegram,
  recoverTelegramAuth,
  sendAccountMessage,
} from './telegram';
import { safeError } from '../lib/security';
const owner = randomUUID();
let stopped = false;
const shutdownController = new AbortController();
async function loop(name: string, delay: number, work: () => Promise<void> | void) {
  while (!stopped) {
    try {
      await work();
    } catch (e) {
      setState(name + 'Error', { error: safeError(e), at: Date.now() });
    }
    if (!stopped) {
      await pause(delay, undefined, { signal: shutdownController.signal }).catch((error) => {
        if (!stopped) throw error;
      });
    }
  }
}
async function main() {
  if (!acquireLease('worker', owner)) throw new Error('APP:已有 Worker 正在运行');
  recoverWork();
  recoverTelegramAuth();
  setState('workerStarted', Date.now());
  const heartbeat = setInterval(() => {
    try {
      if (!acquireLease('worker', owner)) process.exit(1);
      setState('workerHeartbeat', Date.now());
    } catch {
      process.exit(1);
    }
  }, 5000);
  const shutdown = () => {
    if (stopped) return;
    stopped = true;
    shutdownController.abort();
    clearInterval(heartbeat);
    setTimeout(() => process.exit(0), 10000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  console.log('Telegram automation worker started');
  await Promise.all([
    loop('collector', 10000, pollTelegram),
    loop('commands', 1000, processCommands),
    loop('scheduler', 2000, () => scheduleTasks()),
    loop('generation', 1000, () => processNextRun(false)),
    loop('directOutput', 1000, () => processNextRun(true)),
    loop('delivery', 1000, async () => {
      const rows = db()
        .prepare(
          "SELECT id FROM deliveries WHERE status='pending' AND next_attempt<=? ORDER BY id LIMIT 5",
        )
        .all(Date.now()) as { id: number }[];
      await Promise.all(rows.map((r) => processDelivery(r.id, sendAccountMessage)));
    }),
    loop('cleanup', 60000, () => {
      cleanup();
    }),
  ]);
  await stopTelegram();
  db().prepare('DELETE FROM leases WHERE name=? AND owner=?').run('worker', owner);
  setState('workerHeartbeat', 0);
  db().close();
}
main().catch((e) => {
  console.error(safeError(e));
  process.exit(1);
});
