/**
 * captured.mjs — is everything in the host's own log stored in the database? (throughline captured)
 *
 * Read-only. The log is re-read with the parser capture uses and compared row by row; no cursor, timestamp or
 * count is trusted as proof. The consumer deletes host logs on the answer, so doubt never answers `yes`.
 */
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { codexCaptureSource } from './codex-capture.mjs';
import { CURRENT_VERSION, openReadOnlyDb } from './db.mjs';
import { antigravityCaptureSource } from './hosts/antigravity.mjs';
import { ANTIGRAVITY_SESSION_PREFIX, CODEX_SESSION_PREFIX } from './hosts/identity.mjs';
import { sameProjectPath } from './project-path.mjs';
import { resolveMergeTarget } from './session-merger.mjs';
import { dataRoot } from './storage-roots.mjs';

export const CAPTURED_HOSTS = Object.freeze({
  antigravity: { prefix: ANTIGRAVITY_SESSION_PREFIX, source: antigravityCaptureSource },
  codex: { prefix: CODEX_SESSION_PREFIX, source: codexCaptureSource },
});

const SUMMARY_WORKDIRS = ['l1-workdir', 'haiku-workdir'];
const isToolRow = (kind) => kind === 'tool_input' || kind === 'tool_output';

function detailKey(kind, input, output) {
  const hash = createHash('sha256').update(kind);
  for (const value of [input, output]) hash.update(value === null ? '\0-' : `\0${value.length}:`).update(value ?? '');
  return hash.digest('base64');
}

/** The stored rows of one session, read in one transaction. */
function readStore(sessionId, log, dbPath) {
  const bySource = new Map();
  const db = openReadOnlyDb(dbPath);
  try {
    if (db.prepare('PRAGMA user_version').get().user_version !== CURRENT_VERSION) throw new Error('E_CAPTURED_SCHEMA');
    db.exec('BEGIN');
    const recorded = Boolean(db.prepare('SELECT 1 FROM sessions WHERE session_id = ?').get(sessionId));
    const bodies = new Map();
    const details = new Map();
    if (recorded && log) {
      // A handed-off session's rows live under its successor, still carrying their origin.
      const { target } = resolveMergeTarget(db, sessionId);
      for (const row of db.prepare('SELECT turn_number, role, text FROM bodies WHERE session_id = ? AND origin_session_id = ?')
        .iterate(target, sessionId)) bodies.set(`${row.turn_number}:${row.role}`, row.text);
      for (const row of db.prepare(`SELECT kind, input_text, output_text, source_id FROM details
        WHERE session_id = ? AND origin_session_id = ?`).iterate(target, sessionId)) {
        const key = detailKey(row.kind, row.input_text, row.output_text);
        details.set(key, (details.get(key) ?? 0) + 1);
        if (log.matchBySourceId) {
          bySource.set(row.source_id, { key, kind: row.kind, output: row.kind === 'tool_output' ? row.output_text : null });
        }
      }
    }
    db.exec('COMMIT');
    return { recorded, bodies, details, bySource };
  } finally {
    db.close();
  }
}

function compare(log, store) {
  const turns = new Map();
  for (const row of log.bodies) {
    const have = store.bodies.get(`${row.turnNumber}:${row.role}`);
    const turn = turns.get(row.turnNumber) ?? { found: false, unequal: false };
    if (have !== undefined) turn.found = true;
    if (have !== row.text) turn.unequal = true;
    turns.set(row.turnNumber, turn);
  }
  let toolSource = 0;
  let toolMissing = 0;
  let otherMissing = 0;
  const count = (row, found) => {
    if (isToolRow(row.kind)) {
      toolSource += 1;
      if (!found) toolMissing += 1;
    } else if (!found) otherMissing += 1;
  };
  const take = (key) => {
    const left = store.details.get(key) ?? 0;
    if (left > 0) store.details.set(key, left - 1);
    return left > 0;
  };
  // Antigravity rows are matched by source id first: a stored tool output that contains the expected one counts,
  // so a step file that has disappeared since does not turn the answer into `no`.
  const byContent = [];
  for (const row of log.details) {
    const stored = store.bySource?.get(row.sourceId);
    if (!stored) {
      byContent.push(row);
      continue;
    }
    take(stored.key);
    count(row, stored.kind === row.kind && (row.kind === 'tool_output'
      ? Boolean(stored.output?.includes(row.outputText))
      : stored.key === detailKey(row.kind, row.inputText, row.outputText)));
  }
  for (const row of byContent) count(row, take(detailKey(row.kind, row.inputText, row.outputText)));
  const states = [...turns.values()];
  return {
    turns: {
      source: turns.size,
      missing: states.filter((turn) => !turn.found).length,
      different: states.filter((turn) => turn.found && turn.unequal).length,
      uncaptured: log.uncaptured.turns,
    },
    uncaptured: { user_inputs: log.uncaptured.user_inputs, tool_calls: log.uncaptured.tool_calls },
    tool_rows: { source: toolSource, missing: toolMissing },
    other_rows_missing: otherMissing,
  };
}

function notApplicable(meta) {
  if (meta?.workspaces.some((path) => SUMMARY_WORKDIRS.some((name) => sameProjectPath(path, join(dataRoot(), name))))) {
    return 'own_summary_run';
  }
  return meta?.subagent ? 'subagent' : null;
}

const emptyCounts = () => compare(
  { bodies: [], details: [], uncaptured: { turns: 0, user_inputs: 0, tool_calls: 0 } },
  { bodies: new Map(), details: new Map() },
);

const statOf = (path) => {
  const { size, mtimeMs } = statSync(path);
  return { size, mtimeMs };
};

/**
 * @param {{ host: 'antigravity'|'codex', session: string, dbPath?: string, beforeRecheck?: () => void }} options
 *   beforeRecheck is a test seam: it runs between the database read and the second stat of the log.
 */
export function checkCaptured({ host, session, dbPath, beforeRecheck }) {
  const { prefix, source: open } = CAPTURED_HOSTS[host];
  let before = null;
  const answer = (captured, reason, counts = emptyCounts()) => ({
    schema: 'throughline.captured.v1', host, session, captured, reason, ...counts,
    source: before && { size: before.size, mtime_ms: Math.trunc(before.mtimeMs) },
  });

  let source;
  let log = null;
  try {
    source = open(session);
    if (source.path) {
      before = statOf(source.path);
      log = source.read();
    }
  } catch {
    return answer('unknown', 'source_unreadable');
  }

  let store = null;
  try {
    store = readStore(`${prefix}${session.toLowerCase()}`, log, dbPath);
  } catch { /* store stays null: store_unavailable, unless the log also changed */ }
  if (log) {
    beforeRecheck?.();
    const changed = [{ path: source.path, ...before }, ...(log.files ?? [])].some((file) => {
      try {
        const after = statOf(file.path);
        return after.size !== file.size || after.mtimeMs !== file.mtimeMs;
      } catch {
        return true; // gone
      }
    });
    if (changed) return answer('unknown', 'source_changed');
  }
  if (!store) return answer('unknown', 'store_unavailable');

  const counts = log ? compare(log, store) : emptyCounts();
  if (!store.recorded) {
    const meta = source.meta();
    const hasWork = log && (log.bodies.length > 0 || log.uncaptured.turns > 0 ||
      log.details.some((row) => row.kind !== 'system'));
    const reason = notApplicable(meta) ?? ((log ? !hasWork : meta?.zeroSteps) ? 'empty' : null);
    if (reason) return answer('not_applicable', reason, counts);
    return log ? answer('no', 'not_recorded', counts) : answer('unknown', 'source_missing', counts);
  }
  if (!log) return answer('unknown', 'source_missing', counts);
  if (counts.turns.missing || counts.turns.different) return answer('no', 'conversation_behind', counts);
  if (counts.tool_rows.missing) return answer('no', 'tool_rows_behind', counts);
  if (counts.turns.uncaptured) return answer('partial', 'turns_not_captured', counts);
  return answer('yes', 'complete', counts);
}
