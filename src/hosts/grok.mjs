/**
 * hosts/grok.mjs — Grok host 境界 (envelope 正規化 + hook adapter)
 *
 * Grok sends Claude-compatible hook commands and may expose both camelCase
 * and snake_case aliases. The reserved GROK_* hook environment binds the
 * host; Throughline normalizes either wire to the Claude snake_case contract
 * and prefixes session ids so they never mix with other host identities.
 *
 * Grok 固有の挙動 (v0.10.0 / ADR 0021):
 *   - UserPromptSubmit stdout はモデルへ渡らないため、引き継ぎ注入は
 *     chat_history.jsonl への直接書き込みで行う
 *   - hook prompt は `<user_query>` 包装のため、裸の slash command 判定には
 *     chat_history の最新 user 発話を使う
 *   - `/tl` 成功後だけ grok-continue で後継の対話 grok を立てる
 *   - Stop hook の transcript flush barrier は Claude transcript 専用のため使わない
 */
import { createHash } from 'node:crypto';
import { readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { GROK_HOST, GROK_SESSION_PREFIX, grokBareSessionId, isGrokSessionId } from './identity.mjs';
import { injectGrokHandoffContext } from '../grok-history-inject.mjs';
import { readTranscript } from '../transcript-reader.mjs';
import { run as runGrokContinue } from '../cli/grok-continue.mjs';
import { loadFlatMachine, nextState } from '../flat-machine.mjs';
import { ensurePrivateDir } from '../private-fs.mjs';
import { dataRoot } from '../storage-roots.mjs';

export { GROK_SESSION_PREFIX, grokBareSessionId };

export function isGrokEnvelope(payload) {
  return payload !== null
    && typeof payload === 'object'
    && typeof payload.sessionId === 'string'
    && payload.sessionId.length > 0
    && typeof payload.hookEventName === 'string'
    && payload.hookEventName.length > 0;
}

export function deriveGrokChatHistoryPath(projectPath, sessionId, { home = homedir() } = {}) {
  const bare = grokBareSessionId(sessionId);
  if (!projectPath || !bare) return null;
  return join(home, '.grok', 'sessions', encodeURIComponent(projectPath), bare, 'chat_history.jsonl');
}

export function normalizeGrokHookPayload(payload, { home = homedir(), force = false, env = {} } = {}) {
  if (!force && !isGrokEnvelope(payload)) return payload;
  const rawSessionId = payload.sessionId ?? payload.session_id ?? env.GROK_SESSION_ID;
  // without an id the row would be keyed `grok:undefined` and mix every such session together (F14)
  if (typeof rawSessionId !== 'string' || !rawSessionId) throw new Error('grok hook payload has no session id');
  const hookEventName = payload.hookEventName ?? payload.hook_event_name ?? env.GROK_HOOK_EVENT;
  const cwd = typeof payload.cwd === 'string' && payload.cwd.length > 0
    ? payload.cwd
    : (typeof payload.workspaceRoot === 'string' ? payload.workspaceRoot : env.GROK_WORKSPACE_ROOT);
  // Live Grok Stop sets transcriptPath to updates.jsonl (sessionUpdate frames,
  // no user/assistant rows). L2 lives in chat_history.jsonl only.
  const transcriptPath = deriveGrokChatHistoryPath(cwd, rawSessionId, { home });
  return {
    ...payload,
    session_id: `${GROK_SESSION_PREFIX}${rawSessionId}`,
    cwd,
    source: payload.source,
    prompt: payload.prompt,
    hook_event_name: hookEventName,
    transcript_path: transcriptPath,
    last_assistant_message: payload.lastAssistantMessage,
  };
}

const CLAIM = loadFlatMachine(new URL('./grok-event-claim.machine.json', import.meta.url));
const CLAIM_NAME = /^[0-9a-f]{64}$/;
const CLAIM_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function removeOldClaims(dir) {
  try {
    for (const name of readdirSync(dir)) {
      if (!CLAIM_NAME.test(name)) continue;
      const path = join(dir, name);
      if (Date.now() - statSync(path).mtimeMs > CLAIM_MAX_AGE_MS &&
          nextState(CLAIM, 'claimed', 'EXPIRE_CLEANUP') === 'absent') rmSync(path, { force: true });
    }
  } catch {
    // Cleanup must never stop the running hook; the next session start tries again.
  }
}

/**
 * Grok can run two of our entries for one event: its own hook file and Claude's settings (ADR 0088).
 * The first process to create the claim file handles the event.
 * @returns {boolean} false only when another process already took this event
 */
export function claimGrokHookEvent(payload, { env = process.env } = {}) {
  const { sessionId, hookEventName, promptId, timestamp } = payload;
  if (!env.GROK_HOOK_EVENT || !sessionId || !timestamp) return true;
  const dir = join(dataRoot({ env }), 'grok-events');
  const key = JSON.stringify([sessionId, hookEventName, promptId ?? null, timestamp]);
  try {
    ensurePrivateDir(dir);
    writeFileSync(join(dir, createHash('sha256').update(key).digest('hex')), '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    // Only an existing claim file skips. A folder that cannot be made (mkdir also says EEXIST) must not lose the event.
    if (!(error.code === 'EEXIST' && error.syscall === 'open')) return true;
    return nextState(CLAIM, 'claimed', 'DUPLICATE') !== 'claimed';
  }
  if (hookEventName === 'session_start') removeOldClaims(dir);
  return nextState(CLAIM, CLAIM.initial, 'CLAIM') === 'claimed';
}

function lastUserPromptText(transcriptPath) {
  const turns = readTranscript(transcriptPath);
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === 'user') return turns[i].content;
  }
  return '';
}

export const grokHostAdapter = Object.freeze({
  host: GROK_HOST,
  matchesSessionId: isGrokSessionId,
  claimHookEvent: claimGrokHookEvent,
  // transcript path も cwd から導くため、hook の cwd がそのまま起動 project である。
  completionProjectPath: ({ cwd }) => cwd,
  // Claude Stop transcript flush barrier は Claude transcript の完了行を待つ機構。
  // Grok の chat_history には適用しない (既存挙動)。
  waitsForStopTranscriptFlush: false,
  // Grok は自動圧縮と巻き戻しで chat_history.jsonl を書き直す。位置だけでは保存済みのターンを見分けられない (ADR 0056)。
  rewritesTranscript: true,
  // Grok は UserPromptSubmit stdout をモデルへ渡さないため chat_history に直接注入する。
  deliverHandoffInjection({ payload, text }) {
    const injected = injectGrokHandoffContext(payload.transcript_path, text);
    return injected.injected
      ? { delivered: true }
      : { delivered: false, reason: `grok chat_history inject skipped: ${injected.reason}` };
  },
  // Grok の hook prompt は `<user_query>` 包装 + skill 本文のため、裸の /tl 判定は
  // chat_history の最新 user 発話へ fallback する。
  resolveCommandPrompt({ prompt, payload, isCommandPrompt }) {
    if (isCommandPrompt(prompt)) return prompt;
    return lastUserPromptText(payload.transcript_path);
  },
  // Grok `/tl` 成功後だけ、源セッションの project_path で後継の対話 grok を立てる。
  consumesHandoffAtSessionStart: false,
  afterBatonWrite({ trigger, sessionId, cwd, continueRun = runGrokContinue }) {
    if (trigger !== 'tl') return { launched: false };
    const code = continueRun(['--session', sessionId], { cwd });
    return { launched: true, exitCode: code };
  },
});
