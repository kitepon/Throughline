/**
 * turn-backfill.mjs — transcript 全体走査による L2 回収の共通ルーチン
 *
 * 従来の「Stop ごとに最後の 1 ペアのみ保存」は、Stop の空振り・不発が bodies の
 * 永久穴になった（実測欠落率 Desktop 27% / VSCode 41%、docs/12 §6）。
 * 本ルーチンは transcript の全論理ターン群を走査し、未捕捉の完了ターンを回収する。
 * turn-processor（毎 Stop）と session-start（マージ直後の前任回収）が共用する。
 *
 * 設計は docs/12 Workstream B-1（refuter 修正 1/3/4/5 適用済み）:
 *   - 群レベル dedup: 依頼の時刻で保存済みと分かる群は挿入しない（readStoredTurns、ADR 0089）。
 *     部分捕捉済み群への再挿入は「同一 user 発話の重複ペア」を量産する
 *     （実測: 全 DB で 110 群が該当）ため、代表断片の差し替え回収はしない。
 *   - 代表断片 = 群内最後の非 junk 断片（getLogicalTurnGroups 側で選択済み）。
 *   - created_at は transcript エントリの timestamp。now を使うと一括回収行が
 *     同一ミリ秒に潰れ、created_at 順ソート（handoff-record の L2 窓・現在地アンカー）
 *     の会話順が tie で不定化するため。timestamp 欠損時のみ now。
 *   - INSERT は 1 トランザクション（fsync 1 回、turn-processor の details と同型）。
 */

import { appendBoundedLog } from './bounded-log.mjs';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hostAdapterForSessionId } from './hosts/index.mjs';
import {
  extractDetailBlocks,
  getLogicalTurnGroups,
  isJunkAssistantText,
  readLatestUserGroup,
  readRawEntries,
  sliceInFlightTurnEntries,
} from './transcript-reader.mjs';
import { dataRoot } from './storage-roots.mjs';
import { isPruned, readPruneWatermark, writeFloor } from './storage-prune-watermark.mjs';

/**
 * バックフィル回収実績を ~/.throughline/logs/backfill.log に 1 行 JSON で記録する。
 * @param {object} entry
 */
export function logBackfill(entry) {
  const path = join(dataRoot(), 'logs', 'backfill.log');
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendBoundedLog(path, JSON.stringify(entry) + '\n');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unknown';
    process.stderr.write(`[backfill-log] ${msg}\n`);
  }
}

// Keep the existing core import path compatible; Claude owns its transcript layout.
export { deriveClaudeTranscriptPath as deriveTranscriptPath } from './hosts/claude.mjs';

/**
 * 書き直される transcript の、世代1つぶんの turn_number の幅（ADR 0056）。
 * 世代 g のターンは `g * TRANSCRIPT_GENERATION_SPAN + transcript 内の位置` で保存する。世代 0 は今までの番号と同じ。
 */
export const TRANSCRIPT_GENERATION_SPAN = 1_000_000;

/**
 * host が transcript を書き直す会話（Grok の自動圧縮・巻き戻し）の回収 (ADR 0056)。
 *
 * turn_number は transcript 内の位置なので、書き直された後の位置は、保存済みの別のターンの番号と重なる。
 * 位置だけで「保存済み」を決めると、書き直しをまたいだターンを飛ばす。ここでは本文も比べる。
 *
 *   - 保存済みか: どれかの世代で、群の断片と同じ位置に、同じ本文の assistant 行がある。
 *   - 書き直されたか: 今の世代で保存した assistant 行のうち、transcript の同じ位置に同じ本文が無い行がある。
 *     その時は次の世代へ進み、保存していない群を新しい世代の番号で入れる。
 *
 * 世代は保存済みの turn_number から読める（`floor(turn_number / SPAN)`）ので、別の置き場を持たない。
 */
function backfillRewritableTranscript(db, { targetSessionId, originSessionId, groups, now }) {
  const stored = new Map();
  let currentGeneration = 0;
  for (const row of db
    .prepare(`SELECT turn_number, text FROM bodies WHERE origin_session_id = ? AND role = 'assistant'`)
    .all(originSessionId)) {
    stored.set(row.turn_number, row.text);
    currentGeneration = Math.max(currentGeneration, Math.floor(row.turn_number / TRANSCRIPT_GENERATION_SPAN));
  }
  const generations = Array.from({ length: currentGeneration + 1 }, (_, index) => currentGeneration - index);

  const fragmentAt = new Map();
  for (const g of groups) for (const f of g.fragments) fragmentAt.set(f.index, f.content);
  const currentBase = currentGeneration * TRANSCRIPT_GENERATION_SPAN;
  const rewritten = [...stored].some(([turnNumber, text]) =>
    turnNumber >= currentBase && fragmentAt.get(turnNumber - currentBase) !== text);
  const writeBase = (rewritten ? currentGeneration + 1 : currentGeneration) * TRANSCRIPT_GENERATION_SPAN;

  /** 保存済みの群なら、その行の turn_number。断片が複数の行に当たる時は、最後の行。 */
  const storedTurnNumber = (g) => {
    for (const generation of generations) {
      const base = generation * TRANSCRIPT_GENERATION_SPAN;
      for (let index = g.fragments.length - 1; index >= 0; index--) {
        const f = g.fragments[index];
        if (stored.get(base + f.index) === f.content) return base + f.index;
      }
    }
    return null;
  };

  const insertBody = db.prepare(
    `INSERT OR IGNORE INTO bodies
       (session_id, origin_session_id, turn_number, role, text, token_count, created_at, turn_start)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let insertedTurns = 0;
  let skippedExisting = 0;
  const turnNumbers = [];
  const insertedTurnNumbers = [];
  const kept = [];

  db.exec('BEGIN');
  try {
    const floor = writeFloor(db, targetSessionId, originSessionId);
    for (const g of groups) {
      const existing = storedTurnNumber(g);
      if (existing !== null) {
        skippedExisting++;
        kept.push(g);
        turnNumbers.push(existing);
        continue;
      }
      if (isPruned(floor, completedAt(g))) continue;
      kept.push(g);
      const turnNumber = writeBase + g.representative.index;
      const assistantAt = g.representative.timestamp ?? now;
      const userAt = g.user.timestamp ?? assistantAt;
      insertBody.run(targetSessionId, originSessionId, turnNumber, 'user', g.user.content,
        Math.round(g.user.content.length / 4), userAt, g.user.start);
      insertBody.run(targetSessionId, originSessionId, turnNumber, 'assistant', g.representative.content,
        Math.round(g.representative.content.length / 4), assistantAt, null);
      insertedTurns++;
      turnNumbers.push(turnNumber);
      insertedTurnNumbers.push(turnNumber);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return {
    groups: groups.length,
    insertedTurns,
    skippedExisting,
    lastTurnNumber: turnNumbers.at(-1) ?? null,
    turnNumbers,
    insertedTurnNumbers,
    turnRefs: turnRefsOf(kept, turnNumbers),
    rewritten,
  };
}

/**
 * 追記だけの transcript で、保存済みのターンを依頼の時刻で見分ける (ADR 0089)。
 *
 * turn_number は transcript 内の位置なので、保存済みの行がファイルから失われる（電源断で NUL になる等）と
 * 位置が戻り、次の新しいターンが保存済みの番号に重なる。位置では見分けない。
 *
 *   - find: (a) 依頼の時刻を持つ user 行と、同じ番号の assistant 行の組。無ければ (b) 断片と同じ時刻の
 *     assistant 行（最後の断片を優先）。依頼の時刻が無いターンは、今までどおり位置で見る。
 *   - requestOnly: 依頼の時刻の user 行だけがある番号（作業途中の取り込みだけが使う）。
 *   - free: 新しいターンの番号。使用中なら 1,000,000 ずつ足す。
 *
 * 書き込みの判断に使う時は BEGIN IMMEDIATE の中で読む。外で決めると、他の process が番号を取った時に
 * INSERT OR IGNORE がターンを黙って捨てる。
 */
export function readStoredTurns(db, originSessionId) {
  const numbers = new Set();
  const answered = new Set();
  const requestAt = new Map();
  const answerAt = new Map();
  const newestAt = new Map();
  const add = (turnNumber, role, createdAt) => {
    numbers.add(turnNumber);
    newestAt.set(turnNumber, Math.max(newestAt.get(turnNumber) ?? createdAt, createdAt));
    if (role === 'user') requestAt.set(createdAt, [...(requestAt.get(createdAt) ?? []), turnNumber]);
    if (role === 'assistant') {
      answered.add(turnNumber);
      answerAt.set(createdAt, turnNumber);
    }
  };
  // origin_session_id で直接絞ると表を全部読むので、索引を通る id の副問い合わせにする。
  for (const row of db
    .prepare('SELECT turn_number, role, created_at FROM bodies WHERE id IN (SELECT id FROM bodies WHERE origin_session_id = ?)')
    .all(originSessionId)) {
    add(row.turn_number, row.role, row.created_at);
  }

  return {
    add,
    /** The prune watermark that applies to new turns, or null (hasPreWatermarkTurn, from the rows already read). */
    floor(watermark) {
      return watermark === null || [...newestAt.values()].some((at) => at < watermark) ? null : watermark;
    },
    find(userAt, fragments) {
      if (userAt == null) return fragments.findLast((f) => numbers.has(f.index))?.index ?? null;
      const paired = requestAt.get(userAt)?.find((n) => answered.has(n));
      if (paired !== undefined) return paired;
      const byAnswer = fragments.findLast((f) => answerAt.has(f.timestamp));
      return byAnswer ? answerAt.get(byAnswer.timestamp) : null;
    },
    requestOnly: (userAt) => requestAt.get(userAt)?.[0] ?? null,
    free(turnNumber) {
      while (numbers.has(turnNumber)) turnNumber += TRANSCRIPT_GENERATION_SPAN;
      return turnNumber;
    },
  };
}

/**
 * transcript の未捕捉完了ターンを bodies へ回収する。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} opts
 * @param {string} opts.targetSessionId 書き込み先 session_id（merge 済みなら合流先）
 * @param {string} opts.originSessionId transcript を所有する origin session_id
 * @param {string|null|undefined} opts.transcriptPath
 * @param {number} opts.now timestamp 欠損時の fallback epoch ms
 * @returns {{groups: number, insertedTurns: number, skippedExisting: number, lastTurnNumber: number|null, turnNumbers: number[]}}
 */
export function backfillBodies(db, { targetSessionId, originSessionId, transcriptPath, now }) {
  const groups = getLogicalTurnGroups(transcriptPath);
  if (groups.length === 0) {
    return { groups: 0, insertedTurns: 0, skippedExisting: 0, lastTurnNumber: null, turnNumbers: [], insertedTurnNumbers: [], turnRefs: [] };
  }
  if (hostAdapterForSessionId(originSessionId).rewritesTranscript) {
    return backfillRewritableTranscript(db, { targetSessionId, originSessionId, groups, now });
  }

  const insertBody = db.prepare(
    `INSERT OR IGNORE INTO bodies
       (session_id, origin_session_id, turn_number, role, text, token_count, created_at, turn_start)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  let insertedTurns = 0;
  let skippedExisting = 0;
  let turnNumbers = [];
  let kept = groups; // turnNumbers pairs with these; turns behind the prune watermark drop out
  const insertedTurnNumbers = [];
  const result = () => ({
    groups: groups.length,
    insertedTurns,
    skippedExisting,
    lastTurnNumber: turnNumbers.at(-1) ?? null,
    turnNumbers,
    insertedTurnNumbers,
    turnRefs: turnRefsOf(kept, turnNumbers),
  });

  // 受領は行が実際にある番号で出す (ADR 0065)。全部保存済みなら、書き込みロックを取らない。
  const before = readStoredTurns(db, originSessionId);
  const floorBefore = before.floor(readPruneWatermark(db));
  const found = groups.map((g) => ({ g, n: before.find(g.user.timestamp, g.fragments) }))
    .filter(({ g, n }) => n !== null || !isPruned(floorBefore, completedAt(g)));
  kept = found.map(({ g }) => g);
  turnNumbers = found.map(({ n }) => n);
  if (turnNumbers.every((n) => n !== null)) {
    skippedExisting = kept.length;
    return result();
  }
  turnNumbers = [];

  db.exec('BEGIN IMMEDIATE');
  try {
    const stored = readStoredTurns(db, originSessionId);
    const floor = stored.floor(readPruneWatermark(db));
    kept = [];
    for (const g of groups) {
      // 保存済み（途中まで取り込んだ群を含む）なら、代表断片の差し替えはしない (refuter 修正1)。
      const existing = stored.find(g.user.timestamp, g.fragments);
      if (existing !== null) {
        skippedExisting++;
        kept.push(g);
        turnNumbers.push(existing);
        continue;
      }
      if (isPruned(floor, completedAt(g))) continue;
      kept.push(g);
      const turnNumber = stored.free(g.representative.index);
      const assistantAt = g.representative.timestamp ?? now;
      const userAt = g.user.timestamp ?? assistantAt;

      insertBody.run(
        targetSessionId,
        originSessionId,
        turnNumber,
        'user',
        g.user.content,
        Math.round(g.user.content.length / 4),
        userAt,
        g.user.start,
      );
      insertBody.run(
        targetSessionId,
        originSessionId,
        turnNumber,
        'assistant',
        g.representative.content,
        Math.round(g.representative.content.length / 4),
        assistantAt,
        null,
      );
      stored.add(turnNumber, 'user', userAt);
      stored.add(turnNumber, 'assistant', assistantAt);
      insertedTurns++;
      turnNumbers.push(turnNumber);
      insertedTurnNumbers.push(turnNumber);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return result();
}

const completedAt = (g) => g.representative.timestamp ?? g.user.timestamp;

/** True when every completed turn of the transcript is behind the prune watermark, so a Stop would store nothing. */
export function allTurnsPruned(db, sessionId, transcriptPath) {
  const floor = writeFloor(db, sessionId);
  if (floor === null) return false;
  const groups = getLogicalTurnGroups(transcriptPath);
  return groups.length > 0 && groups.every((g) => isPruned(floor, completedAt(g)));
}

/** 群ごとの「transcript 上の user 行」「bodies の turn_number」「完了時刻」。L3 の回収が使う。 */
function turnRefsOf(groups, turnNumbers) {
  return groups.map((g, i) => ({
    userTurnNumber: g.user.turn_number, turnNumber: turnNumbers[i], at: g.representative.timestamp,
  }));
}

/**
 * 作業途中で止めたターンを bodies と details へ取り込む (ADR 0033)。
 *
 * hook で止めたターンでは Stop hook が走らない。止めた側（自動継続の worker）が、後継を立てる前に呼ぶ。
 * Codex の自動継続が、止めたターンを取り込んでから記憶を作るのと同じ。
 *
 *   - 完了したターンは最後の本文（代表断片）だけを残すが、止めたターンには結論の発言が無い。
 *     ここまでの発言を全部つないで assistant の本文にする。本文が1つも無ければ user の行だけを入れる。
 *   - turn_number は最後の本文断片の index（無ければ user 行の index。使用中なら空き番号）。backfillBodies は
 *     依頼の時刻が同じ組を保存済みとするので、後継が前任を合流させる時に、代表断片の行が重ねて入らない。
 *   - details は最後の user 本文の行から transcript の末尾まで。止めた道具の呼び出しも入る。
 *     source_id の UNIQUE で、同じターンをもう一度取り込んでも増えない。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} opts
 * @param {string} opts.targetSessionId 書き込み先 session_id（合流済みなら合流先）
 * @param {string} opts.originSessionId transcript を持つ session_id
 * @param {string|null|undefined} opts.transcriptPath
 * @param {number} opts.now timestamp が無い時と details の created_at
 * @returns {{turnNumber: number, userAt: number, assistantAt: number|null, insertedBodies: boolean, details: number}|null}
 */
export function captureInFlightTurn(db, { targetSessionId, originSessionId, transcriptPath, now }) {
  const latest = readLatestUserGroup(transcriptPath);
  if (!latest) return null;
  const fragments = latest.fragments.filter((f) => !isJunkAssistantText(f.content));
  const candidates = [latest.user.turn_number, ...latest.fragments.map((f) => f.index)];
  const userAt = latest.user.timestamp ?? now;
  const assistantAt = fragments.length > 0 ? (fragments.at(-1).timestamp ?? now) : null;
  const assistantText = fragments.map((f) => f.content.trim()).join('\n\n');
  const entries = sliceInFlightTurnEntries(readRawEntries(transcriptPath));

  const insertBody = db.prepare(
    `INSERT OR IGNORE INTO bodies
       (session_id, origin_session_id, turn_number, role, text, token_count, created_at, turn_start)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertDetail = db.prepare(
    `INSERT OR IGNORE INTO details
       (session_id, origin_session_id, turn_number, tool_name, input_text, output_text,
        token_count, created_at, kind, source_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let captured;
  let turnNumber;
  let detailBlocks;
  db.exec('BEGIN IMMEDIATE');
  try {
    const stored = readStoredTurns(db, originSessionId);
    captured = latest.user.timestamp == null
      ? stored.find(null, candidates.sort((a, b) => a - b).map((index) => ({ index })))
      : stored.find(latest.user.timestamp, latest.fragments) ?? stored.requestOnly(latest.user.timestamp);
    turnNumber = captured ?? stored.free(fragments.at(-1)?.index ?? latest.user.turn_number);
    detailBlocks = extractDetailBlocks(entries, { turnNumber });
    if (captured === null) {
      insertBody.run(targetSessionId, originSessionId, turnNumber, 'user', latest.user.content,
        Math.round(latest.user.content.length / 4), userAt, latest.user.start);
      if (assistantText) {
        insertBody.run(targetSessionId, originSessionId, turnNumber, 'assistant', assistantText,
          Math.round(assistantText.length / 4), assistantAt, null);
      }
    }
    for (const d of detailBlocks) {
      insertDetail.run(targetSessionId, originSessionId, turnNumber, d.tool_name, d.input_text, d.output_text,
        Math.round(((d.input_text?.length ?? 0) + (d.output_text?.length ?? 0)) / 4), now, d.kind, d.source_id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { turnNumber, userAt, assistantAt, insertedBodies: captured === null, details: detailBlocks.length };
}
