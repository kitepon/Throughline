import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';

import { defaultCodexHome, findCodexThreadCandidate } from './codex-thread-index.mjs';
import { estimateTokens } from './token-estimator.mjs';
import { createCodexUsageTracker } from './codex-usage-tracker.mjs';

const DEFAULT_PREVIEW_MAX_CHARS = 8_000;
const MAX_ENTRY_CHARS = 900;
const MAX_RECENT_ENTRIES = 40;

export function buildCodexRolloutTrimSource({
  threadId,
  codexHome = defaultCodexHome(),
  projectPath = process.cwd(),
  previewMaxChars = DEFAULT_PREVIEW_MAX_CHARS,
  sourceReason = 'explicit_codex_thread_rollout',
} = {}) {
  if (typeof threadId !== 'string' || threadId.length === 0) {
    throw new Error('threadId is required');
  }

  const candidate = findCodexThreadCandidate({
    threadId,
    codexHome,
    projectPath,
    requireProjectMatch: true,
  });
  if (!candidate) return null;

  const parsed = parseCodexRolloutFile(candidate.rolloutPath, { includeInFlightTurn: false });
  const memoryPreview = renderCodexRolloutMemoryPreview({
    candidate,
    parsed,
    previewMaxChars,
  });

  return {
    source: 'codex-rollout',
    sourceReason,
    threadId,
    rolloutPath: candidate.rolloutPath,
    projectPath: candidate.cwd ?? projectPath,
    capturedTurns: parsed.activeTurnCount,
    memoryPreview,
    stats: parsed.stats,
    restoreSafety: parsed.restoreSafety,
    contextEstimate: buildCodexContextEstimate(parsed),
  };
}

/** A tail parse met something that needs the whole file (a rollback row, or a tool output whose call is before the cursor). */
export class CodexTailFallback extends Error {}

/**
 * resume = { offset, taskStarted, usageState } parses only bytes [offset, end) from the parser state of a quiescent
 * boundary (no open turn, nothing pending, not after a rollback). The result then holds the turns after that boundary
 * and is marked tailOnly. trackBoundaries adds `boundary`: the last quiescent boundary of this parse, if any.
 * fd / maxBytes read [offset, maxBytes) of an already open file; shortRead marks a file that ended before maxBytes.
 */
export function parseCodexRolloutFile(
  path,
  { includeRestoreIndex = false, includeInFlightTurn = true, resume = null, trackBoundaries = false, fd = null, maxBytes = null } = {},
) {
  const activeTurns = [];
  let openTurn = null;
  let postRollbackTurn = null;
  let afterRollback = false;
  let pendingMessages = [];
  let pendingDetails = [];
  // thinking / image / system は、ターンの区切りや番号を変えない。次に開くターンが受け取る。
  let pendingAux = [];
  const toolNameByCallId = new Map();
  const usageTracker = createCodexUsageTracker(resume?.usageState ?? null);
  let boundary = null;
  const compactedReplacementUserTexts = new Map();
  const rolledBackUserTexts = new Map();
  const resurrectedUserTexts = new Map();
  const stats = {
    parsedRows: 0,
    corruptRows: 0,
    terminatedCorruptRows: 0,
    trailingFragmentCorrupt: false,
    compactedRows: 0,
    compactedReplacementUserMessages: 0,
    taskStarted: 0,
    taskComplete: 0,
    rollbackEvents: 0,
    rolledBackTurns: 0,
    rolledBackUserMessages: 0,
    userMessagesAfterRollback: 0,
    latestRollbackAt: null,
    rollbackTextRetainedInCompacted: 0,
    resurrectedUserMessages: 0,
    injectedDeveloperMessages: 0,
    syntheticContinuationTurns: 0,
    toolInputs: 0,
    toolOutputs: 0,
    skippedMessages: 0,
    inFlightTurnsExcluded: 0,
  };
  if (resume) stats.taskStarted = resume.taskStarted;

  // Boundaries are byte offsets, so a capture reads a Buffer and decodes per line; U+FFFD in the text is an ordinary
  // character there. Callers that track nothing keep the plain string read.
  const range = resume || fd !== null || maxBytes !== null ? readRange(path, fd, resume?.offset ?? 0, maxBytes) : null;
  const raw = range ? range.buffer : trackBoundaries ? readFileSync(path) : readFileSync(path, 'utf8');
  const isBuffer = typeof raw !== 'string';
  const canTrack = trackBoundaries;
  let lineEnd = resume ? resume.offset : 0;
  let stringBytes = 0;
  for (let from = 0; from <= raw.length; ) {
    let to = isBuffer ? raw.indexOf(10, from) : raw.indexOf('\n', from);
    const terminated = to >= 0;
    if (!terminated) to = raw.length;
    const line = isBuffer ? raw.toString('utf8', from, to) : raw.slice(from, to);
    // source_id に使う絶対 byte 位置。tail の読み直しと全体の読み直しで同じになる。
    const lineStart = isBuffer ? (resume ? resume.offset : 0) + from : stringBytes;
    if (!isBuffer) stringBytes += Buffer.byteLength(line) + 1;
    lineEnd = (resume ? resume.offset : 0) + to + 1;
    from = to + 1;
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
      stats.parsedRows++;
    } catch {
      stats.corruptRows++;
      if (terminated) stats.terminatedCorruptRows++;
      else stats.trailingFragmentCorrupt = true;
      continue;
    }
    usageTracker.accept(row);

    const payload = row?.payload;
    if (row?.type === 'compacted') {
      if (resume) throw new CodexTailFallback('compaction after the cursor');
      stats.compactedRows++;
      const userMessages = compactedPayloadToUserMessages(payload, row.timestamp);
      stats.compactedReplacementUserMessages += userMessages.length;
      for (const message of userMessages) {
        incrementTextMap(compactedReplacementUserTexts, message.text);
      }
      continue;
    }

    if (row?.type === 'response_item') {
      const responseMessage = responseItemToConversationMessage(payload, row.timestamp);
      if (responseMessage?.role === 'user') {
        if (stats.rollbackEvents > 0) {
          stats.userMessagesAfterRollback++;
        }
        notePotentialResurrectedUserMessage({
          message: responseMessage,
          compactedReplacementUserTexts,
          rolledBackUserTexts,
          resurrectedUserTexts,
          stats,
        });
      }
      if (responseMessage?.role === 'developer') {
        stats.injectedDeveloperMessages++;
      }
      const sourceBase = typeof payload?.id === 'string' && payload.id ? payload.id : `off:${lineStart}`;
      const detail = responseItemToDetail(payload, row.timestamp, toolNameByCallId, sourceBase);
      const aux = responseItemToAuxDetails(payload, row.timestamp, sourceBase);
      if (openTurn) openTurn.details.push(...aux);
      else if (postRollbackTurn) postRollbackTurn.details.push(...aux);
      else pendingAux.push(...aux);
      if (resume && detail?.kind === 'tool_output' && typeof payload.call_id === 'string' && !toolNameByCallId.has(payload.call_id)) {
        throw new CodexTailFallback('tool output for a call before the cursor');
      }
      if (detail) {
        if (detail.kind === 'tool_input') stats.toolInputs++;
        if (detail.kind === 'tool_output') stats.toolOutputs++;
        if (openTurn) {
          openTurn.details.push(detail);
        } else if (afterRollback) {
          if (!postRollbackTurn) {
            postRollbackTurn = {
              number: `rollout-${stats.parsedRows}`,
              messages: [],
              details: [],
              completedAt: null,
            };
            activeTurns.push(postRollbackTurn);
          }
          postRollbackTurn.details.push(detail);
        } else {
          pendingDetails.push(detail);
        }
      }
      if (responseMessage && responseMessage.role !== 'developer') {
        if (openTurn) {
          appendUniqueMessage(openTurn.messages, responseMessage);
        } else if (afterRollback && responseMessage.role === 'assistant') {
          if (!postRollbackTurn) {
            postRollbackTurn = {
              number: `rollout-${stats.parsedRows}`,
              messages: [],
              details: [],
              completedAt: null,
            };
            activeTurns.push(postRollbackTurn);
          }
          appendUniqueMessage(postRollbackTurn.messages, responseMessage);
        } else {
          appendUniqueMessage(pendingMessages, responseMessage);
        }
      }
      continue;
    }

    if (row?.type !== 'event_msg' || !payload?.type) continue;

    if (payload.type === 'task_started') {
      const pendingSplit = splitPendingMessagesForTaskStart({
        messages: pendingMessages,
        details: pendingDetails,
        syntheticNumber: `rollout-${stats.parsedRows}`,
      });
      const turnAux = pendingAux;
      pendingAux = [];
      if (pendingSplit.syntheticTurn) {
        activeTurns.push(pendingSplit.syntheticTurn);
        stats.syntheticContinuationTurns++;
      }
      const turn = {
        number: stats.taskStarted + 1,
        messages: pendingSplit.currentMessages,
        details: [...turnAux, ...pendingSplit.currentDetails],
        completedAt: null,
      };
      pendingMessages = [];
      pendingDetails = [];
      activeTurns.push(turn);
      openTurn = turn;
      postRollbackTurn = null;
      afterRollback = false;
      stats.taskStarted++;
      continue;
    }

    if (payload.type === 'task_complete') {
      stats.taskComplete++;
      if (openTurn) openTurn.completedAt = parseHostTimestamp(row.timestamp);
      openTurn = null;
      if (canTrack && terminated && pendingMessages.length === 0 && pendingDetails.length === 0 &&
          pendingAux.length === 0 && !postRollbackTurn && !afterRollback) {
        boundary = { offset: lineEnd, turns: activeTurns.length, taskStarted: stats.taskStarted, usageState: usageTracker.state() };
      }
      continue;
    }

    if (payload.type === 'thread_rolled_back') {
      if (resume) throw new CodexTailFallback('rollback after the cursor');
      const count = Math.max(0, Number(payload.num_turns) || 0);
      stats.rollbackEvents++;
      stats.rolledBackTurns += count;
      stats.latestRollbackAt = row.timestamp ?? null;
      const removedTurns = removeRolledBackTurns(activeTurns, count);
      for (const message of removedTurns.flatMap((turn) => turn.messages)) {
        if (message.role !== 'user') continue;
        stats.rolledBackUserMessages++;
        incrementTextMap(rolledBackUserTexts, message.text);
      }
      if (openTurn && !activeTurns.includes(openTurn)) {
        openTurn = null;
      }
      if (postRollbackTurn && !activeTurns.includes(postRollbackTurn)) {
        postRollbackTurn = null;
      }
      pendingMessages = [];
      pendingDetails = [];
      pendingAux = [];
      afterRollback = true;
      boundary = null; // the turns it covered may have just been removed
      continue;
    }

    const message = eventPayloadToMemoryMessage(payload, row.timestamp);
    if (!message) {
      if (payload.type === 'user_message' || payload.type === 'agent_message') {
        stats.skippedMessages++;
      }
      continue;
    }
    if (message.role === 'user') {
      if (stats.rollbackEvents > 0) {
        stats.userMessagesAfterRollback++;
      }
      notePotentialResurrectedUserMessage({
        message,
        compactedReplacementUserTexts,
        rolledBackUserTexts,
        resurrectedUserTexts,
        stats,
      });
    }

    if (openTurn) {
      appendUniqueMessage(openTurn.messages, message);
    } else if (afterRollback && message.role === 'assistant') {
      if (!postRollbackTurn) {
        postRollbackTurn = {
          number: `rollout-${stats.parsedRows}`,
          messages: [],
          details: [],
          completedAt: null,
        };
        activeTurns.push(postRollbackTurn);
      }
      appendUniqueMessage(postRollbackTurn.messages, message);
    } else {
      appendUniqueMessage(pendingMessages, message);
    }
  }

  if (!includeInFlightTurn && openTurn) {
    const index = activeTurns.indexOf(openTurn);
    if (index >= 0) {
      activeTurns.splice(index, 1);
      stats.inFlightTurnsExcluded++;
    }
    openTurn = null;
  }

  if (!includeInFlightTurn && afterRollback && postRollbackTurn) {
    const index = activeTurns.indexOf(postRollbackTurn);
    if (index >= 0) {
      activeTurns.splice(index, 1);
      stats.inFlightTurnsExcluded++;
    }
    postRollbackTurn = null;
  }

  if (pendingMessages.length > 0 || pendingDetails.length > 0) {
    activeTurns.push({
      number: `rollout-${stats.parsedRows}`,
      messages: pendingMessages,
      details: [...pendingAux, ...pendingDetails],
      completedAt: null,
    });
  }

  const restoreSafety = buildRestoreSafetyDiagnostics({
    compactedReplacementUserTexts,
    rolledBackUserTexts,
    resurrectedUserTexts,
    stats,
  });

  return compactNullish({
    activeTurnCount: activeTurns.length,
    activeTurns,
    latestUsage: usageTracker.latest,
    tailOnly: resume ? true : null,
    shortRead: range?.shortRead ? true : null,
    boundary,
    entries: activeTurns.flatMap((turn) =>
      turn.messages.map((message) => ({
        ...message,
        turn: turn.number,
      })),
    ),
    stats,
    restoreSafety,
    _restoreIndex: includeRestoreIndex
      ? {
          compactedReplacementUserTexts,
        }
      : null,
  });
}

function readRange(path, openFd, offset, maxBytes) {
  const fd = openFd ?? openSync(path, 'r');
  try {
    const end = maxBytes ?? fstatSync(fd).size;
    const buffer = Buffer.allocUnsafe(Math.max(0, end - offset));
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, offset + read);
      if (n === 0) break;
      read += n;
    }
    return { buffer: buffer.subarray(0, read), shortRead: read < buffer.length };
  } finally {
    if (openFd === null) closeSync(fd);
  }
}

export function inspectCodexPlannedRollbackRestoreSafety({ rolloutPath, rollbackTurns } = {}) {
  if (typeof rolloutPath !== 'string' || rolloutPath.length === 0) {
    throw new Error('rolloutPath is required');
  }
  if (!Number.isInteger(rollbackTurns) || rollbackTurns < 0) {
    throw new Error('rollbackTurns must be a non-negative integer');
  }

  const parsed = parseCodexRolloutFile(rolloutPath, {
    includeRestoreIndex: true,
    includeInFlightTurn: false,
  });
  const compactedReplacementUserTexts =
    parsed._restoreIndex?.compactedReplacementUserTexts ?? new Map();
  const targetTurns = parsed.activeTurns.slice(
    Math.max(0, parsed.activeTurns.length - rollbackTurns),
  );
  const plannedUserTexts = new Map();
  for (const message of targetTurns.flatMap((turn) => turn.messages)) {
    if (message.role !== 'user') continue;
    incrementTextMap(plannedUserTexts, message.text);
  }

  const retainedTexts = [];
  for (const [text, planned] of plannedUserTexts) {
    const compacted = compactedReplacementUserTexts.get(text);
    if (!compacted) continue;
    retainedTexts.push({
      textPreview: clipDiagnosticText(text),
      plannedRollbackCount: planned.count,
      compactedReplacementCount: compacted.count,
    });
  }

  const risks =
    retainedTexts.length > 0
      ? [
          {
            type: 'planned_rollback_text_retained_in_compacted_replacement_history',
            count: retainedTexts.length,
            message:
              'User text targeted by the planned rollback is already present in compacted.replacement_history and may be restored later.',
          },
        ]
      : [];

  return {
    status: risks.length > 0 ? 'risk' : 'ok',
    rolloutPath,
    plannedRollbackTurns: rollbackTurns,
    activeTurnCount: parsed.activeTurnCount,
    compactedRows: parsed.stats.compactedRows,
    compactedReplacementUserMessages: parsed.stats.compactedReplacementUserMessages,
    plannedRollbackUserMessages: [...plannedUserTexts.values()].reduce(
      (sum, entry) => sum + entry.count,
      0,
    ),
    rollbackTextRetainedInCompacted: retainedTexts.length,
    retainedTexts,
    risks,
  };
}

function compactedPayloadToUserMessages(payload, timestamp) {
  if (!Array.isArray(payload?.replacement_history)) return [];
  return payload.replacement_history
    .filter((item) => item?.type === 'message' && item.role === 'user')
    .map((item) => ({
      time: timestamp ?? null,
      role: 'user',
      text: normalizeUserMessageText(messageContentToText(item.content)),
    }))
    .filter((message) => message.text.length > 0);
}

/** 道具の入出力以外の L3。これだけのターンは番号を持たない。 */
export const CODEX_AUX_DETAIL_KINDS = new Set(['thinking', 'image', 'system']);

const IMAGE_CONTENT_TYPES = new Set(['input_image', 'output_image', 'image']);
const EXCLUDED_SYSTEM_PREFIXES = ['# AGENTS.md instructions', '<hook_prompt', '## Throughline:'];

function responseItemToAuxDetails(payload, timestamp, sourceBase) {
  const record = (kind, toolName, sourceId, text) => ({
    time: timestamp ?? null, kind, tool_name: toolName, source_id: sourceId, input_text: null, output_text: text,
  });
  if (payload?.type === 'reasoning') {
    // encrypted_content は読まない。平文の summary / content だけ。
    const text = [payload.summary, payload.content]
      .flatMap((parts) => (Array.isArray(parts) ? parts : []))
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
    return text ? [record('thinking', 'thinking', `${sourceBase}:thinking`, text)] : [];
  }
  if (payload?.type !== 'message') return [];
  const out = (Array.isArray(payload.content) ? payload.content : []).flatMap((item, index) =>
    IMAGE_CONTENT_TYPES.has(item?.type) ? [record('image', 'image', `${sourceBase}:image:${index}`, '[image]')] : []);
  if (payload.role === 'developer' || payload.role === 'system') {
    const text = messageContentToText(payload.content);
    const head = text.trimStart();
    if (head && !EXCLUDED_SYSTEM_PREFIXES.some((prefix) => head.startsWith(prefix))) {
      out.push(record('system', payload.role, `${sourceBase}:system`, text));
    }
  }
  return out;
}

function responseItemToDetail(payload, timestamp, toolNameByCallId, sourceBase) {
  if (['function_call', 'custom_tool_call'].includes(payload?.type)) {
    const callId = typeof payload.call_id === 'string' ? payload.call_id : null;
    const toolName = [payload.namespace, payload.name].filter((v) => typeof v === 'string' && v).join('.');
    const name = toolName || payload.type;
    if (callId) toolNameByCallId.set(callId, name);
    return {
      time: timestamp ?? null,
      kind: 'tool_input',
      tool_name: name,
      source_id: callId ?? sourceBase,
      input_text: stringifyToolArguments(payload.type === 'custom_tool_call' ? payload.input : payload.arguments),
      output_text: null,
    };
  }

  if (['function_call_output', 'custom_tool_call_output'].includes(payload?.type)) {
    const callId = typeof payload.call_id === 'string' ? payload.call_id : null;
    return {
      time: timestamp ?? null,
      kind: 'tool_output',
      tool_name: callId ? (toolNameByCallId.get(callId) ?? payload.type.replace(/_output$/, '')) : payload.type.replace(/_output$/, ''),
      source_id: callId ? `${callId}:output` : `${sourceBase}:output`,
      input_text: null,
      output_text: typeof payload.output === 'string' ? payload.output : JSON.stringify(payload.output ?? null),
    };
  }

  return null;
}

function stringifyToolArguments(value) {
  if (typeof value === 'string') return value;
  return JSON.stringify(value ?? null);
}

function splitPendingMessagesForTaskStart({ messages, details, syntheticNumber }) {
  const firstCurrentMessageIndex = messages.findIndex((message) => message.role !== 'assistant');
  if (firstCurrentMessageIndex === -1 && messages.length > 0) {
    return {
      syntheticTurn: {
        number: syntheticNumber,
        messages,
        details,
        completedAt: null,
      },
      currentMessages: [],
      currentDetails: [],
    };
  }

  if (firstCurrentMessageIndex <= 0) {
    return {
      syntheticTurn: null,
      currentMessages: messages,
      currentDetails: details,
    };
  }

  const syntheticMessages = messages.slice(0, firstCurrentMessageIndex);
  const currentMessages = messages.slice(firstCurrentMessageIndex);
  const boundaryTime = currentMessages[0]?.time ?? null;
  const syntheticDetails = [];
  const currentDetails = [];

  for (const detail of details) {
    if (boundaryTime && detail?.time && detail.time < boundaryTime) {
      syntheticDetails.push(detail);
    } else {
      currentDetails.push(detail);
    }
  }

  return {
    syntheticTurn: {
      number: syntheticNumber,
      messages: syntheticMessages,
      details: syntheticDetails,
      completedAt: null,
    },
    currentMessages,
    currentDetails,
  };
}

function parseHostTimestamp(value) {
  if (typeof value !== 'string') return null;
  const timestamp = Date.parse(value);
  return Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : null;
}

function removeRolledBackTurns(activeTurns, count) {
  return activeTurns.splice(Math.max(0, activeTurns.length - count), count);
}

function eventPayloadToMemoryMessage(payload, timestamp) {
  if (payload.type === 'user_message') {
    const text = normalizeUserMessageText(payload.message);
    if (!text || shouldSkipUserMessage(text)) return null;
    return {
      time: timestamp ?? null,
      role: 'user',
      text,
    };
  }

  if (payload.type === 'agent_message') {
    const text = normalizeMessageText(payload.message);
    if (!text) return null;
    return {
      time: timestamp ?? null,
      role: 'assistant',
      text,
    };
  }

  return null;
}

function responseItemToConversationMessage(payload, timestamp) {
  if (payload?.type !== 'message' || !['user', 'assistant', 'developer'].includes(payload.role)) return null;
  const rawText = messageContentToText(payload.content);
  const text = payload.role === 'user' ? normalizeUserMessageText(rawText) : normalizeMessageText(rawText);
  if (!text) return null;
  if (payload.role === 'developer' && !isThroughlineInjectedDeveloperMemory(text)) return null;
  if (payload.role === 'user' && shouldSkipUserMessage(text)) return null;
  return {
    time: timestamp ?? null,
    role: payload.role,
    text,
  };
}

function appendUniqueMessage(messages, message) {
  if (messages.some((item) => item.role === message.role && item.text === message.text)) return;
  messages.push(message);
}

function isThroughlineInjectedDeveloperMemory(text) {
  return text.startsWith('## Throughline: Active Work Context');
}

function messageContentToText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .map((item) => {
      if (typeof item?.text === 'string') return item.text;
      if (typeof item?.input_text === 'string') return item.input_text;
      if (typeof item?.output_text === 'string') return item.output_text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function shouldSkipUserMessage(text) {
  return text.startsWith('# AGENTS.md instructions') || text.startsWith('<hook_prompt');
}

function normalizeMessageText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

/** user の発言の正規化。空白をまとめた後、Codex が自分で書いた文脈の定型文を落とす (ADR 0061)。 */
function normalizeUserMessageText(value) {
  return compactCodexInternalContext(normalizeMessageText(value));
}

const CODEX_INTERNAL_CONTEXT_OPEN = /^<codex_internal_context(?:\s[^>]*)?>/;
const CODEX_INTERNAL_CONTEXT_CLOSE = '</codex_internal_context>';
const CODEX_INTERNAL_OBJECTIVE = /<objective>[\s\S]*?<\/objective>/;

/**
 * Codex が自分で起こしたターンの入力（ゴールの続行の指示など）は、`<codex_internal_context …>` で包まれて
 * user の発言として rollout に入る。中身は毎回ほぼ同じ約 6,000 字の定型文で、人の発言ではない。記憶には、
 * 開く印（`source` が何のターンかを表す）、利用者が決めたゴールの文（`<objective>`）、閉じる印だけを残す。
 * 閉じる印の後ろに文があれば、それは残す。閉じる印が無い時は、形が分からないので何も落とさない。
 * @param {string} text 空白をまとめた後の user の発言
 * @returns {string}
 */
export function compactCodexInternalContext(text) {
  if (typeof text !== 'string') return text;
  const open = CODEX_INTERNAL_CONTEXT_OPEN.exec(text);
  if (!open) return text;
  const close = text.indexOf(CODEX_INTERNAL_CONTEXT_CLOSE, open[0].length);
  if (close < 0) return text;
  const objective = CODEX_INTERNAL_OBJECTIVE.exec(text.slice(open[0].length, close))?.[0] ?? null;
  const tail = text.slice(close + CODEX_INTERNAL_CONTEXT_CLOSE.length).trim();
  const block = [open[0], objective, CODEX_INTERNAL_CONTEXT_CLOSE].filter(Boolean).join(' ');
  return tail ? `${block} ${tail}` : block;
}

function incrementTextMap(map, text) {
  if (!text) return;
  const existing = map.get(text);
  if (existing) {
    existing.count++;
    return;
  }
  map.set(text, { text, count: 1 });
}

function compactNullish(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== null && value !== undefined));
}

function notePotentialResurrectedUserMessage({
  message,
  compactedReplacementUserTexts,
  rolledBackUserTexts,
  resurrectedUserTexts,
  stats,
}) {
  if (stats.rollbackEvents < 1) return;
  if (!rolledBackUserTexts.has(message.text)) return;
  if (!compactedReplacementUserTexts.has(message.text)) return;
  stats.resurrectedUserMessages++;
  incrementTextMap(resurrectedUserTexts, message.text);
}

function buildRestoreSafetyDiagnostics({
  compactedReplacementUserTexts,
  rolledBackUserTexts,
  resurrectedUserTexts,
  stats,
}) {
  const retainedTexts = [];
  const rolledBackTexts = [...rolledBackUserTexts.values()].map((entry) => ({
    textPreview: clipDiagnosticText(entry.text),
    count: entry.count,
  }));

  for (const [text, rolledBack] of rolledBackUserTexts) {
    const compacted = compactedReplacementUserTexts.get(text);
    if (!compacted) continue;
    retainedTexts.push({
      textPreview: clipDiagnosticText(text),
      rolledBackCount: rolledBack.count,
      compactedReplacementCount: compacted.count,
    });
  }

  const resurrectedTexts = [...resurrectedUserTexts.values()].map((entry) => ({
    textPreview: clipDiagnosticText(entry.text),
    count: entry.count,
  }));

  stats.rollbackTextRetainedInCompacted = retainedTexts.length;
  stats.resurrectedUserMessages = resurrectedTexts.reduce((sum, entry) => sum + entry.count, 0);

  const risks = [];
  if (retainedTexts.length > 0) {
    risks.push({
      type: 'rollback_text_retained_in_compacted_replacement_history',
      count: retainedTexts.length,
      message:
        'Rollback-targeted user text is still present in compacted.replacement_history and may be restored later.',
    });
  }
  if (resurrectedTexts.length > 0) {
    risks.push({
      type: 'rolled_back_user_text_reappeared_after_rollback',
      count: resurrectedTexts.length,
      message: 'A user message matching rolled-back compacted history reappeared after rollback.',
    });
  }

  return {
    status: risks.length > 0 ? 'risk' : 'ok',
    compactedRows: stats.compactedRows,
    compactedReplacementUserMessages: stats.compactedReplacementUserMessages,
    rolledBackUserMessages: stats.rolledBackUserMessages,
    userMessagesAfterRollback: stats.userMessagesAfterRollback,
    latestRollbackAt: stats.latestRollbackAt,
    rollbackTextRetainedInCompacted: retainedTexts.length,
    resurrectedUserMessages: stats.resurrectedUserMessages,
    rolledBackTexts,
    retainedTexts,
    resurrectedTexts,
    risks,
  };
}

function clipDiagnosticText(text) {
  if (text.length <= 180) return text;
  return `${text.slice(0, 180).trimEnd()} [truncated]`;
}

function renderCodexRolloutMemoryPreview({ candidate, parsed, previewMaxChars }) {
  const lines = [];
  lines.push('## Throughline Trim Memory Preview');
  lines.push('');
  lines.push('Intent: Continue the active Codex work thread after rollback.');
  lines.push('');
  lines.push('### Reading Contract');
  lines.push(
    'This preview is current-task context for continuation, not a passive archive. ' +
      'Entries are oldest-to-newest; later entries may supersede earlier hypotheses.',
  );
  lines.push(
    'The source is the active Codex rollout after applying thread_rolled_back events; ' +
      'rolled-back tail turns are not included as current work.',
  );
  lines.push('');
  lines.push('### Source');
  lines.push(`Codex thread: ${candidate.id}`);
  lines.push(`Project: ${candidate.cwd ?? 'unknown'}`);
  lines.push(`Rollout: ${candidate.rolloutPath}`);
  lines.push(`Active turns: ${parsed.activeTurnCount}`);

  const recentEntries = parsed.entries.slice(-MAX_RECENT_ENTRIES);
  if (recentEntries.length > 0) {
    lines.push('');
    lines.push('### Active Work Thread (Codex Rollout)');
    lines.push('Entries are oldest-to-newest; later entries may supersede earlier hypotheses.');
    for (const entry of recentEntries) {
      const time = entry.time ?? 'unknown-time';
      lines.push(`[${time}] [turn ${entry.turn}] [${entry.role}] ${clipEntry(entry.text)}`);
    }
  }

  lines.push('');
  lines.push('### Continuation Instruction');
  lines.push(
    'Use these Codex rollout entries as the active work thread. Continue from the latest actionable state, ' +
      'and do not resurrect rolled-back turns or obsolete earlier hypotheses.',
  );

  const fullText = lines.join('\n');
  const truncated = fullText.length > previewMaxChars;
  return {
    text: truncated
      ? `${fullText.slice(0, previewMaxChars).trimEnd()}\n\n[truncated for dry-run preview]`
      : fullText,
    truncated,
    stats: {
      source: 'codex-rollout',
      activeTurns: parsed.activeTurnCount,
      recentEntries: parsed.entries.length,
      rollbackEvents: parsed.stats.rollbackEvents,
      rolledBackTurns: parsed.stats.rolledBackTurns,
      injectedDeveloperMessages: parsed.stats.injectedDeveloperMessages,
      skippedMessages: parsed.stats.skippedMessages,
      restoreSafety: parsed.restoreSafety,
    },
  };
}

function buildCodexContextEstimate(parsed) {
  const turns = parsed.activeTurns.map((turn) => {
    const text = [
      ...turn.messages.map((message) => message.text),
      ...turn.details.flatMap((detail) => [detail.input_text, detail.output_text]),
    ]
      .filter((value) => typeof value === 'string' && value.length > 0)
      .join('\n');
    return {
      turn: turn.number,
      chars: text.length,
      estimatedTokens: estimateTokens(text),
    };
  });
  return {
    method: 'chars_div_4',
    activeTurns: turns.length,
    activeChars: turns.reduce((sum, row) => sum + row.chars, 0),
    activeEstimatedTokens: turns.reduce((sum, row) => sum + row.estimatedTokens, 0),
    turns,
  };
}

function clipEntry(text) {
  if (text.length <= MAX_ENTRY_CHARS) return text;
  return `${text.slice(0, MAX_ENTRY_CHARS).trimEnd()} [entry truncated]`;
}
