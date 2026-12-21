import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';

/**
 * Where the last Codex capture of a session stopped (ADR 0080). It is a hint: capture trusts it only after checking
 * the rollout file and the stored rows still look like what it wrote, and otherwise runs the full capture.
 */
const ANCHOR_BYTES = 64 * 1024;

export function ensureCursorTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS codex_capture_cursor (
    session_id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, ino TEXT NOT NULL, byte_offset INTEGER NOT NULL,
    head_sha256 TEXT NOT NULL, tail_sha256 TEXT NOT NULL, active_turns INTEGER NOT NULL, db_turns INTEGER NOT NULL,
    task_started INTEGER NOT NULL, body_rows INTEGER NOT NULL, body_last_id INTEGER NOT NULL,
    detail_rows INTEGER NOT NULL, detail_last_id INTEGER NOT NULL, usage_json TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
}

export function readCursorRow(db, sessionId) {
  ensureCursorTable(db);
  return db.prepare('SELECT * FROM codex_capture_cursor WHERE session_id = ?').get(sessionId) ?? null;
}

/** The cursor row when the file and the rows still match it, else null (full capture). */
export function readValidCursor(db, sessionId, rolloutPath) {
  let row;
  let stat;
  try {
    row = readCursorRow(db, sessionId);
    if (!row || row.rollout_path !== rolloutPath) return null;
    stat = statSync(rolloutPath);
    if (String(stat.ino) !== row.ino || stat.size < row.byte_offset) return null;
    const anchors = fileAnchors(rolloutPath, row.byte_offset);
    if (anchors.head !== row.head_sha256 || anchors.tail !== row.tail_sha256) return null;
    if (!rowsMatch(db, 'bodies', sessionId, row.body_last_id, row.body_rows) ||
        !rowsMatch(db, 'details', sessionId, row.detail_last_id, row.detail_rows)) return null;
    return {
      row,
      offset: row.byte_offset, taskStarted: row.task_started, usageState: JSON.parse(row.usage_json),
      activeTurns: row.active_turns, dbTurns: row.db_turns,
      bodyRows: row.body_rows, bodyLastId: row.body_last_id, detailRows: row.detail_rows, detailLastId: row.detail_last_id,
    };
  } catch {
    return null;
  }
}

function rowsMatch(db, table, sessionId, lastId, rows) {
  const found = db.prepare(`SELECT count(*) AS n, coalesce(max(id), 0) AS last FROM ${table} WHERE session_id = ? AND id <= ?`).get(sessionId, lastId);
  return found.n === rows && found.last === lastId;
}

export function fileAnchors(path, offset) {
  const fd = openSync(path, 'r');
  try {
    return {
      head: digest(fd, 0, Math.min(ANCHOR_BYTES, offset)),
      tail: digest(fd, Math.max(0, offset - ANCHOR_BYTES), offset),
      ino: String(fstatSync(fd).ino),
    };
  } finally {
    closeSync(fd);
  }
}

function digest(fd, from, to) {
  const buffer = Buffer.allocUnsafe(Math.max(0, to - from));
  let read = 0;
  while (read < buffer.length) {
    const n = readSync(fd, buffer, read, buffer.length - read, from + read);
    if (n === 0) break;
    read += n;
  }
  return createHash('sha256').update(buffer.subarray(0, read)).digest('hex');
}

export function writeCursor(db, sessionId, rolloutPath, now, next) {
  const anchors = fileAnchors(rolloutPath, next.offset);
  db.prepare(
    `INSERT INTO codex_capture_cursor (session_id, rollout_path, ino, byte_offset, head_sha256, tail_sha256, active_turns,
       db_turns, task_started, body_rows, body_last_id, detail_rows, detail_last_id, usage_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET rollout_path = excluded.rollout_path, ino = excluded.ino,
       byte_offset = excluded.byte_offset, head_sha256 = excluded.head_sha256, tail_sha256 = excluded.tail_sha256,
       active_turns = excluded.active_turns, db_turns = excluded.db_turns, task_started = excluded.task_started,
       body_rows = excluded.body_rows, body_last_id = excluded.body_last_id, detail_rows = excluded.detail_rows,
       detail_last_id = excluded.detail_last_id, usage_json = excluded.usage_json, updated_at = excluded.updated_at`,
  ).run(sessionId, rolloutPath, anchors.ino, next.offset, anchors.head, anchors.tail, next.activeTurns, next.dbTurns,
    next.taskStarted, next.bodyRows, next.bodyLastId, next.detailRows, next.detailLastId, JSON.stringify(next.usageState), now);
}

export function deleteCursor(db, sessionId) {
  ensureCursorTable(db);
  db.prepare('DELETE FROM codex_capture_cursor WHERE session_id = ?').run(sessionId);
}
