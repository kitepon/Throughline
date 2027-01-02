import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { loadFlatMachine, nextState } from '../flat-machine.mjs';

const JOURNAL = loadFlatMachine(new URL('./windows-package-update.machine.json', import.meta.url));
const LOCK = loadFlatMachine(new URL('./windows-update-lock.machine.json', import.meta.url));

/** No directory moves: a mapped native DLL may be read but cannot be renamed on Windows. */
export function packageFiles(root, prefix = '') {
  const files = [];
  if (lstatSync(root).isSymbolicLink()) throw new Error('update_symlink_rejected');
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name), rel = join(prefix, name), stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error('update_symlink_rejected');
    if (stat.isDirectory()) files.push(...packageFiles(path, rel));
    else if (stat.isFile()) files.push(rel);
    else throw new Error('update_special_file_rejected');
  }
  return files;
}

function atomicWrite(path, bytes) {
  mkdirSync(dirname(path), { recursive: true });
  const pending = `${path}.${randomUUID()}.next`;
  try { writeFileSync(pending, bytes, { flag: 'wx' }); renameSync(pending, path); }
  finally { rmSync(pending, { force: true }); }
}

export function packagePathsOverlap(source, target, path = { relative, resolve, isAbsolute, sep }) {
  const inside = (root, candidate) => {
    const rel = path.relative(path.resolve(root), path.resolve(candidate));
    return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
  };
  return inside(source, target) || inside(target, source);
}

/** Roll back every completed file mutation. Keep the journal if rollback itself fails. */
export function promoteWindowsPackage(source, target, journal, { replace = atomicWrite } = {}) {
  if (packagePathsOverlap(source, target)) {
    throw new Error('update_overlapping_paths');
  }
  const old = JSON.parse(readFileSync(join(target, 'package.json')));
  const next = JSON.parse(readFileSync(join(source, 'package.json')));
  if (old.name !== 'throughline' || next.name !== 'throughline' || !isDeepStrictEqual(old.bin, next.bin)) {
    throw new Error('update_entrypoint_changed');
  }
  const incoming = packageFiles(source), existing = packageFiles(target), wanted = new Set(incoming);
  const plan = [...incoming.filter(rel => !existsSync(join(target, rel)) ||
    !readFileSync(join(target, rel)).equals(readFileSync(join(source, rel)))),
    ...existing.filter(rel => !wanted.has(rel))];
  // Product version only advances after every other file is in place.
  plan.sort((a, b) => Number(a === 'package.json') - Number(b === 'package.json'));
  mkdirSync(journal, { recursive: true, mode: 0o700 });
  const entries = plan.map(rel => ({ rel, existed: existsSync(join(target, rel)), incoming: wanted.has(rel) }));
  for (const entry of entries) if (entry.existed) {
    const saved = join(journal, 'before', entry.rel);
    mkdirSync(dirname(saved), { recursive: true }); copyFileSync(join(target, entry.rel), saved);
  }
  const state = { schema: 'throughline.package_update_journal.v1', target, beforeVersion: old.version,
    afterVersion: next.version, phase: JOURNAL.initial, entries };
  const save = () => atomicWrite(join(journal, 'journal.json'), `${JSON.stringify(state)}\n`);
  save();
  const changed = [];
  try {
    state.phase = nextState(JOURNAL, state.phase, 'PROMOTE'); save();
    for (const entry of entries) {
      if (entry.incoming) replace(join(target, entry.rel), readFileSync(join(source, entry.rel)));
      else rmSync(join(target, entry.rel));
      changed.push(entry);
    }
    for (const rel of incoming) if (!readFileSync(join(target, rel)).equals(readFileSync(join(source, rel)))) {
      throw new Error('update_file_verification_failed');
    }
    state.phase = nextState(JOURNAL, state.phase, 'COMPLETE'); save();
    return { changed: changed.length, verified: incoming.length };
  } catch (cause) {
    try {
      for (const entry of changed.reverse()) {
        if (entry.existed) atomicWrite(join(target, entry.rel), readFileSync(join(journal, 'before', entry.rel)));
        else rmSync(join(target, entry.rel));
      }
      state.phase = nextState(JOURNAL, state.phase, 'ROLLBACK'); save();
    } catch (rollback) {
      throw new AggregateError([cause, rollback], 'package_update_rollback_failed');
    }
    throw cause;
  }
}

function removeCompletedJournals(recoveryRoot, target) {
  if (!existsSync(recoveryRoot)) return;
  if (!lstatSync(recoveryRoot).isDirectory()) throw new Error('update_recovery_directory_required');
  for (const entry of readdirSync(recoveryRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(entry.name)) continue;
    const journal = join(recoveryRoot, entry.name), path = join(journal, 'journal.json');
    if (!existsSync(path) || !lstatSync(path).isFile()) continue;
    let state;
    try { state = JSON.parse(readFileSync(path, 'utf8')); }
    catch (error) { if (error instanceof SyntaxError) continue; throw error; }
    if (state.schema === 'throughline.package_update_journal.v1' && state.target === target &&
        ['promoted', 'rolled_back'].includes(state.phase)) rmSync(journal, { recursive: true });
  }
}

const LOCK_WITHOUT_OWNER_MS = 60_000; // owner.json is written right after the lock folder is made
const LOCK_MAX_AGE_MS = 30 * 60_000; // no update takes this long; past it a recycled pid cannot keep the lock

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function readOwner(lock) {
  try { return JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')); } catch { return null; }
}

/** A lock whose owner is gone (SEC-283): dead pid, or no valid owner.json for a minute, or older than the longest update. */
function lockIsStale(lock) {
  const owner = readOwner(lock);
  const valid = Number.isInteger(owner?.pid) && owner.pid > 0;
  const age = Date.now() - (valid && Number.isFinite(owner.startedAt) ? owner.startedAt : statSync(lock).mtimeMs);
  if (age > LOCK_MAX_AGE_MS) return true;
  return valid ? !alive(owner.pid) : age > LOCK_WITHOUT_OWNER_MS;
}

const JOURNAL_NAME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * The displaced updater died inside promoteWindowsPackage (SEC-287): put back the files of the journal ITS owner.json named and
 * close that journal (idempotent). Any other 'promoting' journal is left inert; it is never applied to the install.
 */
function recoverDeadJournal(recoveryRoot, target, named) {
  if (typeof named !== 'string' || !JOURNAL_NAME.test(basename(named)) ||
      !samePath(dirname(resolve(named)), resolve(recoveryRoot))) return;
  const journal = join(recoveryRoot, basename(named)), path = join(journal, 'journal.json');
  let state;
  try {
    if (lstatSync(recoveryRoot).isSymbolicLink() || !lstatSync(journal).isDirectory() || !lstatSync(path).isFile()) return;
    state = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return; throw error; }
  if (state.schema !== 'throughline.package_update_journal.v1' || state.target !== target || state.phase !== 'promoting' ||
      !Array.isArray(state.entries)) return;
  for (const item of state.entries) {
    const rel = relative(target, resolve(target, String(item.rel)));
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('update_journal_entry_outside_target');
  }
  for (const item of [...state.entries].reverse()) {
    if (item.existed) atomicWrite(join(target, item.rel), readFileSync(join(journal, 'before', item.rel)));
    else rmSync(join(target, item.rel), { force: true });
  }
  state.phase = nextState(JOURNAL, state.phase, 'ROLLBACK');
  atomicWrite(path, `${JSON.stringify(state)}\n`);
}

/** Returns {tookOver, deadJournal, gone}: the displaced lock folder stays until the caller has recorded deadJournal. */
function takeLock(lock) {
  try { mkdirSync(lock); return { tookOver: false }; }
  catch (error) { if (error.code !== 'EEXIST' || !lockIsStale(lock)) throw error; }
  // rename is atomic: of two updaters that find the same stale lock only one moves it, and it reads exactly that owner.json
  const gone = `${lock}.stale-${process.pid}-${randomUUID()}`;
  renameSync(lock, gone);
  mkdirSync(lock);
  return { tookOver: true, deadJournal: readOwner(gone)?.journal, gone };
}

/** npm still resolves, downloads, verifies and installs dependencies, in a private prefix. */
export function updateWindowsPackage({ target, version, beforeVersion, npm, recoveryRoot, stderr }) {
  const lock = join(dirname(target), '.throughline-update-lock');
  // A live owner is an explicit failure; a lock whose owner is gone is taken over (SEC-283).
  const { tookOver, deadJournal, gone } = takeLock(lock);
  const journal = join(recoveryRoot, randomUUID());
  const token = randomUUID(); // release only a lock that is still ours
  // until the displaced journal is rolled back, owner.json keeps naming it, so a crash or failure here leaves it findable
  const writeOwner = (named) => atomicWrite(join(lock, 'owner.json'),
    JSON.stringify({ pid: process.pid, token, startedAt: Date.now(), target, journal: named }));
  writeOwner(typeof deadJournal === 'string' ? deadJournal : journal);
  if (gone) rmSync(gone, { recursive: true, force: true });
  let scratch;
  let rollbackFailed = false;
  let keepLock = false;
  try {
    // a torn promotion is put back first, so it cannot look like a version change
    if (tookOver) {
      try { recoverDeadJournal(recoveryRoot, target, deadJournal); } catch (error) { keepLock = true; throw error; }
      writeOwner(journal);
    }
    if (beforeVersion && JSON.parse(readFileSync(join(target, 'package.json'))).version !== beforeVersion) {
      throw new Error('installed_version_changed');
    }
    removeCompletedJournals(recoveryRoot, target);
    scratch = mkdtempSync(join(tmpdir(), 'throughline-update-'));
    const result = npm(['install', '--global', '--prefix', scratch, `throughline@${version}`, '--no-audit', '--no-fund']);
    if (result.error || result.status !== 0) {
      throw new Error('staged_package_install_failed');
    }
    const source = join(scratch, 'node_modules', 'throughline');
    const pkg = JSON.parse(readFileSync(join(source, 'package.json')));
    if (pkg.name !== 'throughline' || pkg.version !== version) throw new Error('staged_package_version_mismatch');
    // npm optional failures must not silently remove the supported Windows terminal.
    for (const [name, expected] of Object.entries({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
      const actual = JSON.parse(readFileSync(join(source, 'node_modules', name, 'package.json')));
      if (/^\d+\.\d+\.\d+$/.test(expected) && actual.version !== expected) {
        throw new Error('staged_dependency_version_mismatch');
      }
    }
    return promoteWindowsPackage(source, target, journal);
  } catch (error) {
    rollbackFailed = error.message === 'package_update_rollback_failed';
    stderr.write(`[throughline self-update] ${error.message}; recovery=${journal}\n`);
    throw error;
  } finally {
    try {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
      if (!rollbackFailed) rmSync(journal, { recursive: true, force: true });
    } finally {
      if (!rollbackFailed && !keepLock && readOwner(lock)?.token === token &&
          nextState(LOCK, 'locked', 'RELEASE') === 'unlocked') rmSync(lock, { recursive: true });
    }
  }
}
