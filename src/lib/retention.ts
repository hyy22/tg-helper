import { db, setting, setState, state } from './db';
export function cleanup(now = Date.now(), force = false) {
  if (!force && now - state<number>('lastCleanup', 0) < 86400000) return 0;
  const cutoff = now - setting('retentionDays', 7) * 86400000;
  return db().transaction(() => {
    const deleted = db().prepare('DELETE FROM messages WHERE date<?').run(cutoff).changes;
    // Preserve configuration, cursors, output and audit history; discard old retry payloads only after completion.
    db()
      .prepare(
        "UPDATE runs SET input='' WHERE created_at<? AND status IN ('success','skipped','generated','failed')",
      )
      .run(cutoff);
    db()
      .prepare("DELETE FROM commands WHERE created_at<? AND status IN ('done','failed')")
      .run(now - 86400000);
    db()
      .prepare('DELETE FROM leases WHERE expires_at<?')
      .run(now - 86400000);
    setState('lastCleanup', now);
    setState('lastCleanupCount', deleted);
    return deleted;
  })();
}
