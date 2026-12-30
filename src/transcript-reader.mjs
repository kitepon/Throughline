/**
 * transcript-reader.mjs
 * Claude Code のトランスクリプト JSONL を解析するモジュール。
 *
 * 実際のフォーマット（確認済み）:
 *   {type: "user",      message: {role: "user",      content: [{type:"text", text:"..."}]}, ...}
 *   {type: "assistant", message: {role: "assistant", content: [{type:"text", text:"..."}, {type:"thinking", ...}]}, ...}
 *   {type: "attachment", attachment: {type: "queued_command", prompt, origin: {kind}}, ...}
 *     ターンの途中で届いた入力。届いた先のターンの依頼へ足す (ADR 0060)
 *   {type: "attachment", attachment: {type: "hook_additional_context", content: [...]}, ...}
 *   {type: "attachment", attachment: {type: "hook_success", hookEvent: "UserPromptSubmit", content: "..."}, ...}
 *     hook が足した文脈（道具の前の hook は前者、入力の hook の stdout は後者）。引き継ぎ前の会話から運んだ
 *     利用者の入力 (ADR 0063) だけを、依頼へ足す
 *   他に queue-operation, file-history-snapshot, ほかの attachment 等があるが、本文としては無視する
 */

import { existsSync } from 'fs';
import { createHash } from 'node:crypto';
import { DETAIL_KIND } from './constants.mjs';
import { compactClaudePeerMessage, compactClaudeTaskNotification } from './hosts/claude.mjs';
import { classifyTurnStart } from './turn-start.mjs';
import { forEachJsonlLine } from './jsonl-lines.mjs';
import { claudeForwardCarriesHumanInput, unwrapClaudeForwardedDelivery } from './claude-forward.mjs';

function entryKind(entry) {
  if (typeof entry?.type === 'string' && entry.type.length > 0) return entry.type;
  if (typeof entry?.role === 'string' && entry.role.length > 0) return entry.role;
  return undefined;
}

/**
 * content 配列からテキスト部分だけを結合する。
 * thinking ブロックは除外。
 * @param {unknown} content
 * @returns {string}
 */
/**
 * Claude Code が圧縮の直後に書く要約行か。type は user だが、人の発言ではない
 * （`isCompactSummary: true`。ADR 0032）。ターンの始まりにも本文にもしない。
 * @param {object} entry
 */
export function isCompactSummaryEntry(entry) {
  return entry?.isCompactSummary === true;
}

/**
 * Claude Code が自分で書く meta の user 行か（ADR 0060）。skill を読んだ時の本文、端末で打った命令の注意書きなど。
 * type は user だが、人の発言でも、外から届いた入力でもない。ターンの始まりにも本文にもしない。
 * 別の会話から届いた発言も `isMeta: true` だが、`origin.kind` を持つ。届いた入力なので、ここには入れない。
 * @param {object} entry
 */
export function isClaudeHostWrittenMetaEntry(entry) {
  return entry?.type === 'user'
    && entry.message !== null && typeof entry.message === 'object'
    && entry.isMeta === true
    && typeof entry.origin?.kind !== 'string'
    && !isClaudeScheduledTaskPromptEntry(entry);
}

/**
 * Claude Code の予定（cron）が起こしたターンの依頼の行か（ADR 0065）。`isMeta: true` だが、
 * 予定へ書いた依頼の文で、ターンの始まり。`turnOrigin: "scheduled"` と `scheduledTaskId` を持つ。
 * @param {object} entry
 */
export function isClaudeScheduledTaskPromptEntry(entry) {
  return entry?.type === 'user'
    && (entry.turnOrigin === 'scheduled' || typeof entry.scheduledTaskId === 'string');
}

/** ターンの始まりにも本文にもしない user 行か。圧縮の要約（ADR 0032）と、host が書いた meta の行（ADR 0060）。 */
function isHostWrittenClaudeUserEntry(entry) {
  return isCompactSummaryEntry(entry) || isClaudeHostWrittenMetaEntry(entry);
}

// ターンの途中で届いた入力のうち、依頼へ足す物。人が打った文と、別の会話から届いた発言。
// 裏の作業の完了通知（task-notification）は、そのターン自身の作業の結果なので足さない。
const CLAUDE_MID_TURN_INPUT_ORIGINS = Object.freeze(['human', 'peer']);

/** ターンの途中で届いた入力を、依頼の後ろへ足す時の見出し。記憶を読む側が、最初の依頼と見分けられる様にする。 */
export const MID_TURN_INPUT_MARK = '（作業の途中で届いた入力）';

/**
 * Claude Code が、動いているターンへ届けた入力の本文（ADR 0060）。当たらない行は null。
 * 手すきの時に届けば user 行になる入力が、ターンの途中では `attachment` の `queued_command` で書かれる。
 * @param {object} entry transcript JSONL の 1 行
 * @returns {string|null}
 */
function claudeMidTurnInputText(entry) {
  if (entry?.type !== 'attachment' || entry.isSidechain === true) return null;
  const attachment = entry.attachment;
  // 引き継ぎ前の会話へ届いた利用者の入力を、Throughline の hook が文脈として運んだ物 (ADR 0063)。
  // 完了通知だけを運んだ分は、ターン自身の作業の結果と同じ扱いで、足さない。
  // 道具の前の hook が返した文脈は `hook_additional_context`、入力の hook が stdout へ出した文脈は `hook_success` で書かれる。
  if (attachment?.type === 'hook_additional_context' || attachment?.type === 'hook_success') {
    const content = (Array.isArray(attachment.content) ? attachment.content.filter(part => typeof part === 'string').join('\n')
      : typeof attachment.content === 'string' ? attachment.content : '').trim();
    if (!claudeForwardCarriesHumanInput(content)) return null;
    const forwarded = normalizeTerminalText(content);
    return forwarded ? forwarded : null;
  }
  if (attachment?.type !== 'queued_command') return null;
  if (typeof attachment.prompt !== 'string' && !Array.isArray(attachment.prompt)) return null;
  // 待つ hook が、次の番の作業中に運んだ入力（ADR 0063）。Claude Code が通知の形で順番待ちへ入れる。
  const forwarded = unwrapClaudeForwardedDelivery(extractText(attachment.prompt));
  if (forwarded !== null) return claudeForwardCarriesHumanInput(forwarded) ? (normalizeTerminalText(forwarded) || null) : null;
  // 機械インターフェース（`claude -p`）の標準入力の割り込みは `origin` を持たない。TUI の human と同じに扱う (ADR 0075)。
  const machineInput = typeof attachment.origin?.kind !== 'string' && attachment.commandMode === 'prompt'
    && typeof entry.entrypoint === 'string' && entry.entrypoint.startsWith('sdk-');
  if (!machineInput && !CLAUDE_MID_TURN_INPUT_ORIGINS.includes(attachment.origin?.kind)) return null;
  const text = normalizeTerminalText(compactClaudePeerMessage(extractText(attachment.prompt)));
  return text ? text : null;
}

/**
 * ターンの終わりに、待っていた入力が続けて user 行になった物か（ADR 0060）。Claude Code は、同じ番へ届けた
 * user 行に同じ `turnPosition.promptIndex` を付ける。両方が `origin.kind` を持つ（届いた入力である）時だけ当たる。
 */
function isSameClaudePromptDelivery(previous, entry) {
  const index = entry.turnPosition?.promptIndex;
  return Number.isSafeInteger(index)
    && previous?.promptIndex === index
    && typeof entry.origin?.kind === 'string'
    && previous.hasOrigin === true;
}

const GROK_HOST_WRITTEN_SYNTHETIC_REASONS = Object.freeze(['compaction_meta', 'system_reminder']);

/**
 * Grok が chat_history.jsonl へ自分で書く user 行か（ADR 0056）。type は user だが、人の発言ではない。
 * `compaction_meta` は自動圧縮の要約と続きの指示、`system_reminder` は host の注意書き（Throughline の
 * 引き継ぎの注入もこの印で書く）。ターンの始まりにも本文にもしない。`task_completed` は host が自分から
 * 始めるターンの始まりなので、ここには入れない。
 * @param {object} entry
 */
export function isGrokHostWrittenUserEntry(entry) {
  return entry?.type === 'user'
    && entry.message === undefined
    && GROK_HOST_WRITTEN_SYNTHETIC_REASONS.includes(entry.synthetic_reason);
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('');
  }
  return String(content ?? '');
}

/**
 * トランスクリプト JSONL ファイルを読んで全ターンを返す。
 * @param {string} transcriptPath
 * @returns {Array<{role: string, content: string, turn_number: number, timestamp: number|null, start?: 'prompt'|'self'|'unknown'}>}
 */
export function readTranscript(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return [];

  // existsSync で早期 return 済み。ここでの read 失敗は権限エラー等の本物の異常なので throw させる (§0 ルール)
  const collector = createTurnCollector();
  forEachTranscriptEntry(transcriptPath, collector.add);
  return collector.turns;
}

/** api-request-blob rows carry whole API requests (including images) and no memory content. */
function forEachTranscriptEntry(transcriptPath, onEntry) {
  let index = 0;
  forEachJsonlLine(transcriptPath, (line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('{"type":"api-request-blob"')) return;
    let entry;
    try { entry = JSON.parse(trimmed); } catch { return; }
    if (entry?.type !== 'api-request-blob') onEntry(entry, index++);
  });
}

/** Parse original JSONL in memory; file and remote intake share the same rules. */
export function parseTranscript(raw) {
  return turnsOfEntries(parseJsonlEntries(raw));
}

/** JSONL を生エントリ配列にする。parse できない行（末尾の partial write）は飛ばす。 */
export function parseJsonlEntries(raw) {
  const entries = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { entries.push(JSON.parse(trimmed)); } catch { continue; }
  }
  return entries;
}

/**
 * user の行（群の始まり）ごとの生エントリの範囲。key は parseTranscript の user 行の turn_number。
 * 次の user の行の手前までで、sidechain は除く。
 * @param {Array<object>} rawEntries
 * @returns {Map<number, object[]>}
 */
export function sliceLogicalTurnEntrySpans(rawEntries) {
  const starts = [];
  turnsOfEntries(rawEntries, (turn, index) => starts.push([turn.turn_number, index]));
  return new Map(starts.map(([turnNumber, start], i) => [
    turnNumber,
    rawEntries.slice(start, starts[i + 1]?.[1] ?? rawEntries.length).filter((e) => e?.isSidechain !== true),
  ]));
}

function turnsOfEntries(entries, onUserTurn = null) {
  const collector = createTurnCollector(onUserTurn);
  entries.forEach(collector.add);
  return collector.turns;
}

/** Turns entries into turns one at a time, so a streamed entry can be freed at once. */
function createTurnCollector(onUserTurn = null) {
  const turns = [];
  // turn_number は transcript 内の本文行の通し番号。圧縮の要約行と host が書いた meta の行は返さないが、番号は進める。
  // 番号を詰めると、その行を数えていた頃に保存した bodies の turn_number と食い違う。
  let position = 0;
  // 直前に返した user の行。ターンの途中で届いた入力と、続けて届いた待ち入力を、この行の本文へ足す (ADR 0060)。
  let currentUser = null;
  // currentUser の後に assistant の本文が出たか。出た後の user 行は、次のターンの始まり。
  let currentUserAnswered = false;
  let currentUserDelivery = null;
  const add = (entry, entryIndex) => {
    // ターンの途中で届いた入力。本文行ではないので、番号は進めない。
    const midTurnInput = claudeMidTurnInputText(entry);
    if (midTurnInput !== null) {
      if (currentUser) currentUser.content += `\n\n${MID_TURN_INPUT_MARK}\n${midTurnInput}`;
      return;
    }

    // user / assistant エントリのみ対象。Claude は type、Cursor jsonl は role。
    const kind = entryKind(entry);
    if (kind !== 'user' && kind !== 'assistant') return;

    // subagent の sidechain エントリは主会話ではないので除外。現行 CC は主 transcript に
    // 書かない（400 transcript 実測ゼロ件）が、将来変更への安価な防御 (docs/12 B-1)
    if (entry.isSidechain === true) return;

    const msg = entry.message;
    const grokContent = entry.content;
    const role = msg?.role ?? kind;
    const rawContent = msg?.content ?? grokContent;
    if (!role || rawContent == null) return;

    const extracted = extractText(rawContent);
    // user 発言には端末の生出力 (貼り付け・Claude の task 通知) や、別の会話から届いた発言の
    // 定型の注意書きが入る。記憶には制御文字と定型文を落とした本文だけを残す。
    // 引き継ぎ前の会話から運んだ入力 (ADR 0063) は、Claude Code が付けた通知の包みを外して、運んだ文だけを残す。
    const text = role === 'user'
      ? normalizeTerminalText(unwrapClaudeForwardedDelivery(extracted)
        ?? compactClaudePeerMessage(compactClaudeTaskNotification(extracted)))
      : extracted;
    if (!text) return;

    const turnNumber = position++;
    // 圧縮の要約は host が書いた行。ターンは圧縮をまたいで続くので、ここで区切らない。
    if (isCompactSummaryEntry(entry)) return;
    // Grok の合成行も host が書いた行。番号は進める（数えていた頃に保存した turn_number と食い違わせない）。
    if (isGrokHostWrittenUserEntry(entry)) return;
    // Claude Code の meta の行も host が書いた行。ここで区切ると、その前の依頼が本文の無い群になって消える。
    if (isClaudeHostWrittenMetaEntry(entry)) return;

    if (role === 'user' && currentUser && !currentUserAnswered && isSameClaudePromptDelivery(currentUserDelivery, entry)) {
      // 待っていた入力が、同じ番へ続けて届いた。1つの依頼にまとめる。別の行にすると、手前の入力が本文の無い群になって消える。
      currentUser.content += `\n\n${text}`;
      return;
    }

    const ts = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
    // grok chat_history.jsonl は Claude の message 包みを持たず type/content 直置き。
    const turn = {
      role,
      content: text,
      turn_number: turnNumber,
      timestamp: Number.isNaN(ts) ? null : ts,
      ...(role === 'user'
        ? {
            start: classifyTurnStart(entry, extracted),
            // Claude Code が user 行に付ける prompt の id。hook payload の prompt_id と同じ値。
            prompt_id: typeof entry.promptId === 'string' ? entry.promptId : null,
          }
        : {}),
    };
    turns.push(turn);
    if (role === 'user') {
      onUserTurn?.(turn, entryIndex);
      currentUser = turn;
      currentUserAnswered = false;
      currentUserDelivery = {
        promptIndex: entry.turnPosition?.promptIndex,
        hasOrigin: typeof entry.origin?.kind === 'string',
      };
    } else {
      currentUserAnswered = true;
    }
  };

  return { add, turns };
}

/**
 * assistant テキスト断片が API 通知（junk）かを判定する。
 * junk が論理ターン群の最終断片になると、通知を本文として保存し実回答を捨てる
 * ことになるため、代表選択から除外する (docs/12 B-1 refuter 修正3)。
 * パターンは実測で bodies に混入した通知に限定し、prefix 固定で偽陽性を避ける。
 * @param {string} text
 */
export function isJunkAssistantText(text) {
  if (typeof text !== 'string') return false;
  return (
    text.startsWith("You've hit your session limit") ||
    text.startsWith("You've reached your") ||
    text.startsWith('API Error')
  );
}

/**
 * transcript を論理ターン群に分解する。
 *
 * 論理ターン群 = user テキストエントリ 1 件 + それに続く assistant テキスト断片群。
 * 途中割り込み（plan 拒否・AskUserQuestion 応答等）は tool_result 内に埋まり
 * readTranscript には不可視のため、1 群が複数 Stop・複数断片を含むのは日常パターン。
 *
 * representative = 群内最後の非 junk 断片。この index が bodies の turn_number になる
 * （user 行・assistant 行とも同じ turn_number で保存する現行規約と同じ）。
 * 全断片が junk の群、断片ゼロの群（assistant 本文が transcript に無い B-2 ケース）は
 * 返さない。
 *
 * @param {string} transcriptPath
 * @returns {Array<{
 *   user: {content: string, timestamp: number|null, turn_number: number, start: 'prompt'|'self'|'unknown'},
 *   fragments: Array<{index: number, content: string, timestamp: number|null}>,
 *   representative: {index: number, content: string, timestamp: number|null},
 * }>}
 */
export function getLogicalTurnGroups(transcriptPath) {
  return groupTranscriptTurns(readTranscript(transcriptPath));
}

export function groupTranscriptTurns(turns) {
  const raw = [];
  let current = null;
  for (const t of turns) {
    if (t.role === 'user') {
      if (current) raw.push(current);
      current = { user: t, fragments: [] };
    } else if (t.role === 'assistant' && current) {
      current.fragments.push({ index: t.turn_number, content: t.content, timestamp: t.timestamp });
    }
  }
  if (current) raw.push(current);

  const groups = [];
  for (const g of raw) {
    if (g.fragments.length === 0) continue;
    let representative = null;
    for (let i = g.fragments.length - 1; i >= 0; i--) {
      if (!isJunkAssistantText(g.fragments[i].content)) {
        representative = g.fragments[i];
        break;
      }
    }
    if (!representative) continue; // 全断片 junk
    groups.push({ user: g.user, fragments: g.fragments, representative });
  }
  return groups;
}

/**
 * 最後の user 発言と、それに続く assistant 本文の断片を返す。
 *
 * getLogicalTurnGroups は完了したターンの回収用で、本文の断片が無い群を返さない。
 * こちらは作業途中のターン（Stop 前。本文がまだ無いこともある）を読むために使う。
 *
 * @param {string} transcriptPath
 * @returns {{
 *   user: {content: string, timestamp: number|null, turn_number: number, start: 'prompt'|'self'|'unknown', prompt_id: string|null},
 *   fragments: Array<{index: number, content: string, timestamp: number|null}>,
 * }|null}
 */
export function readLatestUserGroup(transcriptPath) {
  const turns = readTranscript(transcriptPath);
  let userIndex = -1;
  for (let index = turns.length - 1; index >= 0; index--) {
    if (turns[index].role === 'user') {
      userIndex = index;
      break;
    }
  }
  if (userIndex < 0) return null;
  const { content, timestamp, turn_number, start, prompt_id } = turns[userIndex];
  return {
    user: { content, timestamp, turn_number, start, prompt_id },
    fragments: turns
      .slice(userIndex + 1)
      .filter((turn) => turn.role === 'assistant')
      .map((turn) => ({ index: turn.turn_number, content: turn.content, timestamp: turn.timestamp })),
  };
}

/**
 * latest user group と、その1つ前のgroupが、どのassistant本文まで永続化されたかを返す。
 *
 * transcriptは追記だけなので、後ろにuser行が見えているgroupは行が出そろっている。
 * Stopの直後に次のuser行（queueから届いた入力）が書かれた時、完了したturnは
 * latestではなく1つ前のgroupになる。fragmentTurnNumbers はgroup内の全assistant断片のindex。
 *
 * queueの入力は2通以上が続けて書かれることがある（ADR 0055）。その時、latestの手前には
 * assistant断片の無いgroupが並ぶ。previous は、それらを飛ばして、assistant断片を持つ
 * 一番近いgroupにする。
 *
 * @param {string} transcriptPath
 * @returns {{
 *   latest: {userTurnNumber: number, assistantTurnNumber: number|null, assistantContent: string|null, fragmentTurnNumbers: number[], userTimestamp: number|null, fragmentTimestamps: Array<number|null>},
 *   previous: (latest と同じ形)|null,
 * }|null}
 */
export function readLatestLogicalTurnCompletions(transcriptPath) {
  const turns = readTranscript(transcriptPath);
  let latestUserIndex = -1;
  for (let index = turns.length - 1; index >= 0; index--) {
    if (turns[index].role === 'user') {
      latestUserIndex = index;
      break;
    }
  }
  if (latestUserIndex < 0) return null;

  const describe = (start, end) => {
    let representative = null;
    const fragmentTurnNumbers = [];
    const fragmentTimestamps = [];
    for (let index = start + 1; index < end; index++) {
      const turn = turns[index];
      if (turn.role !== 'assistant') continue;
      fragmentTurnNumbers.push(turn.turn_number);
      fragmentTimestamps.push(turn.timestamp);
      if (!isJunkAssistantText(turn.content)) representative = turn;
    }
    return {
      userTurnNumber: turns[start].turn_number,
      assistantTurnNumber: representative?.turn_number ?? null,
      assistantContent: representative?.content ?? null,
      fragmentTurnNumbers,
      userTimestamp: turns[start].timestamp,
      fragmentTimestamps,
    };
  };
  let previous = null;
  let end = latestUserIndex;
  for (let index = latestUserIndex - 1; index >= 0; index--) {
    if (turns[index].role !== 'user') continue;
    const group = describe(index, end);
    if (group.fragmentTurnNumbers.length > 0) {
      previous = group;
      break;
    }
    // assistant断片の無いgroup（続けて届いた入力）。1つ手前を見る。最初のgroupまで断片が無ければ、それを返す。
    previous = group;
    end = index;
  }
  return { latest: describe(latestUserIndex, turns.length), previous };
}

/**
 * 端末出力の制御を除いて、画面に残る文字列にする。
 * - ESC 系列: OSC (window title 等。Windows ConPTY が出す)、DCS/SOS/PM/APC、
 *   CSI (色・cursor 移動・private mode)、その他の 2 byte 以上の ESC 系列。
 * - 改行: CRLF は LF にし、行内の CR は上書き表示として最後の区間だけを残す。
 * @param {string} s
 */
export function normalizeTerminalText(s) {
  if (typeof s !== 'string') return s;
  /* eslint-disable no-control-regex */
  const stripped = s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[PX^_][^\x1b]*\x1b\\/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[ -/]*[0-~]/g, '');
  /* eslint-enable no-control-regex */
  return stripped
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const segments = line.split('\r').filter((segment) => segment.length > 0);
      return segments.length ? segments[segments.length - 1] : '';
    })
    .join('\n');
}

/**
 * tool_result の content フィールドを単一テキストに正規化する。
 * 実際のフォーマット:
 *   - string: そのまま
 *   - Array<{type:"text", text:string} | {type:"image", ...}>: text を結合、
 *     image は `[image]` プレースホルダ
 * @param {unknown} content
 * @returns {string}
 */
export function normalizeToolResultContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (b && b.type === 'text' && typeof b.text === 'string') return b.text;
        if (b && b.type === 'image') return '[image]';
        return '';
      })
      .join('');
  }
  return '';
}

/**
 * transcript JSONL を 1 行ずつ解析して、生エントリ配列を返す。
 * 未知 type や parse 失敗は skip（§0 ルール: 上位で扱う）。
 *
 * @param {string} transcriptPath
 * @returns {Array<object>}
 */
export function readRawEntries(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return [];
  const entries = [];
  forEachTranscriptEntry(transcriptPath, (entry) => {
    stripHeavyPayloads(entry);
    entries.push(entry);
  });
  return entries;
}

const bareImage = (block) => (block?.type === 'image' ? { type: 'image' } : block);

// Only entries with a uuid: without one, extractDetailBlocks derives source_id from the whole entry.
function stripHeavyPayloads(entry) {
  if (typeof entry?.uuid !== 'string' || !entry.uuid) return;
  const content = entry.message?.content;
  if (Array.isArray(content)) {
    entry.message.content = content.map((block) =>
      block?.type === 'tool_result' && Array.isArray(block.content)
        ? { ...block, content: block.content.map(bareImage) }
        : bareImage(block));
  }
  const taskId = entry.toolUseResult?.backgroundTaskId;
  if (typeof taskId === 'string') entry.toolUseResult = { backgroundTaskId: taskId };
  else delete entry.toolUseResult;
  delete entry.hostContent;
}

/**
 * 現在の「論理ターン」を構成するエントリ範囲を切り出す。
 * 定義: 最後の assistant text ブロック (= Stop 時点の Claude 最終応答) を含むターン
 *       = 1 つ前の user text エントリの次から、最後の assistant エントリまで。
 *
 * 論理ターンの構造:
 *   user(text)                 ← このターンの開始
 *   assistant(thinking + tool_use)
 *   user(tool_result)
 *   assistant(text)            ← このターンの終わり
 *
 * 間にある attachment / system エントリも同範囲に含める。
 *
 * @param {Array<object>} entries readRawEntries の結果
 * @returns {Array<object>} 論理ターンに属するエントリのスライス
 */
export function sliceCurrentTurnEntries(entries) {
  if (!entries.length) return [];

  // 最後の assistant text ブロックを含むエントリを探す
  let lastAssistantTextIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (entryKind(e) !== 'assistant') continue;
    const blocks = e.message?.content;
    if (!Array.isArray(blocks)) continue;
    if (blocks.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.length > 0)) {
      lastAssistantTextIdx = i;
      break;
    }
  }
  if (lastAssistantTextIdx < 0) return [];

  // そこから遡って、最後の user text ブロックを含むエントリを探す
  let userTextIdx = -1;
  for (let i = lastAssistantTextIdx - 1; i >= 0; i--) {
    const e = entries[i];
    if (entryKind(e) !== 'user') continue;
    // 圧縮の要約行と host が書いた meta の行は、ターンの始まりではない。その前の tool 入出力も同じターンに含める。
    if (isHostWrittenClaudeUserEntry(e)) continue;
    const blocks = e.message?.content;
    if (Array.isArray(blocks)) {
      if (blocks.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.length > 0)) {
        userTextIdx = i;
        break;
      }
    } else if (typeof blocks === 'string' && blocks.length > 0) {
      userTextIdx = i;
      break;
    }
  }
  if (userTextIdx < 0) return [];

  return entries.slice(userTextIdx, lastAssistantTextIdx + 1);
}

/**
 * 作業途中で止めたターンのエントリ範囲 (ADR 0033)。最後の user 本文の行から、transcript の末尾まで。
 *
 * sliceCurrentTurnEntries は最後の assistant 本文で切るので、その後に呼んだ道具が入らない。
 * hook で止めたターンは、止めた道具の呼び出しと結果が末尾に並ぶ。それも同じターンとして返す。
 *
 * @param {Array<object>} entries readRawEntries の結果
 * @returns {Array<object>}
 */
export function sliceInFlightTurnEntries(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (entryKind(e) !== 'user' || isHostWrittenClaudeUserEntry(e)) continue;
    const blocks = e.message?.content;
    const hasText = Array.isArray(blocks)
      ? blocks.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.length > 0)
      : typeof blocks === 'string' && blocks.length > 0;
    if (hasText) return entries.slice(i);
  }
  return [];
}

/**
 * 論理ターン内の全エントリから L3 (details) 用の生レコードを抽出する。
 *
 * 返す各レコード:
 *   {
 *     kind: 'tool_input' | 'tool_output' | 'system',
 *     tool_name: string,       // 表示用。system は 'SystemReminder' 等
 *     source_id: string,       // 冪等再処理キー (tool_use.id / tool_use_id / uuid)
 *     input_text: string | null,
 *     output_text: string | null,
 *   }
 *
 * 分類ルール:
 *   - assistant の tool_use ブロック → tool_input (name, input を JSON 化して input_text に)
 *   - user の tool_result ブロック → tool_output (content を output_text に、ANSI 剥離)
 *   - assistant の thinking ブロック → thinking (b.thinking を output_text に)
 *   - assistant/user の text ブロック → 扱わない（L2 bodies 側の責務）
 *   - attachment entry (hook_success) → system (hookName + content を出力に)
 *   - system entry (stop_hook_summary) → skip（hook タイミング情報で意味なし）
 *   - image ブロック → placeholder で kind='image'
 *
 * @param {Array<object>} turnEntries sliceCurrentTurnEntries の結果
 * @returns {Array<{kind: string, tool_name: string, source_id: string, input_text: string|null, output_text: string|null}>}
 */
export function extractDetailBlocks(turnEntries, { turnNumber = null } = {}) {
  const out = [];
  // 固有の id が無い記録の冪等キー。同じ行を読み直せば同じ値になる（turn の中の同一行は出現順で分ける）。
  const synthesized = new Map();
  const fallbackId = (entry, kind, index) => {
    const base = `tl:${turnNumber ?? '-'}:${kind}:${createHash('sha256').update(JSON.stringify(entry)).digest('hex').slice(0, 24)}:${index}`;
    const seen = synthesized.get(base) ?? 0;
    synthesized.set(base, seen + 1);
    return seen ? `${base}:${seen}` : base;
  };
  const push = (entry, index, record) => out.push({
    ...record, source_id: record.source_id ?? fallbackId(entry, record.kind, index),
  });
  const pushImage = (entry, index) => push(entry, index, {
    kind: DETAIL_KIND.IMAGE, tool_name: 'image',
    source_id: entry.uuid ? `${entry.uuid}:image:${index}` : null,
    input_text: null, output_text: '[image]',
  });
  // tool_use の name を後で tool_result にも添付するためのマップ
  const toolNameById = new Map();

  for (const e of turnEntries) {
    if (e?.isSidechain === true) continue;
    // Grok の chat_history は message 包みを持たず、道具の呼び出し・結果・思考が行の直下にある。
    if (e.type === 'reasoning') {
      const text = (Array.isArray(e.summary) ? e.summary : [])
        .map((part) => (typeof part?.text === 'string' ? part.text : '')).filter(Boolean).join('\n');
      if (text) push(e, 0, { kind: DETAIL_KIND.THINKING, tool_name: 'thinking',
        source_id: e.id ? `${e.id}:thinking` : null, input_text: null, output_text: text });
    } else if (e.type === 'tool_result' && e.message === undefined) {
      const callId = e.tool_call_id ?? null;
      push(e, 0, { kind: DETAIL_KIND.TOOL_OUTPUT, tool_name: toolNameById.get(callId) ?? 'unknown',
        source_id: callId ? `${callId}:result` : null, input_text: null,
        output_text: normalizeTerminalText(normalizeToolResultContent(e.content)) });
    } else if (entryKind(e) === 'assistant') {
      for (const [i, call] of (Array.isArray(e.tool_calls) ? e.tool_calls : []).entries()) {
        if (typeof call?.id === 'string') toolNameById.set(call.id, call.name ?? 'unknown');
        push(e, i, { kind: DETAIL_KIND.TOOL_INPUT, tool_name: call?.name ?? 'unknown', source_id: call?.id ?? null,
          input_text: typeof call?.arguments === 'string' ? call.arguments : JSON.stringify(call?.arguments ?? null),
          output_text: null });
      }
      const blocks = e.message?.content ?? e.content;
      if (!Array.isArray(blocks)) continue;
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        if (!b || !b.type) continue;
        if (b.type === 'tool_use') {
          // Cursor の tool_use は id を持たない。
          const id = typeof b.id === 'string' ? b.id : null;
          if (id) toolNameById.set(id, b.name ?? 'unknown');
          push(e, i, {
            kind: DETAIL_KIND.TOOL_INPUT,
            tool_name: b.name ?? 'unknown',
            source_id: id,
            input_text: JSON.stringify(b.input ?? null),
            output_text: null,
          });
        } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
          // 固有 id が無いため entry uuid + block index で冪等キーを合成
          const sourceId = e.uuid ? `${e.uuid}:thinking:${i}` : null;
          push(e, i, {
            kind: DETAIL_KIND.THINKING,
            tool_name: 'thinking',
            source_id: sourceId,
            input_text: null,
            output_text: b.thinking,
          });
        } else if (b.type === 'image') {
          pushImage(e, i);
        }
        // text は扱わない
      }
    } else if (entryKind(e) === 'user') {
      const blocks = e.message?.content ?? e.content;
      if (!Array.isArray(blocks)) continue;
      for (const [i, b] of blocks.entries()) {
        if (!b || !b.type) continue;
        if (b.type === 'tool_result') {
          const toolUseId = b.tool_use_id ?? null;
          const toolName = toolUseId && toolNameById.has(toolUseId)
            ? toolNameById.get(toolUseId)
            : 'unknown';
          const rawOutput = normalizeToolResultContent(b.content);
          push(e, i, {
            kind: DETAIL_KIND.TOOL_OUTPUT,
            tool_name: toolName,
            source_id: toolUseId ? `${toolUseId}:result` : null,
            input_text: null,
            output_text: normalizeTerminalText(rawOutput),
          });
        } else if (b.type === 'image') {
          pushImage(e, i);
        }
        // text は扱わない
      }
    } else if (e.type === 'attachment') {
      // attachment は Claude Code が会話に差し込むコンテキスト全般を表す汎用エンベロープ。
      // 既知の種別（実機観測）:
      //   hook_success, async_hook_response, hook_additional_context,
      //   deferred_tools_delta, mcp_instructions_delta, skill_listing,
      //   nested_memory, todo_reminder, command_permissions
      // すべて L3 kind=system として捕捉する。ペイロードのフィールド名は種別ごとに
      // 異なるため、共通のテキストフィールドを優先度順に試す。
      const a = e.attachment;
      if (!a || !a.type) continue;

      const output =
        (typeof a.content === 'string' && a.content) ||
        (Array.isArray(a.content) && a.content.join('\n')) ||
        (typeof a.stdout === 'string' && a.stdout) ||
        (Array.isArray(a.addedBlocks) && a.addedBlocks.join('\n')) ||
        (Array.isArray(a.addedLines) && a.addedLines.join('\n')) ||
        // 既知フィールドがすべて空ならメタ情報を JSON で残す（情報ロスを避ける §0）
        JSON.stringify(a);

      // 種別名 + hook イベント名で tool_name を一意化
      const toolName = a.hookEvent ? `${a.type}:${a.hookEvent}` : a.type;

      push(e, 0, {
        kind: DETAIL_KIND.SYSTEM,
        tool_name: toolName,
        source_id: e.uuid ?? null,
        input_text: a.command ?? a.path ?? null,
        output_text: normalizeTerminalText(String(output)),
      });
    }
    // type === 'system' (stop_hook_summary) や queue-operation / file-history-snapshot は skip
  }

  return out;
}

/**
 * 最後のターン（最後の user または assistant メッセージ）を返す。
 * @param {string} transcriptPath
 * @returns {{role: string, content: string, turn_number: number} | null}
 */
export function getLastTurn(transcriptPath) {
  const turns = readTranscript(transcriptPath);
  return turns.length > 0 ? turns[turns.length - 1] : null;
}

/**
 * 最後の assistant ターンだけを返す。
 * @param {string} transcriptPath
 * @returns {{role: string, content: string, turn_number: number} | null}
 */
export function getLastAssistantTurn(transcriptPath) {
  const turns = readTranscript(transcriptPath);
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === 'assistant') return turns[i];
  }
  return null;
}

/**
 * 最後の assistant ターンと、それに対応する直前の user ターンをペアで返す。
 * Stop フックで L2 (bodies) に 1 往復分を保存するために使う。
 *
 * user メッセージには tool_result のような合成メッセージも混じるが、
 * readTranscript() は text ブロックだけを抽出しているので、text が
 * 空の user メッセージは自動的に除外されている（= tool_result のみの行は弾かれる）。
 *
 * @param {string} transcriptPath
 * @returns {{
 *   user: {role: string, content: string, turn_number: number} | null,
 *   assistant: {role: string, content: string, turn_number: number} | null
 * }}
 */
export function getLastTurnPair(transcriptPath) {
  const turns = readTranscript(transcriptPath);
  let assistantIdx = -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === 'assistant') {
      assistantIdx = i;
      break;
    }
  }
  if (assistantIdx < 0) return { user: null, assistant: null };

  // assistant の直前の user ターンを探す
  let userTurn = null;
  for (let i = assistantIdx - 1; i >= 0; i--) {
    if (turns[i].role === 'user') {
      userTurn = turns[i];
      break;
    }
  }

  return { user: userTurn, assistant: turns[assistantIdx] };
}
