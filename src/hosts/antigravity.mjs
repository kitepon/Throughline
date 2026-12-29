import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { antigravityHome } from '../host-homes.mjs';
import { openDb } from '../db.mjs';
import { writeBaton } from '../baton.mjs';
import { registerPendingHandoff } from '../pending-handoff.mjs';
import { resolveMergeTarget } from '../session-merger.mjs';
import { runLazyL1Step } from '../l1-step.mjs';
import { extractDetailBlocks, MID_TURN_INPUT_MARK } from '../transcript-reader.mjs';
import { sameProjectPath } from '../project-path.mjs';
import { cloneIdentityFromEnv, markCloneSession, markForkSessionFromEnv, resolveCloneIdentity } from '../session-kind.mjs';
import { TURN_START_PROMPT } from '../turn-start.mjs';
import { logHookFailure } from '../hook-failure-log.mjs';
import { recordRuntimeErrorBestEffort } from '../runtime-error-store.mjs';
import { ANTIGRAVITY_HOST, ANTIGRAVITY_SESSION_PREFIX, isAntigravitySessionId } from './identity.mjs';

const CONVERSATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SUCCESS_REASONS = new Set(['NO_TOOL_CALL', 'model_stop']);

const isPlanner = (row) => row?.type === 'PLANNER_RESPONSE' && row.source === 'MODEL';
const isAnswerText = (row) => row.status === 'DONE' && typeof row.content === 'string' && Boolean(row.content.trim());

/**
 * The answers of one user input: every completed text without a tool call, and the last response even with one
 * once another input follows. In the last group of the log that last one may still be narration of running work.
 */
function groupAnswers({ rows }, final) {
  const planners = rows.filter(isPlanner);
  return planners.filter((row) => isAnswerText(row) &&
    (!row.tool_calls?.length || (final && row === planners.at(-1))));
}

function promptOf({ user }) {
  if (typeof user.content !== 'string') return '';
  const wrapped = /^<USER_REQUEST>\r?\n([\s\S]*)\r?\n<\/USER_REQUEST>(?:\r?\n|$)/.exec(user.content);
  return wrapped?.[1] ?? user.content;
}

/** The turn closed by the last of these groups, or null while they stay open (no answer yet). */
function closeTurn(groups, finalLast) {
  const { user } = groups.at(-1);
  if (user.status !== 'DONE' || !Number.isSafeInteger(user.step_index) || user.step_index < 0 ||
      user.step_index >= Number.MAX_SAFE_INTEGER) return null;
  const answers = groups.flatMap((group, i) => groupAnswers(group, finalLast || i < groups.length - 1));
  const prompt = groups.map(promptOf).filter((text) => text.trim()).join(`\n\n${MID_TURN_INPUT_MARK}\n`);
  const userAt = Date.parse(user.created_at);
  const assistantAt = Date.parse(answers.at(-1)?.created_at);
  if (!prompt || !Number.isFinite(userAt) || !Number.isFinite(assistantAt)) return null;
  // The number and times are those of the closing input, so stored turns keep theirs.
  return { number: user.step_index + 1, prompt, answer: answers.map((row) => row.content).join('\n\n'), userAt,
    assistantAt, groups: groups.map((group) => group.rows) };
}

/** A transcript as closed turns, the groups still open at the end, and the rows before the first input. */
function readTurns(transcript) {
  const groups = [];
  const leading = [];
  for (const line of transcript.split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row?.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT') groups.push({ user: row, rows: [] });
    (groups.at(-1)?.rows ?? leading).push(row);
  }
  const turns = [];
  let open = [];
  for (const [i, group] of groups.entries()) {
    open.push(group);
    const turn = closeTurn(open, i < groups.length - 1);
    if (turn) {
      turns.push(turn);
      open = [];
    }
  }
  return { turns, open, leading };
}

/** All closed turns of a transcript, in order. A message that joins a working turn is part of that turn. */
export function parseAntigravityTurns(transcript) {
  return readTurns(transcript).turns;
}

/**
 * Antigravity keeps the whole text of a large, truncated or background output only in steps/<n>/output.txt.
 * The path is built from the conversation folder and the step number, never from text a tool printed.
 */
function withStepOutput(text, row, { stepsDir, read, unreadable }) {
  if (typeof text !== 'string' || !Number.isSafeInteger(row.step_index) || row.step_index < 0) return text;
  const path = join(stepsDir, String(row.step_index), 'output.txt');
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return text;
    const whole = readFileSync(path, 'utf8');
    read?.({ path, size: stat.size, mtimeMs: stat.mtimeMs });
    return text.includes(whole.trim()) ? text : `${text}\n\n${whole}`;
  } catch (error) {
    if (error.code !== 'ENOENT') unreadable(error); // this row keeps its log text; the others go on
    return text;
  }
}

const imageBlocks = (row) => (Array.isArray(row?.media) ? row.media : [])
  .filter((item) => typeof item?.mime_type === 'string' && item.mime_type.startsWith('image/'))
  .map(() => ({ type: 'image' }));

// One MODEL/GENERIC row follows each tool call of a PLANNER_RESPONSE, in call order (ADR 0082).
// The rows are reshaped to the shared transcript entries so L3 uses one extractor.
function toolEntries(rows, conversationId, output) {
  const pending = [];
  return rows.flatMap((row) => {
    const uuid = `agy:${conversationId}:${row?.step_index}`;
    const images = imageBlocks(row);
    const imageEntry = images.length ? [{ type: 'user', uuid, message: { content: images } }] : [];
    if (row?.type === 'SYSTEM_MESSAGE') {
      // Throughline's own handoff injection is already memory; storing it again would duplicate it.
      if (typeof row.content !== 'string' || row.content.includes('## Throughline:')) return imageEntry;
      return [{ type: 'attachment', uuid, attachment: { type: 'system_message', content: row.content } }, ...imageEntry];
    }
    if (row?.source !== 'MODEL') return imageEntry;
    if (row.type === 'PLANNER_RESPONSE') {
      const calls = (row.tool_calls ?? []).map((call, index) => {
        const id = `${uuid}:${index}`;
        pending.push(id);
        return { type: 'tool_use', id, name: call.name, input: call.args };
      });
      const thinking = row.thinking ? [{ type: 'thinking', thinking: row.thinking }] : [];
      return [{ type: 'assistant', uuid, message: { content: [...thinking, ...calls] } }, ...imageEntry];
    }
    if (row.type !== 'GENERIC' || pending.length === 0) return imageEntry;
    return [{ type: 'user', uuid, message: { content: [
      { type: 'tool_result', tool_use_id: pending.shift(), content: withStepOutput(row.content ?? row.error ?? '', row, output) },
      ...images,
    ] } }];
  });
}

/** L3 rows of one turn. Results are paired with calls per input, so a lost result does not shift the next one. */
function toolBlocks(turn, conversationId, output) {
  const entries = turn.groups.flatMap((rows) => toolEntries(rows, conversationId, output));
  return extractDetailBlocks(entries, { turnNumber: turn.number });
}

const tokensOf = (text) => Math.round((text?.length ?? 0) / 4);
const stepsDirOf = (logs) => join(dirname(logs), 'steps');
const brainLogs = (conversationId) => join(antigravityHome(), 'brain', conversationId, '.system_generated', 'logs');
const logIn = (logs) => ['transcript_full.jsonl', 'transcript.jsonl'].map((name) => join(logs, name)).find(existsSync) ?? null;

/**
 * Insert missing turns and grow stored ones; the caller holds the write transaction. A stored text is replaced only
 * by a text that contains it, so memory is never replaced by less (an overlapping capture may hold an older read).
 */
function storeBodies(db, { target, sessionId, turns }) {
  const insert = db.prepare(`INSERT INTO bodies
      (session_id, origin_session_id, turn_number, role, text, token_count, created_at, turn_start)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, origin_session_id, turn_number, role) DO NOTHING`);
  const update = db.prepare(`UPDATE bodies SET text = ?, token_count = ?
    WHERE session_id = ? AND origin_session_id = ? AND turn_number = ? AND role = ?`);
  const stored = new Map(db.prepare('SELECT turn_number, role, text FROM bodies WHERE session_id = ? AND origin_session_id = ?')
    .all(target, sessionId).map((row) => [`${row.turn_number}:${row.role}`, row.text]));
  const inserted = new Set();
  const updated = new Set();
  for (const turn of turns) {
    const rows = [['user', turn.prompt, turn.userAt, TURN_START_PROMPT], ['assistant', turn.answer, turn.assistantAt, null]]
      .map(([role, text, at, start]) => ({ role, text, at, start, have: stored.get(`${turn.number}:${role}`) }));
    const grows = rows.every((row) => row.have === undefined || row.text.includes(row.have));
    const known = rows.some((row) => row.have !== undefined);
    // Equal rows are not written: a no-op insert still costs write-lock time and advances sqlite_sequence.
    for (const row of rows) {
      if (row.have === undefined) {
        insert.run(target, sessionId, turn.number, row.role, row.text, tokensOf(row.text), row.at, row.start);
      } else if (grows && row.have !== row.text) {
        // created_at stays: `detail <time>` finds rows by it.
        update.run(row.text, tokensOf(row.text), target, sessionId, turn.number, row.role);
      } else continue;
      (known ? updated : inserted).add(turn.number);
    }
  }
  return { inserted, updated };
}

/**
 * Add the missing L3 rows of every turn and grow stored tool outputs that lack their step file's text. Files are
 * read and compared before the write transaction; nothing is written when nothing is missing.
 */
function storeToolRows(db, { target, sessionId, conversationId, turns, output }) {
  const ids = new Map(db.prepare('SELECT source_id, id FROM details WHERE session_id = ? AND origin_session_id = ?')
    .all(target, sessionId).map((row) => [row.source_id, row.id]));
  const storedOutput = db.prepare('SELECT output_text FROM details WHERE id = ?');
  const writes = [];
  for (const turn of turns) {
    for (const block of toolBlocks(turn, conversationId, output)) {
      const id = ids.get(block.source_id);
      if (id !== undefined) {
        if (block.kind !== 'tool_output') continue;
        const have = storedOutput.get(id).output_text ?? '';
        if (have === block.output_text || !block.output_text?.includes(have)) continue;
      }
      writes.push({ id, turn, block });
    }
  }
  const changed = new Set();
  if (writes.length === 0) return changed;
  const insert = db.prepare(`INSERT OR IGNORE INTO details
      (session_id, origin_session_id, turn_number, tool_name, input_text, output_text,
       token_count, created_at, kind, source_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const grow = db.prepare(`UPDATE details SET output_text = ?, token_count = ?
    WHERE id = ? AND instr(?, COALESCE(output_text, '')) > 0`);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const { id, turn, block } of writes) {
      const tokens = tokensOf(`${block.input_text ?? ''}${block.output_text ?? ''}`);
      const result = id === undefined
        ? insert.run(target, sessionId, turn.number, block.tool_name, block.input_text, block.output_text, tokens,
          turn.assistantAt, block.kind, block.source_id)
        : grow.run(block.output_text, tokens, id, block.output_text);
      if (Number(result.changes) > 0) changed.add(turn.number);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return changed;
}

const logUnreadableStep = (error) => logHookFailure('HOOK_ANTIGRAVITY_STEP_OUTPUT',
  new Error(`step output unreadable: ${error.code ?? error.name}`));

/** Turns with user text or tool calls that capture does not store (throughline captured). */
function uncapturedOf({ open, leading }) {
  const toolCallCount = (rows) => rows.reduce((sum, row) => sum + (isPlanner(row) ? row.tool_calls?.length ?? 0 : 0), 0);
  const uncaptured = { turns: 0, user_inputs: 0, tool_calls: 0 };
  if (leading.some((row) => row?.source === 'MODEL')) {
    uncaptured.turns += 1;
    uncaptured.tool_calls += toolCallCount(leading);
  }
  for (const group of open) {
    const input = promptOf(group).trim() ? 1 : 0;
    const calls = toolCallCount(group.rows);
    if (!input && !calls) continue;
    uncaptured.turns += 1;
    uncaptured.user_inputs += input;
    uncaptured.tool_calls += calls;
  }
  return uncaptured;
}

// conversation_summaries.db has no published interface: this is the only, read-only, access to it.
// A missing file, table or column means no evidence.
function conversationMeta(conversationId) {
  let db;
  try {
    db = new DatabaseSync(join(antigravityHome(), 'conversation_summaries.db'), { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const row = db.prepare(`SELECT workspace_uris, parent_conversation_id, spawner_conversation_id, step_count
      FROM conversation_summaries WHERE conversation_id = ?`).get(conversationId);
    if (!row) return null;
    let workspaces = [];
    try {
      workspaces = JSON.parse(row.workspace_uris).map((uri) => fileURLToPath(uri));
    } catch { /* an unreadable list proves no workspace */ }
    return {
      workspaces,
      subagent: Boolean(row.parent_conversation_id || row.spawner_conversation_id),
      zeroSteps: Number(row.step_count) === 0,
    };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** The rows capture should have produced from this conversation's log (throughline captured). */
export function antigravityCaptureSource(conversationId) {
  const logs = brainLogs(conversationId);
  const path = logIn(logs);
  return {
    path,
    meta: () => conversationMeta(conversationId),
    read() {
      const parsed = readTurns(readFileSync(path, 'utf8'));
      const files = [];
      const output = { stepsDir: stepsDirOf(logs), read: (file) => files.push(file),
        unreadable: (error) => { throw error; } };
      const bodies = [];
      const details = [];
      for (const turn of parsed.turns) {
        bodies.push({ turnNumber: turn.number, role: 'user', text: turn.prompt },
          { turnNumber: turn.number, role: 'assistant', text: turn.answer });
        for (const block of toolBlocks(turn, conversationId, output)) {
          details.push({ kind: block.kind, inputText: block.input_text, outputText: block.output_text,
            sourceId: block.source_id });
        }
      }
      return { bodies, details, uncaptured: uncapturedOf(parsed), files, matchBySourceId: true };
    },
  };
}

/**
 * The Stop hook's store step for a conversation already in the database (`throughline antigravity-capture`): no new
 * session, baton, L1 summary or updated_at. Identity comes from the stored row, never from this environment.
 */
export function recaptureAntigravity(conversationId) {
  const logs = brainLogs(conversationId);
  const sessionId = `${ANTIGRAVITY_SESSION_PREFIX}${conversationId}`;
  const db = openDb();
  try {
    const counts = (status, inserted = 0, updated = 0) => ({ status, inserted, updated });
    if (!db.prepare('SELECT 1 FROM sessions WHERE session_id = ?').get(sessionId)) return counts('not_recorded');
    const path = logIn(logs);
    if (!path) return counts('source_missing');
    let turns;
    try {
      turns = readTurns(readFileSync(path, 'utf8')).turns;
    } catch {
      throw new Error('E_ANTIGRAVITY_TRANSCRIPT');
    }
    let bodies;
    let target;
    db.exec('BEGIN IMMEDIATE');
    try {
      ({ target } = resolveMergeTarget(db, sessionId));
      bodies = storeBodies(db, { target, sessionId, turns });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const tools = storeToolRows(db, { target, sessionId, conversationId, turns,
      output: { stepsDir: stepsDirOf(logs), unreadable: logUnreadableStep } });
    const updated = new Set([...bodies.updated, ...tools].filter((number) => !bodies.inserted.has(number)));
    return counts('captured', bodies.inserted.size, updated.size);
  } finally {
    db.close();
  }
}

function projectOf({ conversationId, workspacePaths, cwd }) {
  const project = cwd ?? workspacePaths?.[0];
  if (typeof conversationId !== 'string' || !CONVERSATION_ID.test(conversationId) ||
      typeof project !== 'string' || !isAbsolute(project) ||
      !Array.isArray(workspacePaths) || !workspacePaths.some(path =>
        typeof path === 'string' && isAbsolute(path) && sameProjectPath(path, project))) {
    throw new Error('E_ANTIGRAVITY_INPUT');
  }
  return project;
}

/**
 * SessionStart of a new conversation: consume the baton and return the handoff text, or null.
 * A subagent, a fork and a replayed event get nothing (ADR 0082).
 */
export async function startAntigravityConversation(payload, { env = process.env, now = Date.now() } = {}) {
  if (!payload || (payload.hookEventName && payload.hookEventName !== 'SessionStart')) {
    throw new Error('E_ANTIGRAVITY_INPUT');
  }
  const project = projectOf(payload);
  const { conversationId, rootConversationId } = payload;
  if (rootConversationId && rootConversationId !== conversationId) return null;
  cloneIdentityFromEnv(env); // 不正な clone の印は、何かを書く前に失敗させる
  // Imported here: the executor reaches hosts/index.mjs, which imports this file.
  const { executeFirstPromptHandoff } = await import('../handoff-executor.mjs');
  const sessionId = `${ANTIGRAVITY_SESSION_PREFIX}${conversationId}`;
  const db = openDb();
  try {
    const clone = resolveCloneIdentity(db, sessionId, env);
    const inserted = db.prepare(`INSERT INTO sessions (session_id, project_path, created_at, updated_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO NOTHING`).run(sessionId, clone?.projectPath ?? project, now, now);
    if (clone) {
      markCloneSession(db, sessionId, clone);
      return null;
    }
    if (Number(inserted.changes) === 0) return null;
    if (markForkSessionFromEnv(db, sessionId, project, env, now) === 'marked') return null;
    registerPendingHandoff(db, { sessionId, projectPath: project, source: 'startup', now });
    return executeFirstPromptHandoff(db, { sessionId, projectPath: project, now }).injectionText || null;
  } finally {
    db.close();
  }
}

export function captureAntigravityStop(payload, { env = process.env } = {}) {
  if (!payload || (payload.hookEventName && payload.hookEventName !== 'Stop')) {
    throw new Error('E_ANTIGRAVITY_INPUT');
  }
  const { conversationId, transcriptPath, terminationReason, lastUserInput } = payload;
  cloneIdentityFromEnv(env);
  // The baton is the user's intent, so it is written even when the /tl turn itself failed (ADR 0082).
  if (typeof lastUserInput === 'string' && /^\/tl(\s|$)/.test(lastUserInput.trim())) {
    const projectPath = projectOf(payload);
    const db = openDb();
    try {
      const sessionId = `${ANTIGRAVITY_SESSION_PREFIX}${conversationId}`;
      if (!resolveCloneIdentity(db, sessionId, env)) writeBaton(db, { projectPath, sessionId });
    } finally {
      db.close();
    }
  }
  if (!SUCCESS_REASONS.has(terminationReason)) return;
  const project = projectOf(payload);
  if (typeof transcriptPath !== 'string' || !isAbsolute(transcriptPath)) throw new Error('E_ANTIGRAVITY_INPUT');
  const logs = dirname(transcriptPath);
  const systemGenerated = dirname(logs);
  // ACP 1.5.20 supplies transcript_full.jsonl; the public hook contract names transcript.jsonl.
  if (!['transcript.jsonl', 'transcript_full.jsonl'].includes(basename(transcriptPath)) || basename(logs) !== 'logs' ||
      basename(systemGenerated) !== '.system_generated' ||
      basename(dirname(systemGenerated)) !== conversationId || !statSync(transcriptPath).isFile()) {
    throw new Error('E_ANTIGRAVITY_TRANSCRIPT');
  }
  const turns = parseAntigravityTurns(readFileSync(transcriptPath, 'utf8'));
  if (turns.length === 0) return;
  const latest = turns.at(-1);

  const db = openDb();
  let active = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    active = true;
    const sessionId = `${ANTIGRAVITY_SESSION_PREFIX}${conversationId}`;
    const clone = resolveCloneIdentity(db, sessionId, env);
    const effectiveProject = clone?.projectPath ?? project;
    db.prepare(`INSERT INTO sessions (session_id, project_path, created_at, updated_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO NOTHING`)
      .run(sessionId, effectiveProject, turns[0].userAt, latest.assistantAt);
    if (clone && markCloneSession(db, sessionId, clone) !== 'marked') throw new Error('E_ANTIGRAVITY_CLONE');
    // A conversation that was handed off keeps talking into its successor's memory.
    const { target } = resolveMergeTarget(db, sessionId);
    const session = db.prepare('SELECT project_path FROM sessions WHERE session_id = ?').get(target);
    if (!sameProjectPath(session.project_path, effectiveProject)) throw new Error('E_ANTIGRAVITY_PROJECT');
    if (markForkSessionFromEnv(db, sessionId, project, env, latest.userAt) === 'main_records_exist') {
      throw new Error('E_ANTIGRAVITY_FORK');
    }
    // An updated turn loses its L1 summary; the lazy step makes one per Stop.
    const dropSummary = db.prepare('DELETE FROM skeletons WHERE session_id = ? AND origin_session_id = ? AND turn_number = ?');
    for (const number of storeBodies(db, { target, sessionId, turns }).updated) dropSummary.run(target, sessionId, number);
    db.prepare('UPDATE sessions SET updated_at = MAX(updated_at, ?) WHERE session_id = ?')
      .run(latest.assistantAt, target);
    db.exec('COMMIT');
    active = false;
    // L2 is committed; a failure below is recorded and the pairs stay.
    try {
      storeToolRows(db, { target, sessionId, conversationId, turns,
        output: { stepsDir: stepsDirOf(logs), unreadable: logUnreadableStep } });
      runLazyL1Step(db, target, effectiveProject, { host: ANTIGRAVITY_HOST });
    } catch (error) {
      recordRuntimeErrorBestEffort('HOOK_ANTIGRAVITY_FAILED');
      logHookFailure('HOOK_ANTIGRAVITY_FAILED', error);
    }
  } catch (error) {
    if (active) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
}

export async function runAntigravityHook(args) {
  if (args.length !== 1 || !['stop', 'session-start'].includes(args[0])) {
    // Exit 1, not 2: a hook that exits 2 blocks the host (bin/throughline.mjs).
    console.error('usage: throughline antigravity-hook <session-start|stop>');
    return 1;
  }
  try {
    process.stdin.setEncoding('utf8');
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const payload = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (args[0] === 'session-start') {
      const text = await startAntigravityConversation(payload);
      if (text) antigravityHostAdapter.deliverHandoffInjection({ text });
      else console.log('{}');
    } else {
      captureAntigravityStop(payload);
      console.log('{}');
    }
    return 0;
  } catch (error) {
    recordRuntimeErrorBestEffort('HOOK_ANTIGRAVITY_FAILED');
    logHookFailure('HOOK_ANTIGRAVITY_FAILED', error);
    console.error(/^E_ANTIGRAVITY_[A-Z]+$/.test(error.message) ? error.message : 'E_ANTIGRAVITY_CAPTURE');
    return 1;
  }
}

// Antigravity has its own hook entry: SessionStart injects the handoff, Stop captures.
export const antigravityHostAdapter = Object.freeze({
  host: ANTIGRAVITY_HOST,
  matchesSessionId: isAntigravitySessionId,
  completionProjectPath: ({ cwd }) => cwd,
  waitsForStopTranscriptFlush: false,
  rewritesTranscript: false,
  consumesHandoffAtSessionStart: true,
  deliverHandoffInjection({ text, stdout = process.stdout }) {
    stdout.write(`${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] })}\n`);
    return { delivered: true };
  },
  resolveCommandPrompt: ({ prompt }) => prompt,
  afterBatonWrite: () => ({ launched: false }),
});
