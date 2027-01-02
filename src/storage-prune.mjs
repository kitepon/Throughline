/**
 * `throughline storage prune` (ADR 0091): delete whole finished sessions older than N days, then VACUUM.
 * Active sessions stay whole. Nothing is created for a store that does not exist.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statfsSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BATON_TTL_MS } from './baton.mjs';
import { DETAIL_KIND_VALUES } from './constants.mjs';
import { CURRENT_VERSION, WAL_SIZE_LIMIT_BYTES, isSqliteBusy, openReadOnlyDb, settleFirstRead } from './db.mjs';
import { applyAndVerifyWindowsAcl, isWindows, verifyWindowsAcl } from './os/windows-acl.mjs';
import { loadFlatMachine, nextState } from './flat-machine.mjs';
import { ensurePrivateFile } from './private-fs.mjs';
import { STALE_DELETE_MS } from './state-file.mjs';
import { upsertPruneWatermark } from './storage-prune-watermark.mjs';
import { dataRoot, storageLocations } from './storage-roots.mjs';

const MACHINE = loadFlatMachine(new URL('./storage-prune.machine.json', import.meta.url));

export const STORAGE_PRUNE_SCHEMA = 'throughline.storage_prune.v1';
export const MAX_RETENTION_DAYS = 36_500;
export const PRUNE_BUSY_TIMEOUT_MS = 30_000;
export const PRUNE_BATCH_SESSIONS = 50;
export const VACUUM_MIN_HEADROOM_BYTES = 64 * 1024 * 1024;

const DAY_MS = 86_400_000;
const CHILD_TABLES = ['bodies', 'details', 'skeletons'];
const REMOTE_NAME = /^[0-9a-f]{64}\.sqlite$/u;
const FINISHED_HANDOFF = new Set(['continued', 'failed', 'unknown']);
const LIVE_AUTO_HANDOFF = new Set(['requested', 'launching', 'launched', 'sent', 'unknown']);

export class StoragePruneError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const marks = (values) => values.map(() => '?').join(', ');
const chunks = (values, size) => Array.from({ length: Math.ceil(values.length / size) },
  (_, index) => values.slice(index * size, (index + 1) * size));

function stat(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function entries(directory) {
  try {
    return readdirSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

const unsafe = (what) => new StoragePruneError('THROUGHLINE_STORE_UNSAFE', `unsafe store path: ${what}`);

function requireDirectory(path, info = stat(path)) {
  if (info && !info.isDirectory()) throw unsafe(path); // lstat: a symlink is not a directory
  return info;
}

function requireDatabase(path) {
  for (const suffix of ['', '-wal', '-shm']) {
    const info = stat(path + suffix);
    if (info && !info.isFile()) throw unsafe(path + suffix);
    if (info && suffix === '' && process.platform !== 'win32' && (info.uid !== process.getuid() || info.nlink !== 1)) {
      throw unsafe(path);
    }
  }
}

function requireOwnerAcl(path, directory) {
  try {
    verifyWindowsAcl(path, directory);
  } catch {
    throw unsafe(path);
  }
}

/** The existing databases, checked before any is opened: remote ones smallest first, the main one last. */
function targets(root) {
  if (!requireDirectory(root)) return [];
  requireDirectory(join(root, 'vacuum-tmp'));
  const found = [];
  const remoteDir = join(root, 'remote-transcripts');
  if (requireDirectory(remoteDir)) {
    if (isWindows()) requireOwnerAcl(remoteDir, true);
    for (const name of entries(remoteDir).filter((entry) => REMOTE_NAME.test(entry))) {
      const path = join(remoteDir, name);
      requireDatabase(path);
      if (isWindows()) requireOwnerAcl(path, false);
      found.push({ path, remoteKey: name.slice(0, 64), size: lstatSync(path).size });
    }
    found.sort((a, b) => a.size - b.size);
  }
  const main = join(root, 'throughline.db');
  if (stat(main)) {
    requireDatabase(main);
    found.push({ path: main, remoteKey: null });
  }
  for (const target of found) {
    const db = openReadOnlyDb(target.path);
    try {
      if (db.prepare('PRAGMA user_version').get().user_version > CURRENT_VERSION) {
        throw new StoragePruneError('THROUGHLINE_FUTURE_SCHEMA', 'a store was written by a newer Throughline');
      }
    } finally {
      db.close();
    }
  }
  return found;
}

const storeBytes = (found) => found.reduce((sum, { path }) =>
  sum + ['', '-wal', '-shm'].reduce((size, suffix) => size + (stat(path + suffix)?.size ?? 0), 0), 0);

/** What this database has: stores of schema v4 and later are pruned without migrating them. */
function shapeOf(db) {
  const names = (type) => new Set(db.prepare('SELECT name FROM sqlite_master WHERE type = ?').all(type).map((row) => row.name));
  const tables = names('table');
  const columns = (table) => new Set(tables.has(table)
    ? db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name) : []);
  return {
    tables, indexes: names('index'),
    sessions: columns('sessions'), details: columns('details'), handoffs: columns('codex_handoffs'),
  };
}

// Read only: readAllSessionStates() in state-file.mjs deletes stale and corrupt files.
function jsonFiles(directory) {
  const values = [];
  for (const name of entries(directory).filter((entry) => entry.endsWith('.json'))) {
    try {
      values.push(JSON.parse(readFileSync(join(directory, name), 'utf8')));
    } catch {
      // A file that cannot be read or parsed protects nothing.
    }
  }
  return values;
}

/** Session ids something else still points at, and the merged_into links between sessions. */
function references(db, shape, { root, isMain, cutoffMs, now }) {
  const ids = new Set();
  const add = (...values) => values.forEach((value) => { if (typeof value === 'string' && value) ids.add(value); });
  if (isMain) {
    for (const state of jsonFiles(join(root, 'state'))) {
      if (now - state?.updatedAt <= STALE_DELETE_MS) add(state.sessionId);
    }
    for (const record of jsonFiles(join(root, 'claude-auto-handoff'))) {
      if (record?.schema === 'throughline.claude_auto_handoff.v1' &&
          (record.updated_at >= cutoffMs || LIVE_AUTO_HANDOFF.has(record.state))) {
        add(record.source_session_id, record.successor?.session_id);
      }
    }
  }
  if (shape.tables.has('handoff_batons')) {
    for (const row of db.prepare('SELECT session_id FROM handoff_batons WHERE created_at >= ?')
      .all(Math.min(cutoffMs, now - BATON_TTL_MS))) add(row.session_id);
  }
  if (shape.tables.has('pending_handoffs')) {
    for (const row of db.prepare('SELECT session_id, auto_predecessor_id FROM pending_handoffs WHERE created_at >= ?')
      .all(cutoffMs)) add(row.session_id, row.auto_predecessor_id);
  }
  if (shape.tables.has('codex_handoffs')) {
    const rows = new Map(db.prepare('SELECT * FROM codex_handoffs').all().map((row) => [row.handoff_id, row]));
    const seen = new Set();
    for (const first of rows.values()) {
      if (FINISHED_HANDOFF.has(first.state) && first.updated_at < cutoffMs) continue;
      for (let row = first; row && !seen.has(row.handoff_id); row = rows.get(row.previous_handoff_id)) {
        seen.add(row.handoff_id);
        add(row.source_session_id, row.target_thread_id && `codex:${row.target_thread_id}`);
      }
    }
  }
  const links = new Map();
  if (shape.sessions.has('merged_into')) {
    const link = (a, b) => links.set(a, [...(links.get(a) ?? []), b]);
    for (const row of db.prepare('SELECT session_id, merged_into FROM sessions WHERE merged_into IS NOT NULL').all()) {
      link(row.session_id, row.merged_into);
      link(row.merged_into, row.session_id);
    }
  }
  return { ids, links };
}

/** Returns isProtected(sessionId): a session is kept when anything in its merged_into group is still in use. */
function protection(db, shape, scope) {
  const { ids, links } = references(db, shape, scope);
  const { cutoffMs } = scope;
  const probes = [db.prepare('SELECT 1 FROM sessions WHERE session_id = ? AND updated_at >= ?')];
  for (const table of ['bodies', 'skeletons']) {
    if (shape.tables.has(table)) {
      probes.push(db.prepare(`SELECT 1 FROM ${table} WHERE session_id = ? AND created_at >= ?`));
    }
  }
  if (shape.details.has('kind')) {
    // Seeks idx_details_session_kind; the newest id is not the newest time after an L3 self-heal.
    const kinds = [...DETAIL_KIND_VALUES].map((kind) => `'${kind}'`).join(', ');
    probes.push(db.prepare(`SELECT 1 FROM details WHERE session_id = ? AND kind IN (${kinds}) AND created_at >= ?`));
  }
  if (shape.tables.has('details')) {
    // Rows of any other kind, and stores without the column.
    probes.push(db.prepare(shape.indexes.has('idx_details_session_id')
      ? 'SELECT 1 FROM (SELECT created_at FROM details WHERE session_id = ? ORDER BY id DESC LIMIT 1) WHERE created_at >= ?'
      : 'SELECT 1 FROM details WHERE session_id = ? AND created_at >= ?'));
  }
  const known = new Map();
  return (sessionId) => {
    if (known.has(sessionId)) return known.get(sessionId);
    const group = new Set([sessionId]);
    for (const id of group) for (const next of links.get(id) ?? []) group.add(next);
    const kept = [...group].some((id) => ids.has(id) || probes.some((probe) => probe.get(id, cutoffMs) !== undefined));
    for (const id of group) known.set(id, kept);
    return kept;
  };
}

/** Which session each stored remote transcript belongs to, without reading the source BLOBs. */
function remoteSources(db, shape, remoteKey) {
  if (!shape.tables.has('remote_transcripts')) return [];
  const meta = new Map(shape.tables.has('remote_transcript_meta')
    ? db.prepare('SELECT claude_session_id, session_id FROM remote_transcript_meta').all()
      .map((row) => [row.claude_session_id, row.session_id]) : []);
  const rows = db.prepare('SELECT claude_session_id, session_name FROM remote_transcripts').all();
  let botId;
  for (const { session_name: name } of rows) {
    const parts = name.split('-');
    botId = [name, ...parts.map((_, index) => parts.slice(0, index + 1).join('-'))]
      .find((candidate) => sha256(candidate) === remoteKey);
    if (botId !== undefined) break;
  }
  return rows.map(({ claude_session_id: claudeId }) => ({
    claudeId,
    sessionId: meta.get(claudeId) ?? (botId === undefined ? null
      : `remote-claude-${sha256(JSON.stringify([botId, claudeId]))}`),
  }));
}

/** Rows that belong to no session and are older than the cutoff. */
function orphanIds(db, shape, table, sessions) {
  if (!shape.tables.has(table)) return [];
  return db.prepare(`SELECT DISTINCT session_id FROM ${table}`).all().map((row) => row.session_id)
    .filter((id) => !sessions.has(id));
}

const count = (db, sql, values) => db.prepare(sql).get(...values).n;

function plan(db, shape, scope, target) {
  const sessions = new Set(db.prepare('SELECT session_id FROM sessions').all().map((row) => row.session_id));
  const isProtected = protection(db, shape, scope);
  const expired = [...sessions].filter((id) => !isProtected(id));
  const orphans = Object.fromEntries(CHILD_TABLES.map((table) => [table, orphanIds(db, shape, table, sessions)]));
  const sources = remoteSources(db, shape, target.remoteKey);
  return { sessions, expired, orphans, sources, isProtected };
}

const isRemoteClaude = (id) => id.startsWith('remote-claude-');

function preview(db, shape, scope, target, pruned) {
  if (!shape.tables.has('sessions')) return;
  const { sessions, expired, orphans, sources, isProtected } = plan(db, shape, scope, target);
  const gone = new Set(expired);
  pruned.sessions += expired.length;
  for (const table of CHILD_TABLES.filter((name) => shape.tables.has(name))) {
    for (const ids of chunks(expired, 500)) {
      pruned[table] += count(db, `SELECT COUNT(*) AS n FROM ${table} WHERE session_id IN (${marks(ids)})`, ids);
    }
    for (const id of orphans[table]) {
      pruned[table] += count(db, `SELECT COUNT(*) AS n FROM ${table} WHERE session_id = ? AND created_at < ?`,
        [id, scope.cutoffMs]);
    }
  }
  const noRemoteLeft = ![...sessions].some((id) => isRemoteClaude(id) && isProtected(id));
  pruned.remoteSources += sources.filter(({ sessionId }) => sessionId === null ? noRemoteLeft
    : gone.has(sessionId) || !sessions.has(sessionId)).length;
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function deleteSources(db, shape, claudeIds) {
  let removed = 0;
  for (const ids of chunks(claudeIds, 500)) {
    removed += Number(db.prepare(`DELETE FROM remote_transcripts WHERE claude_session_id IN (${marks(ids)})`).run(...ids).changes);
    if (shape.tables.has('remote_transcript_meta')) {
      db.prepare(`DELETE FROM remote_transcript_meta WHERE claude_session_id IN (${marks(ids)})`).run(...ids);
    }
  }
  return removed;
}

/** One batch, re-checked under the write lock: a session that became active since the plan stays. */
function deleteBatch(db, shape, scope, target, candidates, watermark) {
  return transaction(db, () => {
    const isProtected = protection(db, shape, scope);
    const exists = db.prepare('SELECT 1 FROM sessions WHERE session_id = ?');
    const ids = candidates.filter((id) => exists.get(id) !== undefined && !isProtected(id));
    const done = { sessions: 0, bodies: 0, details: 0, skeletons: 0, remoteSources: 0 };
    if (ids.length === 0) return done;
    const remove = (table) => shape.tables.has(table)
      ? Number(db.prepare(`DELETE FROM ${table} WHERE session_id IN (${marks(ids)})`).run(...ids).changes) : 0;
    for (const table of CHILD_TABLES) done[table] = remove(table);
    for (const table of ['codex_capture_cursor', 'pending_handoffs', 'injection_log']) remove(table);
    const batch = new Set(ids);
    done.remoteSources = deleteSources(db, shape, remoteSources(db, shape, target.remoteKey)
      .filter(({ sessionId }) => batch.has(sessionId)).map(({ claudeId }) => claudeId));
    done.sessions = remove('sessions');
    upsertPruneWatermark(db, watermark);
    return done;
  });
}

/** Orphans and expired auxiliary rows. */
function deleteLeftovers(db, shape, scope, target, orphans, watermark) {
  const { cutoffMs, now } = scope;
  return transaction(db, () => {
    const done = { sessions: 0, bodies: 0, details: 0, skeletons: 0, remoteSources: 0 };
    let other = 0;
    const run = (sql, ...values) => Number(db.prepare(sql).run(...values).changes);
    const noSession = (table) => `NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.session_id = ${table}.session_id)`;
    for (const table of CHILD_TABLES) {
      for (const id of orphans[table]) {
        done[table] += run(`DELETE FROM ${table} WHERE session_id = ? AND created_at < ? AND ${noSession(table)}`, id, cutoffMs);
      }
    }
    if (shape.tables.has('codex_capture_cursor')) {
      other += run(`DELETE FROM codex_capture_cursor WHERE updated_at < ? AND ${noSession('codex_capture_cursor')}`, cutoffMs);
    }
    const isProtected = protection(db, shape, scope);
    if (shape.tables.has('pending_handoffs')) {
      for (const row of db.prepare('SELECT session_id, auto_predecessor_id FROM pending_handoffs WHERE created_at < ?').all(cutoffMs)) {
        if (isProtected(row.session_id) || (row.auto_predecessor_id && isProtected(row.auto_predecessor_id))) continue;
        other += run('DELETE FROM pending_handoffs WHERE session_id = ?', row.session_id);
      }
    }
    if (shape.tables.has('handoff_batons')) {
      const before = Math.min(cutoffMs, now - BATON_TTL_MS);
      for (const row of db.prepare('SELECT project_path, session_id FROM handoff_batons WHERE created_at < ?').all(before)) {
        if (!isProtected(row.session_id)) other += run('DELETE FROM handoff_batons WHERE project_path = ?', row.project_path);
      }
    }
    if (shape.tables.has('injection_log')) other += run('DELETE FROM injection_log WHERE created_at < ?', cutoffMs);
    const sources = remoteSources(db, shape, target.remoteKey);
    if (sources.length > 0) {
      const sessions = new Set(db.prepare('SELECT session_id FROM sessions').all().map((row) => row.session_id));
      const noRemoteLeft = ![...sessions].some(isRemoteClaude);
      done.remoteSources = deleteSources(db, shape, sources.filter(({ sessionId }) =>
        sessionId === null ? noRemoteLeft : !sessions.has(sessionId)).map(({ claudeId }) => claudeId));
    }
    if (other + Object.values(done).reduce((sum, n) => sum + n, 0) > 0) upsertPruneWatermark(db, watermark);
    return { ...done, other };
  });
}

/** Temp directories left by a run that was killed. */
function sweepTemp(parent, now) {
  for (const name of entries(parent)) {
    const pid = Number(/^(\d+)-/u.exec(name)?.[1]);
    if (!pid) continue;
    const path = join(parent, name);
    let dead = false;
    try { process.kill(pid, 0); } catch (error) { dead = error.code === 'ESRCH'; }
    const info = stat(path);
    if (info && (dead || now - info.mtimeMs > DAY_MS)) rmSync(path, { recursive: true, force: true });
  }
}

function truncateWal(db) {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 1) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

function vacuum(db, target, root, statfs) {
  const pragma = (name) => Object.values(db.prepare(`PRAGMA ${name}`).get())[0];
  truncateWal(db);
  const liveBytes = (pragma('page_count') - pragma('freelist_count')) * pragma('page_size');
  const disk = statfs(dirname(target.path));
  const availableBytes = disk.bavail * (disk.frsize || disk.bsize);
  const requiredBytes = Math.ceil(liveBytes * 2.2) + VACUUM_MIN_HEADROOM_BYTES;
  if (availableBytes < requiredBytes) {
    throw new StoragePruneError('THROUGHLINE_INSUFFICIENT_SPACE', 'not enough free space to compact the store',
      { requiredBytes, availableBytes });
  }
  // The default temp directory can be a small RAM disk, so SQLite's temp copy goes beside the store.
  const parent = join(root, 'vacuum-tmp');
  const directory = join(parent, `${process.pid}-${randomUUID()}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const names = isWindows() ? ['SQLITE_TMPDIR', 'TMP', 'TEMP'] : ['SQLITE_TMPDIR'];
  const previous = names.map((name) => [name, process.env[name]]);
  try {
    if (isWindows()) applyAndVerifyWindowsAcl(directory, true);
    for (const name of names) process.env[name] = directory;
    db.exec('VACUUM');
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(directory, { recursive: true, force: true });
    try { rmdirSync(parent); } catch { /* another run's directory is still there */ }
  }
  truncateWal(db);
  ensurePrivateFile(target.path);
  if (isWindows() && target.remoteKey) requireOwnerAcl(target.path, false);
}

function openForPrune(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout = ${PRUNE_BUSY_TIMEOUT_MS}`);
    settleFirstRead(db);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * @param {object} options
 * @param {number} options.days keep sessions used within this many days
 * @param {boolean} [options.dryRun] count only; nothing is written
 * @param {Function} [options.statfs] free-space source (tests)
 * @param {{beforeBatch?: Function, beforeVacuum?: Function}} [options.hooks] tests
 */
export async function pruneStorage({
  days, dryRun = false, env = process.env, now = Date.now(), statfs = statfsSync, hooks = {},
}) {
  const root = dataRoot({ env });
  const cutoffMs = Math.max(0, now - days * DAY_MS);
  const pruned = { sessions: 0, bodies: 0, details: 0, skeletons: 0, remoteSources: 0 };
  const watermark = { cutoffMs, prunedAt: now, days };
  let vacuumed = false;
  let interrupted = false;
  let state = MACHINE.initial;
  const step = (event) => { state = nextState(MACHINE, state, event) ?? state; };
  const interrupt = () => { interrupted = true; };
  const signals = dryRun ? [] : ['SIGTERM', 'SIGINT'];
  for (const signal of signals) process.on(signal, interrupt);
  // The event loop must turn for a signal to arrive between synchronous steps.
  const checkpoint = async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    if (interrupted) throw new StoragePruneError('THROUGHLINE_INTERRUPTED', 'storage prune interrupted');
  };
  try {
    step('START');
    const found = targets(root);
    step('INSPECTED');
    const bytesBefore = storeBytes(found);
    if (!dryRun && found.length > 0) sweepTemp(join(root, 'vacuum-tmp'), now);
    for (const target of found) {
      const scope = { root, isMain: target.remoteKey === null, cutoffMs, now };
      if (dryRun) {
        const db = openReadOnlyDb(target.path);
        try { preview(db, shapeOf(db), scope, target, pruned); } finally { db.close(); }
        continue;
      }
      await checkpoint();
      const db = openForPrune(target.path);
      step('OPEN');
      try {
        const shape = shapeOf(db);
        if (!shape.tables.has('sessions')) {
          step('NOTHING_TO_PRUNE');
          continue;
        }
        const { expired, orphans } = plan(db, shape, scope, target);
        let removed = 0;
        const add = (done) => {
          for (const [key, value] of Object.entries(done)) {
            removed += value;
            if (key in pruned) pruned[key] += value;
          }
        };
        for (const ids of chunks(expired, PRUNE_BATCH_SESSIONS)) {
          await hooks.beforeBatch?.({ path: target.path, ids });
          await checkpoint();
          add(deleteBatch(db, shape, scope, target, ids, watermark));
          step('BATCH_COMMIT');
          db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
        }
        add(deleteLeftovers(db, shape, scope, target, orphans, watermark));
        step('PRUNED');
        if (removed > 0 || db.prepare('PRAGMA freelist_count').get().freelist_count > 0) {
          await hooks.beforeVacuum?.({ path: target.path });
          await checkpoint();
          step('VACUUM_START');
          vacuum(db, target, root, statfs);
          step('VACUUM_OK');
          vacuumed = true;
        } else {
          step('NO_VACUUM_NEEDED');
        }
      } finally {
        db.close();
      }
    }
    const bytesAfter = dryRun ? bytesBefore : storeBytes(found);
    step('DONE');
    return {
      schema: STORAGE_PRUNE_SCHEMA, status: state, source: storageLocations(env).source, dryRun, days,
      cutoffIso: new Date(cutoffMs).toISOString(), pruned, bytesBefore, bytesAfter,
      reclaimedBytes: dryRun ? 0 : Math.max(0, bytesBefore - bytesAfter), vacuumed,
    };
  } catch (error) {
    step(error?.code === 'THROUGHLINE_INTERRUPTED' ? 'INTERRUPT' : 'ERROR');
    if (error instanceof StoragePruneError) throw error;
    if (isSqliteBusy(error)) throw new StoragePruneError('THROUGHLINE_DB_BUSY', 'the store stayed locked');
    throw new StoragePruneError('THROUGHLINE_STORAGE_PRUNE_FAILED', String(error?.message ?? error));
  } finally {
    for (const signal of signals) process.removeListener(signal, interrupt);
  }
}
