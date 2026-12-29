import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { antigravityHome } from '../host-homes.mjs';
import { openDb } from '../db.mjs';
import { writeBaton } from '../baton.mjs';
import { registerPendingHandoff } from '../pending-handoff.mjs';
import { resolveMergeTarget } from '../session-merger.mjs';
import { runLazyL1Step } from '../l1-step.mjs';
import { backfillDetails } from '../detail-backfill.mjs';
import { extractDetailBlocks } from '../transcript-reader.mjs';
import { sameProjectPath } from '../project-path.mjs';
import { cloneIdentityFromEnv, markCloneSession, markForkSessionFromEnv, resolveCloneIdentity } from '../session-kind.mjs';
import { TURN_START_PROMPT } from '../turn-start.mjs';
import { logHookFailure } from '../hook-failure-log.mjs';
import { recordRuntimeErrorBestEffort } from '../runtime-error-store.mjs';
import { ANTIGRAVITY_HOST, ANTIGRAVITY_SESSION_PREFIX, isAntigravitySessionId } from './identity.mjs';

const CONVERSATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SUCCESS_REASONS = new Set(['NO_TOOL_CALL', 'model_stop']);

function completedTurn({ user, assistant, rows }) {
  if (user?.status !== 'DONE' || assistant?.status !== 'DONE') return null;
  if (!Number.isSafeInteger(user.step_index) || user.step_index < 0 ||
      user.step_index >= Number.MAX_SAFE_INTEGER ||
      typeof user.content !== 'string' || typeof assistant.content !== 'string') return null;
  const wrapped = /^<USER_REQUEST>\r?\n([\s\S]*)\r?\n<\/USER_REQUEST>(?:\r?\n|$)/.exec(user.content);
  const prompt = wrapped?.[1] ?? user.content;
  const userAt = Date.parse(user.created_at);
  const assistantAt = Date.parse(assistant.created_at);
  if (!prompt.trim() || !assistant.content.trim() || !Number.isFinite(userAt) ||
      !Number.isFinite(assistantAt)) return null;
  return { number: user.step_index + 1, prompt, answer: assistant.content, userAt, assistantAt, rows };
}

/** A transcript as one group per user input, plus the rows before the first input. */
function groupRows(transcript) {
  const groups = [];
  const leading = [];
  let group;
  for (const line of transcript.split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row?.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT') {
      group = { user: row, assistant: undefined, rows: [] };
      groups.push(group);
    } else if (group && row?.type === 'PLANNER_RESPONSE' && row.source === 'MODEL') {
      group.assistant = row;
    }
    (group?.rows ?? leading).push(row);
  }
  return { groups, leading };
}

/** All completed turns of a transcript, in order. */
export function parseAntigravityTurns(transcript) {
  return groupRows(transcript).groups.map(completedTurn).filter(Boolean);
}

const imageBlocks = (row) => (Array.isArray(row?.media) ? row.media : [])
  .filter((item) => typeof item?.mime_type === 'string' && item.mime_type.startsWith('image/'))
  .map(() => ({ type: 'image' }));

// One MODEL/GENERIC row follows each tool call of a PLANNER_RESPONSE, in call order (ADR 0082).
// The rows are reshaped to the shared transcript entries so L3 uses one extractor.
function toolEntries(rows, conversationId) {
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
      { type: 'tool_result', tool_use_id: pending.shift(), content: row.content ?? row.error ?? '' },
      ...images,
    ] } }];
  });
}

const toolCallCount = (rows) => rows.reduce((sum, row) => sum +
  (row?.type === 'PLANNER_RESPONSE' && row.source === 'MODEL' ? row.tool_calls?.length ?? 0 : 0), 0);

/** Turns with user text or tool calls that capture does not store (throughline captured). */
function uncapturedOf({ groups, leading }) {
  const uncaptured = { turns: 0, user_inputs: 0, tool_calls: 0 };
  if (leading.some((row) => row?.source === 'MODEL')) {
    uncaptured.turns += 1;
    uncaptured.tool_calls += toolCallCount(leading);
  }
  for (const group of groups) {
    if (completedTurn(group)) continue;
    const input = typeof group.user.content === 'string' && group.user.content.trim() ? 1 : 0;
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
  const logs = join(antigravityHome(), 'brain', conversationId, '.system_generated', 'logs');
  const path = ['transcript_full.jsonl', 'transcript.jsonl'].map((name) => join(logs, name)).find(existsSync) ?? null;
  return {
    path,
    meta: () => conversationMeta(conversationId),
    read() {
      const parsed = groupRows(readFileSync(path, 'utf8'));
      const bodies = [];
      const details = [];
      for (const turn of parsed.groups.map(completedTurn).filter(Boolean)) {
        bodies.push({ turnNumber: turn.number, role: 'user', text: turn.prompt },
          { turnNumber: turn.number, role: 'assistant', text: turn.answer });
        for (const block of extractDetailBlocks(toolEntries(turn.rows, conversationId), { turnNumber: turn.number })) {
          details.push({ kind: block.kind, inputText: block.input_text, outputText: block.output_text });
        }
      }
      return { bodies, details, uncaptured: uncapturedOf(parsed) };
    },
  };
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
    const insert = db.prepare(`INSERT INTO bodies
        (session_id, origin_session_id, turn_number, role, text, token_count, created_at, turn_start)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, origin_session_id, turn_number, role) DO NOTHING`);
    // Skip turns already stored as a pair: a no-op insert still costs write-lock time and advances sqlite_sequence.
    const captured = new Set(db.prepare(`SELECT turn_number FROM bodies WHERE session_id = ? AND origin_session_id = ?
      GROUP BY turn_number HAVING COUNT(*) >= 2`).all(target, sessionId).map((row) => row.turn_number));
    const inserted = new Set();
    for (const turn of turns) {
      if (captured.has(turn.number)) continue;
      const user = insert.run(target, sessionId, turn.number, 'user', turn.prompt, Math.round(turn.prompt.length / 4),
        turn.userAt, TURN_START_PROMPT);
      insert.run(target, sessionId, turn.number, 'assistant', turn.answer, Math.round(turn.answer.length / 4),
        turn.assistantAt, null);
      if (Number(user.changes) > 0) inserted.add(turn.number);
    }
    db.prepare('UPDATE sessions SET updated_at = MAX(updated_at, ?) WHERE session_id = ?')
      .run(latest.assistantAt, target);
    db.exec('COMMIT');
    active = false;
    // L2 is committed; a failure below is recorded and the pairs stay.
    try {
      backfillDetails(db, {
        targetSessionId: target,
        originSessionId: sessionId,
        turnTuples: turns.map((turn) => ({
          turnNumber: turn.number,
          entries: toolEntries(turn.rows, conversationId),
          createdAt: turn.assistantAt,
          refresh: turn === latest || inserted.has(turn.number),
        })),
      });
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
