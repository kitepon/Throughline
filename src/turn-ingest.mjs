import { isAbsolute } from 'node:path';

import { DB_PATH, openDb } from './db.mjs';
import { needsLazyL1, triggerLazyL1BestEffort } from './l1-worker-trigger.mjs';
import { sameProjectPath } from './project-path.mjs';
import { isPruned, writeFloor } from './storage-prune-watermark.mjs';
import { TURN_START_PROMPT } from './turn-start.mjs';
import { GEMINI_WEB_HOST, GEMINI_WEB_SESSION_PREFIX, OPENCODE_HOST, OPENCODE_SESSION_PREFIX } from './hosts/identity.mjs';
import { cloneIdentityFromEnv, markForkSessionFromEnv, registerCloneSession, resolveCloneIdentity } from './session-kind.mjs';

const SOURCES = { [GEMINI_WEB_HOST]: GEMINI_WEB_SESSION_PREFIX, [OPENCODE_HOST]: OPENCODE_SESSION_PREFIX };

export const TURN_INGEST_SCHEMA = 'throughline.turn_ingest.v1';

// completedAt must carry a zone: a local time would move a session's recency by hours.
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

const fail = (code, extra) => Object.assign(new Error(code), { code, ...extra });
const text = (value) => typeof value === 'string' && value.trim().length > 0;

function parseRequest(input, now) {
  const { schema, source, projectPath, threadId, turns } = input ?? {};
  if (schema !== TURN_INGEST_SCHEMA || !Object.hasOwn(SOURCES, source ?? '') ||
      typeof projectPath !== 'string' || !isAbsolute(projectPath) ||
      !text(threadId) || threadId.length > 256 || /\p{Cc}/u.test(threadId) ||
      !Array.isArray(turns) || turns.length === 0) throw fail('E_TURN_INPUT');
  let previous = 0;
  const parsed = turns.map((turn) => {
    const at = typeof turn?.completedAt === 'string' && ISO_TIME.test(turn.completedAt)
      ? Date.parse(turn.completedAt) : NaN;
    if (!Number.isSafeInteger(turn?.turnNumber) || turn.turnNumber <= previous ||
        !text(turn.user) || !text(turn.assistant) || !Number.isFinite(at)) throw fail('E_TURN_INPUT');
    previous = turn.turnNumber;
    return { number: turn.turnNumber, user: turn.user, assistant: turn.assistant, at: Math.min(at, now) };
  });
  return { host: source, projectPath, sessionId: `${SOURCES[source]}${threadId}`, turns: parsed };
}

/** Store completed turns of a hook-less host, all or nothing (docs/architecture/turn-ingest.md). */
export function ingestTurns(input, { dbPath, now = Date.now(), trigger = triggerLazyL1BestEffort, env = process.env } = {}) {
  const { host, projectPath, sessionId, turns } = parseRequest(input, now);
  cloneIdentityFromEnv(env); // an incomplete marker fails before the DB is opened
  const db = openDb(dbPath);
  let active = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    active = true;
    // Labels come before any body. A clone is stored under its seat's project, not the request's workspace.
    const clone = resolveCloneIdentity(db, sessionId, env);
    const floor = writeFloor(db, sessionId);
    // Turns behind the prune watermark are acknowledged without being stored.
    const writable = turns.filter((turn) => !isPruned(floor, turn.at));
    const known = db.prepare('SELECT 1 FROM sessions WHERE session_id = ?').get(sessionId);
    if (clone) {
      if (registerCloneSession(db, sessionId, clone, turns[0].at) !== 'marked') throw fail('E_CLONE_SESSION_CONFLICT');
    } else if (writable.length > 0 || known) {
      markForkSessionFromEnv(db, sessionId, projectPath, env, turns[0].at);
      db.prepare(`INSERT INTO sessions (session_id, project_path, created_at, updated_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO NOTHING`).run(sessionId, projectPath, turns[0].at, turns[0].at);
      const session = db.prepare('SELECT project_path FROM sessions WHERE session_id = ?').get(sessionId);
      if (!sameProjectPath(session.project_path, projectPath)) throw fail('E_TURN_PROJECT');
    }
    const stored = db.prepare(`SELECT text FROM bodies
      WHERE session_id = ? AND origin_session_id = ? AND turn_number = ? AND role = ?`);
    const insert = db.prepare(`INSERT INTO bodies
        (session_id, origin_session_id, turn_number, role, text, token_count, created_at, turn_start)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const turn of writable) {
      // The user row is 1 ms earlier so that readers ordering by time keep the pair in order.
      for (const [role, body, at, start] of [
        ['user', turn.user, turn.at - 1, TURN_START_PROMPT], ['assistant', turn.assistant, turn.at, null],
      ]) {
        const row = stored.get(sessionId, sessionId, turn.number, role);
        if (row && row.text !== body) throw fail('E_TURN_CONFLICT', { turnNumber: turn.number });
        if (!row) insert.run(sessionId, sessionId, turn.number, role, body, Math.round(body.length / 4), at, start);
      }
    }
    if (writable.length > 0) {
      db.prepare('UPDATE sessions SET updated_at = MAX(updated_at, ?) WHERE session_id = ?')
        .run(Math.max(...writable.map((turn) => turn.at)), sessionId);
    }
    db.exec('COMMIT');
    active = false;
    // 要約は待たない。ACK を返してから別の process が進める（ADR 0084）。
    if (needsLazyL1(db, sessionId)) {
      trigger({ dbPath: dbPath ?? DB_PATH, sessionId, projectPath: clone?.projectPath ?? projectPath, host });
    }
    return { sessionId, ackedTurnNumber: turns.at(-1).number };
  } finally {
    try { if (active) db.exec('ROLLBACK'); }
    finally { db.close(); }
  }
}
