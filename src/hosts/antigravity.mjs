import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { openDb } from '../db.mjs';
import { sameProjectPath } from '../project-path.mjs';
import { markForkSessionFromEnv } from '../session-kind.mjs';
import { TURN_START_PROMPT } from '../turn-start.mjs';
import { logHookFailure } from '../hook-failure-log.mjs';
import { recordRuntimeErrorBestEffort } from '../runtime-error-store.mjs';
import { ANTIGRAVITY_HOST, ANTIGRAVITY_SESSION_PREFIX, isAntigravitySessionId } from './identity.mjs';

const CONVERSATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SUCCESS_REASONS = new Set(['NO_TOOL_CALL', 'model_stop']);

function latestTurn(transcript) {
  let user;
  let assistant;
  for (const line of transcript.split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row?.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT') {
      user = row;
      assistant = undefined;
    } else if (user && row?.type === 'PLANNER_RESPONSE' && row.source === 'MODEL') {
      assistant = row;
    }
  }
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
  return { number: user.step_index + 1, prompt, answer: assistant.content, userAt, assistantAt };
}

export function captureAntigravityStop(payload, { env = process.env } = {}) {
  if (!payload || (payload.hookEventName && payload.hookEventName !== 'Stop')) {
    throw new Error('E_ANTIGRAVITY_INPUT');
  }
  const { conversationId, transcriptPath, workspacePaths, cwd, terminationReason } = payload;
  if (!SUCCESS_REASONS.has(terminationReason)) return;
  const project = cwd ?? workspacePaths?.[0];
  if (typeof conversationId !== 'string' || !CONVERSATION_ID.test(conversationId) ||
      typeof transcriptPath !== 'string' || !isAbsolute(transcriptPath) ||
      typeof project !== 'string' || !isAbsolute(project) ||
      !Array.isArray(workspacePaths) || !workspacePaths.some(path =>
        typeof path === 'string' && isAbsolute(path) && sameProjectPath(path, project))) {
    throw new Error('E_ANTIGRAVITY_INPUT');
  }
  const logs = dirname(transcriptPath);
  const systemGenerated = dirname(logs);
  // ACP 1.5.20 supplies transcript_full.jsonl; the public hook contract names transcript.jsonl.
  if (!['transcript.jsonl', 'transcript_full.jsonl'].includes(basename(transcriptPath)) || basename(logs) !== 'logs' ||
      basename(systemGenerated) !== '.system_generated' ||
      basename(dirname(systemGenerated)) !== conversationId || !statSync(transcriptPath).isFile()) {
    throw new Error('E_ANTIGRAVITY_TRANSCRIPT');
  }
  const turn = latestTurn(readFileSync(transcriptPath, 'utf8'));
  if (!turn) return;

  const db = openDb();
  let active = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    active = true;
    const sessionId = `${ANTIGRAVITY_SESSION_PREFIX}${conversationId}`;
    db.prepare(`INSERT INTO sessions (session_id, project_path, created_at, updated_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO NOTHING`)
      .run(sessionId, project, turn.userAt, turn.assistantAt);
    const session = db.prepare('SELECT project_path FROM sessions WHERE session_id = ?').get(sessionId);
    if (!sameProjectPath(session.project_path, project)) throw new Error('E_ANTIGRAVITY_PROJECT');
    if (markForkSessionFromEnv(db, sessionId, project, env, turn.userAt) === 'main_records_exist') {
      throw new Error('E_ANTIGRAVITY_FORK');
    }
    const insert = db.prepare(`INSERT INTO bodies
        (session_id, origin_session_id, turn_number, role, text, token_count, created_at, turn_start)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, origin_session_id, turn_number, role) DO NOTHING`);
    insert.run(sessionId, sessionId, turn.number, 'user', turn.prompt, Math.round(turn.prompt.length / 4),
      turn.userAt, TURN_START_PROMPT);
    insert.run(sessionId, sessionId, turn.number, 'assistant', turn.answer, Math.round(turn.answer.length / 4),
      turn.assistantAt, null);
    db.prepare('UPDATE sessions SET updated_at = MAX(updated_at, ?) WHERE session_id = ?')
      .run(turn.assistantAt, sessionId);
    db.exec('COMMIT');
  } catch (error) {
    if (active) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
}

export async function runAntigravityHook(args) {
  if (args.length !== 1 || args[0] !== 'stop') {
    // Exit 1, not 2: a hook that exits 2 blocks the host (bin/throughline.mjs).
    console.error('usage: throughline antigravity-hook stop');
    return 1;
  }
  try {
    process.stdin.setEncoding('utf8');
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    captureAntigravityStop(JSON.parse(raw.replace(/^\uFEFF/, '')));
    console.log('{}');
    return 0;
  } catch (error) {
    recordRuntimeErrorBestEffort('HOOK_ANTIGRAVITY_FAILED');
    logHookFailure('HOOK_ANTIGRAVITY_FAILED', error);
    console.error(/^E_ANTIGRAVITY_[A-Z]+$/.test(error.message) ? error.message : 'E_ANTIGRAVITY_CAPTURE');
    return 1;
  }
}

// Antigravity hands off through the read-only context CLI. Its Stop is separate from the shared hooks.
export const antigravityHostAdapter = Object.freeze({
  host: ANTIGRAVITY_HOST,
  matchesSessionId: isAntigravitySessionId,
  completionProjectPath: ({ cwd }) => cwd,
  waitsForStopTranscriptFlush: false,
  rewritesTranscript: false,
  consumesHandoffAtSessionStart: false,
  deliverHandoffInjection: () => ({ delivered: false }),
  resolveCommandPrompt: ({ prompt }) => prompt,
  afterBatonWrite: () => ({ launched: false }),
});
