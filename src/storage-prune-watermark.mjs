/**
 * Re-insertion watermark of `storage prune` (ADR 0091): writers do not bring back a turn older than it.
 * A database that was never pruned has no table, and every reader returns "no watermark".
 */
import { loadFlatMachine, nextState } from './flat-machine.mjs';

const MACHINE = loadFlatMachine(new URL('./storage-prune-watermark.machine.json', import.meta.url));

const hasTable = (db) => Boolean(db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'storage_prune_state'").get());

/** @returns {number|null} */
export function readPruneWatermark(db) {
  if (!hasTable(db)) return null;
  return db.prepare('SELECT cutoff_ms FROM storage_prune_state WHERE id = 1').get()?.cutoff_ms ?? null;
}

/** The caller holds the write transaction. The watermark never moves back. */
export function upsertPruneWatermark(db, { cutoffMs, prunedAt, days }) {
  const from = hasTable(db) ? 'active' : MACHINE.initial;
  if (nextState(MACHINE, from, from === 'active' ? 'ADVANCE' : 'SET') !== 'active') return;
  db.exec(`CREATE TABLE IF NOT EXISTS storage_prune_state (
    id INTEGER PRIMARY KEY CHECK (id = 1), cutoff_ms INTEGER NOT NULL, pruned_at INTEGER NOT NULL, days INTEGER NOT NULL)`);
  db.prepare(`INSERT INTO storage_prune_state (id, cutoff_ms, pruned_at, days) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET cutoff_ms = MAX(storage_prune_state.cutoff_ms, excluded.cutoff_ms),
      pruned_at = excluded.pruned_at, days = excluded.days`).run(cutoffMs, prunedAt, days);
}

/**
 * True when the session holds a whole turn older than the watermark. Judged by the turn's newest row: a turn that
 * started before the watermark and ended after it does not count.
 */
export function hasPreWatermarkTurn(db, sessionId, watermark, originSessionId = null) {
  return Boolean(db.prepare(`SELECT 1 FROM bodies WHERE session_id = ?${originSessionId === null ? '' : ' AND origin_session_id = ?'}
    GROUP BY origin_session_id, turn_number HAVING MAX(created_at) < ? LIMIT 1`)
    .get(...[sessionId, originSessionId, watermark].filter((value) => value !== null)));
}

/** The watermark that applies to new turns of this session, or null when it stores every turn. */
export function writeFloor(db, sessionId, originSessionId = null) {
  const watermark = readPruneWatermark(db);
  return watermark === null || hasPreWatermarkTurn(db, sessionId, watermark, originSessionId) ? null : watermark;
}

/** A turn without a time is never dropped. */
export const isPruned = (floor, at) => floor !== null && Number.isFinite(at) && at < floor;
