import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { dataDir, encrypt, decrypt } from './security';
import type { Task, Source } from './types';
let instance: Database.Database;
export function db() {
  if (instance) return instance;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const connection = new Database(path.join(dataDir, 'telegram.sqlite'));
  connection.pragma('journal_mode = WAL');
  connection.pragma('busy_timeout = 10000');
  connection.pragma('foreign_keys = ON');
  connection.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, peer TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, users TEXT NOT NULL DEFAULT '[]', types TEXT NOT NULL DEFAULT '["text","photo","video","file","voice","audio","sticker"]', exclude TEXT NOT NULL DEFAULT '[]', last_message_id INTEGER NOT NULL DEFAULT 0, resolved_peer TEXT, error TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE, telegram_id INTEGER NOT NULL, sender_id TEXT NOT NULL, sender_name TEXT NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL, date INTEGER NOT NULL, link TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(source_id,telegram_id));
CREATE INDEX IF NOT EXISTS messages_source_cursor ON messages(source_id,id);
CREATE INDEX IF NOT EXISTS messages_date ON messages(date);
CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, cursor INTEGER NOT NULL DEFAULT 0, next_run INTEGER NOT NULL, config TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, task_name TEXT NOT NULL, source_name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', trigger TEXT NOT NULL, from_cursor INTEGER NOT NULL, to_cursor INTEGER NOT NULL, message_count INTEGER NOT NULL DEFAULT 0, matched_count INTEGER NOT NULL DEFAULT 0, output TEXT, prompt TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, finished_at INTEGER, duration_ms INTEGER, config TEXT NOT NULL, input TEXT NOT NULL, match_ids TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_run ON runs(task_id) WHERE status IN ('queued','processing');
CREATE INDEX IF NOT EXISTS runs_status ON runs(status,next_attempt);
CREATE TABLE IF NOT EXISTS deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE, action_id TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0, checkpoint INTEGER NOT NULL DEFAULT 0, error TEXT, sent_at INTEGER, UNIQUE(run_id,action_id));
CREATE INDEX IF NOT EXISTS delivery_status ON deliveries(status,next_attempt);
CREATE TABLE IF NOT EXISTS account_sent_messages (account_id TEXT NOT NULL, peer TEXT NOT NULL, telegram_id INTEGER NOT NULL, PRIMARY KEY(account_id,peer,telegram_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS commands (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', result TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS leases (name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL);
`);
  connection
    .transaction(() => {
      if (Number(connection.pragma('user_version', { simple: true })) < 2) {
        connection.exec(`
        ALTER TABLE messages ADD COLUMN mentioned_me INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE messages ADD COLUMN reply_context TEXT;
        PRAGMA user_version = 2;
      `);
      }
    })
    .immediate();
  instance = connection;
  return instance;
}
export function setting<T>(key: string, fallback: T): T {
  const row = db().prepare('SELECT value FROM settings WHERE key=?').get(key) as
    { value: string } | undefined;
  return row ? decrypt<T>(row.value) : fallback;
}
export function setSetting(key: string, value: unknown) {
  db()
    .prepare(
      'INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    )
    .run(key, encrypt(value));
}
export function state<T>(key: string, fallback: T): T {
  const row = db().prepare('SELECT value FROM state WHERE key=?').get(key) as
    { value: string } | undefined;
  return row ? JSON.parse(row.value) : fallback;
}
export function setState(key: string, value: unknown) {
  db()
    .prepare(
      'INSERT INTO state(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    )
    .run(key, JSON.stringify(value));
}
export function parseSource(row: unknown): Source {
  const s = row as Source;
  return {
    ...s,
    users: JSON.parse(s.users as unknown as string),
    types: JSON.parse(s.types as unknown as string),
    exclude: JSON.parse(s.exclude as unknown as string),
  };
}
export function parseTask(row: unknown): Task {
  const t = row as Task;
  return { ...t, config: decrypt(t.config as unknown as string) };
}
export function sources(): Source[] {
  return db().prepare('SELECT * FROM sources ORDER BY id').all().map(parseSource);
}
export function tasks(): Task[] {
  return db()
    .prepare(
      'SELECT t.*,s.name source_name FROM tasks t JOIN sources s ON s.id=t.source_id ORDER BY t.id DESC',
    )
    .all()
    .map(parseTask);
}
export function acquireLease(name: string, owner: string, ttl = 30000): boolean {
  return (
    db()
      .prepare(
        'INSERT INTO leases VALUES (?,?,?) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner, expires_at=excluded.expires_at WHERE leases.expires_at<? OR leases.owner=?',
      )
      .run(name, owner, Date.now() + ttl, Date.now(), owner).changes > 0
  );
}
