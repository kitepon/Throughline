import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { codexHome as resolveCodexHome } from './host-homes.mjs';
import { basename, join, resolve, sep } from 'node:path';

const ROLLOUT_RE =
  /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

/**
 * Runs a read of a listed rollout or directory. Returns undefined when it was removed since it was listed
 * (Codex deletes old records while we read); every other error is thrown.
 */
export function unlessRemoved(read) {
  try {
    return read();
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return undefined;
  }
}

export function defaultCodexHome() {
  return resolveCodexHome();
}

/**
 * sessionMetaCache ({ entries: Map, dirty }) is optional. A rollout's session_meta line is written once and the
 * file only grows, so its cwd is reused while dev/ino match and the file is not smaller than when it was read;
 * this skips opening every rollout on each call.
 */
export function listCodexThreadCandidates({
  codexHome = defaultCodexHome(),
  projectPath = process.cwd(),
  allProjects = false,
  limit = 10,
  sessionMetaCache,
  includeRolloutStat = false, // adds rolloutStat (see rolloutStatOf)
} = {}) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error('limit must be an integer >= 1');
  }

  const index = readSessionIndex(codexHome);
  const rollouts = findRolloutFiles(join(codexHome, 'sessions'));
  const normalizedProject = normalizePath(projectPath);

  const projectOf = new Map(); // cwd -> matches; normalizePath hits the disk, and rollouts share few cwds
  const candidates = rollouts
    .map((rollout) => {
      const meta = cachedSessionMeta(rollout, sessionMetaCache);
      if (meta === undefined) return null; // removed since it was listed
      const indexed = index.get(rollout.threadId) ?? {};
      const cwd = meta?.cwd ?? null;
      if (cwd && !projectOf.has(cwd)) projectOf.set(cwd, isSameProjectOrDescendant(normalizePath(cwd), normalizedProject));
      const matchesProject = cwd ? projectOf.get(cwd) : false;
      return {
        id: rollout.threadId,
        threadName: indexed.thread_name ?? null,
        updatedAt: rollout.mtimeIso,
        indexedUpdatedAt: indexed.updated_at ?? null,
        rolloutStartedAt: rollout.startedAt,
        rolloutPath: rollout.path,
        cwd,
        source: meta?.source ?? null,
        cliVersion: meta?.cli_version ?? null,
        matchesProject,
        mtimeMs: rollout.mtimeMs,
        ...(includeRolloutStat ? { rolloutStat: rollout.rolloutStat } : {}),
      };
    })
    .filter((candidate) => candidate && (allProjects || candidate.matchesProject))
    .sort(compareCandidates);

  if (sessionMetaCache) pruneSessionMetaCache(sessionMetaCache, rollouts);
  return candidates.slice(0, limit);
}

/**
 * The rollout path a host reported for this thread, when it really is that thread's rollout inside
 * CODEX_HOME/sessions. Anything else (outside the sessions tree, another thread, a symlink out) is
 * rejected so the caller walks the tree instead of reading a file the payload merely named.
 */
function trustedRolloutHint(hint, threadId, codexHome) {
  if (typeof hint !== 'string' || hint.length === 0) return null;
  try {
    const real = realpathSync.native(hint);
    const root = realpathSync.native(join(codexHome, 'sessions'));
    if (!real.startsWith(root + sep)) return null;
    const match = ROLLOUT_RE.exec(basename(real));
    if (!match || match[2] !== threadId) return null;
    const stat = statSync(real);
    if (!stat.isFile()) return null;
    return {
      path: real,
      threadId,
      startedAt: match[1],
      mtimeMs: stat.mtimeMs,
      mtimeIso: stat.mtime.toISOString(),
    };
  } catch {
    return null;
  }
}

export function findCodexThreadCandidate({
  threadId,
  codexHome = defaultCodexHome(),
  projectPath = process.cwd(),
  requireProjectMatch = true,
  rolloutPathHint = null,
  // The home the hint must lie in. A caller passes the host's own home, never one derived from the hint itself.
  hintCodexHome = codexHome,
} = {}) {
  if (typeof threadId !== 'string' || threadId.length === 0) {
    throw new Error('threadId is required');
  }

  const hinted = trustedRolloutHint(rolloutPathHint, threadId, hintCodexHome);
  const hintedMeta = hinted ? readSessionMeta(hinted.path) : null;
  if (hinted && hintedMeta !== undefined && !(typeof hintedMeta?.id === 'string' && hintedMeta.id !== threadId)) {
    const meta = hintedMeta;
    const cwd = meta?.cwd ?? null;
    const matchesProject = cwd ? isSameProjectOrDescendant(normalizePath(cwd), normalizePath(projectPath)) : false;
    // session_index.jsonl only supplies thread names, which capture does not use.
    if (!requireProjectMatch || matchesProject) {
      return {
        id: threadId,
        threadName: null,
        updatedAt: hinted.mtimeIso,
        indexedUpdatedAt: null,
        rolloutStartedAt: hinted.startedAt,
        rolloutPath: hinted.path,
        cwd,
        source: meta?.source ?? null,
        cliVersion: meta?.cli_version ?? null,
        forkedFromId: typeof meta?.forked_from_id === 'string' && meta.forked_from_id ? meta.forked_from_id : null,
        matchesProject,
        mtimeMs: hinted.mtimeMs,
      };
    }
  }

  const index = readSessionIndex(codexHome, threadId);
  const rollouts = findRolloutFiles(join(codexHome, 'sessions'));
  const normalizedProject = normalizePath(projectPath);

  const matches = rollouts
    .filter((rollout) => rollout.threadId === threadId)
    .map((rollout) => {
      const meta = readSessionMeta(rollout.path);
      if (meta === undefined) return null;
      const indexed = index.get(rollout.threadId) ?? {};
      const cwd = meta?.cwd ?? null;
      const matchesProject = cwd ? isSameProjectOrDescendant(normalizePath(cwd), normalizedProject) : false;
      return {
        id: rollout.threadId,
        threadName: indexed.thread_name ?? null,
        updatedAt: rollout.mtimeIso,
        indexedUpdatedAt: indexed.updated_at ?? null,
        rolloutStartedAt: rollout.startedAt,
        rolloutPath: rollout.path,
        cwd,
        source: meta?.source ?? null,
        cliVersion: meta?.cli_version ?? null,
        forkedFromId: typeof meta?.forked_from_id === 'string' && meta.forked_from_id ? meta.forked_from_id : null,
        matchesProject,
        mtimeMs: rollout.mtimeMs,
      };
    })
    .filter((candidate) => candidate && (!requireProjectMatch || candidate.matchesProject))
    .sort(compareCandidates);

  return matches[0] ?? null;
}

export function readSessionIndex(codexHome = defaultCodexHome(), onlyThreadId = null) {
  const path = join(codexHome, 'session_index.jsonl');
  const index = new Map();
  if (!existsSync(path)) return index;

  for (const line of (unlessRemoved(() => readFileSync(path, 'utf8')) ?? '').split('\n')) {
    if (!line.trim()) continue;
    if (onlyThreadId && !line.includes(onlyThreadId)) continue; // other threads' rows are not parsed
    try {
      const row = JSON.parse(line);
      if (row && typeof row.id === 'string') {
        index.set(row.id, row);
      }
    } catch {
      // Corrupt index rows are ignored; rollout files remain the source of candidates.
    }
  }
  return index;
}

/** Lossless [dev, ino, size, mtimeNs, ctimeNs] of a `{ bigint: true }` stat (NTFS file ids exceed 2^53). */
export function rolloutStatOf(stat) {
  return [String(stat.dev), String(stat.ino), Number(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)];
}

function findRolloutFiles(root) {
  if (!existsSync(root)) return [];

  const out = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of unlessRemoved(() => readdirSync(dir, { withFileTypes: true })) ?? []) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const match = ROLLOUT_RE.exec(entry.name);
      if (!match) continue;
      const stat = unlessRemoved(() => statSync(path, { bigint: true }));
      if (!stat) continue;
      out.push({
        path,
        threadId: match[2],
        startedAt: match[1],
        dev: Number(stat.dev),
        ino: Number(stat.ino),
        size: Number(stat.size),
        rolloutStat: rolloutStatOf(stat),
        // the same arithmetic as a numeric stat's mtimeMs
        mtimeMs: Number(stat.mtimeNs / 1_000_000_000n) * 1000 + Number(stat.mtimeNs % 1_000_000_000n) / 1e6,
        mtimeIso: stat.mtime.toISOString(),
      });
    }
  }
  return out;
}

function cachedSessionMeta(rollout, cache) {
  const hit = cache?.entries.get(rollout.path);
  if (hit && hit.dev === rollout.dev && hit.ino === rollout.ino && rollout.size >= hit.size) return hit.meta;
  const meta = readSessionMeta(rollout.path);
  // A missing or half-written first line is not cached; it is read again next time.
  if (cache && typeof meta?.cwd === 'string' && meta.cwd) {
    cache.entries.set(rollout.path, { dev: rollout.dev, ino: rollout.ino, size: rollout.size, meta: { cwd: meta.cwd, source: meta.source, cli_version: meta.cli_version } });
    cache.dirty = true;
  }
  return meta;
}

function pruneSessionMetaCache(cache, rollouts) {
  const live = new Set(rollouts.map((rollout) => rollout.path));
  for (const path of cache.entries.keys()) if (!live.has(path)) { cache.entries.delete(path); cache.dirty = true; }
}

function readSessionMeta(path) {
  const firstLine = unlessRemoved(() => readFirstLine(path));
  if (firstLine === undefined) return undefined; // the file is gone, unlike null: a file without session_meta
  if (!firstLine.trim()) return null;
  try {
    const row = JSON.parse(firstLine);
    if (row?.type !== 'session_meta' || !row.payload) return null;
    return row.payload;
  } catch {
    return null;
  }
}

const FIRST_LINE_BUFFER = Buffer.allocUnsafe(64 * 1024);

function readFirstLine(path) {
  const fd = openSync(path, 'r');
  try {
    const bytes = readSync(fd, FIRST_LINE_BUFFER, 0, FIRST_LINE_BUFFER.length, 0);
    const newline = FIRST_LINE_BUFFER.subarray(0, bytes).indexOf(10);
    return FIRST_LINE_BUFFER.toString('utf8', 0, newline < 0 ? bytes : newline); // decode one line, not 64 KiB
  } finally {
    closeSync(fd);
  }
}

function compareCandidates(a, b) {
  if (a.mtimeMs !== b.mtimeMs) {
    return b.mtimeMs - a.mtimeMs;
  }
  return String(b.rolloutPath).localeCompare(String(a.rolloutPath));
}

function normalizePath(value) {
  const raw = String(value);
  if (/^[A-Za-z]:[\\/]/.test(raw)) {
    let resolved = raw;
    try {
      if (existsSync(raw)) resolved = realpathSync.native(raw);
    } catch {
      // Keep the lexical Windows path when it cannot be resolved.
    }
    return resolved.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }
  let resolved = resolve(value);
  try {
    if (existsSync(resolved)) resolved = realpathSync.native(resolved);
  } catch {
    // Keep the lexical path when it cannot be resolved.
  }
  return resolved.split(sep).join('/').replace(/\/+$/, '');
}

function isSameProjectOrDescendant(candidate, root) {
  if (!candidate || !root) return false;
  return candidate === root || candidate.startsWith(`${root}/`);
}

export { normalizePath as normalizeCodexProjectPath, isSameProjectOrDescendant as isCodexProjectOrDescendant };
