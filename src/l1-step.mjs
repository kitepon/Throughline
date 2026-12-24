/**
 * l1-step.mjs — 遅延 L1 要約の 1 歩。各 host の Stop が L2 の commit 後に呼ぶ。
 */
import { summarizeToL1 } from './haiku-summarizer.mjs';
import { logHookFailure } from './hook-failure-log.mjs';

/** 直近 N ターンは bodies を生で残し、それより古いものだけ L1 要約する。 */
export const L2_WINDOW = 20;

export function logL1RawFallback(result, log = logHookFailure) {
  if (result?.source !== 'raw_l2') return false;
  const error = new Error(`L1 summary kept as raw L2 (${result.host}: ${result.reason ?? 'failed'})`);
  log('L1_SUMMARIZER_RAW_L2', Object.assign(error, { reason: result.reason, stderr: result.stderr }));
  return true;
}

/**
 * target 配下の distinct (origin_session_id, turn_number) ターン数を返す。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} target
 */
export function countDistinctBodyTurns(db, target) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS c FROM (
         SELECT DISTINCT origin_session_id, turn_number
         FROM bodies
         WHERE session_id = ?
       )`,
    )
    .get(target);
  return row?.c ?? 0;
}

/**
 * bodies に存在し skeletons に未登録の最古ターンを 1 件返す。
 * 遅延要約のターゲット選択に使う。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} target
 * @returns {{ origin_session_id: string, turn_number: number, created_at: number } | null}
 */
export function pickOldestUnsummarizedTurn(db, target) {
  const row = db
    .prepare(
      `SELECT b.origin_session_id, b.turn_number, MIN(b.created_at) AS created_at
       FROM bodies b
       WHERE b.session_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM skeletons s
           WHERE s.session_id = b.session_id
             AND s.origin_session_id = b.origin_session_id
             AND s.turn_number = b.turn_number
         )
       GROUP BY b.origin_session_id, b.turn_number
       ORDER BY created_at ASC
       LIMIT 1`,
    )
    .get(target);
  return row ?? null;
}

/**
 * user と assistant のペアを結合して L2 要約用テキストを作る。
 * @param {{content: string} | null} userTurn
 * @param {{content: string} | null} assistantTurn
 * @returns {string}
 */
function buildL2ForSummary(userTurn, assistantTurn) {
  const parts = [];
  if (userTurn?.content) parts.push(`[user]: ${userTurn.content}`);
  if (assistantTurn?.content) parts.push(`[assistant]: ${assistantTurn.content}`);
  return parts.join('\n\n');
}

/** 古い未要約ターンを1件だけ要約する。要約した時は summarizeToL1 の結果を返し、しなかった時は null。 */
export function runLazyL1Step(db, target, projectPath, { host = 'claude', env = process.env } = {}) {
  // L1 = 遅延要約。target 配下の bodies ターン数 (distinct origin×turn) が
  // WINDOW を超えていたら、最古の未要約ターンを 1 件だけ要約する。
  // 20 ターン以内で終わる作業では Haiku コストゼロ。
  if (countDistinctBodyTurns(db, target) > L2_WINDOW) {
    const oldest = pickOldestUnsummarizedTurn(db, target);
    if (oldest) {
      const rows = db
        .prepare(
          `SELECT role, text FROM bodies
           WHERE session_id = ? AND origin_session_id = ? AND turn_number = ?`,
        )
        .all(target, oldest.origin_session_id, oldest.turn_number);
      const userRow = rows.find((r) => r.role === 'user');
      const asstRow = rows.find((r) => r.role === 'assistant');
      const l2ForSummary = buildL2ForSummary(
        userRow ? { content: userRow.text } : null,
        asstRow ? { content: asstRow.text } : null,
      );
      const l1 = summarizeToL1(l2ForSummary, {
        projectPath: projectPath,
        host,
        env,
      });
      const { summary } = l1;
      logL1RawFallback(l1);

      db.prepare(
        `INSERT OR IGNORE INTO skeletons
           (session_id, origin_session_id, turn_number, role, summary, created_at)
         VALUES (?, ?, ?, 'assistant', ?, ?)`,
      ).run(
        target,
        oldest.origin_session_id,
        oldest.turn_number,
        summary,
        oldest.created_at,
      );
      return l1;
    }
  }
  return null;
}
