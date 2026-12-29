import { CODEX_AUX_DETAIL_KINDS, CodexTailFallback, parseCodexRolloutFile } from './codex-rollout-memory.mjs';
import { bumpWriteSeq, deleteCursor, readCursorRow, readValidCursor, writeCursor } from './codex-capture-cursor.mjs';
import { readCodexHandoffState } from './hosts/codex-handoff-state.mjs';
import { sameProjectPath } from './project-path.mjs';
import { isAbsolute, join } from 'node:path';
import { defaultCodexHome, findCodexThreadCandidate, findRolloutFiles, readSessionMeta } from './codex-thread-index.mjs';
import { markCloneSession, markForkSession, resolveCloneIdentity } from './session-kind.mjs';
import {
  CODEX_SESSION_PREFIX,
  buildCodexThroughlineSessionId,
  codexSessionIdToThreadId,
  isCodexSessionId,
} from './hosts/identity.mjs';

// session identity の正本は hosts/identity.mjs。既存 import 面のため再 export する。
export {
  CODEX_SESSION_PREFIX,
  buildCodexThroughlineSessionId,
  codexSessionIdToThreadId,
};
export const isCodexThroughlineSessionId = isCodexSessionId;

export function captureCodexRolloutToDb(
  db,
  {
    threadId,
    codexHome = defaultCodexHome(),
    projectPath = process.cwd(),
    now = Date.now(),
    fork = null,
    clone = null,
    rolloutPathHint = null,
    hintCodexHome = undefined,
  } = {},
) {
  if (!db) throw new Error('db is required');
  if (typeof threadId !== 'string' || threadId.trim().length === 0) {
    throw new Error('threadId is required');
  }

  const found = findCodexThreadCandidate({
    threadId: threadId.trim(),
    codexHome,
    projectPath,
    requireProjectMatch: false,
    rolloutPathHint,
    hintCodexHome,
  });
  // 元projectと異なる場所へ移った同一threadは、現在turnの完結したcontextで束縛を確認する。
  let candidate = found?.matchesProject ? found : null;
  if (found && !candidate) {
    const state = readCodexHandoffState(found.rolloutPath, { threadId: threadId.trim() });
    const context = state.context;
    if (typeof context?.cwd === 'string' && isAbsolute(context.cwd) &&
        typeof context.turn_id === 'string' && context.turn_id.length > 0 &&
        context.turn_id === state.latestTurnId && sameProjectPath(context.cwd, projectPath)) candidate = found;
  }
  if (!candidate) {
    return {
      status: 'unavailable',
      reason: 'codex_rollout_not_found_for_project',
      threadId: threadId.trim(),
      sessionId: buildCodexThroughlineSessionId(threadId),
      projectPath,
      capturedTurns: 0,
      capturedRows: 0,
    };
  }

  const sessionId = buildCodexThroughlineSessionId(candidate.id);
  for (let attempt = 0; ; attempt++) {
    try {
      return captureParsedRollout(db, { candidate, sessionId, projectPath, now, fork, clone, allowCursor: attempt === 0 });
    } catch (err) {
      // Another capture moved the cursor between our read and our commit: redo this one without it.
      if (!(err instanceof StaleCursor) || attempt > 0) throw err;
    }
  }
}

class StaleCursor extends Error {}

function captureParsedRollout(db, { candidate, sessionId, projectPath, now, fork, clone, allowCursor }) {
  let cursor = allowCursor ? readValidCursor(db, sessionId, candidate.rolloutPath) : null;
  let parsed = null;
  if (cursor) {
    try {
      parsed = parseCodexRolloutFile(candidate.rolloutPath, {
        resume: { offset: cursor.offset, taskStarted: cursor.taskStarted, usageState: cursor.usageState },
        trackBoundaries: true,
      });
    } catch (err) {
      if (!(err instanceof CodexTailFallback)) throw err;
      cursor = null;
    }
  }
  parsed ??= parseCodexRolloutFile(candidate.rolloutPath, { trackBoundaries: true });
  const base = cursor ?? { dbTurns: 0, activeTurns: 0, bodyRows: 0, bodyLastId: 0, detailRows: 0, detailLastId: 0 };
  const rows = buildBodyRowsFromActiveTurns(parsed.activeTurns, { sessionId, now, turnNumberBase: base.dbTurns });
  const detailRows = buildDetailRowsFromActiveTurns(parsed.activeTurns, { sessionId, now, turnNumberBase: base.dbTurns });

  let detailSync = null;
  let forkLabel = null;
  let wanted = null;
  let identity = null;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (cursor && !sameCursorRow(readCursorRow(db, sessionId), cursor.row)) throw new StaleCursor();
    // 分身席は rollout の cwd (分身の作業場) ではなく本席の project に登録する。
    identity = clone ?? resolveCloneIdentity(db, sessionId, {});
    db.prepare(
      `INSERT INTO sessions (session_id, project_path, status, created_at, updated_at)
       VALUES (?, ?, 'active', ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         project_path = excluded.project_path,
         status = 'active',
         updated_at = excluded.updated_at`,
    ).run(sessionId, identity?.projectPath ?? candidate.cwd ?? projectPath, now, now);
    if (identity) {
      const label = markCloneSession(db, sessionId, identity);
      if (label !== 'marked') throw new Error(`E_CLONE_SESSION_CONFLICT: ${label}`);
    }
    // fork の席の環境と、Codex が fork の rollout に書く forked_from_id の両方がそろう時だけ印を付ける。
    // 環境だけだと別の thread を取り違え得る。forked_from_id だけだと利用者の普通の fork まで外れる。
    forkLabel = !fork ? null : candidate.forkedFromId ? markForkSession(db, sessionId, fork) : 'not_fork_rollout';

    // 全発言の本文が一致するターンの要約は保持する。rollbackや本文変更で古くなった要約だけを除く。
    // cursor がある時は、cursor より後ろの行とターンだけを見る（前は変わらない）。
    const before = db.prepare(
      'SELECT id, origin_session_id, turn_number, role, text, token_count, created_at FROM bodies WHERE session_id = ? AND id > ? ORDER BY id',
    ).all(sessionId, base.bodyLastId);
    const beforeTurns = bodyTurnTexts(before.map(row => ({ turnNumber: row.turn_number, ...row })));
    const afterTurns = bodyTurnTexts(rows);
    const deleteSummary = db.prepare('DELETE FROM skeletons WHERE session_id = ? AND turn_number = ?');
    for (const row of db.prepare('SELECT DISTINCT turn_number FROM skeletons WHERE session_id = ? AND turn_number > ?').all(sessionId, base.dbTurns)) {
      if (!beforeTurns.has(row.turn_number) || beforeTurns.get(row.turn_number) !== afterTurns.get(row.turn_number)) {
        deleteSummary.run(sessionId, row.turn_number);
      }
    }
    syncBodyRows(db, sessionId, rows, now, before);
    wanted = dropIgnoredDuplicates(detailRows, cursor && ((row) => hasDetailSource(db, sessionId, row, cursor.detailLastId)));
    detailSync = syncDetailRows(db, sessionId, wanted, now, base.detailLastId);
    saveCursor(db, { sessionId, candidate, parsed, cursor, base, rows, wanted, now });

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const result = {
    status: 'captured',
    source: 'codex-rollout',
    sourceAgent: 'codex',
    threadId: candidate.id,
    sessionId,
    projectPath: identity?.projectPath ?? candidate.cwd ?? projectPath,
    ...(identity ? { cloneId: identity.cloneId } : {}),
    rolloutPath: candidate.rolloutPath,
    capturedTurns: base.activeTurns + parsed.activeTurnCount,
    capturedRows: base.bodyRows + rows.length,
    forkLabel,
    capturedDetails: base.detailRows + wanted.length,
    keptDetails: base.detailRows + detailSync.kept,
    writtenDetails: detailSync.inserted,
    removedDetails: detailSync.removed,
    stats: parsed.stats,
  };
  // The parse of this capture, so the caller builds usage without reading the rollout again.
  // Not enumerable: results are printed as JSON and compared by value.
  Object.defineProperty(result, 'parsedRollout', { value: parsed, enumerable: false });
  return result;
}

/** The rows capture should have produced from this thread's rollout (throughline captured). */
export function codexCaptureSource(threadId, { codexHome = defaultCodexHome() } = {}) {
  const id = threadId.toLowerCase();
  const found = findRolloutFiles(join(codexHome, 'sessions')).filter((rollout) => rollout.threadId === id);
  if (found.length > 1) throw new Error('E_CAPTURED_AMBIGUOUS');
  const path = found[0]?.path ?? null;
  return {
    path,
    meta() {
      const meta = path ? readSessionMeta(path) : null;
      return meta && {
        workspaces: typeof meta.cwd === 'string' ? [meta.cwd] : [],
        subagent: Boolean(meta.source?.subagent),
        zeroSteps: false,
      };
    },
    read() {
      // trackBoundaries reads a Buffer, so a rollout beyond V8's string limit is still readable.
      const parsed = parseCodexRolloutFile(path, { trackBoundaries: true });
      if (parsed.stats.corruptRows > 0) throw new Error('E_CAPTURED_CORRUPT_ROW');
      const sessionId = buildCodexThroughlineSessionId(id);
      return {
        bodies: buildBodyRowsFromActiveTurns(parsed.activeTurns, { sessionId }),
        details: dropIgnoredDuplicates(buildDetailRowsFromActiveTurns(parsed.activeTurns, { sessionId })),
        uncaptured: { turns: 0, user_inputs: 0, tool_calls: 0 },
      };
    },
  };
}

function sameCursorRow(a, b) {
  return a && b && a.updated_at === b.updated_at && a.byte_offset === b.byte_offset && a.body_last_id === b.body_last_id &&
    a.detail_last_id === b.detail_last_id && a.write_seq === b.write_seq;
}

/** A detail whose (origin, source_id) is already stored before the cursor is dropped, as uq_details_source drops it. */
function hasDetailSource(db, sessionId, row, lastId) {
  if (row.sourceId === null) return false;
  return Boolean(db.prepare(
    'SELECT 1 FROM details WHERE session_id = ? AND origin_session_id IS ? AND source_id = ? AND id <= ? LIMIT 1',
  ).get(sessionId, row.originSessionId, row.sourceId, lastId));
}

/** Move the cursor to the newest quiescent boundary of this parse, or keep the old one, or drop a stale one. */
function saveCursor(db, { sessionId, candidate, parsed, cursor, base, rows, wanted, now }) {
  const boundary = parsed.boundary;
  if (!boundary) {
    if (!cursor) deleteCursor(db, sessionId);
    else bumpWriteSeq(db, sessionId);
    return;
  }
  const tailTurns = parsed.activeTurns.slice(0, boundary.turns);
  const dbTurns = base.dbTurns + tailTurns.filter((turn) => !isEmptyTurn(turn)).length;
  const bodyRows = rows.filter((row) => row.turnNumber <= dbTurns).length;
  const detailRows = wanted.filter((row) => row.turnNumber <= dbTurns).length;
  const bodyIds = db.prepare('SELECT id FROM bodies WHERE session_id = ? AND id > ? ORDER BY id').all(sessionId, base.bodyLastId);
  const detailIds = db.prepare('SELECT id FROM details WHERE session_id = ? AND id > ? ORDER BY id').all(sessionId, base.detailLastId);
  if (bodyIds.length !== rows.length || detailIds.length !== wanted.length) {
    deleteCursor(db, sessionId); // the stored tail is not what was built: leave no hint behind
    return;
  }
  writeCursor(db, sessionId, candidate.rolloutPath, now, {
    offset: boundary.offset, taskStarted: boundary.taskStarted, usageState: boundary.usageState,
    activeTurns: base.activeTurns + boundary.turns, dbTurns,
    bodyRows: base.bodyRows + bodyRows, bodyLastId: bodyRows > 0 ? bodyIds[bodyRows - 1].id : base.bodyLastId,
    detailRows: base.detailRows + detailRows, detailLastId: detailRows > 0 ? detailIds[detailRows - 1].id : base.detailLastId,
    writeSeq: (cursor?.row.write_seq ?? 0) + 1,
  });
}

function isEmptyTurn(turn) {
  return groupMessagesByRole(turn.messages ?? []).length === 0 && !hasToolDetail(turn.details ?? []);
}

/** thinking / image / system だけのターンは番号を持たない（道具か発言があるターンだけを数える）。 */
function hasToolDetail(details) {
  return details.some((detail) => !CODEX_AUX_DETAIL_KINDS.has(detail?.kind));
}

/**
 * L2 (bodies) も L3 と同じく、変わっていない先頭の行を残し、最初に食い違った行から後ろだけを書く (ADR 0042)。
 * 食い違いは全列で決める。rollout に時刻が無い行の created_at は取り込んだ時刻なので、最初の時刻のまま残す。
 */
function syncBodyRows(db, sessionId, rows, now, existing) {
  let kept = 0;
  while (kept < existing.length && kept < rows.length) {
    const have = existing[kept];
    const want = rows[kept];
    if (have.origin_session_id !== want.originSessionId || have.turn_number !== want.turnNumber ||
        have.role !== want.role || have.text !== want.text || have.token_count !== want.tokenCount ||
        !(have.created_at === want.createdAt || want.createdAt === now)) break;
    kept++;
  }
  if (kept < existing.length) {
    db.prepare('DELETE FROM bodies WHERE session_id = ? AND id >= ?').run(sessionId, existing[kept].id);
  }
  const insertBody = db.prepare(
    `INSERT INTO bodies
       (session_id, origin_session_id, turn_number, role, text, token_count, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows.slice(kept)) {
    insertBody.run(row.sessionId, row.originSessionId, row.turnNumber, row.role, row.text, row.tokenCount, row.createdAt);
  }
}

/**
 * L3 (details) を rollout の今の中身へ合わせる。変わっていない先頭の行はそのまま残し、
 * 最初に食い違った行から後ろだけを消して入れ直す (ADR 0042)。
 *
 * hook は道具を1回使うたびに走る。会話の全行を消して入れ直すと、長い会話では1回の hook が
 * 会話全体と同じ量を WAL へ書く。rollout は追記で伸びるので、普通は末尾の数行だけが変わる。
 *
 * 残った行の並び (id の順) は、全部入れ直した時と同じになる。食い違いは本文まで比べて決める。
 */
function syncDetailRows(db, sessionId, wanted, now, afterId = 0) {
  const existing = db
    .prepare(
      `SELECT id, origin_session_id, turn_number, tool_name, kind, source_id, token_count, created_at
         FROM details WHERE session_id = ? AND id > ? ORDER BY id`,
    )
    .all(sessionId, afterId);
  const sameText = db.prepare(
    'SELECT 1 AS same FROM details WHERE id = ? AND input_text IS ? AND output_text IS ?',
  );

  let kept = 0;
  while (kept < existing.length && kept < wanted.length) {
    const have = existing[kept];
    const want = wanted[kept];
    if (!sameDetailColumns(have, want, now)) break;
    if (!sameText.get(have.id, want.inputText, want.outputText)) break;
    kept++;
  }

  if (kept < existing.length) {
    db.prepare('DELETE FROM details WHERE session_id = ? AND id >= ?').run(sessionId, existing[kept].id);
  }

  const insertDetail = db.prepare(
    `INSERT OR IGNORE INTO details
       (session_id, origin_session_id, turn_number, tool_name, input_text, output_text,
        token_count, created_at, kind, source_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of wanted.slice(kept)) {
    insertDetail.run(
      row.sessionId,
      row.originSessionId,
      row.turnNumber,
      row.toolName,
      row.inputText,
      row.outputText,
      row.tokenCount,
      row.createdAt,
      row.kind,
      row.sourceId,
    );
  }

  return { kept, removed: existing.length - kept, inserted: wanted.length - kept };
}

// uq_details_source (session_id, origin_session_id, source_id) は、同じ source_id の2件目を
// INSERT OR IGNORE で捨てる。DB に入る並びと比べるため、入れる前に同じ形へ揃える。
function dropIgnoredDuplicates(detailRows, storedBefore = null) {
  const seen = new Set();
  const rows = [];
  for (const row of detailRows) {
    if (storedBefore?.(row)) continue;
    if (row.sourceId !== null) {
      const key = `${row.originSessionId}\0${row.sourceId}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    rows.push(row);
  }
  return rows;
}

function sameDetailColumns(have, want, now) {
  return (
    have.origin_session_id === want.originSessionId &&
    have.turn_number === want.turnNumber &&
    have.tool_name === want.toolName &&
    have.kind === want.kind &&
    have.source_id === want.sourceId &&
    have.token_count === want.tokenCount &&
    // rollout に時刻が無い行は取り込んだ時刻が入る。その行は最初に取り込んだ時刻のまま残す。
    (have.created_at === want.createdAt || want.createdAt === now)
  );
}

function bodyTurnTexts(rows) {
  const turns = new Map();
  for (const row of rows) {
    const text = turns.get(row.turnNumber) ?? [];
    text.push([row.role, row.text]);
    turns.set(row.turnNumber, text);
  }
  return new Map([...turns].map(([turn, text]) => [turn, JSON.stringify(text)]));
}

export function buildBodyRowsFromActiveTurns(activeTurns, { sessionId, now = Date.now(), turnNumberBase = 0 } = {}) {
  if (!isCodexThroughlineSessionId(sessionId)) {
    throw new Error('Codex capture requires a codex:<thread_id> session id');
  }

  const rows = [];
  let turnNumber = turnNumberBase;
  for (const turn of activeTurns ?? []) {
    const grouped = groupMessagesByRole(turn.messages ?? []);
    const details = turn.details ?? [];
    if (grouped.length === 0 && !hasToolDetail(details)) continue;

    turnNumber++;
    const createdAt = pickTurnCreatedAt(turn.messages ?? [], now);
    for (const [role, text] of grouped) {
      rows.push({
        sessionId,
        originSessionId: sessionId,
        turnNumber,
        role,
        text,
        tokenCount: Math.round(text.length / 4),
        createdAt,
      });
    }
  }
  return rows;
}

export function buildDetailRowsFromActiveTurns(activeTurns, { sessionId, now = Date.now(), turnNumberBase = 0 } = {}) {
  if (!isCodexThroughlineSessionId(sessionId)) {
    throw new Error('Codex capture requires a codex:<thread_id> session id');
  }

  const rows = [];
  let turnNumber = turnNumberBase;
  for (const turn of activeTurns ?? []) {
    const grouped = groupMessagesByRole(turn.messages ?? []);
    const details = turn.details ?? [];
    if (grouped.length === 0 && !hasToolDetail(details)) continue;

    turnNumber++;
    for (const detail of details) {
      if (!detail?.kind || !detail?.tool_name) continue;
      const inputText = detail.input_text ?? null;
      const outputText = detail.output_text ?? null;
      rows.push({
        sessionId,
        originSessionId: sessionId,
        turnNumber,
        toolName: String(detail.tool_name),
        inputText,
        outputText,
        tokenCount: Math.round(((inputText?.length ?? 0) + (outputText?.length ?? 0)) / 4),
        createdAt: pickDetailCreatedAt(detail, now),
        kind: String(detail.kind),
        sourceId: detail.source_id ?? null,
      });
    }
  }
  return rows;
}

function groupMessagesByRole(messages) {
  const grouped = new Map();
  for (const message of messages) {
    if (!message?.role || !message?.text) continue;
    const role = String(message.role);
    const existing = grouped.get(role);
    grouped.set(role, existing ? `${existing}\n\n${message.text}` : message.text);
  }

  const preferred = ['user', 'assistant', 'developer'];
  return [...grouped.entries()].sort(([a], [b]) => {
    const ai = preferred.indexOf(a);
    const bi = preferred.indexOf(b);
    if (ai !== -1 || bi !== -1) {
      return (ai === -1 ? preferred.length : ai) - (bi === -1 ? preferred.length : bi);
    }
    return a.localeCompare(b);
  });
}

function pickTurnCreatedAt(messages, fallback) {
  const times = messages
    .map((message) => Date.parse(message.time ?? ''))
    .filter((time) => Number.isFinite(time));
  if (times.length === 0) return fallback;
  return Math.min(...times);
}

function pickDetailCreatedAt(detail, fallback) {
  const time = Date.parse(detail?.time ?? '');
  return Number.isFinite(time) ? time : fallback;
}
