/**
 * detail-backfill.mjs — ターンごとの L3 (details) の回収。
 * host adapter から直接呼ぶので、transcript-reader だけに依存する（turn-backfill は hosts/index を読み、循環する）。
 */
import { extractDetailBlocks, sliceLogicalTurnEntrySpans } from './transcript-reader.mjs';
import { isPruned, writeFloor } from './storage-prune-watermark.mjs';

/**
 * 群の参照と生エントリから backfillDetails の入力を作る。
 * @param {object[]} rawEntries
 * @param {Array<{userTurnNumber: number, turnNumber: number, at: number|null}>} turnRefs
 * @param {(turnNumber: number) => boolean} [refresh] 行があっても読み直すターン
 */
export function buildTurnTuples(rawEntries, turnRefs, refresh = () => false) {
  const spans = sliceLogicalTurnEntrySpans(rawEntries);
  return turnRefs.map((ref) => ({
    turnNumber: ref.turnNumber,
    entries: spans.get(ref.userTurnNumber) ?? [],
    createdAt: ref.at,
    refresh: refresh(ref.turnNumber),
  }));
}

/**
 * ターンごとの L3 (details) を1つの transaction で入れる。対象は refresh のターンと、
 * details が1行も無いターン（L2 だけ残ったターンの自己修復）。source_id の UNIQUE で冪等。
 * @returns {number} 入れた行数
 */
export function backfillDetails(db, { targetSessionId, originSessionId, turnTuples, now = Date.now() }) {
  const stored = new Set(db
    .prepare('SELECT DISTINCT turn_number FROM details WHERE session_id = ? AND origin_session_id = ?')
    .all(targetSessionId, originSessionId)
    .map((row) => row.turn_number));
  const floor = writeFloor(db, targetSessionId, originSessionId);
  const pending = turnTuples
    .filter((tuple) => stored.has(tuple.turnNumber) ? tuple.refresh : !isPruned(floor, tuple.createdAt))
    .map((tuple) => ({ ...tuple, blocks: extractDetailBlocks(tuple.entries, { turnNumber: tuple.turnNumber }) }))
    .filter((tuple) => tuple.blocks.length > 0);
  if (pending.length === 0) return 0;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO details
       (session_id, origin_session_id, turn_number, tool_name, input_text, output_text,
        token_count, created_at, kind, source_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let inserted = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const tuple of pending) {
      for (const d of tuple.blocks) {
        inserted += Number(insert.run(targetSessionId, originSessionId, tuple.turnNumber, d.tool_name, d.input_text,
          d.output_text, Math.round(((d.input_text?.length ?? 0) + (d.output_text?.length ?? 0)) / 4),
          tuple.createdAt ?? now, d.kind, d.source_id).changes);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return inserted;
}
