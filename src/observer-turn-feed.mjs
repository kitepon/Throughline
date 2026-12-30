import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { appStateRoot } from './storage-roots.mjs';
import { listCodexThreadCandidates, normalizeCodexProjectPath, isCodexProjectOrDescendant, rolloutStatOf, unlessRemoved } from './codex-thread-index.mjs';
import { isCloneWorkspaceDescendant } from './session-kind.mjs';
import { CodexTailFallback, parseCodexRolloutFile } from './codex-rollout-memory.mjs';
import { fdAnchors } from './codex-capture-cursor.mjs';
import { hashAuditorBody } from './body-digest.mjs';
import { buildBodyRowsFromActiveTurns, buildCodexThroughlineSessionId } from './codex-capture.mjs';
import { readCompletedTurnReceiptSnapshot } from './completed-turn-receipts.mjs';
import { readCompletedPairProjection } from './auditor-context.mjs';
import { CODEX_HOST, hostOfSessionId } from './hosts/identity.mjs';
import { TURN_START_PROMPT, publicTurnStart } from './turn-start.mjs';

const PACKAGE_VERSION = createRequire(import.meta.url)('../package.json').version;

export const OBSERVER_CURSOR_SCHEMA = 'throughline.observer_cursor.v1';
export const OBSERVER_READ_SCHEMA = 'throughline.observer_read.v1';
export const OBSERVER_READ_SCHEMA_V2 = 'throughline.observer_read.v2';
export const OBSERVER_READ_WIRES = Object.freeze(['v1', 'v2']);
export const OBSERVER_PAGE_SCHEMA = 'throughline.observer_page.v1';
const CURSOR_PREFIX = 'tlc1.';
const PAGE_PREFIX = 'tlp1.';
const DEFAULT_PAGE_LIMIT = 10;
const MAX_PAGE_LIMIT = 100;
const PENDING_BODY_GRACE_MS = 10 * 60 * 1000;

/**
 * Resolves the latest completed-only parent and validates an optional opaque cursor.
 * This core intentionally returns identities only as SHA-256 values; body projection is later work.
 */
export function resolveObserverTurnFeed({ projectPath, cursor = null, codexHome, receiptOptions, dbPath, maxBodyChars, maxTotalChars } = {}) {
  const project = canonicalExistingProject(projectPath);
  const projectSha256 = sha256(project);
  const claude = claudeCandidates(project, receiptOptions);
  const codex = codexCandidates(project, codexHome, receiptOptions?.env);
  const candidates = [...claude, ...codex];
  if (cursor === null || cursor === undefined) {
    const selected = selectLatest(candidates);
    if (selected?.ambiguous) return { schema: OBSERVER_CURSOR_SCHEMA, status: 'ambiguous_parent', cursor: null };
    const current = selected ?? emptyCandidate();
    const throughCursor = encodeObserverCursor(cursorShape(current, projectSha256));
    return withProjection(publicResult('snapshot', null, throughCursor, current), current, project, { dbPath, maxBodyChars, maxTotalChars });
  }

  let prior;
  try { prior = decodeObserverCursor(cursor); } catch { return { schema: OBSERVER_CURSOR_SCHEMA, status: 'resync_required', afterCursor: cursor, throughCursor: null }; }
  if (prior.schema !== OBSERVER_CURSOR_SCHEMA || prior.project_sha256 !== projectSha256) {
    return { schema: OBSERVER_CURSOR_SCHEMA, status: 'resync_required', afterCursor: cursor, throughCursor: null };
  }
  const priorCandidate = prior.host === null
    ? emptyCandidate()
    : candidates.find((item) => item.host === prior.host && item.threadHash === prior.thread_sha256);
  if (!priorCandidate || prior.host !== null &&
    (prior.length > priorCandidate.chain.length ||
      prefixDigest(priorCandidate.chain.slice(0, prior.length)) !== prior.prefix_sha256)) {
    return { schema: OBSERVER_CURSOR_SCHEMA, status: 'resync_required', afterCursor: cursor, throughCursor: null };
  }
  const selected = selectLatest(candidates);
  if (selected?.ambiguous) return { schema: OBSERVER_CURSOR_SCHEMA, status: 'ambiguous_parent', cursor: null };
  const current = selected ?? emptyCandidate();
  const throughCursor = encodeObserverCursor(cursorShape(current, projectSha256));
  const status = prior.host === null && current.host !== null ? 'append'
    : prior.host !== null && current.host === null ? 'resync_required'
      : prior.host !== current.host ? 'host_switched'
        : prior.thread_sha256 !== current.threadHash ? 'thread_switched'
          : prior.length === current.chain.length ? 'unchanged' : 'append';
  return withProjection(publicResult(status, cursor, throughCursor, current), current, project, { dbPath, maxBodyChars, maxTotalChars });
}

/**
 * Reads one fixed Observer page. A continuation is bound to the exact project,
 * after cursor, through cursor, and verified logical-series prefix.
 */
export function readObserverTurnPage({
  projectPath, afterCursor = null, throughCursor = null, pageToken = null,
  limit = DEFAULT_PAGE_LIMIT, codexHome, receiptOptions, dbPath, maxBodyChars, maxTotalChars,
  wire = 'v1', sinceCompletedAt = null,
} = {}) {
  assertPageLimit(limit);
  if (!OBSERVER_READ_WIRES.includes(wire)) throw new TypeError('observer read wire must be v1 or v2');
  const project = canonicalExistingProject(projectPath);
  const projectSha256 = sha256(project);
  const candidates = [...claudeCandidates(project, receiptOptions), ...codexCandidates(project, codexHome, receiptOptions?.env)];
  const normalizedAfter = afterCursor ?? null;
  const normalizedThrough = throughCursor ?? null;
  const normalizedPageToken = pageToken ?? null;
  if (sinceCompletedAt !== null && sinceCompletedAt !== undefined) {
    if (wire !== 'v2' || normalizedAfter !== null || normalizedThrough !== null || normalizedPageToken !== null ||
      !Number.isSafeInteger(sinceCompletedAt) || sinceCompletedAt < 0) {
      throw new TypeError('observer since read needs wire v2, a time and no cursor options');
    }
    return readSinceTurns({ candidates, projectSha256, project, since: sinceCompletedAt, limit, dbPath });
  }
  let decodedPageToken = null;
  if (normalizedPageToken !== null && (normalizedAfter === null || normalizedThrough === null)) {
    throw new TypeError('observer page token requires afterCursor and throughCursor');
  }
  if (normalizedPageToken !== null) {
    decodedPageToken = decodeObserverPageToken(normalizedPageToken);
    validatePageTokenBinding(decodedPageToken, {
      projectSha256, afterCursor: normalizedAfter, throughCursor: normalizedThrough,
    });
  }

  let fixedThrough;
  let fixedThroughCursor;
  if (normalizedThrough === null) {
    const selected = selectLatest(candidates);
    if (selected?.ambiguous) return emptyReadResult('ambiguous_parent', normalizedAfter, wire);
    fixedThrough = selected ?? emptyCandidate();
    fixedThroughCursor = encodeObserverCursor(cursorShape(fixedThrough, projectSha256));
  } else {
    const decodedThrough = decodeCursorForRead(normalizedThrough, projectSha256);
    if (!decodedThrough) return emptyReadResult('resync_required', normalizedAfter, wire, cursorProblem(normalizedThrough, projectSha256));
    const throughCandidate = validateCursorCandidate(decodedThrough, candidates);
    if (!throughCandidate) return emptyReadResult('resync_required', normalizedAfter, wire, staleReason(decodedThrough, candidates));
    fixedThrough = fixedCandidate(throughCandidate, decodedThrough.length);
    fixedThroughCursor = normalizedThrough;
  }

  if (normalizedAfter === null) {
    if (normalizedPageToken !== null) throw new TypeError('snapshot does not accept a page token');
    const historyTruncated = fixedThrough.chain.length > limit;
    const pageEntries = fixedThrough.chain.slice(-limit);
    return projectReadPage({
      status: 'snapshot', afterCursor: null, throughCursor: fixedThroughCursor,
      current: fixedThrough, pageEntries, project, dbPath, maxBodyChars, maxTotalChars,
      historyTruncated, complete: true, nextToken: null, wire,
    });
  }

  const decodedAfter = decodeCursorForRead(normalizedAfter, projectSha256);
  if (!decodedAfter) return emptyReadResult('resync_required', normalizedAfter, wire, cursorProblem(normalizedAfter, projectSha256));
  const afterCandidate = validateCursorCandidate(decodedAfter, candidates);
  if (!afterCandidate) return emptyReadResult('resync_required', normalizedAfter, wire, staleReason(decodedAfter, candidates));
  if (fixedThrough.host === null && decodedAfter.host !== null) return emptyReadResult('resync_required', normalizedAfter, wire, 'source_gone');

  const series = logicalDeltaSeries(decodedAfter, fixedThrough);
  if (!series) return emptyReadResult('resync_required', normalizedAfter, wire, staleReason(decodedAfter, [fixedThrough]));
  const { status, entries } = series;
  let offset = 0;
  if (decodedPageToken !== null) {
    validatePageTokenPrefix(decodedPageToken, entries);
    offset = decodedPageToken.offset;
  }
  const pageEntries = entries.slice(offset, offset + limit);
  const nextOffset = offset + pageEntries.length;
  const complete = nextOffset >= entries.length;
  const nextToken = complete ? null : encodeObserverPageToken(pageTokenShape({
    projectSha256, afterCursor: normalizedAfter, throughCursor: fixedThroughCursor,
    offset: nextOffset, entries,
  }));
  return projectReadPage({
    status, afterCursor: normalizedAfter, throughCursor: fixedThroughCursor,
    current: fixedThrough, pageEntries, project, dbPath, maxBodyChars, maxTotalChars,
    historyTruncated: false, complete, nextToken, wire,
  });
}

export function encodeObserverCursor(value) {
  validateCursorShape(value);
  return `${CURSOR_PREFIX}${Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')}`;
}

export function decodeObserverCursor(token) {
  if (typeof token !== 'string' || token.length > 4096 || !token.startsWith(CURSOR_PREFIX)) {
    throw new TypeError('observer cursor invalid');
  }
  let value;
  try { value = JSON.parse(Buffer.from(token.slice(CURSOR_PREFIX.length), 'base64url').toString('utf8')); } catch { throw new TypeError('observer cursor invalid'); }
  validateCursorShape(value);
  return value;
}

function claudeCandidates(projectPath, receiptOptions) {
  const snapshot = readCompletedTurnReceiptSnapshot({ projectPath, ...(receiptOptions ?? {}) });
  const grouped = new Map();
  for (const receipt of snapshot.receipts) {
    const threadHash = sha256(receipt.target_session_id);
    const chain = grouped.get(threadHash) ?? [];
    chain.push({
      host: 'claude', thread_sha256: threadHash, origin_sha256: sha256(receipt.origin_session_id),
      user_sha256: receipt.user_sha256, assistant_sha256: receipt.assistant_sha256,
      completed_at: receipt.completed_at, source_sha256: sha256(`claude:${receipt.sequence}`), _sessionId: receipt.target_session_id,
    });
    grouped.set(threadHash, chain);
  }
  const windowOldestAt = Math.min(...snapshot.receipts.map((receipt) => receipt.completed_at));
  return [...grouped].map(([threadHash, chain]) => ({
    ...candidate('claude', threadHash, chain, snapshot.history_floor, chain.at(-1)?._sessionId ?? null),
    windowDropped: snapshot.history_floor > 1, windowOldestAt,
  }));
}

/**
 * Both caches are derived data kept under app-state (BugHub runtime-supervisor-cpu: a poll cost 1.3 CPU s):
 * the rollout's cwd (found once per file) and, per project, each rollout's chain while its file stat is unchanged
 * (an appended rollout is parsed only past its last quiescent boundary).
 */
function codexCandidates(projectPath, codexHome, env) {
  const metaPath = sessionMetaCachePath(env);
  const meta = readSessionMetaCache(metaPath);
  const projectKey = normalizeCodexProjectPath(projectPath);
  // Clone rollouts are not the seat's own turns; dropped before the cache step so they are never kept or parsed.
  const items = listCodexThreadCandidates({ codexHome, projectPath, limit: Number.MAX_SAFE_INTEGER, sessionMetaCache: meta })
    .filter((item) => !isCloneWorkspaceDescendant(normalizeCodexProjectPath(item.cwd), projectKey));
  if (meta.dirty) writeJsonAtomic(metaPath, { schema: SESSION_META_CACHE_SCHEMA, entries: Object.fromEntries(meta.entries) });
  if (items.length === 0) return [];
  const chainPath = rolloutChainCachePath(sha256(projectPath), env);
  const stored = readRolloutChainCache(chainPath);
  const used = new Map();
  let fresh = false;
  // A rollout removed since it was listed has no turns.
  const chains = items.map((item) => unlessRemoved(() => {
    const before = pathRolloutStat(item.rolloutPath);
    const found = stored.get(item.rolloutPath);
    const hit = found?.id === item.id ? found : null;
    if (hit && sameStat(hit.stat, before)) { used.set(item.rolloutPath, hit); return hit.chain; }
    const fd = openSync(item.rolloutPath, 'r');
    try {
      const fdBefore = rolloutStatOf(fstatSync(fd, { bigint: true }));
      const maxBytes = fdBefore[2];
      const prior = hit?.boundary && (hit.stat === null || isAppendOnly(hit.stat, fdBefore))
        ? { boundary: hit.boundary, chain: hit.chain.slice(0, hit.boundary.chainLength) } : null;
      const { parsed, chain, boundary } = parseRolloutSnapshot(item, fd, maxBytes, prior);
      const fdAfter = rolloutStatOf(fstatSync(fd, { bigint: true }));
      const after = pathRolloutStat(item.rolloutPath);
      // A file that was rewritten during the parse is used once but not remembered.
      if (parsed.shortRead || !isAppendOnly(before, fdBefore) || !isAppendOnly(fdBefore, fdAfter) || !isAppendOnly(fdAfter, after)) return chain;
      const grew = fdAfter[2] > maxBytes || after[2] > maxBytes;
      // Never resume past a corrupt line; a growing file's cut last line is not one.
      const corrupt = parsed.stats.terminatedCorruptRows > 0 || (!grew && parsed.stats.corruptRows > 0);
      const entry = { id: item.id, stat: grew ? null : fdBefore, chain, boundary: corrupt ? null : boundary };
      if (hit && isIdlePoll(hit, entry, prefixDigest(hit.chain), prefixDigest(chain))) used.set(item.rolloutPath, hit);
      else { used.set(item.rolloutPath, entry); fresh = true; }
      return chain;
    } finally {
      closeSync(fd);
    }
  }) ?? []);
  const live = new Set(items.map((item) => item.rolloutPath));
  const pruned = [...stored.keys()].some((path) => !live.has(path));
  if (fresh || pruned) {
    writeJsonAtomic(chainPath, { schema: ROLLOUT_CHAIN_CACHE_SCHEMA, version: PACKAGE_VERSION, entries: Object.fromEntries(used) });
  }
  return items.map((item, index) => codexCandidateFromChain(item, chains[index])).filter((item) => item.chain.length > 0);
}

function pathRolloutStat(path) { return rolloutStatOf(statSync(path, { bigint: true })); }

/** True when `next` is `prev` or `prev` with bytes appended: same file, never shrunk, never rewritten in place. */
function isAppendOnly(prev, next) {
  const [dev, ino, size, mtime, ctime] = prev;
  if (next[0] !== dev || next[1] !== ino || next[2] < size) return false;
  if (next[2] === size) return next[3] === mtime && next[4] === ctime;
  return BigInt(next[3]) >= BigInt(mtime) && BigInt(next[4]) >= BigInt(ctime);
}

/**
 * Parses [0, maxBytes) of an open rollout, reading only past prior.boundary when the bytes before it are unchanged.
 * prior = { boundary, chain } where chain holds the completed turns up to that boundary.
 */
function parseRolloutSnapshot(item, fd, maxBytes, prior) {
  const options = { fd, maxBytes, trackBoundaries: true };
  let base = prior && anchorsMatch(fd, maxBytes, prior.boundary) ? prior : null;
  let parsed;
  if (base) {
    try {
      parsed = parseCodexRolloutFile(item.rolloutPath, { ...options, resume: base.boundary });
    } catch (error) {
      if (!(error instanceof CodexTailFallback)) throw error;
      base = null;
    }
  }
  parsed ??= parseCodexRolloutFile(item.rolloutPath, options);
  const prefix = base?.chain ?? [];
  const chain = [...prefix, ...codexChainOf(item, parsed)];
  let boundary = base?.boundary ?? null;
  if (parsed.boundary) {
    const { offset, taskStarted, turns } = parsed.boundary;
    const anchors = fdAnchors(fd, offset);
    boundary = {
      offset, ino: anchors.ino, headSha256: anchors.head, tailSha256: anchors.tail, taskStarted,
      chainLength: prefix.length + codexChainOf(item, { activeTurns: parsed.activeTurns.slice(0, turns) }).length,
    };
  }
  return { parsed, chain, boundary };
}

function anchorsMatch(fd, maxBytes, boundary) {
  if (maxBytes < boundary.offset) return false;
  const anchors = fdAnchors(fd, boundary.offset);
  return anchors.ino === boundary.ino && anchors.head === boundary.headSha256 && anchors.tail === boundary.tailSha256;
}

/** A still-growing rollout with no new completed turn is not written again on every poll. */
function isIdlePoll(hit, entry, hitPrefix, prefix) {
  return hit.stat === null && entry.stat === null && hit.boundary?.offset === entry.boundary?.offset && hitPrefix === prefix;
}

function codexChainOf(item, parsed) {
  return parsed.activeTurns.flatMap((turn) => codexTurnEntry(turn, item.id, item.rolloutPath));
}

function codexCandidateFromChain(item, chain) {
  return candidate('codex', sha256(item.id), chain, 1, buildCodexThroughlineSessionId(item.id));
}

const SESSION_META_CACHE_SCHEMA = 'throughline.codex_session_meta_cache.v1';
const ROLLOUT_CHAIN_CACHE_SCHEMA = 'throughline.observer_read_rollout_cache.v2';

function sessionMetaCachePath(env = process.env) { return join(appStateRoot(env), 'codex-session-meta.json'); }
// shortcut: one file per project is never deleted; delete observer-read-rollouts/ if projects are retired in bulk.
function rolloutChainCachePath(projectSha256, env = process.env) { return join(appStateRoot(env), 'observer-read-rollouts', `${projectSha256}.json`); }

function readSessionMetaCache(path) {
  const cache = { entries: new Map(), dirty: false };
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (value?.schema !== SESSION_META_CACHE_SCHEMA || !value.entries || typeof value.entries !== 'object') return cache;
    for (const [file, entry] of Object.entries(value.entries)) {
      if (Number.isFinite(entry?.dev) && Number.isFinite(entry.ino) && Number.isFinite(entry.size) && typeof entry.meta?.cwd === 'string' && entry.meta.cwd) cache.entries.set(file, entry);
    }
  } catch { /* derived data: unreadable means rebuild */ }
  return cache;
}

function readRolloutChainCache(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (value?.schema !== ROLLOUT_CHAIN_CACHE_SCHEMA || value.version !== PACKAGE_VERSION ||
      !value.entries || typeof value.entries !== 'object') return new Map();
    return new Map(Object.entries(value.entries).filter(([, entry]) => validChainCacheEntry(entry)));
  } catch { return new Map(); }
}

function validChainCacheEntry(entry) {
  return typeof entry?.id === 'string' && validStat(entry.stat) && Array.isArray(entry.chain) &&
    entry.chain.every((row) => row?.host === CODEX_HOST && isSha256Value(row.thread_sha256) && isSha256Value(row.origin_sha256) &&
      isSha256Value(row.user_sha256) && isSha256Value(row.assistant_sha256) && isSha256Value(row.source_sha256) &&
      Number.isSafeInteger(row.completed_at)) &&
    (entry.boundary === null || validBoundary(entry.boundary) && Number.isSafeInteger(entry.boundary.chainLength) &&
      entry.boundary.chainLength >= 0 && entry.boundary.chainLength <= entry.chain.length);
}

/** null marks a rollout that was still growing: no stat can vouch for its cached result. */
function validStat(stat) {
  return stat === null || Array.isArray(stat) && stat.length === 5 && Number.isSafeInteger(stat[2]) &&
    [stat[0], stat[1], stat[3], stat[4]].every((value) => typeof value === 'string' && /^-?\d+$/.test(value));
}

function validBoundary(boundary) {
  return Number.isSafeInteger(boundary?.offset) && boundary.offset > 0 && typeof boundary.ino === 'string' &&
    isSha256Value(boundary.headSha256) && isSha256Value(boundary.tailSha256) && Number.isSafeInteger(boundary.taskStarted);
}

// shortcut: last writer wins between concurrent readers; a lost entry only costs one re-parse later.
function writeJsonAtomic(path, value) {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    rmSync(temporary, { force: true });
  }
}

export const OBSERVER_CHECK_ROLLOUT_CACHE_SCHEMA = 'throughline.observer_check_rollout_cache.v2';
// Quiescent rollouts that keep a resume boundary; older ones are parsed in full if they ever grow again.
const MAX_RETAINED_BOUNDARIES = 256;

export function defaultObserverCheckRolloutCachePath(env = process.env) {
  return join(appStateRoot(env), 'observer-check-rollouts.json');
}

/**
 * One request owns the catalog and must close it after checking its projects.
 * A rollout's check summary is reused across requests while its file stat is unchanged, and an appended
 * rollout is parsed only past its last quiescent boundary
 * (BugHub 9d0288c9: re-parsing every rollout each poll outgrew the caller's 60 s limit).
 */
export function createObserverCheckCatalog({ codexHome, receiptOptions, cachePath } = {}) {
  const metaPath = cachePath === null ? null : join(dirname(cachePath ?? defaultObserverCheckRolloutCachePath(receiptOptions?.env)), 'codex-session-meta.json');
  const meta = metaPath === null ? undefined : readSessionMetaCache(metaPath);
  let items = listCodexThreadCandidates({ codexHome, allProjects: true, limit: Number.MAX_SAFE_INTEGER, sessionMetaCache: meta, includeRolloutStat: true });
  if (meta?.dirty) writeJsonAtomic(metaPath, { schema: SESSION_META_CACHE_SCHEMA, entries: Object.fromEntries(meta.entries) });
  if (items.some((item) => typeof item.cwd !== 'string' || item.cwd.length === 0)) {
    throw new Error('observer check source project unavailable');
  }
  items = items.map((item) => ({ ...item, projectKey: normalizeCodexProjectPath(item.cwd) }));
  cachePath = cachePath === undefined ? defaultObserverCheckRolloutCachePath(receiptOptions?.env) : cachePath;
  const stored = cachePath === null ? new Map() : readRolloutCache(cachePath);
  const used = new Map();
  let fresh = false;
  const parsed = new Map();
  return {
    read(projectPath) {
      if (items === null) throw new Error('observer check catalog closed');
      const project = canonicalExistingProject(projectPath);
      const key = normalizeCodexProjectPath(project);
      const candidates = claudeCandidates(project, receiptOptions).map(checkSummary);
      for (const item of items) {
        if (!isCodexProjectOrDescendant(item.projectKey, key) || isCloneWorkspaceDescendant(item.projectKey, key)) continue;
        if (!parsed.has(item.rolloutPath)) {
          try {
            const { entry, changed } = checkRollout(item, stored.get(item.rolloutPath));
            fresh ||= changed;
            used.set(item.rolloutPath, entry);
            parsed.set(item.rolloutPath, entry.summary);
          } catch (error) { parsed.set(item.rolloutPath, error.code === 'ENOENT' ? null : error); }
        }
        const current = parsed.get(item.rolloutPath);
        if (current === null) continue; // removed since discovery
        if (current instanceof Error) throw current;
        if (!current.empty) candidates.push(current);
      }
      const fingerprints = candidates.map((item) => [item.host, item.threadHash, item.historyFloor, item.prefix]);
      fingerprints.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      return { projectSha256: sha256(project), fingerprint: sha256(JSON.stringify(fingerprints)), ambiguous: selectLatest(candidates)?.ambiguous === true };
    },
    close() {
      if (items !== null && fresh && cachePath !== null) writeRolloutCache(cachePath, stored, used, items);
      parsed.clear(); stored.clear(); used.clear(); items = null;
    },
  };
}

/**
 * Summarizes the rollout as it was at discovery. Appends made since are left for the next request; any other
 * change or a short read fails. A corrupt line is skipped like codexCandidates does, and never resumed past.
 */
function checkRollout(item, found) {
  const before = pathRolloutStat(item.rolloutPath);
  if (!isAppendOnly(item.rolloutStat, before)) throw new Error('observer check source changed after discovery');
  const hit = found?.id === item.id ? found : null;
  if (hit && sameStat(hit.stat, item.rolloutStat) && sameStat(before, item.rolloutStat)) return { entry: hit, changed: false };
  const maxBytes = item.rolloutStat[2];
  const fd = openSync(item.rolloutPath, 'r');
  try {
    const fdBefore = rolloutStatOf(fstatSync(fd, { bigint: true }));
    if (!isAppendOnly(before, fdBefore)) throw new Error('observer check source changed after discovery');
    const prior = hit?.boundary && (hit.stat === null || isAppendOnly(hit.stat, fdBefore))
      ? { boundary: hit.boundary, chain: hit.boundary.chain.map((row) => checkChainEntry(item, row)) } : null;
    const { parsed, chain, boundary } = parseRolloutSnapshot(item, fd, maxBytes, prior);
    const fdAfter = rolloutStatOf(fstatSync(fd, { bigint: true }));
    const after = pathRolloutStat(item.rolloutPath);
    const grew = fdAfter[2] > maxBytes || after[2] > maxBytes;
    if (parsed.shortRead || !isAppendOnly(fdBefore, fdAfter) || !isAppendOnly(fdAfter, after)) {
      throw new Error('observer check source changed');
    }
    const resumable = parsed.stats.terminatedCorruptRows > 0 ? null : boundary;
    const entry = {
      id: item.id, stat: grew ? null : item.rolloutStat,
      summary: checkSummary(codexCandidateFromChain(item, chain)),
      boundary: resumable && {
        offset: resumable.offset, ino: resumable.ino, headSha256: resumable.headSha256, tailSha256: resumable.tailSha256,
        taskStarted: resumable.taskStarted,
        chain: chain.slice(0, resumable.chainLength).map((row) => [row.user_sha256, row.assistant_sha256, row.completed_at, row.source_sha256]),
      },
    };
    if (hit && isIdlePoll(hit, entry, hit.summary.prefix, entry.summary.prefix)) return { entry: hit, changed: false };
    return { entry, changed: true };
  } finally {
    closeSync(fd);
  }
}

// The check cache keeps only what differs per turn; the rest follows from the thread id.
function checkChainEntry(item, [user, assistant, completedAt, source]) {
  return {
    host: 'codex', thread_sha256: sha256(item.id), origin_sha256: hashAuditorBody(buildCodexThroughlineSessionId(item.id)),
    user_sha256: user, assistant_sha256: assistant, completed_at: completedAt, source_sha256: source,
  };
}

function checkSummary(item) {
  return { host: item.host, threadHash: item.threadHash, historyFloor: item.historyFloor, latestAt: item.latestAt,
    sourceHash: item.sourceHash, prefix: prefixDigest(item.chain), empty: item.chain.length === 0 };
}

function sameStat(a, b) { return Array.isArray(a) && a.length === b.length && a.every((value, index) => value === b[index]); }

// The cache is derived data: an unreadable, foreign or old-version file is ignored and rebuilt.
function readRolloutCache(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (value?.schema !== OBSERVER_CHECK_ROLLOUT_CACHE_SCHEMA || value.version !== PACKAGE_VERSION ||
      !value.entries || typeof value.entries !== 'object') return new Map();
    return new Map(Object.entries(value.entries).filter(([, entry]) => validCacheEntry(entry)));
  } catch { return new Map(); }
}

function validCacheEntry(entry) {
  const summary = entry?.summary;
  const boundary = entry?.boundary;
  return typeof entry?.id === 'string' && validStat(entry.stat) &&
    summary && summary.host === CODEX_HOST && isSha256Value(summary.threadHash) && summary.historyFloor === 1 &&
    Number.isFinite(summary.latestAt) && isSha256Value(summary.sourceHash) && isSha256Value(summary.prefix) &&
    typeof summary.empty === 'boolean' &&
    (boundary === null || validBoundary(boundary) && Array.isArray(boundary.chain) && boundary.chain.every((row) =>
      Array.isArray(row) && isSha256Value(row[0]) && isSha256Value(row[1]) && Number.isSafeInteger(row[2]) && isSha256Value(row[3])));
}

// shortcut: last writer wins between concurrent checks; a lost entry only costs one re-parse later.
function writeRolloutCache(path, stored, used, items) {
  const live = new Set(items.map((item) => item.rolloutPath));
  const entries = {};
  for (const [file, entry] of stored) if (live.has(file)) entries[file] = entry;
  for (const [file, entry] of used) entries[file] = entry;
  Object.entries(entries)
    .filter(([, entry]) => entry.stat !== null && entry.boundary !== null)
    .sort(([, a], [, b]) => (BigInt(a.stat[3]) < BigInt(b.stat[3]) ? 1 : -1))
    .slice(MAX_RETAINED_BOUNDARIES)
    .forEach(([file, entry]) => { entries[file] = { ...entry, boundary: null }; });
  writeJsonAtomic(path, { schema: OBSERVER_CHECK_ROLLOUT_CACHE_SCHEMA, version: PACKAGE_VERSION, entries });
}

function isSha256Value(value) { return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value); }

function codexTurnEntry(turn, threadId, rolloutPath) {
  if (!Number.isSafeInteger(turn.completedAt) || turn.completedAt < 0) return [];
  const sessionId = buildCodexThroughlineSessionId(threadId);
  const rows = buildBodyRowsFromActiveTurns([turn], { sessionId, now: turn.completedAt });
  const user = rows.find((row) => row.role === 'user');
  const assistant = rows.find((row) => row.role === 'assistant');
  if (!user || !assistant) return [];
  return [{
    host: 'codex', thread_sha256: sha256(threadId), origin_sha256: hashAuditorBody(sessionId),
    user_sha256: hashAuditorBody(user.text), assistant_sha256: hashAuditorBody(assistant.text),
    completed_at: turn.completedAt, source_sha256: sha256(`${rolloutPath}\0${turn.number}`),
  }];
}

function candidate(host, threadHash, chain, historyFloor, sessionId) {
  return { host, threadHash, chain, historyFloor, latestAt: chain.at(-1)?.completed_at ?? -1,
    sourceHash: chain.at(-1)?.source_sha256 ?? sha256(`${host}:${threadHash}`), sessionId };
}

function emptyCandidate() { return { host: null, threadHash: null, chain: [], historyFloor: 1, latestAt: -1, sourceHash: null, sessionId: null }; }

function selectLatest(candidates) {
  if (candidates.length === 0) return null;
  const latestAt = Math.max(...candidates.map((item) => item.latestAt));
  const latest = candidates.filter((item) => item.latestAt === latestAt);
  if (new Set(latest.map((item) => item.host)).size > 1) return { ambiguous: true };
  return latest.sort((a, b) => b.threadHash.localeCompare(a.threadHash) || b.sourceHash.localeCompare(a.sourceHash))[0];
}

function cursorShape(current, projectSha256) {
  return {
    schema: OBSERVER_CURSOR_SCHEMA, project_sha256: projectSha256, host: current.host,
    thread_sha256: current.threadHash, history_floor: current.historyFloor,
    length: current.chain.length, prefix_sha256: prefixDigest(current.chain),
  };
}

function publicResult(status, afterCursor, throughCursor, current) {
  return {
    schema: OBSERVER_CURSOR_SCHEMA, status, afterCursor, throughCursor,
    host: current.host, thread_sha256: current.threadHash,
    chain: current.chain.map(({ _sessionId: _sessionId, ...entry }) => ({ ...entry })),
  };
}

function withProjection(result, current, projectPath, { dbPath, maxBodyChars, maxTotalChars }) {
  if (!dbPath || current.chain.length === 0 || result.status === 'resync_required') return result;
  const projection = readCompletedPairProjection({
    dbPath, sessionId: current.sessionId, projectRoot: projectPath,
    expectedPairs: current.chain.map(({ origin_sha256, user_sha256, assistant_sha256 }) => ({ origin_sha256, user_sha256, assistant_sha256 })),
    ...(maxBodyChars === undefined ? {} : { maxBodyChars }),
    ...(maxTotalChars === undefined ? {} : { maxTotalChars }),
  });
  if (projection.status === 'pending') return { ...result, status: 'projection_pending', throughCursor: null, turns: [] };
  return { ...result, turns: projection.turns };
}

function decodeCursorForRead(token, projectSha256) {
  let decoded;
  try { decoded = decodeObserverCursor(token); } catch { return null; }
  return decoded.project_sha256 === projectSha256 ? decoded : null;
}

function validateCursorCandidate(cursor, candidates) {
  if (cursor.host === null) return emptyCandidate();
  const current = candidates.find((item) => item.host === cursor.host && item.threadHash === cursor.thread_sha256);
  if (!current || cursor.length > current.chain.length ||
    prefixDigest(current.chain.slice(0, cursor.length)) !== cursor.prefix_sha256) return null;
  return current;
}

function fixedCandidate(current, length) {
  const chain = current.chain.slice(0, length);
  return {
    ...current, chain, latestAt: chain.at(-1)?.completed_at ?? -1,
    sourceHash: chain.at(-1)?.source_sha256 ?? current.sourceHash,
  };
}

function logicalDeltaSeries(after, through) {
  if (after.host === null) return { status: 'delta', entries: through.chain };
  if (through.host === null) return null;
  if (after.host !== through.host) return { status: 'host_switched', entries: through.chain };
  if (after.thread_sha256 !== through.threadHash) return { status: 'thread_switched', entries: through.chain };
  if (after.length > through.chain.length || prefixDigest(through.chain.slice(0, after.length)) !== after.prefix_sha256) return null;
  return { status: 'delta', entries: through.chain.slice(after.length) };
}

function projectReadPage({
  status, afterCursor, throughCursor, current, pageEntries, project, dbPath,
  maxBodyChars, maxTotalChars, historyTruncated, complete, nextToken, wire,
}) {
  const v2 = wire === 'v2';
  const host = v2 ? harnessOf(current) : current.host;
  const base = {
    schema: v2 ? OBSERVER_READ_SCHEMA_V2 : OBSERVER_READ_SCHEMA, status, host, thread_sha256: current.threadHash,
    afterCursor, throughCursor, turns: [], historyTruncated,
    page: { complete, nextToken },
  };
  if (pageEntries.length === 0) return base;
  const projection = readCompletedPairProjection({
    ...(dbPath === undefined ? {} : { dbPath }), sessionId: current.sessionId, projectRoot: project,
    expectedPairs: pageEntries.map(({ origin_sha256, user_sha256, assistant_sha256 }) => ({ origin_sha256, user_sha256, assistant_sha256 })),
    ...(v2 ? { fullBodies: true } : {}),
    ...(!v2 && maxBodyChars !== undefined ? { maxBodyChars } : {}),
    ...(!v2 && maxTotalChars !== undefined ? { maxTotalChars } : {}),
  });
  if (projection.status === 'pending') {
    return { ...base, status: 'projection_pending', throughCursor: null, page: { complete: false, nextToken: null } };
  }
  if (!v2) {
    return {
      ...base,
      turns: pageEntries.map((entry, index) => ({ ...publicTurnEntry(entry), ...projection.turns[index] })),
    };
  }
  return {
    ...base,
    turns: pageEntries.map((entry, index) => {
      const { turn_start: storedStart, ...projected } = projection.turns[index];
      return {
        ...publicTurnEntry(entry), ...projected, host,
        // Codex は入力でしかターンを始めず、feed は user 発言のある rollout turn だけを載せる。
        turn_start: host === CODEX_HOST ? TURN_START_PROMPT : publicTurnStart(storedStart),
      };
    }),
  };
}

/** receipt lane は Claude 互換 hook を共有するため、実際の harness は session ID から求める。 */
function harnessOf(current) {
  if (current.host === null) return null;
  if (current.host === CODEX_HOST) return CODEX_HOST;
  return hostOfSessionId(current.sessionId);
}

function publicTurnEntry({ _sessionId: _sessionId, ...entry }) { return entry; }

function emptyReadResult(status, afterCursor, wire = 'v1', reason = null) {
  return {
    schema: wire === 'v2' ? OBSERVER_READ_SCHEMA_V2 : OBSERVER_READ_SCHEMA, status, host: null, thread_sha256: null,
    afterCursor, throughCursor: null, turns: [], historyTruncated: false,
    page: { complete: true, nextToken: null },
    ...(wire === 'v2' && reason ? { reason } : {}),
  };
}

/** ADR 0077: why a cursor no longer validates (wire v2 only). */
function cursorProblem(token, projectSha256) {
  let decoded;
  try { decoded = decodeObserverCursor(token); } catch { return 'cursor_invalid'; }
  return decoded.project_sha256 === projectSha256 ? null : 'project_changed';
}

function staleReason(cursor, candidates) {
  const current = candidates.find((item) => item.host === cursor.host && item.threadHash === cursor.thread_sha256);
  if (!current) return 'thread_gone';
  return current.historyFloor > cursor.history_floor ? 'head_evicted' : 'prefix_mismatch';
}

/**
 * ADR 0077: completed turns after a time from ALL conversations of the project, oldest first.
 * shortcut: no page token, the caller repeats with the last completed_at; upgrade if one timestamp ever holds more than a page.
 */
function readSinceTurns({ candidates, projectSha256, project, since, limit, dbPath }) {
  const base = (extra) => ({
    schema: OBSERVER_READ_SCHEMA_V2, status: 'since', host: null, thread_sha256: null, afterCursor: null, throughCursor: null,
    turns: [], historyTruncated: false, page: { complete: true, nextToken: null }, ...extra,
  });
  const latest = selectLatest(candidates);
  if (latest?.ambiguous) return emptyReadResult('ambiguous_parent', null, 'v2');
  const all = candidates.flatMap((item) => item.chain.filter((entry) => entry.completed_at > since).map((entry) => ({ entry, item })))
    .sort((a, b) => a.entry.completed_at - b.entry.completed_at || a.entry.source_sha256.localeCompare(b.entry.source_sha256));
  let end = Math.min(limit, all.length);
  while (end < all.length && all[end].entry.completed_at === all[end - 1].entry.completed_at) end++;
  const page = all.slice(0, end);
  const complete = end >= all.length;
  const current = latest ?? emptyCandidate();
  const truncated = candidates.some((item) => item.windowDropped && since < item.windowOldestAt);
  const header = {
    host: harnessOf(current), thread_sha256: current.threadHash, historyTruncated: truncated,
    page: { complete, nextToken: null },
    throughCursor: complete ? encodeObserverCursor(cursorShape(current, projectSha256)) : null,
  };
  const turns = new Array(page.length);
  const groups = new Map();
  page.forEach((row, index) => { const key = row.item; groups.set(key, [...(groups.get(key) ?? []), index]); });
  const pending = () => base({ ...header, status: 'projection_pending', throughCursor: null, page: { complete: false, nextToken: null } });
  let lost = false;
  // A busy DB says nothing about which bodies exist: whichever lookup hits it, the whole read is retried.
  const dbBusy = Symbol('db_busy');
  try {
    for (const [item, indexes] of groups) {
      const project_ = (from) => {
        const found = readCompletedPairProjection({
          ...(dbPath === undefined ? {} : { dbPath }), sessionId: item.sessionId, projectRoot: project,
          expectedPairs: indexes.slice(from).map((index) => { const { origin_sha256, user_sha256, assistant_sha256 } = page[index].entry; return { origin_sha256, user_sha256, assistant_sha256 }; }),
          fullBodies: true,
        });
        if (found.reason === 'db_busy') throw dbBusy;
        return found;
      };
      let from = 0;
      let projection = project_(0);
      if (projection.status === 'pending') {
        // The newest turn missing is a body not stored yet (retry later). Older bodies can be gone for good (pruned): deliver the newest
        // run that projects and report the rest as a possible gap, so one dead body never blocks the read forever. Suffix projection is monotonic.
        lost = true;
        if (project_(indexes.length - 1).status === 'pending') {
          // shortcut: a body missing for longer than this grace is treated as gone, not as capture lag; upgrade if capture can lag longer.
          if (page[indexes.at(-1)].entry.completed_at > Date.now() - PENDING_BODY_GRACE_MS) return pending();
          from = indexes.length;
        } else {
          let lo = 1; let hi = indexes.length - 1;
          while (lo < hi) { const mid = (lo + hi) >> 1; if (project_(mid).status === 'pending') lo = mid + 1; else hi = mid; }
          from = lo; projection = project_(from);
        }
      }
      const host = harnessOf(item);
      indexes.slice(from).forEach((index, position) => {
        const { turn_start: storedStart, ...projected } = projection.turns[position];
        turns[index] = {
          ...publicTurnEntry(page[index].entry), ...projected, host,
          turn_start: host === CODEX_HOST ? TURN_START_PROMPT : publicTurnStart(storedStart),
        };
      });
    }
  } catch (error) {
    if (error === dbBusy) return pending();
    throw error;
  }
  return base({ ...header, historyTruncated: header.historyTruncated || lost, turns: turns.filter(Boolean) });
}

function pageTokenShape({ projectSha256, afterCursor, throughCursor, offset, entries }) {
  return {
    schema: OBSERVER_PAGE_SCHEMA, project_sha256: projectSha256,
    after_sha256: cursorTokenDigest(afterCursor), through_sha256: cursorTokenDigest(throughCursor),
    offset, offset_prefix_sha256: prefixDigest(entries.slice(0, offset)),
  };
}

function encodeObserverPageToken(value) {
  validatePageTokenShape(value);
  return `${PAGE_PREFIX}${Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')}`;
}

function decodeObserverPageToken(token) {
  if (typeof token !== 'string' || token.length > 4096 || !token.startsWith(PAGE_PREFIX)) {
    throw new TypeError('observer page token invalid');
  }
  const encoded = token.slice(PAGE_PREFIX.length);
  let value;
  try {
    const bytes = Buffer.from(encoded, 'base64url');
    if (bytes.toString('base64url') !== encoded) throw new TypeError('non-canonical token');
    const json = bytes.toString('utf8');
    value = JSON.parse(json);
    if (JSON.stringify(value) !== json) throw new TypeError('non-canonical token');
  } catch { throw new TypeError('observer page token invalid'); }
  validatePageTokenShape(value);
  return value;
}

function validatePageTokenBinding(token, { projectSha256, afterCursor, throughCursor }) {
  if (token.project_sha256 !== projectSha256 || token.after_sha256 !== cursorTokenDigest(afterCursor) ||
    token.through_sha256 !== cursorTokenDigest(throughCursor)) {
    throw new TypeError('observer page token binding invalid');
  }
}

function validatePageTokenPrefix(token, entries) {
  if (token.offset > entries.length || token.offset_prefix_sha256 !== prefixDigest(entries.slice(0, token.offset))) {
    throw new TypeError('observer page token binding invalid');
  }
}

function cursorTokenDigest(value) { return sha256(value === null ? 'null' : value); }

function prefixDigest(chain) {
  return sha256(chain.map((entry) => [entry.host, entry.thread_sha256, entry.origin_sha256,
    entry.user_sha256, entry.assistant_sha256, entry.completed_at, entry.source_sha256].join('\0')).join('\n'));
}

function canonicalExistingProject(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || !existsSync(value) || !statSync(value).isDirectory()) {
    throw new TypeError('projectPath must be an existing absolute directory');
  }
  return realpathSync.native(value);
}

function sha256(value) { return createHash('sha256').update(String(value), 'utf8').digest('hex'); }
function isSha256(value) { return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value); }
function assertPageLimit(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_PAGE_LIMIT) {
    throw new TypeError(`limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`);
  }
}
function validatePageTokenShape(value) {
  const keys = ['schema', 'project_sha256', 'after_sha256', 'through_sha256', 'offset', 'offset_prefix_sha256'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length ||
    keys.some((key) => !(key in value)) || value.schema !== OBSERVER_PAGE_SCHEMA ||
    !isSha256(value.project_sha256) || !isSha256(value.after_sha256) || !isSha256(value.through_sha256) ||
    !Number.isSafeInteger(value.offset) || value.offset < 0 || !isSha256(value.offset_prefix_sha256)) {
    throw new TypeError('observer page token invalid');
  }
}
function validateCursorShape(value) {
  const keys = ['schema', 'project_sha256', 'host', 'thread_sha256', 'history_floor', 'length', 'prefix_sha256'];
  const emptyPrefix = prefixDigest([]);
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length ||
    keys.some((key) => !(key in value)) || value.schema !== OBSERVER_CURSOR_SCHEMA || !isSha256(value.project_sha256) ||
    !isSha256(value.prefix_sha256) || !Number.isSafeInteger(value.history_floor) || value.history_floor < 1 ||
    !Number.isSafeInteger(value.length) || value.length < 0 ||
    !((value.host === null && value.thread_sha256 === null && value.length === 0 && value.history_floor === 1 && value.prefix_sha256 === emptyPrefix) ||
      (['claude', 'codex'].includes(value.host) && isSha256(value.thread_sha256) && value.length >= 1))) {
    throw new TypeError('observer cursor invalid');
  }
}
