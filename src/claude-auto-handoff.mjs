/**
 * claude-auto-handoff.mjs — Claude Code の自動継続 (ADR 0033)
 *
 * 自動圧縮を置き換える。圧縮前に旧い道具を保留し、後継の受領を確認してから旧い応答を止める。起動失敗では旧い道具を通す。
 * Codex の自動継続 (codex-auto-handoff.mjs) と同じ並びで、Claude Code の入口に合わせている。
 *
 *   1. PreCompact (trigger=auto) : 圧縮を止め（exit code 2）、/tl と同じ印（baton）と引き継ぎの記録を残す。
 *   2. PreToolUse                : 次の道具を保留してworkerの結果を待つ。受領後はdeny、確定した起動失敗はcontinue:true。
 *                                  止めた時点の依頼・設定を記録へ写し、後継を立てる worker を起動する。
 *   3. worker                    : 進行中のターンのsnapshotと、ここまでにしたことを
 *                                  記録へ写す。継続の指示を最初の指示として付け、同じ project に立てる。Windowsは専用端末、Unixは`claude --bg`。
 *   4. 後継の UserPromptSubmit   : handoff IDで前任を決め、DB捕捉・合流・記憶注入を行って受領を残す。worker は受領を待つ。
 *                                  外から後継へ文を送らない。権限のバイパス中の会話は、外から届いた文を
 *                                  利用者の承認まで止めるため（0.15.3）。
 *   5. 後継の Stop               : Claude Desktop から始まった会話の後継は、そのターンの作業を終えた時に
 *                                  Desktop へ移して開く（`claude stop` → `claude --desktop --resume`。macOS と Windows）。
 *                                  Claude Code は、裏で動いている会話を Desktop へ移さない。ほかの会話から届いた文を
 *                                  保留している後継も、ターンが終わっていれば移す（ADR 0050）。
 *
 * 旧い会話は止めるだけで、空にしない。手動の /compact と subagent の中の圧縮は対象にしない。
 * 状態は ~/.throughline/claude-auto-handoff/ のファイルに持つ（schema は変えない）。
 */

import { appendBoundedLog } from './bounded-log.mjs';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, posix, resolve, win32 } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { readClaudeAutoHandoffConfig, claudeAutoHandoffEnabledFor } from './claude-auto-handoff-config.mjs';
import { CLAUDE_HOST, hostOfSessionId } from './hosts/identity.mjs';
import { claudeHostAdapter, readClaudeRelocatedCwd } from './hosts/claude.mjs';
import {
  isJunkAssistantText,
  normalizeTerminalText,
  readLatestUserGroup,
  readRawEntries,
  sliceInFlightTurnEntries,
} from './transcript-reader.mjs';
import { captureInFlightTurn } from './turn-backfill.mjs';
import { resolveMergeTarget } from './session-merger.mjs';
import { sameProjectPath } from './project-path.mjs';
import { runWithPty } from './os/pty-run.mjs';
import { spawnPortable, spawnPortableSync } from './os/portable-spawn-sync.mjs';
import { readClaudeTerminalRemoteControl, startClaudeTerminal, startWindowsClaudeWorker } from './os/claude-terminal.mjs';
import { composeAutoHandoffTitle } from './auto-handoff-title.mjs';
import { forkIdentityFromEnv, readSessionKind } from './session-kind.mjs';
import { acquireClaudeWakeClaim, claudeForwardKind, claudeForwardWaiterAlive, enqueueClaudeForward, ensureClaudeForwardInbox, holdClaudeForward, logClaudeForward, readClaudeForwardStatus, removeStaleClaudeForwards } from './claude-forward.mjs';
import { loadFlatMachine, nextState } from './flat-machine.mjs';
import { dataRoot } from './storage-roots.mjs';
import { readEnvSwitch } from './env-switch.mjs';

const MACHINE = loadFlatMachine(new URL('./claude-auto-handoff.machine.json', import.meta.url));

export const CLAUDE_AUTO_HANDOFF_SCHEMA = 'throughline.claude-auto-handoff.v2';
const CLI_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../bin/throughline.mjs');
// 終わった引き継ぎの記録と、取り残された受け口の控えを掃除する期限。
const STALE_RECORD_MS = 24 * 60 * 60 * 1000;
// session id を記録のファイル名に使う。Claude の id は UUID で、path の区切りを含む値は受け付けない。
const CLAUDE_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
// `claude --bg` の出力（例: "backgrounded · a41a97ae · name"。指示なしで立てた時は "(idle — send a prompt to start)" が続く）。
// 後継の中から起動した時は ID に色の制御文字が付くので、外してから読む。
const BACKGROUNDED_PATTERN = /backgrounded\s+\S+\s+([0-9a-f]{8})\b/;
// 後継へ渡さない、会話ごとの環境変数。後継は自分の値を持つ。
const PER_SESSION_ENV = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_PROJECT_DIR', 'CLAUDE_ENV_FILE',
  'CLAUDE_CODE_SESSION_ID', 'CLAUDE_PID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_EFFORT', 'CLAUDE_CODE_EXECPATH'];

// Claude Desktop の画面から始まった会話が transcript に持つ印。
const DESKTOP_ENTRYPOINT = 'claude-desktop';
// 後継を Desktop へ移すか。既定は移さない（ADR 0051）。`origin` は Desktop から始まった会話の後継だけ、`desktop` は出どころに関係なく移す。
const OPEN_OVERRIDE_ENV = 'THROUGHLINE_AUTO_HANDOFF_OPEN';
// 後継をリモートコントロール付きで立てるかの上書き。`on` は出どころに関係なく付け、`off` は付けない。
const REMOTE_CONTROL_OVERRIDE_ENV = 'THROUGHLINE_AUTO_HANDOFF_REMOTE_CONTROL';

// 席に残った requested / failed は取り下げる。一般の会話の failed は再停止しない。
const RETRYABLE_STATES = new Set(['requested', 'failed']);
// 後継を立てる前の確認で決まる失敗。利用者がサインインすれば直る。
const SIGN_IN_ERRORS = new Set(['handoff_authentication_required', 'handoff_authentication_check_failed']);
// 後継の最初の指示は、worker が後継の ID を記録へ写す前に届くことがある（launching）。
const ACCEPTABLE_STATES = new Set(['launching', 'launched', 'sent', 'unknown']);
/** 後継が立っている状態。 */
const SUCCESSOR_STATES = new Set(['launched', 'sent', 'unknown']);

export const claudeAutoHandoffDir = () => join(dataRoot(), 'claude-auto-handoff');
// 0.15.2 までが受け口の控えを置いた場所。期限の掃除だけを続ける。
const targetsDir = (dir) => join(dir, 'targets');
// 後継の最初の指示が残す受領。記録（worker が書き換える）とは別のファイルにして、書き込みが重ならないようにする。
const acceptancePath = (sessionId, dir) => join(dir, `${sessionId}.accepted`);

class ClaudeHandoffError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function validSessionId(sessionId) {
  return typeof sessionId === 'string' && hostOfSessionId(sessionId) === CLAUDE_HOST &&
    CLAUDE_SESSION_ID_PATTERN.test(sessionId);
}

function recordPath(sessionId, dir) {
  if (!validSessionId(sessionId)) throw new ClaudeHandoffError('auto_handoff_session_id_invalid');
  return join(dir, `${sessionId}.json`);
}

function writeJsonPrivate(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

function readJson(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  return JSON.parse(text);
}

/** 旧い会話の session id から、引き継ぎの記録を読む。無ければ null。 */
export function readClaudeAutoHandoff(sessionId, dir = claudeAutoHandoffDir()) {
  const record = readJson(recordPath(sessionId, dir));
  if (record === null) return null;
  if (record.schema !== CLAUDE_AUTO_HANDOFF_SCHEMA || record.source_session_id !== sessionId) {
    throw new ClaudeHandoffError('auto_handoff_record_invalid');
  }
  return record;
}

function updateRecord(sessionId, fields, { dir, now = Date.now() }) {
  const record = readClaudeAutoHandoff(sessionId, dir);
  if (!record) throw new ClaudeHandoffError('handoff_not_found');
  const next = { ...record, ...fields, updated_at: now };
  writeJsonPrivate(recordPath(sessionId, dir), next);
  return next;
}

export function listClaudeAutoHandoffs({ dir = claudeAutoHandoffDir() } = {}) {
  let names;
  try { names = readdirSync(dir); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return names.filter(name => name.endsWith('.json'))
    .map(name => readJson(join(dir, name)))
    .filter(record => record?.schema === CLAUDE_AUTO_HANDOFF_SCHEMA)
    .sort((a, b) => a.requested_at - b.requested_at);
}

/** 外へ見せる項目だけ。依頼の本文・発言・道具の対象と、受け口は含めない。 */
export function publicClaudeAutoHandoff(record, { dir = claudeAutoHandoffDir() } = {}) {
  const { handoff_id, source_session_id, project_path, state, error_code, requested_at, updated_at, successor } = record;
  // 後継の置き場の数（ADR 0063）。pending は届けるのを待つ入力、unknown は届いたか分からなくなった入力。
  const forward = validSessionId(successor?.session_id) ? readClaudeForwardStatus(successor.session_id, { dir }) : null;
  return { handoff_id, source_session_id, project_path, state, error_code: error_code ?? null,
    successor_session_id: successor?.session_id ?? null, successor_short_id: successor?.short_id ?? null,
    forward_pending: forward ? forward.pending : null, forward_unknown: forward ? forward.unknown : null,
    // 止めたターンを DB へ取り込めたか。false の時、後継は `throughline detail` でそのターンの入出力を取れない。
    in_flight_captured: Boolean(record.in_flight?.turn),
    // 後継を Claude Desktop で開く引き継ぎか、開けたか（null は対象外）。
    desktop_state: record.desktop?.wanted ? (record.desktop.state ?? 'waiting') : null,
    desktop_error_code: record.desktop?.error_code ?? null,
    // 後継をリモートコントロール付きで立てる引き継ぎか（null は対象外）。requested は指定を付けて立てた、unavailable は付けずに立て直した。
    // Linuxのremote必須経路と専用端末ではregisteredを接続登録の確認に使う。
    remote_control_state: record.remote_control?.wanted ? (record.remote_control.state ?? 'waiting') : null,
    ...(record.terminal ? { terminal_state: record.terminal.state } : {}),
    ...(record.terminal || record.remote_control?.state === 'registered'
      ? { remote_control_url: record.remote_control?.url ?? null } : {}),
    requested_at, updated_at };
}

/**
 * 後継の会話が残っているか。受領が残った引き継ぎ（後継の session id が分かっている物）だけを見る。
 * 後継の transcript は、Claude の projects の下の、後継を起動した project のフォルダに出来る。フォルダ名の付け方は
 * OS で違うので、旧い会話の transcript の場所から projects をたどり、その下のフォルダを順に見る。
 */
/** Claude の projects の下から、後継の transcript を探して session id を返す。渡すのは session id か、その頭8字。 */
function findSuccessorTranscriptPath(record) {
  const known = record?.successor?.session_id;
  const prefix = validSessionId(known) ? known : record?.successor?.short_id;
  if (typeof prefix !== 'string' || !/^[0-9a-f-]{8,}$/.test(prefix) || typeof record.transcript_path !== 'string') return null;
  const own = dirname(record.transcript_path);
  const inFolder = folder => {
    if (validSessionId(known)) return existsSync(join(folder, `${known}.jsonl`)) ? join(folder, `${known}.jsonl`) : null;
    let names;
    try { names = readdirSync(folder); }
    catch { return null; }
    const file = names.find(name => name.startsWith(prefix) && name.endsWith('.jsonl'));
    return file ? join(folder, file) : null;
  };
  const found = inFolder(own);
  if (found) return found;
  let folders;
  try { folders = readdirSync(dirname(own), { withFileTypes: true }); }
  catch { return null; }
  for (const entry of folders) {
    const id = entry.isDirectory() ? inFolder(join(dirname(own), entry.name)) : null;
    if (id) return id;
  }
  return null;
}

function findSuccessorSessionId(record) {
  const path = findSuccessorTranscriptPath(record);
  return path ? basename(path, '.jsonl') : null;
}

function successorRemains(record) {
  // 受領を確かめられなかった引き継ぎ（unknown）も、後継は立っている。記録を消すと、旧い会話からもう1つ後継が立つ。
  if (!SUCCESSOR_STATES.has(record?.state)) return false;
  return findSuccessorSessionId(record) !== null;
}

function removeStale(dir, now) {
  for (const folder of [dir, targetsDir(dir)]) {
    let names;
    try { names = readdirSync(folder); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    for (const name of names) {
      if (!/\.(json|claim|log|accepted)$/.test(name)) continue;
      const path = join(folder, name);
      let modifiedAt;
      try { modifiedAt = statSync(path).mtimeMs; }
      catch (error) {
        if (error.code === 'ENOENT') continue; // 別の hook が同時に消した
        throw error;
      }
      if (now - modifiedAt <= STALE_RECORD_MS) continue;
      // 後継が残っている会話の記録は消さない。消すと、旧い会話からもう1つ後継が立つ。
      if (folder === dir && name.endsWith('.json')) {
        let record = null;
        try { record = readJson(path); } catch { /* 読めない記録は、期限どおり消す */ }
        if (successorRemains(record)) continue;
      }
      rmSync(path, { force: true });
    }
  }
  // 後継の置き場（ADR 0063）。後継として指されている会話の置き場は、空でも残す（待つ hook が、フォルダの有無で待つかを決める）。
  try {
    const keepSessionIds = new Set(listClaudeAutoHandoffs({ dir })
      .map(record => record.successor?.session_id).filter(validSessionId));
    removeStaleClaudeForwards({ dir, now, keepSessionIds });
  } catch { /* 置き場の片付けの失敗で、引き継ぎを止めない */ }
}

/**
 * ある会話の「今の続き」を引く（ほかの製品が、旧い会話あての連絡を今の続きへ渡すための入口）。読むだけ。
 * 引き継ぎの記録を先までたどり、後継が立っている一番先の会話を返す。後継の session id が記録に無い時
 * （受領を確かめられなかった引き継ぎ）は、transcript の名前から引く。引けなければ、そこで止まる。
 * @returns {{
 *   session_id: string, handed_off: boolean, current_session_id: string,
 *   chain: Array<{handoff_id: string, source_session_id: string, successor_session_id: string|null, successor_short_id: string|null,
 *     state: string, requested_at: number, updated_at: number}>,
 *   pending: null | {handoff_id: string, source_session_id: string, state: string, error_code: string|null, requested_at: number, updated_at: number}
 * }} current_session_id は、後継が無ければ session_id 自身。pending は、今の続きの会話にある、後継がまだ立っていない引き継ぎ
 *   （requested: 予約だけで会話は止まっていない、launching: 後継を立てている所、failed: 後継は立たなかった）。
 */
export function resolveClaudeAutoHandoffSuccessor(sessionId, { dir = claudeAutoHandoffDir() } = {}) {
  if (!validSessionId(sessionId)) throw new ClaudeHandoffError('auto_handoff_session_id_invalid');
  const chain = [];
  let current = sessionId;
  let pending = null;
  for (let depth = 0; depth < 200; depth++) {
    const record = readClaudeAutoHandoff(current, dir);
    if (!record) break;
    if (!SUCCESSOR_STATES.has(record.state)) {
      pending = { handoff_id: record.handoff_id, source_session_id: record.source_session_id, state: record.state,
        error_code: record.error_code ?? null, requested_at: record.requested_at, updated_at: record.updated_at };
      break;
    }
    const successorId = findSuccessorSessionId(record) ?? (validSessionId(record.successor?.session_id) ? record.successor.session_id : null);
    chain.push({ handoff_id: record.handoff_id, source_session_id: record.source_session_id, successor_session_id: successorId,
      successor_short_id: record.successor?.short_id ?? null, state: record.state, requested_at: record.requested_at, updated_at: record.updated_at });
    if (!successorId || chain.some(step => step.source_session_id === successorId)) break;
    current = successorId;
  }
  return { session_id: sessionId, handed_off: chain.length > 0, current_session_id: current, chain, pending };
}

/** script から起動した Claude（`claude -p`、Agent SDK）は、呼び出し元がその process の結果を待っている。止めない。 */
function unsupportedEntrypoint(env) {
  return typeof env.CLAUDE_CODE_ENTRYPOINT === 'string' && env.CLAUDE_CODE_ENTRYPOINT.startsWith('sdk-');
}

// Aiterm が席の Claude に付ける印（ADR 0057）。名前と意味は Aiterm の担当と合わせてある。変える時は先に知らせ合う。
// 起動の印と、席の Claude を起こした時の会話 ID（`--session-id` の値。席の途中で変わらない）。
const AITERM_LAUNCH_ENV = 'AITERM_AGENT_LAUNCH_ID';
const AITERM_SEAT_SESSION_ENV = 'AITERM_AGENT_VENDOR_SESSION_ID';

/**
 * Aiterm が起こした席の会話か（ADR 0057）。席は起こした時の会話に結び付いていて、呼び手はその会話の番の終わりを待っている。
 * 裏の後継へ引き継ぐと、呼び手の文は後継へ届かず、後継の答えも呼び手へ戻らない。席の会話は引き継がない。
 *
 * 席と数えるのは、環境の会話 ID がこの会話の ID と同じ時だけ。起動の印だけでは決めない。印は席の Claude が起こした子へ
 * 継がれ、裏の会話（`claude --bg`）は常駐の process の環境を継ぐ。席の中から常駐が起きると、その後に立つ裏の会話は、
 * 席と関係が無くても席の印を持つ（Linux、Claude Code 2.1.296 で実測）。印だけで外すと、利用者の会話の後継まで外れる。
 * 会話 ID を出さない版の Aiterm が起こした席は、見分けられないので、今までどおり引き継ぐ。
 */
export function isAitermSeatConversation(env, sessionId) {
  return Boolean(env?.[AITERM_LAUNCH_ENV]) && typeof sessionId === 'string' && env[AITERM_SEAT_SESSION_ENV] === sessionId;
}

/** transcript の最後の行が持つ出どころ（`cli`、`claude-desktop` など）。読めなければ null。 */
function readLatestEntrypoint(transcriptPath) {
  if (typeof transcriptPath !== 'string') return null;
  let entries;
  try { entries = readRawEntries(transcriptPath); } catch { return null; }
  return entries.findLast(entry => typeof entry?.entrypoint === 'string')?.entrypoint ?? null;
}

/**
 * 後継を Claude Desktop へ移す処理を、利用者が有効にしているか（ADR 0051）。既定は無効。
 * 移す時は、裏の会話を `claude stop` で止めて Desktop で開き直す。止めると、その会話のリモートコントロールの接続が切れ
 * （スマホと claude.ai/code から会話が消える）、裏で走らせていた命令も止まる。利用者が話している最中の会話でも起きる。
 * `THROUGHLINE_AUTO_HANDOFF_OPEN` が `origin`（Desktop から始まった会話の後継だけ）か `desktop`（出どころに関係なく）の時だけ移す。
 */
function desktopOpenMode(env) {
  return readEnvSwitch(env, OPEN_OVERRIDE_ENV, ['origin', 'desktop', 'off']) ?? 'off';
}

/**
 * この会話の後継を、Claude Desktop で開くか。既定では開かない（ADR 0051）。
 * `origin` の時は、Desktop の画面から始まった会話と、その後継がさらに引き継ぐ時だけ開く。端末から始めた会話の後継は
 * `claude agents` の一覧に出るので、Desktop へは移さない。Claude Code の `--desktop` があるのは macOS と Windows だけ
 * （Linux は `--desktop isn't available on this platform` で断る）。
 */
function openInDesktopWanted({ sessionId, transcriptPath, env, dir, platform }) {
  const mode = desktopOpenMode(env);
  if (!['darwin', 'win32'].includes(platform) || mode === 'off') return false;
  if (mode === 'desktop') return true;
  if (env.CLAUDE_CODE_ENTRYPOINT === DESKTOP_ENTRYPOINT || readLatestEntrypoint(transcriptPath) === DESKTOP_ENTRYPOINT) return true;
  return listClaudeAutoHandoffs({ dir }).some(record => record.successor?.session_id === sessionId && record.desktop?.wanted);
}

/**
 * この会話の後継を、リモートコントロール付きで立てるか（ADR 0048）。
 * Claude Desktop の画面から始まった会話と、その後継がさらに引き継ぐ時だけ付ける。後継は裏の会話で、ターンを終えるまで
 * Desktop の一覧に出ない。リモートコントロールがあれば、作業の最中も claude.ai/code と Claude のアプリから見られる。
 * CLI起点でも、元の会話が既にRemote Controlへ登録されていれば表示接続を引き継ぐ。
 */
function remoteControlWanted({ sessionId, transcriptPath, env, dir }) {
  const override = readEnvSwitch(env, REMOTE_CONTROL_OVERRIDE_ENV, ['on', 'off']);
  if (override === 'off') return false;
  if (override === 'on') return true;
  if (readClaudeTerminalRemoteControl(sessionId, { env })) return true;
  if (env.CLAUDE_CODE_ENTRYPOINT === DESKTOP_ENTRYPOINT || readLatestEntrypoint(transcriptPath) === DESKTOP_ENTRYPOINT) return true;
  return listClaudeAutoHandoffs({ dir }).some(record => record.successor?.session_id === sessionId && record.remote_control?.wanted);
}

/**
 * 会話を起動した project の場所を、その OS の書き方にそろえる。
 *
 * Windows の Claude Code は hook を Git Bash で走らせ、CLAUDE_PROJECT_DIR を `C:/Users/…` の形で渡す。
 * hook の payload の cwd は `C:\Users\…` で、後継の最初の指示はこちらで印（baton）を探す。
 * 書き方が違うと、後継が印を見つけられず、記憶が入らない。
 */
function nativeProjectPath(projectPath, platform) {
  return (platform === 'win32' ? win32 : posix).resolve(projectPath);
}

/**
 * その会話を sessions へ登録した project（SessionStart の cwd）。行が無い時、その場所がもう無い時は null。
 *
 * 作業ツリーで動く後継を Claude Desktop が取り込むと、hook の CLAUDE_PROJECT_DIR は元の repository を指す
 * （Windows、Claude Code 2.1.296 で実測）。そこで後継を立てると、後継は別の作業ツリーで始まり、前任と project が
 * 違うので記憶も合流しない（ADR 0049）。登録した project で立てれば、前任と後継の project がそろう。
 */
function registeredProjectPath(db, sessionId, platform) {
  let registered;
  // sessions を読めない時は、hook の環境から読んだ project で進める（今までと同じ動き）。
  try { registered = db.prepare('SELECT project_path FROM sessions WHERE session_id = ?').get(sessionId)?.project_path; }
  catch { return null; }
  if (typeof registered !== 'string' || !(posix.isAbsolute(registered) || win32.isAbsolute(registered))) return null;
  const native = nativeProjectPath(registered, platform);
  return existsSync(native) ? native : null;
}

/**
 * PreCompact hook の本体。自動圧縮で、その project が有効な時だけ、印と記録を残して圧縮を止める。
 *
 * @param {{
 *   payload: {session_id?: string, trigger?: string, cwd?: string, transcript_path?: string, agent_id?: string},
 *   openDb: () => import('node:sqlite').DatabaseSync,  印を書く時だけ開く
 *   env?: NodeJS.ProcessEnv, config?: {enabled: boolean, projects: string[]}, now?: number, dir?: string,
 * }} params
 * @returns {{status: 'requested'|'already_requested'|'skipped', block: boolean, reason?: string,
 *   sessionId: string, projectPath?: string, handoffId?: string}}
 */
export function requestClaudeAutoHandoff({
  payload,
  openDb,
  env = process.env,
  config = readClaudeAutoHandoffConfig(),
  now = Date.now(),
  dir = claudeAutoHandoffDir(),
  platform = process.platform,
  spawn = spawnPortableSync,
}) {
  const sessionId = payload?.session_id;
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('Missing session_id in PreCompact payload');
  // subagent の中の圧縮。payload の session_id は親の会話を指すので、親の記録には触らない。
  if (payload.agent_id) return { status: 'skipped', block: false, reason: 'subagent_compact', sessionId };
  const path = recordPath(sessionId, dir);
  let existing = readClaudeAutoHandoff(sessionId, dir);
  const seat = isAitermSeatConversation(env, sessionId);
  // サインインの失敗は利用者が直せる。自動圧縮のたびに1回だけ確かめ、直っていれば記録の無い会話として引き継ぐ（ADR 0067）。
  // 圧縮を止める前に確かめる。直っていなければ記録を保ち、今までどおり圧縮を通す。
  if (payload.trigger === 'auto' && !seat && existing && SIGN_IN_ERRORS.has(existing.error_code)
    && failedWithoutSuccessor(existing, dir) && !claudeSignInError({ cwd: existing.project_path, env, spawn })) {
    withdrawRecord(sessionId, dir);
    existing = null;
  }
  // 有効判定は会話を起動した project で行う。hook の cwd は Bash の cd に追従する。
  // 会話が別の project へ移っている時（Claude Desktop）は、移った先で行う。
  const relocated = readClaudeRelocatedCwd(payload.transcript_path);
  const hookProjectPath = nativeProjectPath(
    relocated ?? claudeHostAdapter.completionProjectPath({ cwd: payload.cwd ?? process.cwd(), env }), platform);
  let db = null;
  const open = () => (db ??= openDb());
  // 自動圧縮で、機能が有効な時だけ、会話を登録した project を読む（ADR 0049）。
  const projectPath = payload.trigger === 'auto' && !existing && config.enabled && !relocated
    ? registeredProjectPath(open(), sessionId, platform) ?? hookProjectPath
    : hookProjectPath;

  if (payload.trigger !== 'auto') {
    // 人が /compact を選んだ。まだ止めていない記録は取り下げる。
    if (existing?.state === 'requested') rmSync(path, { force: true });
    return { status: 'skipped', block: false, reason: 'manual_compact', sessionId, projectPath };
  }
  // 席の会話に、後継を立てる前の記録が残っている（席を外す前の版が予約した）。取り下げて、圧縮を通す。
  const withdrawn = seat && existing && RETRYABLE_STATES.has(existing.state);
  if (withdrawn) withdrawRecord(sessionId, dir);
  // 後継も受領も無い失敗は原本を保持し、旧い会話の作業と圧縮を通す。
  if (existing && !withdrawn && failedWithoutSuccessor(existing, dir)) {
    return { status: 'failed', block: false, reason: existing.error_code ?? 'handoff_failed',
      sessionId, projectPath, handoffId: existing.handoff_id };
  }
  // 引き継ぎが進んでいる会話は、設定が後から変わっても圧縮させない。
  if (existing && !withdrawn) {
    return { status: 'already_requested', block: true, sessionId, projectPath, handoffId: existing.handoff_id };
  }
  if (!claudeAutoHandoffEnabledFor(config, projectPath)) {
    return { status: 'skipped', block: false, reason: 'auto_handoff_disabled', sessionId, projectPath };
  }
  if (unsupportedEntrypoint(env)) {
    return { status: 'skipped', block: false, reason: 'handoff_host_unsupported', sessionId, projectPath };
  }
  if (seat) {
    return { status: 'skipped', block: false, reason: 'aiterm_seat', sessionId, projectPath };
  }
  // read-only fork は後継を立てない。圧縮を通し、main の引き継ぎに触らない。
  if (forkIdentityFromEnv(env)) {
    return { status: 'skipped', block: false, reason: 'fork_session', sessionId, projectPath };
  }
  // 分身席も同じ。env 無しの resume は保存済みの行で判定する。
  if (env.THROUGHLINE_SESSION_KIND === 'clone' || readSessionKind(open(), sessionId)?.kind === 'clone') {
    return { status: 'skipped', block: false, reason: 'clone_session', sessionId, projectPath };
  }

  // 後継は、最初の指示が運ぶ引き継ぎ ID からこの記録を引いて、この会話を前任として合流させる（ADR 0053）。
  // project ごとに1つしか無い `/tl` の印は書かない。印を書いてから後継が立つまでの間に、同じ project の別の会話が
  // 印を消す・上書きする・取ることがあり、後継へ記憶が入らなかった（0.16.23、Windows で実測）。
  // 会話が別の project へ移っている時（Claude Desktop）は、sessions の project も移った先にそろえる。
  // 合流は前任と後継の project が同じ時だけ行う。付け替えは Stop でも行うが、移った後に1回も Stop を
  // 通らないまま引き継ぐ会話があり、その時は後継へ記憶が入らなかった（0.15.2・0.15.3、macOS で実測）。
  if (relocated) {
    open().prepare('UPDATE sessions SET project_path = ? WHERE session_id = ? AND project_path <> ?')
      .run(projectPath, sessionId, projectPath);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  removeStale(dir, now);
  const handoffId = randomUUID();
  writeJsonPrivate(path, {
    schema: CLAUDE_AUTO_HANDOFF_SCHEMA,
    handoff_id: handoffId,
    source_session_id: sessionId,
    project_path: projectPath,
    transcript_path: payload.transcript_path ?? null,
    state: MACHINE.initial,
    requested_at: now,
    updated_at: now,
    settings: null,
    in_flight: null,
    successor: null,
    error_code: null,
    accepted_at: null,
    desktop: { wanted: openInDesktopWanted({ sessionId, transcriptPath: payload.transcript_path, env, dir, platform }),
      state: null, error_code: null, opened_at: null },
    remote_control: { wanted: remoteControlWanted({ sessionId, transcriptPath: payload.transcript_path, env, dir }), state: null },
  });
  return { status: 'requested', block: true, sessionId, projectPath, handoffId };
}

/** 止める時点で動いていたモデル。transcript の最後の assistant 行から読む（API error の合成行は除く）。 */
function readLatestModel(transcriptPath) {
  const entries = readRawEntries(transcriptPath);
  for (let index = entries.length - 1; index >= 0; index--) {
    const model = entries[index]?.type === 'assistant' ? entries[index].message?.model : null;
    if (typeof model === 'string' && model.startsWith('claude-')) return model;
  }
  return null;
}

/** Claude Code の effort の値。 */
const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * 止める時点の effort。transcript の最後の assistant 行（subagent の中の行は除く）から読む。
 * hook の payload に effort が無い時の控え。読めなければ null（後継は、その端末の既定の effort で立つ）。
 */
function readLatestEffort(transcriptPath) {
  const entries = readRawEntries(transcriptPath);
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.type !== 'assistant' || entry.isSidechain) continue;
    if (EFFORT_LEVELS.has(entry.effort)) return entry.effort;
  }
  return null;
}

/**
 * 止める会話の題。人が付けた題を先に読む（Claude Desktop の題と、`--name` で付いた後継の名前もこの行に入る）。
 * 無ければ Claude Code が付けた題を読む。
 */
function readSessionTitle(transcriptPath) {
  const entries = readRawEntries(transcriptPath);
  const latest = (type, key) => entries.findLast(entry => entry?.type === type &&
    typeof entry[key] === 'string' && entry[key].trim())?.[key] ?? null;
  return latest('custom-title', 'customTitle') ?? latest('ai-title', 'aiTitle');
}

const CONTINUATION_MARKER = /Throughline自動継続 ([0-9a-f-]{36})/;
/** 後継の最初の指示そのもの（文の頭にある時だけ）。会話の途中で引用された文は、配送として扱わない。 */
const CONTINUATION_PREFIX = /^\s*Throughline自動継続 ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![0-9a-f-])/;

// 後継へ渡す「このターンでここまでにしたこと」。1件の長さと件数を抑える。全文は取り込んだ details にある。
const STEP_TEXT_MAX_CHARS = 300;
const STEP_TARGET_MAX_CHARS = 160;
const STEPS_KEPT = 80;
const STOPPED_TOOLS_KEPT = 10;
// 道具の呼び出しを1行にする時に見せる入力。知らない道具は名前だけにする。
const TOOL_TARGET_KEYS = ['file_path', 'notebook_path', 'path', 'command', 'pattern', 'url', 'description', 'query', 'prompt', 'skill'];

function clipLine(text, maxChars) {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return line.length <= maxChars ? line : `${line.slice(0, maxChars - 1)}…`;
}

const TOOL_PATH_KEYS = new Set(['file_path', 'notebook_path', 'path']);

/** 作業ディレクトリの中の場所は相対で書く（後継の記憶のヘッダに作業ディレクトリがある）。長い場所は末尾を残す。 */
function clipPath(value, projectPath) {
  let line = value.trim();
  if (projectPath && line.startsWith(projectPath) && /^[\\/]/.test(line.slice(projectPath.length))) {
    line = line.slice(projectPath.length + 1);
  }
  return line.length <= STEP_TARGET_MAX_CHARS ? line : `…${line.slice(-(STEP_TARGET_MAX_CHARS - 1))}`;
}

function toolTarget(input, projectPath) {
  if (!input || typeof input !== 'object') return '';
  for (const key of TOOL_TARGET_KEYS) {
    if (typeof input[key] !== 'string' || !input[key].trim()) continue;
    return TOOL_PATH_KEYS.has(key) ? clipPath(input[key], projectPath) : clipLine(input[key], STEP_TARGET_MAX_CHARS);
  }
  return '';
}

/**
 * 止めたターンで、止めるまでにした発言と道具の呼び出し（古い順）と、止めた道具。
 *
 * 圧縮を止めた後の応答が呼んだ道具は、どれも実行されていない（同じ応答に並んだ道具は全部止める）。
 * hook が並んで走るので、記録に残る止めた道具の id は、応答の中の最初の道具とは限らない。
 * 同じ応答（message.id）の道具を、まとめて「止めた道具」にする。
 */
function readInFlightSteps(transcriptPath, stoppedToolUseId, projectPath) {
  const steps = [];
  const toolById = new Map();
  for (const entry of sliceInFlightTurnEntries(readRawEntries(transcriptPath)).slice(1)) {
    const blocks = entry?.message?.content;
    if (!Array.isArray(blocks)) continue;
    if (entry.type === 'assistant') {
      const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
      for (const block of blocks) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() && !isJunkAssistantText(block.text)) {
          steps.push({ kind: 'text', content: clipLine(block.text, STEP_TEXT_MAX_CHARS), timestamp: Number.isNaN(at) ? null : at });
        } else if (block?.type === 'tool_use' && typeof block.id === 'string') {
          const step = { kind: 'tool', id: block.id, response: entry.message.id ?? null, name: block.name ?? 'unknown',
            target: toolTarget(block.input, projectPath), failed: false };
          steps.push(step);
          toolById.set(block.id, step);
        }
      }
    } else if (entry.type === 'user') {
      for (const block of blocks) {
        if (block?.type === 'tool_result' && block.is_error === true && toolById.has(block.tool_use_id)) {
          toolById.get(block.tool_use_id).failed = true;
        }
      }
    }
  }
  const stopped = toolById.get(stoppedToolUseId);
  const firstStopped = stopped
    ? steps.findIndex(step => step.kind === 'tool' &&
        (step.id === stopped.id || (stopped.response !== null && step.response === stopped.response)))
    : -1;
  const done = firstStopped < 0 ? steps : steps.slice(0, firstStopped);
  const stoppedTools = firstStopped < 0 ? [] : steps.slice(firstStopped).filter(step => step.kind === 'tool');
  const earlier = done.slice(0, Math.max(0, done.length - STEPS_KEPT));
  const tools = {};
  for (const step of earlier) if (step.kind === 'tool') tools[step.name] = (tools[step.name] ?? 0) + 1;
  return {
    steps: done.slice(earlier.length).map(step => step.kind === 'text'
      ? { kind: 'text', content: step.content, timestamp: step.timestamp }
      : { kind: 'tool', name: step.name, target: step.target, failed: step.failed }),
    earlier_steps: earlier.length > 0 ? { texts: earlier.filter(step => step.kind === 'text').length, tools } : null,
    stopped_tools: stoppedTools.slice(0, STOPPED_TOOLS_KEPT).map(step => ({ name: step.name, target: step.target })),
    stopped_tools_total: stoppedTools.length,
  };
}

const BACKGROUND_TASKS_KEPT = 10;
const TASK_NOTIFICATION_HEAD = /^\s*<task-notification>/;
const BACKGROUND_OUTPUT_FILE = /Output is being written to: (.+?)(?:\. |\.$|$)/m;

/**
 * 会話が裏で起こして、終わった通知がまだ来ていない作業（新しい順）(ADR 0062)。
 *
 * 裏で起こした道具は、結果の行に host が `toolUseResult.backgroundTaskId` を書く。終わると、完了通知
 * （`<task-notification>` に `<task-id>` と `<status>`）が、user 行か、ターンの途中なら `queued_command` で届く。
 * 引き継いだ後は、その通知が旧い会話へ届く。後継は、出力のファイルを読めば結果を確かめられる。
 *
 * @returns {{tasks: Array<{task_id: string, name: string, target: string, output_file: string|null}>, total: number}}
 */
export function readRunningBackgroundTasks(transcriptPath, projectPath = null) {
  const toolById = new Map();
  const started = new Map();
  const finished = new Set();
  const noteFinished = (text) => {
    if (typeof text !== 'string' || !TASK_NOTIFICATION_HEAD.test(text) || !/<status>[^<]+<\/status>/.test(text)) return;
    const id = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1];
    if (id) finished.add(id.trim());
  };
  for (const entry of readRawEntries(transcriptPath)) {
    if (entry?.isSidechain === true) continue;
    if (entry?.type === 'attachment') {
      if (entry.attachment?.type === 'queued_command') noteFinished(entry.attachment.prompt);
      continue;
    }
    const content = entry?.message?.content;
    if (entry?.type === 'assistant' && Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === 'tool_use' && typeof block.id === 'string') {
          toolById.set(block.id, { name: block.name ?? 'unknown', target: toolTarget(block.input, projectPath) });
        }
      }
    } else if (entry?.type === 'user') {
      if (typeof content === 'string') { noteFinished(content); continue; }
      if (!Array.isArray(content)) continue;
      const taskId = entry.toolUseResult?.backgroundTaskId;
      for (const block of content) {
        if (block?.type === 'text') noteFinished(block.text);
        if (block?.type !== 'tool_result' || typeof taskId !== 'string' || !taskId) continue;
        const text = typeof block.content === 'string' ? block.content
          : Array.isArray(block.content) ? block.content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('') : '';
        const tool = toolById.get(block.tool_use_id) ?? { name: 'unknown', target: '' };
        started.set(taskId, { task_id: taskId, name: tool.name, target: tool.target,
          output_file: BACKGROUND_OUTPUT_FILE.exec(text)?.[1]?.trim() || null });
      }
    }
  }
  const running = [...started.values()].filter(task => !finished.has(task.task_id)).reverse();
  return { tasks: running.slice(0, BACKGROUND_TASKS_KEPT), total: running.length };
}

/**
 * 止めた時点の作業途中のターン。後継の会話が止められた時は、最後の user 発言が前の引き継ぎの
 * 継続の指示になっている。その時は、前の引き継ぎが運んだ元の依頼を引き続き運ぶ。
 * turn は、このターンを DB へ取り込んだ時の場所（worker が取り込みの後に入れる）。
 */
function snapshotInFlight(record, dir) {
  const latest = readLatestUserGroup(record.transcript_path);
  if (!latest) return null;
  const lastFragment = latest.fragments.filter(fragment => !isJunkAssistantText(fragment.content)).at(-1) ?? null;
  const previousHandoffId = CONTINUATION_MARKER.exec(latest.user.content)?.[1];
  const carried = previousHandoffId
    ? listClaudeAutoHandoffs({ dir }).find(other => other.handoff_id === previousHandoffId)?.in_flight?.user
    : null;
  return {
    user: carried ?? { content: latest.user.content, timestamp: latest.user.timestamp },
    last_fragment: lastFragment ? { content: lastFragment.content, timestamp: lastFragment.timestamp } : null,
    ...readInFlightSteps(record.transcript_path, record.stopped_tool_use_id, record.project_path),
    background: readRunningBackgroundTasks(record.transcript_path, record.project_path),
    turn: null,
  };
}

/**
 * 止めたターンを DB へ取り込む (Codex の自動継続が、記憶を作る前に止めたターンを取り込むのと同じ)。
 * 後継が前任を合流させる前に済ませる。取り込めなくても引き継ぎは止めない。依頼と、ここまでにしたことは
 * 記録から後継へ渡る。取り込めなかった理由は worker のログに残り、記録の turn が null のままになる。
 */
function captureStoppedTurn(record, openDb) {
  try {
    const db = openDb();
    const { target, origin } = resolveMergeTarget(db, record.source_session_id);
    const captured = captureInFlightTurn(db, { targetSessionId: target, originSessionId: origin,
      transcriptPath: record.transcript_path, now: Date.now() });
    return captured && { origin_session_id: origin, turn_number: captured.turnNumber, user_at: captured.userAt,
      assistant_at: captured.assistantAt, details: captured.details };
  } catch (error) {
    process.stderr.write(`[auto-handoff] in-flight turn capture failed: ${error instanceof Error ? error.message : 'unknown'}\n`);
    return null;
  }
}

/** 止めた道具の呼び出しが transcript に書かれるまで待つ。その前の発言が出そろった印になる。 */
async function waitForStoppedToolUse(record, { timeoutMs, pollMs }) {
  if (!record.transcript_path || !record.stopped_tool_use_id) return;
  const written = () => readRawEntries(record.transcript_path).some(entry => entry?.type === 'assistant' &&
    Array.isArray(entry.message?.content) &&
    entry.message.content.some(block => block?.type === 'tool_use' && block.id === record.stopped_tool_use_id));
  for (const deadline = Date.now() + timeoutMs; !written() && Date.now() < deadline;) await delay(pollMs);
}

export async function launchClaudeAutoHandoffWorker(sessionId, { dir = claudeAutoHandoffDir(),
  platform = process.platform, startWindows = startWindowsClaudeWorker, env = process.env } = {}) {
  if (!validSessionId(sessionId)) throw new ClaudeHandoffError('auto_handoff_session_id_invalid');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform === 'win32') return startWindows({ sessionId, cliPath: CLI_PATH,
    logPath: join(dir, `${sessionId}.log`), env: successorEnv(env) });
  const log = openSync(join(dir, `${sessionId}.log`), 'a', 0o600);
  try {
    const child = spawnPortable(process.execPath,
      [CLI_PATH, 'auto-handoff', 'worker', '--host', 'claude', '--operation', sessionId, '--json'],
      { detached: true, stdio: ['ignore', log, log], windowsHide: true });
    await new Promise((resolveSpawn, reject) => { child.once('spawn', resolveSpawn); child.once('error', reject); });
    child.unref();
    return child.pid;
  } finally { closeSync(log); }
}

/** 後継を立てる前の記録と、立ち上げの札を消す。その会話は、記録が無い会話と同じ扱いに戻る。 */
function withdrawRecord(sessionId, dir) {
  rmSync(recordPath(sessionId, dir), { force: true });
  rmSync(join(dir, `${sessionId}.claim`), { force: true });
}

/**
 * 引き継ぎ済みの会話から見た、今の続きの会話。後継がさらに引き継がれていれば、その先を返す。
 * たどれない時は、記録にある直接の後継。
 *
 * @returns {{shortId: string|null, sessionId: string|null}}
 */
function currentSuccessor(record, dir) {
  try {
    const resolved = resolveClaudeAutoHandoffSuccessor(record.source_session_id, { dir });
    if (resolved.handed_off && resolved.current_session_id !== record.source_session_id) {
      return { shortId: resolved.current_session_id.slice(0, 8), sessionId: resolved.current_session_id };
    }
  } catch { /* 記録を読めない時は、直接の後継を示す */ }
  return { shortId: record.successor?.short_id ?? null,
    sessionId: validSessionId(record.successor?.session_id) ? record.successor.session_id : null };
}

/**
 * 引き継ぎ済みの会話で、道具を断る時と入力を止める時に見せる文。
 * `claude rm` で一覧から消した後継は `claude attach` では開けない（記録は残る）。その時に開ける命令も添える。
 */
function handedOffReason(record, dir) {
  if (record.terminal || record.remote_control?.state === 'registered') return `この会話はThroughlineが新しい会話へ引き継ぎ済みです（引き継ぎID: ${record.handoff_id}）。` +
    `続きはこちらで行ってください: ${openSuccessorCommand(record, dir)}`;
  const { shortId, sessionId } = currentSuccessor(record, dir);
  return `この会話はThroughlineが新しい会話へ引き継ぎ済みです（引き継ぎID: ${record.handoff_id}）。` +
    `続きは後継の会話で行ってください: claude attach ${shortId}` +
    (sessionId ? `（一覧に無い時は claude --resume ${sessionId}）` : '');
}

/**
 * 引き継ぎ済みの会話へ届いた入力を、後継の置き場へ置けた時に見せる文 (ADR 0063)。
 * 後継で待つ hook が生きていれば、後継は動いている。生きていなければ、後継は止まっているか、待つ hook が登録される前に
 * 立った会話で、入力は後継が次に動く時まで置き場で待つ。どちらかを、打った人へ返す。
 */
function openSuccessorCommand(record, dir) {
  const { shortId, sessionId } = currentSuccessor(record, dir);
  if (record.remote_control?.state === 'registered' && record.remote_control.url && record.successor?.session_id === sessionId) return record.remote_control.url;
  if (record.terminal) return `claude --resume ${sessionId}`;
  return `claude attach ${shortId}` + (sessionId ? `（一覧に無い時は claude --resume ${sessionId}）` : '');
}

function forwardedReason(record, dir, successorSessionId, { running = false, waking = false } = {}) {
  const open = openSuccessorCommand(record, dir);
  return `この会話はThroughlineが新しい会話へ引き継ぎ済みです（引き継ぎID: ${record.handoff_id}）。` +
    '届いた入力は、後継の会話へ渡しました。' +
    (waking
      ? '後継は、先に届いた入力で起きている所です。起きた後継が、次の道具の前か番の終わりに読みます。' +
        `後継のモデルが、運ばれた入力を利用者の依頼として扱わない事があります。答えは後継で確かめてください: ${open}`
      : running || claudeForwardWaiterAlive(successorSessionId, dir)
        ? '後継は動いています。手すきならすぐ、作業中なら次の道具の前か番の終わりに届きます。' +
          `後継のモデルが、運ばれた入力を利用者の依頼として扱わない事があります。答えは後継で確かめてください: ${open}`
        : `後継は今、入力を待ち受けていません（止まっているか、この版より前に立った会話です）。後継を開いて何か入力した時に届きます: ${open}`);
}

/** 止まっていた後継を起こして、入力を最初の入力として渡せた時に見せる文 (ADR 0064)。 */
function wokenReason(record, dir) {
  return `この会話はThroughlineが新しい会話へ引き継ぎ済みです（引き継ぎID: ${record.handoff_id}）。` +
    '後継の会話が止まっていたので、Throughlineが起こして、この入力を後継の最初の入力として渡しました。' +
    `後継は裏で作業を続けます: ${openSuccessorCommand(record, dir)}`;
}

/** 起こす命令を流したが、起きたか確かめられなかった時に見せる文 (ADR 0064)。入力は入れ直さない。 */
function wakeUnknownReason(record, dir) {
  return `この会話はThroughlineが新しい会話へ引き継ぎ済みです（引き継ぎID: ${record.handoff_id}）。` +
    '後継の会話が止まっていたので起こそうとしましたが、起きて入力を受け取ったか確かめられませんでした。' +
    `二重に届かないよう、この入力は入れ直していません。後継を開いて確かめてください: ${openSuccessorCommand(record, dir)}`;
}

// ---- 止まっている後継を、人が旧い会話へ打った文で起こす (ADR 0064) ----

// 起こす命令で渡す文の上限（UTF-16 の長さ）。Windows の命令行は全体で 32,767 字まで。引用で増える分を見込む。
export const CLAUDE_WAKE_TEXT_MAX_CHARS = 12_000;
// 起こしてよい、裏の会話の state（一覧の項目に `pid` も `status` も無い時だけ）。手すきで止めた・片付けられた会話は
// `done`、作業の途中で止めた会話は `stopped`。立ち上げ中の会話は `working` で、`pid` がまだ無い事がある。
const STOPPED_BACKGROUND_STATES = new Set(['done', 'stopped']);
// 後継の transcript がこれより新しく書かれていたら、動いていると見なして起こさない。
const RECENTLY_WRITTEN_MS = 5_000;
// 止まっていない会話へ起こす命令を流すと、Claude Code は写しを立てて、こう書く（2.1.296）。
const WAKE_COPY_PATTERN = /started a copy as ([0-9a-f]{8})\b/;
// 起こす仕組みを止める上書き（`off`）。
const WAKE_OVERRIDE_ENV = 'THROUGHLINE_AUTO_HANDOFF_WAKE';

// 起こす命令に渡さない、旧い会話の環境変数（hook は旧い会話の中で走る）。後継は、保存された自分の設定で起きる。
const WAKE_STRIPPED_ENV = ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_PID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_EFFORT', 'CLAUDE_CODE_EXECPATH'];

function wakeCommandEnv(env) {
  const next = successorEnv(env);
  for (const key of WAKE_STRIPPED_ENV) delete next[key];
  return next;
}

/** 起こす命令で渡せる文か。長すぎる文と、命令の引数に入らない文字（NUL）を含む文は渡さない。 */
export function claudeWakeTextAllowed(text) {
  return typeof text === 'string' && text.trim() !== '' && text.length <= CLAUDE_WAKE_TEXT_MAX_CHARS && !text.includes('\0');
}

/**
 * `claude agents --json --all` で、その会話が止まっていると確かめられるか。
 * 同じ会話 ID の項目が1つでも `pid` か `status` を持てば動いている（裏の会話を端末で開いた時と、`claude -p --resume` が
 * 走っている時は、裏の項目とは別に `interactive` の項目が出る）。裏の項目が無い・一覧を読めない時は、確かめられない。
 *
 * @returns {{stopped: boolean, reason: string}}
 */
export function readClaudeSessionStopped(sessionId, { spawn = spawnPortableSync, env = process.env } = {}) {
  const listed = spawn('claude', ['agents', '--json', '--all'], { env, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (listed.error || listed.status !== 0) return { stopped: false, reason: 'list_failed' };
  let entries;
  try { entries = JSON.parse(`${listed.stdout ?? ''}`); }
  catch { return { stopped: false, reason: 'list_failed' }; }
  if (!Array.isArray(entries)) return { stopped: false, reason: 'list_failed' };
  const same = entries.filter(entry => entry?.sessionId === sessionId);
  if (!same.length) return { stopped: false, reason: 'not_listed' };
  if (same.some(entry => entry.pid || Object.hasOwn(entry, 'status'))) return { stopped: false, reason: 'running' };
  const background = same.find(entry => entry.kind === 'background');
  if (!background) return { stopped: false, reason: 'not_background' };
  if (!STOPPED_BACKGROUND_STATES.has(background.state)) return { stopped: false, reason: 'not_stopped' };
  return { stopped: true, reason: 'stopped' };
}

/** 後継の transcript の場所（旧い会話の transcript と同じ projects の下を探す）。見つからなければ null。 */
function findSessionTranscript(record, sessionId) {
  if (typeof record?.transcript_path !== 'string' || !validSessionId(sessionId)) return null;
  const own = dirname(record.transcript_path);
  const direct = join(own, `${sessionId}.jsonl`);
  if (existsSync(direct)) return direct;
  let folders;
  try { folders = readdirSync(dirname(own), { withFileTypes: true }); }
  catch { return null; }
  for (const entry of folders) {
    const path = entry.isDirectory() ? join(dirname(own), entry.name, `${sessionId}.jsonl`) : null;
    if (path && existsSync(path)) return path;
  }
  return null;
}

/**
 * 起こす命令を流す。option は付けない。裏の会話は、立てた時の option（モデル・effort・権限の mode・名前・リモート
 * コントロール）を持っていて、option なしの時だけ、同じ会話のままそれで起きる。option を付けると、止まっている
 * 会話でも写しが立つ。文は `--` の後に置く（頭が `-` の文を option として読ませない）。
 *
 * @returns {{outcome: 'woken'|'copy'|'failed'|'unknown', copyShortId?: string}}
 */
function runClaudeWake({ sessionId, text, cwd, env, spawn }) {
  const result = spawn('claude', ['--bg', '--resume', sessionId, '--', text], {
    cwd, env, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) {
    // 立ち上がる前の失敗（命令が無い・実行できない）は届いていない。時間切れは、命令が途中まで進んだかもしれない。
    return { outcome: result.error.code === 'ETIMEDOUT' ? 'unknown' : 'failed' };
  }
  const out = normalizeTerminalText(`${result.stdout ?? ''}${result.stderr ?? ''}`);
  const copy = WAKE_COPY_PATTERN.exec(out)?.[1];
  if (copy) return { outcome: 'copy', copyShortId: copy };
  const shortId = BACKGROUNDED_PATTERN.exec(out)?.[1];
  if (result.status === 0 && shortId === sessionId.slice(0, 8)) return { outcome: 'woken' };
  if (result.status === 0 && shortId) return { outcome: 'copy', copyShortId: shortId };
  if (result.status !== 0 && !shortId) return { outcome: 'failed' };
  return { outcome: 'unknown' };
}

/**
 * 後継が止まっていて、人が旧い会話へ文を打った時に、後継を起こしてその文を最初の入力として渡す (ADR 0064)。
 * 利用者の決め（K-9UHCLQ、2026-10-14）は「人が打った文の時だけ起こす。完了通知では起こさない」。
 *
 * 止まっていると確かめられない時は何もしない（`skipped`。入力は呼んだ側が置き場へ置く）。写しが立った時は、写しを
 * 止めて一覧から消し、入力を置き場へ戻す（`queued`）。起こす命令が失敗した時も置き場へ戻す。起きたか分からない時は
 * 入れ直さない（`unknown`）。
 *
 * @returns {{outcome: 'woken'|'queued'|'unknown'|'skipped', reason: string, running?: boolean, waking?: boolean}}
 */
export function wakeStoppedClaudeSuccessor({ record, successorSessionId, sourceSessionId, text, now = Date.now(),
  dir = claudeAutoHandoffDir(), env = process.env, spawn = spawnPortableSync }) {
  const skip = (reason, extra = {}) => {
    logClaudeForward({ event: 'wake-skipped', reason, session_id: successorSessionId }, dir);
    return { outcome: 'skipped', reason, ...extra };
  };
  if (readEnvSwitch(env, WAKE_OVERRIDE_ENV, ['on', 'off']) === 'off') return { outcome: 'skipped', reason: 'disabled' };
  if (claudeForwardWaiterAlive(successorSessionId, dir)) return { outcome: 'skipped', reason: 'waiter_alive', running: true };
  if (!claudeWakeTextAllowed(text)) return skip('text_not_allowed');
  // Claude Desktop へ移した後継は、Desktop が開いている。裏で起こすと、同じ会話を2か所で動かす事になる。
  if (record.desktop?.state === 'opened') return skip('desktop');
  try {
    if (resolveClaudeAutoHandoffSuccessor(successorSessionId, { dir }).pending) return skip('handoff_pending');
  } catch { return skip('handoff_record_unreadable'); } // not the same as a pending handoff (F14)
  const transcript = findSessionTranscript(record, successorSessionId);
  if (!transcript) return skip('transcript_missing'); // 無い会話 ID へ流すと、その ID で新しい会話が立つ
  try {
    if (Date.now() - statSync(transcript).mtimeMs < RECENTLY_WRITTEN_MS) return skip('recently_written', { running: true });
  } catch { return skip('transcript_missing'); }
  const release = acquireClaudeWakeClaim(successorSessionId, { dir, now });
  if (!release) return skip('waking', { waking: true });
  const wakeEnv = wakeCommandEnv(env);
  const state = readClaudeSessionStopped(successorSessionId, { spawn, env: wakeEnv });
  if (!state.stopped) {
    release();
    return skip(state.reason, { running: state.reason === 'running' });
  }
  const held = holdClaudeForward({ successorSessionId, sourceSessionId, handoffId: record.handoff_id, kind: 'prompt', text, now, dir });
  if (!held) { release(); return skip('store_failed'); }
  const cwd = typeof record.project_path === 'string' && existsSync(record.project_path) ? record.project_path : undefined;
  const woke = runClaudeWake({ sessionId: successorSessionId, text, cwd, env: wakeEnv, spawn });
  const base = { session_id: successorSessionId, source_session_id: sourceSessionId, chars: text.length };
  if (woke.outcome === 'woken') {
    held.settle();
    logClaudeForward({ event: 'woken', ...base }, dir);
    return { outcome: 'woken', reason: 'woken' }; // 番の印は残す（期限で切れる）
  }
  if (woke.outcome === 'copy') {
    // 写しは、渡した文で動き出す。後継と同じ作業を2か所でしないよう、すぐ止めて一覧から消す。入力は置き場へ戻す
    // （後継は動いているので、後継の hook が受け取る）。
    for (const verb of ['stop', 'rm']) {
      spawn('claude', [verb, woke.copyShortId], { env: wakeEnv, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] });
    }
    const queued = held.release();
    release();
    logClaudeForward({ event: 'wake-copy', ...base, copy_short_id: woke.copyShortId, queued }, dir);
    return queued ? { outcome: 'queued', reason: 'copy', running: true } : { outcome: 'unknown', reason: 'copy' };
  }
  if (woke.outcome === 'failed') {
    const queued = held.release();
    release();
    logClaudeForward({ event: 'wake-failed', ...base, queued }, dir);
    return queued ? { outcome: 'queued', reason: 'failed' } : { outcome: 'unknown', reason: 'failed' };
  }
  logClaudeForward({ event: 'wake-unknown', ...base }, dir);
  return { outcome: 'unknown', reason: 'unknown' };
}

function stopOutput(record, dir) {
  const reason = record.error_code && record.successor?.short_id
    ? `Throughline: 後継は作られましたが、継続を確認できません（${record.error_code}）。重複実行を避けるため再配送していません。`
    : record.successor?.short_id
    ? handedOffReason(record, dir)
    : record.error_code || record.state === 'unknown'
    // 後継を確認できていない時に、後継が裏で続けていると言わない（旧い会話を止める理由は、重複実行を避ける事だけ）
    ? `Throughline: 後継の会話の起動を確認できませんでした${record.error_code ? `（${record.error_code}）` : ''}。重複して実行しないよう、この会話の道具は止めています。` +
      '`claude agents` の一覧を確かめるか、新しい会話を開いて、保存された記憶から続けてください。'
    : `Throughlineが、自動圧縮の代わりに新しい会話へ引き継ぎます（引き継ぎID: ${record.handoff_id}）。` +
      (record.desktop?.wanted
        ? '後継の会話は裏で作業を続け、そのターンを終えた時にClaude Desktopへ開きます。途中の様子は `claude agents` の一覧で見られます。'
        : '後継の会話は裏で作業を続けます。`claude agents` の一覧に出ます。') +
      (record.remote_control?.wanted ? '後継のリモート接続は確認中です。登録確認まではアプリで見られるとは限りません。' : '');
  return {
    continue: false,
    stopReason: reason,
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  };
}

/** 引き継ぎ済みの会話へ届いた入力を止めた記録。入力の本文は書かない。 */
function recordClaudeRedirect(entry, dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendBoundedLog(join(dir, 'redirects.jsonl'), JSON.stringify(entry) + '\n');
  } catch { /* 記録を書けなくても、入力は止める */ }
}

/**
 * UserPromptSubmit hook から呼ぶ (ADR 0062)。引き継ぎ済みで、後継が残っている会話へ届いた入力を、モデルを動かさずに止める。
 *
 * 作業は後継が持っている。旧い会話は道具を使えないので、届いた入力に文で答える事しかできない。人が打った文は、
 * 後継の場所と一緒に打った人へ返す（Claude Code が、止めた理由と元の文を見せる）。裏の作業の完了通知も、ここで止める。
 * 止めないと、文脈がほぼ一杯の旧い会話で、通知のたびにモデルが1回動く。
 *
 * 記録が無い会話、後継がまだ立っていない会話（予約・立ち上げ中・失敗）、後継が無くなった会話、subagent の中の入力には
 * 何もしない（null）。Aiterm が起こした席の会話（ADR 0057）も止めない。席を外す前の版が引き継いだ席が残っていても、
 * 呼び手は席の番の終わりを待っている。止めると番が始まらず、呼び手は答えを受け取れない。
 *
 * 止めた入力は、今の続きの会話の置き場へ置く (ADR 0063)。後継の hook が受け取って、モデルへ渡す。後継の会話 ID を
 * 引けない時、置き場へ書けなかった時、入力が slash command の時は、置かずに「後継で打ち直す」文を返す。
 *
 * @returns {{output: {decision: 'block', reason: string}, kind: 'prompt'|'task-notification', handoffId: string, successorShortId: string|null, forwarded: boolean}|null}
 */
export function redirectClaudeHandedOffPrompt({ payload, now = Date.now(), dir = claudeAutoHandoffDir(), env = process.env, spawn = spawnPortableSync }) {
  const sessionId = payload?.session_id;
  if (!validSessionId(sessionId) || payload.agent_id || isAitermSeatConversation(env, sessionId)) return null;
  const record = readClaudeAutoHandoff(sessionId, dir);
  if (!record || !successorRemains(record)) return null;
  const successor = currentSuccessor(record, dir);
  const successorShortId = successor.shortId;
  const kind = typeof payload.prompt === 'string' && /^\s*<task-notification>/.test(payload.prompt) ? 'task-notification' : 'prompt';
  const successorSessionId = successor.sessionId ?? findSuccessorSessionId(record);
  // slash command は、その会話への命令なので運ばない。ほかの会話から届いた文は、利用者の入力と分けて運ぶ。
  const forwardKind = claudeForwardKind(payload.prompt);
  const canForward = forwardKind !== null && validSessionId(successorSessionId) && successorSessionId !== sessionId;
  // 人が打った文で、後継が止まっていれば、後継を起こしてその文を渡す (ADR 0064)。完了通知とほかの会話からの文では起こさない。
  const wake = canForward && forwardKind === 'prompt'
    ? wakeStoppedClaudeSuccessor({ record, successorSessionId, sourceSessionId: sessionId, text: payload.prompt, now, dir, env, spawn })
    : null;
  const forwarded = canForward && (wake?.outcome === 'woken' || wake?.outcome === 'queued' ||
    (wake?.outcome !== 'unknown' && enqueueClaudeForward({ successorSessionId, sourceSessionId: sessionId, handoffId: record.handoff_id,
      kind: forwardKind, text: payload.prompt, now, dir })));
  recordClaudeRedirect({ at: new Date(now).toISOString(), source_session_id: sessionId, handoff_id: record.handoff_id,
    successor_short_id: successorShortId, kind, forwarded,
    ...(wake && wake.reason !== 'disabled' ? { wake: wake.outcome === 'skipped' ? `skipped:${wake.reason}` : wake.outcome } : {}) }, dir);
  const reason = wake?.outcome === 'woken' ? wokenReason(record, dir)
    : wake?.outcome === 'unknown' ? wakeUnknownReason(record, dir)
      : forwarded ? forwardedReason(record, dir, successorSessionId, { running: Boolean(wake?.running), waking: Boolean(wake?.waking) })
        : handedOffReason(record, dir);
  return { output: { decision: 'block', reason }, kind, handoffId: record.handoff_id, successorShortId, forwarded,
    ...(wake ? { wake: wake.outcome } : {}) };
}

function failedWithoutSuccessor(record, dir) {
  return record.state === 'failed' && !record.successor && !record.accepted_at &&
    !existsSync(acceptancePath(record.source_session_id, dir));
}

function failedHandoffOutput(record) {
  const message = `Throughline: 引き継ぎに失敗しました（${record.error_code ?? 'handoff_failed'}）。` +
    '後継は稼働していません。元の会話で作業を継続できます。失敗記録と保存済みの内容は保持しています。';
  return { continue: true, systemMessage: message,
    hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: message } };
}

/**
 * 最初の要求だけが worker を起動し、道具を保留して結果を待つ。後継も受領も無い失敗では、
 * 失敗を1回だけ明示して道具を通す。同じ失敗を次の道具で再試行せず、くり返し伝えもしない（ADR 0067）。
 * 席に残った requested / failed は取り下げる（ADR 0057）。
 * @returns {Promise<object|null>} Claude Code へ返す hook 出力
 */
export async function stopClaudeTurnForHandoff({
  payload,
  now = Date.now(),
  dir = claudeAutoHandoffDir(),
  launchWorker = launchClaudeAutoHandoffWorker,
  env = process.env,
  waitTimeoutMs = 210_000,
  pollMs = 100,
}) {
  const sessionId = payload?.session_id;
  if (!validSessionId(sessionId) || payload.agent_id) return null;
  let record = readClaudeAutoHandoff(sessionId, dir);
  if (!record) return null;
  if (RETRYABLE_STATES.has(record.state)) {
    // 席の会話は引き継がない（ADR 0057）。席を外す前の版が残した、後継を立てる前の記録は取り下げ、道具を通す。
    if (isAitermSeatConversation(env, sessionId)) {
      withdrawRecord(sessionId, dir);
      return null;
    }
    // 失敗は、worker を待った呼び出し（下）が1回だけ伝える。それ以後の道具は黙って通す。
    if (record.state === 'failed') return failedWithoutSuccessor(record, dir) ? null : stopOutput(record, dir);
    // 同じ応答に並んだ道具の hook は同時に走る。立ち上げは1回だけ。
    const claim = join(dir, `${sessionId}.claim`);
    let claimed = true;
    try { closeSync(openSync(claim, 'wx', 0o600)); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      claimed = false;
    }
    if (claimed) {
      // 依頼とモデルは worker が transcript から読む。hook の時点では、直前の発言がまだ書かれていないことがある。
      record = updateRecord(sessionId, {
        state: nextState(MACHINE, 'requested', 'TOOL_HELD'),
        error_code: null,
        stopped_tool_use_id: typeof payload.tool_use_id === 'string' ? payload.tool_use_id : null,
        transcript_path: payload.transcript_path ?? record.transcript_path ?? null,
        settings: {
          model: null,
          effort: typeof payload.effort?.level === 'string' ? payload.effort.level : null,
          permission_mode: typeof payload.permission_mode === 'string' ? payload.permission_mode : null,
        },
      }, { dir, now });
      try { await launchWorker(sessionId, { dir }); }
      catch (error) {
        record = updateRecord(sessionId, error.code === 'handoff_worker_start_unconfirmed'
          ? { state: nextState(MACHINE, 'stopped', 'WORKER_START_UNCONFIRMED'), error_code: 'handoff_worker_start_unconfirmed' }
          : { state: nextState(MACHINE, 'stopped', 'WORKER_START_FAILED'), error_code: 'handoff_worker_start_failed' }, { dir });
      }
    }
  }
  // 道具は hook の間まだ実行されていない。後継の受領か確定した失敗を待ってから停止を決める。
  // 失敗なら最初の道具も通し、元の応答を終了させない。並んだ hook も同じ記録を待つ。
  for (const deadline = Date.now() + waitTimeoutMs;
    ['requested', 'stopped', 'launching', 'launched'].includes(record.state) && Date.now() < deadline;) {
    await delay(pollMs);
    record = readClaudeAutoHandoff(sessionId, dir);
    if (!record) return null;
  }
  if (waitTimeoutMs > 0 && ['requested', 'stopped', 'launching', 'launched'].includes(record.state)) {
    record = updateRecord(sessionId, { state: nextState(MACHINE, record.state, 'SOURCE_WAIT_TIMEOUT'), error_code: 'handoff_source_wait_timeout' }, { dir });
  }
  if (failedWithoutSuccessor(record, dir)) return failedHandoffOutput(record);
  return stopOutput(record, dir);
}

/**
 * Stop hook から呼ぶ。圧縮を止めた後、道具を呼ばずにターンが終わった時は、続ける作業が無い。
 * 記録を取り下げる。印（baton）は残るので、次に開いた新しい会話が記憶を引き継ぐ。
 */
export function completeClaudeTurnWithoutHandoff({ sessionId, dir = claudeAutoHandoffDir() }) {
  if (!validSessionId(sessionId)) return false;
  const record = readClaudeAutoHandoff(sessionId, dir);
  if (record?.state !== 'requested') return false;
  rmSync(recordPath(sessionId, dir), { force: true });
  return true;
}

/**
 * 後継へ送る継続の指示。引き継ぎIDを含め、後継の最初の指示がこの配送のものかを照合できるようにする。
 * 文の頭の形（`Throughline自動継続 ` + 36字の引き継ぎID）は、ほかの製品の hook も読んでいる（ADR 0053）。変える時は先に知らせる。
 */
export function claudeContinuationInput(record) {
  // この文は後継の最初の指示（利用者の発言）として届く。止めた道具をやり直さずに「済んだ」と書いて
  // 先へ進む後継が出たので（Haiku 4.5、macOS で実測）、実行されていない道具から始めることを明記する。
  return `Throughline自動継続 ${record.handoff_id}\n` +
    '注入された記憶と元のユーザー依頼に従い、未完了の作業をそのまま継続してください。' +
    '記憶の「実行されなかった道具」は、まだ実行されていません。最初にそれを実際に呼び出してから、先へ進んでください。' +
    '「ここまでにしたこと」に載っている完了済みの操作は、重複実行しないでください。';
}

/**
 * 最初の UserPromptSubmit から呼ぶ。届いた指示が自動継続の配送（文の頭が `Throughline自動継続 <引き継ぎID>`）なら、
 * その引き継ぎの前任の session id を返す（ADR 0053）。記録が無い・後継が別の会話だと分かっている時は null。
 * project ごとの印を使わないので、同じ project に会話が何本あっても、後継は自分の前任だけを合流させる。
 *
 * @returns {string|null}
 */
export function findClaudeAutoContinuationSource({ prompt, successorSessionId, dir = claudeAutoHandoffDir(), openDb = null, onCaptured = null }) {
  if (typeof prompt !== 'string' || typeof successorSessionId !== 'string') return null;
  const handoffId = CONTINUATION_PREFIX.exec(prompt)?.[1];
  if (!handoffId) return null;
  const record = listClaudeAutoHandoffs({ dir }).find(item => item.handoff_id === handoffId);
  if (!record || !ACCEPTABLE_STATES.has(record.state) || record.source_session_id === successorSessionId) return null;
  if (record.successor?.short_id && !successorSessionId.startsWith(record.successor.short_id)) return null;
  // 実際の後継の最初の入力が来て初めて、進行中のターンをDBへ確定する。
  // 起動失敗の時に旧い会話が続くので、途中の本文を先に凍結しない（ADR 0068）。
  if (openDb && record.in_flight && !record.in_flight.turn) {
    const turn = captureStoppedTurn(record, openDb);
    onCaptured?.(turn);
  }
  return record.source_session_id;
}

/**
 * 最初の UserPromptSubmit（前任の合流）から呼ぶ。前任がこの後継へ自動で引き継いだ会話なら、
 * 止めた時点の依頼を返す。届いた指示がこの引き継ぎの配送なら、受領を記録する。
 *
 * @returns {{handoffId: string, projectPath: string, inFlight: object|null, transcriptPath: string|null}|null}
 */
export function acceptClaudeAutoContinuation({ predecessorId, successorSessionId, prompt = null,
  dir = claudeAutoHandoffDir(), now = Date.now(), capturedTurn = null }) {
  if (!validSessionId(predecessorId) || typeof successorSessionId !== 'string') return null;
  const record = readClaudeAutoHandoff(predecessorId, dir);
  if (!record || !ACCEPTABLE_STATES.has(record.state)) return null;
  const carriesInstruction = typeof prompt === 'string' && prompt.includes(`Throughline自動継続 ${record.handoff_id}`);
  // 後継の ID が記録に入っていれば ID で、まだなら指示が運ぶ引き継ぎ ID で、後継と認める。
  const isSuccessor = record.successor?.short_id
    ? successorSessionId.startsWith(record.successor.short_id)
    : carriesInstruction;
  if (!isSuccessor) return null;
  if (carriesInstruction && !record.accepted_at && !existsSync(acceptancePath(predecessorId, dir))) {
    writeJsonPrivate(acceptancePath(predecessorId, dir),
      { handoff_id: record.handoff_id, successor_session_id: successorSessionId, accepted_at: now,
        ...(capturedTurn ? { in_flight_turn: capturedTurn } : {}) });
    // 後継の置き場を作る（ADR 0063）。番の終わりの待つ hook は、このフォルダが在る会話でだけ待つ。
    if (validSessionId(successorSessionId)) ensureClaudeForwardInbox(successorSessionId, dir);
  }
  return { handoffId: record.handoff_id, projectPath: record.project_path,
    inFlight: record.in_flight ? { ...record.in_flight, ...(capturedTurn ? { turn: capturedTurn } : {}) } : null,
    transcriptPath: record.transcript_path ?? null };
}

function readAcceptance(sessionId, handoffId, dir) {
  const acceptance = readJson(acceptancePath(sessionId, dir));
  return acceptance?.handoff_id === handoffId && typeof acceptance.accepted_at === 'number' ? acceptance : null;
}

/** 後継の名前。一覧で、どの project の何の作業の続きかを読めるようにする。概要は前任の題、無ければ元の依頼から取る。 */
function successorName(record) {
  return composeAutoHandoffTitle({ projectPath: record.project_path,
    titles: [record.transcript_path ? readSessionTitle(record.transcript_path) : null, record.in_flight?.user?.content] });
}

function successorArgs(record, { remoteControl = false } = {}) {
  // 名前は `--name=` の形で渡す。project のフォルダ名が `-` で始まっても、option として読まれない。
  const name = successorName(record);
  const args = ['--bg', `--name=${name}`];
  // リモートコントロールの名前も `=` の形で渡す（名前を省ける option なので、離して書くと次の引数を名前として読む）。
  if (remoteControl) args.push(`--remote-control=${name}`);
  const { model, effort, permission_mode: permissionMode } = record.settings ?? {};
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (permissionMode) args.push('--permission-mode', permissionMode);
  // 後継は旧い会話の続きなので、同じ作業ツリーを編集する。別の worktree へ移さない。
  args.push('--settings', JSON.stringify({ worktree: { bgIsolation: 'none' } }));
  // 継続の指示は、起動時の最初の指示として渡す。立てた後で外から送ると、権限のバイパス中の後継は
  // その文を利用者の承認まで止める（Claude Code の cross-session messaging の決まり）。
  args.push(claudeContinuationInput(record));
  return args;
}

function successorEnv(env) {
  const next = { ...env };
  for (const key of PER_SESSION_ENV) delete next[key];
  return next;
}

/** 後継と同じ cwd・環境で `claude auth status` を1回読む。サインイン済みなら null、それ以外は固定の理由。認証情報は読まない。 */
function claudeSignInError({ cwd, env, spawn }) {
  const auth = spawn('claude', ['auth', 'status', '--json'], {
    cwd, env: successorEnv(env), encoding: 'utf8', timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let status;
  try { status = JSON.parse(auth.stdout); }
  catch { return 'handoff_authentication_check_failed'; }
  if (status?.loggedIn === false) return 'handoff_authentication_required';
  return auth.error || auth.status !== 0 || status?.loggedIn !== true ? 'handoff_authentication_check_failed' : null;
}

/**
 * 継続の指示を付けて後継を立て、後継の最初の指示が受領を残すのを待つ。失敗は固定の理由を記録して止まる。
 * 受領を確かめられない時も、後継を立て直さない（同じ指示を持った会話を2つ作らない）。
 */
export async function runClaudeAutoHandoffWorker(sessionId, {
  dir = claudeAutoHandoffDir(),
  env = process.env,
  spawn = spawnPortableSync,
  openDb = null,
  transcriptTimeoutMs = 5_000,
  acceptTimeoutMs = 60_000,
  pollMs = 200,
  platform = process.platform,
  startTerminal = startClaudeTerminal,
  readTerminalRemoteControl = readClaudeTerminalRemoteControl,
  onTerminalClosed = null,
} = {}) {
  let record = readClaudeAutoHandoff(sessionId, dir);
  if (!record) throw new ClaudeHandoffError('handoff_not_found');
  if (record.state !== 'stopped') return record;
  const update = fields => { record = updateRecord(sessionId, fields, { dir }); return record; };
  const captureFields = accepted => accepted.in_flight_turn && record.in_flight
    ? { in_flight: { ...record.in_flight, turn: accepted.in_flight_turn } } : {};
  const fail = (code, event = 'FAIL', shortId = null) => {
    // CLI の応答を失っても、受領があれば後継は動いている。旧い会話を解放しない。
    const accepted = readAcceptance(sessionId, record.handoff_id, dir);
    if (accepted) {
      rmSync(acceptancePath(sessionId, dir), { force: true });
      return update({ state: nextState(MACHINE, record.state,
        platform !== 'win32' && record.remote_control?.wanted ? 'ACCEPTED_UNCONFIRMED' : 'ACCEPTED'),
        error_code: platform !== 'win32' && record.remote_control?.wanted ? 'handoff_successor_readiness_unconfirmed' : null,
        accepted_at: accepted.accepted_at,
        ...captureFields(accepted),
        successor: { short_id: accepted.successor_session_id.slice(0, 8), session_id: accepted.successor_session_id } });
    }
    return update({ state: nextState(MACHINE, record.state, event), error_code: code,
      ...(shortId ? { successor: { short_id: shortId, session_id: null } } : {}) });
  };

  // 止めた時点の依頼・ここまでにしたこと・その時のモデルを写し、止めたターンを DB へ取り込む。
  // 後継の最初の指示が、これを現在地として受け取る。前の引き継ぎの受領が残っていれば消す。
  rmSync(acceptancePath(sessionId, dir), { force: true });
  if (platform !== 'win32' && record.remote_control?.wanted) {
    const signInError = claudeSignInError({ cwd: record.project_path, env, spawn });
    if (signInError) return fail(signInError);
  }
  await waitForStoppedToolUse(record, { timeoutMs: transcriptTimeoutMs, pollMs });
  const inFlight = record.transcript_path ? snapshotInFlight(record, dir) : null;
  // DBへの確定は後継の最初の入力で行う。起動失敗では旧い会話の通常Stopに任せる。
  update({
    state: nextState(MACHINE, 'stopped', 'LAUNCH'),
    // モデルと effort は、止めた時点の物を後継へ渡す。effort は hook の payload の値を使い、無い時だけ transcript から読む。
    settings: { ...record.settings, model: record.transcript_path ? readLatestModel(record.transcript_path) : null,
      effort: record.settings?.effort ?? (record.transcript_path ? readLatestEffort(record.transcript_path) : null) },
    in_flight: inFlight,
  });
  if (platform === 'win32') {
    // Windowsの共有daemonは、別の権限で再起動されると元の会話から到達できなくなる。
    // 共有daemonには触れず、同じ利用者の非表示端末を製品が所有する（ADR 0069）。
    const successorSessionId = randomUUID();
    const successor = { short_id: successorSessionId.slice(0, 8), session_id: successorSessionId };
    update({ successor, terminal: { state: 'starting', pid: null } });
    let terminal;
    try {
      terminal = await startTerminal(successorArgs(record, { remoteControl: Boolean(record.remote_control?.wanted) }),
        { sessionId: successorSessionId, cwd: record.project_path, env: successorEnv(env), platform });
    } catch {
      // startTerminalが失敗を返すのは、端末を作れなかった時だけ。起動済みの端末はendedで観測する。
      update({ successor: null, terminal: { state: 'failed', pid: null, attempted_session_id: successorSessionId } });
      return fail('handoff_terminal_start_failed');
    }
    update({ state: nextState(MACHINE, 'launching', 'LAUNCHED'), terminal: { state: 'running', pid: terminal.pid },
      ...(record.remote_control?.wanted ? { remote_control: { ...record.remote_control, state: 'requested' } } : {}) });
    const settle = () => {
      record = readClaudeAutoHandoff(sessionId, dir);
      const acceptance = readAcceptance(sessionId, record.handoff_id, dir);
      if (acceptance && acceptance.successor_session_id === successorSessionId) {
        let url = null;
        if (record.remote_control?.wanted) {
          try { url = readTerminalRemoteControl(successorSessionId, { env }); }
          catch (error) { process.stderr.write(`[auto-handoff] remote registration read failed: ${error.message}\n`); }
        }
        const next = update({ state: nextState(MACHINE, 'launched', 'ACCEPTED'), error_code: null, accepted_at: acceptance.accepted_at,
          ...captureFields(acceptance), successor,
          ...(url ? { remote_control: { ...record.remote_control, state: 'registered', url } } : {}) });
        rmSync(acceptancePath(sessionId, dir), { force: true });
        return next;
      }
      if (terminal.exit !== null && !record.accepted_at) {
        // 本物の端末の終了を確認できた時だけ、元の道具を解放する。後継の試行IDは監査用に保持する。
        return update({ state: nextState(MACHINE, 'launched', 'FAIL'), error_code: 'handoff_terminal_exited_before_accept', successor: null,
          terminal: { state: 'exited', pid: terminal.pid, exit_code: terminal.exit.exitCode,
            attempted_session_id: successorSessionId } });
      }
      return record;
    };
    let initialReturned = false;
    let closedNotified = false;
    let monitor = null;
    const notifyClosed = () => {
      if (!onTerminalClosed || closedNotified) return;
      closedNotified = true;
      const closedRecord = readClaudeAutoHandoff(sessionId, dir);
      setImmediate(() => onTerminalClosed(closedRecord));
    };
    const terminalResult = () => {
      initialReturned = true;
      if (terminal.exit !== null) {
        if (record.accepted_at) update({ terminal: { state: 'exited', pid: terminal.pid, exit_code: terminal.exit.exitCode } });
        notifyClosed();
      }
      return record;
    };
    terminal.ended.then(() => {
      // Before the first result, publish failure and return from the worker in
      // the same turn. A source that has resumed must not race a later write.
      if (!initialReturned) return;
      if (monitor) clearInterval(monitor);
      settle();
      record = readClaudeAutoHandoff(sessionId, dir);
      if (record.accepted_at) update({ terminal: { state: 'exited', pid: terminal.pid, exit_code: terminal.exit.exitCode } });
      if (initialReturned) notifyClosed();
    }).catch(error => { process.stderr.write(`[auto-handoff] terminal exit settlement failed: ${error.message}\n`); });
    if (record.remote_control?.wanted) {
      const registrationDeadline = Date.now() + 60_000;
      const registration = setInterval(() => {
        if (terminal.exit !== null || Date.now() >= registrationDeadline) { clearInterval(registration); return; }
        try {
          const url = readTerminalRemoteControl(successorSessionId, { env });
          if (url) {
            record = readClaudeAutoHandoff(sessionId, dir);
            update({ remote_control: { ...record.remote_control, state: 'registered', url } });
            clearInterval(registration);
          }
        } catch (error) { clearInterval(registration); process.stderr.write(`[auto-handoff] remote registration read failed: ${error.message}\n`); }
      }, 500);
    }
    for (const deadline = Date.now() + acceptTimeoutMs; Date.now() < deadline;) {
      settle();
      if (record.state === 'sent' || record.state === 'failed') return terminalResult();
      await delay(pollMs);
    }
    update({ state: nextState(MACHINE, 'launched', 'DELIVERY_UNCONFIRMED'), error_code: 'handoff_delivery_unconfirmed' });
    // 受領が遅れた場合も、同じ端末を維持しながら追跡する。新しい後継は増やさない。
    monitor = setInterval(() => {
      try { settle(); if (record.state === 'sent' || record.state === 'failed') clearInterval(monitor); }
      catch (error) { clearInterval(monitor); process.stderr.write(`[auto-handoff] terminal settlement failed: ${error.message}\n`); }
    }, pollMs);
    return terminalResult();
  }
  const launch = remoteControl => spawn('claude', successorArgs(record, { remoteControl }), {
    cwd: record.project_path, env: successorEnv(env), encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const backgroundedId = result => BACKGROUNDED_PATTERN.exec(normalizeTerminalText(`${result.stdout ?? ''}`))?.[1];
  const launched = launch(Boolean(record.remote_control?.wanted));
  if (record.remote_control?.wanted) {
    if (!launched.error && launched.status === 0 && backgroundedId(launched)) {
      update({ remote_control: { ...record.remote_control, state: 'requested' } });
    } else if (!launched.error && launched.status !== 0 && !backgroundedId(launched) &&
        !readAcceptance(sessionId, record.handoff_id, dir)) {
      // 表示接続が必要な後継を、見えない状態で作り直さない。
      process.stderr.write(`[auto-handoff] claude --bg --remote-control exit=${launched.status} ` +
        `stderr=${JSON.stringify(`${launched.stderr ?? ''}`.slice(0, 300))}; keeping source session\n`);
      update({ remote_control: { ...record.remote_control, state: 'unavailable' } });
      return fail('handoff_remote_control_unavailable');
    }
  }
  if (launched.error) {
    if (launched.error.code === 'ETIMEDOUT') return fail('handoff_successor_launch_unconfirmed', 'LAUNCH_UNCONFIRMED', backgroundedId(launched));
    return fail(launched.error.code === 'ENOENT' ? 'handoff_claude_cli_unavailable' : 'handoff_successor_launch_failed');
  }
  const shortId = backgroundedId(launched);
  if (launched.status !== 0 || !shortId) {
    // 理由を端末内の worker のログに残す（指示や記憶は含まれない、起動コマンドの出力だけ）。
    process.stderr.write(`[auto-handoff] claude --bg exit=${launched.status} stdout=${JSON.stringify(`${launched.stdout ?? ''}`.slice(0, 500))} ` +
      `stderr=${JSON.stringify(`${launched.stderr ?? ''}`.slice(0, 500))}\n`);
    if (shortId || launched.status === 0) return fail('handoff_successor_launch_unconfirmed', 'LAUNCH_UNCONFIRMED', shortId);
    return fail('handoff_successor_launch_failed');
  }
  update({ state: nextState(MACHINE, 'launching', 'LAUNCHED'), successor: { short_id: shortId, session_id: null } });

  // 指示は起動時に渡してある。後継の最初の UserPromptSubmit が受領を残すのを待つ。
  for (const deadline = Date.now() + acceptTimeoutMs; Date.now() < deadline;) {
    const acceptance = readAcceptance(sessionId, record.handoff_id, dir);
    if (acceptance) {
      if (platform !== 'win32' && record.remote_control?.wanted) {
        update({ accepted_at: acceptance.accepted_at, ...captureFields(acceptance),
          successor: { short_id: shortId, session_id: acceptance.successor_session_id } });
        const path = findSuccessorTranscriptPath(record);
        const entries = path ? readTranscriptTail(path)?.entries ?? [] : [];
        const assistant = entries.findLast(entry => entry?.type === 'assistant');
        if (assistant?.isApiErrorMessage) {
          rmSync(acceptancePath(sessionId, dir), { force: true });
          return update({ state: nextState(MACHINE, 'launched', 'FAIL'), error_code: assistant.error === 'authentication_failed'
            ? 'handoff_successor_authentication_failed' : 'handoff_successor_api_failed',
            remote_control: { ...record.remote_control, state: 'failed' } });
        }
        const url = readTerminalRemoteControl(acceptance.successor_session_id, { env: successorEnv(env) });
        if (url) update({ remote_control: { ...record.remote_control, state: 'registered', url } });
        if (!url || !assistant || typeof assistant.message?.model !== 'string' || !assistant.message.model || assistant.message.model === '<synthetic>') {
          await delay(pollMs);
          continue;
        }
      }
      rmSync(acceptancePath(sessionId, dir), { force: true });
      return update({ state: nextState(MACHINE, 'launched', 'ACCEPTED'), error_code: null, accepted_at: acceptance.accepted_at,
        ...captureFields(acceptance),
        successor: { short_id: shortId, session_id: acceptance.successor_session_id } });
    }
    await delay(pollMs);
  }
  return update({ state: nextState(MACHINE, 'launched', 'DELIVERY_UNCONFIRMED'), error_code: record.accepted_at
    ? 'handoff_successor_readiness_unconfirmed' : 'handoff_delivery_unconfirmed' });
}

/** `claude agents --json --all` から、その後継（裏の会話）の行を読む。読めない時は null。 */
function readBackgroundAgent(shortId, { spawn, env }) {
  const listed = spawn('claude', ['agents', '--json', '--all'], { env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (listed.error || listed.status !== 0) return null;
  try { return JSON.parse(listed.stdout).find(agent => agent?.id === shortId && agent.kind === 'background') ?? null; }
  catch { return null; }
}

// 終わったターンの最後の assistant の行が持つ `stop_reason`。道具を呼んだ行（`tool_use`）と、途中で切れた行は含めない。
const FINISHED_STOP_REASONS = new Set(['end_turn', 'stop_sequence']);
// 後継の transcript は、末尾だけ読む。ターンの終わりの行は、最後の発言とその後の数行（hook のまとめ、題、保留の知らせ）にある。
const TRANSCRIPT_TAIL_BYTES = 1024 * 1024;

/** transcript の末尾の行を読む。途中から始まる最初の行は捨てる。読めない時は null。 */
function readTranscriptTail(transcriptPath, bytes = TRANSCRIPT_TAIL_BYTES) {
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    const read = readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8', 0, read).split('\n');
    if (start > 0) lines.shift();
    const entries = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line)); } catch { /* 書いている途中の最後の行 */ }
    }
    return { size, entries };
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/**
 * 後継の transcript が、終わったターンで止まっているか（ADR 0050）。
 *
 * 止まっている時は、その時の transcript の大きさを返す。呼ぶ側は、続けて2回同じ値が返った時だけ「動いていない」と見る。
 * 止まっていない時（最後の発言が利用者の指示・道具の結果・道具を呼んだ assistant、または順番待ちの指示が残っている）と、
 * 読めない時は null。会話の本文は読まない（行の種類と `stop_reason` だけを見る）。
 */
export function readFinishedTurnMark(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
  const tail = readTranscriptTail(transcriptPath);
  if (!tail) return null;
  const entries = tail.entries.filter(entry => entry && typeof entry === 'object' && entry.isSidechain !== true);
  const last = entries.findLastIndex(entry => entry.type === 'user' || entry.type === 'assistant');
  if (last < 0) return null;
  const { type, message } = entries[last];
  if (type !== 'assistant' || !FINISHED_STOP_REASONS.has(message?.stop_reason)) return null;
  if (Array.isArray(message.content) && message.content.some(block => block?.type === 'tool_use')) return null;
  // ターンの終わりの後に積まれた指示（`enqueue`）が、取り出されても消されてもいない。次のターンがすぐ始まる。
  let queued = 0;
  for (const entry of entries.slice(last + 1)) {
    if (entry.type !== 'queue-operation') continue;
    if (entry.operation === 'enqueue') queued += 1;
    else if (entry.operation === 'dequeue' || entry.operation === 'remove') queued = Math.max(0, queued - 1);
  }
  return queued > 0 ? null : tail.size;
}

export async function launchClaudeDesktopOpen(sessionId, { dir = claudeAutoHandoffDir() } = {}) {
  if (!validSessionId(sessionId)) throw new ClaudeHandoffError('auto_handoff_session_id_invalid');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log = openSync(join(dir, `${sessionId}.desktop.log`), 'a', 0o600);
  try {
    const child = spawnPortable(process.execPath,
      [CLI_PATH, 'auto-handoff', 'desktop-open', '--host', 'claude', '--operation', sessionId, '--json'],
      { detached: true, stdio: ['ignore', log, log], windowsHide: true });
    await new Promise((resolveSpawn, reject) => { child.once('spawn', resolveSpawn); child.once('error', reject); });
    child.unref();
    return child.pid;
  } finally { closeSync(log); }
}

/**
 * 後継の Stop hook から呼ぶ。Claude Desktop で開く引き継ぎの後継が、ターンを終えた。
 * その会話を Desktop へ移す process を起動する。対象でない会話と、移す処理が無効（既定）の時は何もしない（null）。
 * `transcriptPath` は、その後継の transcript（Stop の payload の値）。移す process が、ターンが終わっているかを読む（ADR 0050）。
 *
 * @returns {Promise<string|null>} 起動した時は、その引き継ぎ ID
 */
export async function requestClaudeDesktopOpen({ sessionId, transcriptPath = null, dir = claudeAutoHandoffDir(), launch = launchClaudeDesktopOpen, env = process.env }) {
  if (!validSessionId(sessionId)) return null;
  // 既定では移さない。0.16.21 までの版が「移す」と記録した引き継ぎの後継も、利用者が有効にしていなければ移さない（ADR 0051）。
  if (desktopOpenMode(env) === 'off') return null;
  // この会話自身が引き継ぎの途中なら、作業は次の後継が続ける。移すのは、最後に作業を終えた後継だけ。
  if (readJson(recordPath(sessionId, dir))) return null;
  const waiting = listClaudeAutoHandoffs({ dir }).filter(item => item.desktop?.wanted && !item.desktop.state);
  // 受領を確かめられなかった引き継ぎ（unknown）は、後継の session id が記録に無い。その後継がターンを終えたなら、
  // 後継は動いている。裏の会話のまま残さず、同じように Desktop へ移す（ADR 0049）。
  // 1回目の Stop で session id を記録へ入れるので、移せずに戻った後の Stop は、その id で同じ記録を見つける。
  const record = waiting.find(item => item.state === 'sent' && item.successor?.session_id === sessionId) ??
    waiting.find(item => item.state === 'unknown' && typeof item.successor?.short_id === 'string' &&
      (item.successor.session_id ? item.successor.session_id === sessionId : sessionId.startsWith(item.successor.short_id)));
  if (!record) return null;
  const successor = { ...record.successor, session_id: sessionId };
  if (typeof transcriptPath === 'string' && transcriptPath) successor.transcript_path = transcriptPath;
  updateRecord(record.source_session_id, { successor, desktop: { ...record.desktop, state: 'requested', error_code: null } }, { dir });
  try { await launch(record.source_session_id, { dir }); }
  catch {
    updateRecord(record.source_session_id, { desktop: { ...record.desktop, state: 'failed', error_code: 'desktop_open_start_failed' } }, { dir });
    return null;
  }
  return record.handoff_id;
}

/**
 * 作業を終えた後継を、Claude Desktop へ移して開く。
 *
 * Claude Code は、裏で動いている会話（作業中も、手すきも）を Desktop へ移さない。手すきになるのを待って
 * `claude stop` で止め、`claude --desktop --resume <session id>` で開く。この命令は出力が端末でないと動かないので、
 * 擬似端末（macOS）か新しい console（Windows）の中で呼ぶ。後継がまた動き出した時は止めずに戻り、次の Stop でやり直す。
 *
 * ほかの会話から届いた文を Claude Code が保留している後継は、ターンを終えても手すき（`idle`）にならず、
 * `waiting`（`permission prompt`）のままになる。この時は transcript を読み、終わったターンで止まっていれば同じように移す。
 * 保留されている文は、止める時に消える（ADR 0050）。道具の許可を本当に待っている会話（ターンの途中）は移さない。
 */
export async function runClaudeDesktopOpen(sourceSessionId, {
  dir = claudeAutoHandoffDir(),
  env = process.env,
  spawn = spawnPortableSync,
  pty = runWithPty,
  idleTimeoutMs = 120_000,
  // 一覧を読むたびに `claude agents` を起こす（Windows では pwsh 経由）。手すきは急いで知る必要が無いので、間を空ける。
  pollMs = 3_000,
} = {}) {
  let record = readClaudeAutoHandoff(sourceSessionId, dir);
  if (!record) throw new ClaudeHandoffError('handoff_not_found');
  if (record.desktop?.state !== 'requested') return record;
  const set = fields => { record = updateRecord(sourceSessionId, { desktop: { ...record.desktop, ...fields } }, { dir }); return record; };
  const { short_id: shortId, session_id: successorId, transcript_path: successorTranscript } = record.successor ?? {};
  if (!shortId || !validSessionId(successorId)) return set({ state: 'failed', error_code: 'desktop_open_successor_unknown' });
  const childEnv = successorEnv(env);

  let idle = false;
  let finishedMark = null;
  for (const deadline = Date.now() + idleTimeoutMs; Date.now() < deadline;) {
    // 後継がさらに引き継ぎを始めた。作業は次の後継が続けるので、この会話は移さない。
    if (readJson(recordPath(successorId, dir))) return set({ state: 'superseded' });
    const agent = readBackgroundAgent(shortId, { spawn, env: childEnv });
    if (agent?.status === 'idle') { idle = true; break; }
    // 保留の文を持つ後継は、作業中もターンの後も `waiting` を返す。transcript が終わったターンで止まっていて、
    // 次に見た時も同じ大きさなら、手すきと同じに扱う。1回だけでは決めない（指示が届いた直後は、その行がまだ無い）。
    const mark = agent?.status === 'waiting' && agent.state !== 'working' ? readFinishedTurnMark(successorTranscript) : null;
    if (mark !== null && mark === finishedMark) { idle = true; break; }
    finishedMark = mark;
    await delay(pollMs);
  }
  // 手すきにならない（次のターンが始まった、一覧を読めない）。止めずに戻り、次の Stop でやり直す。
  if (!idle) return set({ state: null });

  const stopped = spawn('claude', ['stop', shortId], { env: childEnv, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (stopped.error || stopped.status !== 0) return set({ state: 'failed', error_code: 'desktop_open_stop_failed' });
  const opened = pty('claude', ['--desktop', '--resume', successorId], { cwd: record.project_path, env: childEnv, timeout: 60_000 });
  const output = normalizeTerminalText(`${opened?.stdout ?? ''}${opened?.stderr ?? ''}`);
  // Windows は新しい console の中で動かすので、出た文を読めない。終了 code で成否を見る。
  const announced = opened?.outputUnavailable || output.includes(`Opening session ${successorId}`);
  if (!opened || opened.error || opened.status !== 0 || !announced) {
    // 理由を端末内のログに残す（命令の出力だけ。会話の中身は含まれない）。
    process.stderr.write(`[auto-handoff] claude --desktop --resume exit=${opened?.status ?? 'unsupported'} output=${JSON.stringify(output.slice(-400))}\n`);
    return set({ state: 'failed', error_code: opened ? 'desktop_open_failed' : 'desktop_open_platform_unsupported' });
  }
  return set({ state: 'opened', error_code: null, opened_at: Date.now() });
}
