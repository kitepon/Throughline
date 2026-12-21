import { readFileSync } from 'node:fs';

import { parseCodexRolloutFile } from './codex-rollout-memory.mjs';
import { estimateTokens } from './token-estimator.mjs';
import { DEFAULT_CODEX_CONTEXT_WINDOW_SIZE, createCodexUsageTracker } from './codex-usage-tracker.mjs';

export { DEFAULT_CODEX_CONTEXT_WINDOW_SIZE };

export function readLatestCodexUsage(rolloutPath) {
  if (!rolloutPath) return null;

  let raw;
  try {
    raw = readFileSync(rolloutPath, 'utf8');
  } catch {
    return null;
  }

  const tracker = createCodexUsageTracker();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      tracker.accept(JSON.parse(line));
    } catch {
      continue;
    }
  }
  return tracker.latest;
}

export function estimateCodexUsageFromRollout(rolloutPath, parsedRollout = null) {
  if (!rolloutPath) return null;

  let parsed = parsedRollout;
  if (!parsed) {
    try {
      parsed = parseCodexRolloutFile(rolloutPath);
    } catch {
      return null;
    }
  }

  const text = activeRolloutText(parsed);
  if (!text.trim()) return null;

  return {
    tokens: estimateTokens(text),
    model: 'codex',
    contextWindowSize: DEFAULT_CODEX_CONTEXT_WINDOW_SIZE,
    contextWindowEstimated: true,
    outputTokens: 0,
    estimated: true,
    source: 'codex-rollout-chars-div-4',
  };
}

/** parsedRollout is the parseCodexRolloutFile result of the same file; with it the rollout is not read again. */
export function buildCodexMonitorUsage(rolloutPath, parsedRollout = null) {
  // A tail-only parse holds just the new rows, so its text cannot stand in for the whole rollout.
  if (parsedRollout && !(parsedRollout.tailOnly && !parsedRollout.latestUsage)) {
    return parsedRollout.latestUsage ?? estimateCodexUsageFromRollout(rolloutPath, parsedRollout);
  }
  return readLatestCodexUsage(rolloutPath) ?? estimateCodexUsageFromRollout(rolloutPath);
}

function activeRolloutText(parsed) {
  const chunks = [];
  for (const turn of parsed?.activeTurns ?? []) {
    for (const message of turn.messages ?? []) {
      if (message?.text) chunks.push(message.text);
    }
    for (const detail of turn.details ?? []) {
      if (detail?.input_text) chunks.push(detail.input_text);
      if (detail?.output_text) chunks.push(detail.output_text);
    }
  }
  return chunks.join('\n\n');
}

export const _internal = {
  activeRolloutText,
};
