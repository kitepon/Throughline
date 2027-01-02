/**
 * `throughline l1-worker --db <path> --session <id> --project <path> --host <host>`
 * 切り離して起こされ、L1 要約を1歩だけ進める。同じ会話の worker は lockfile で1つにする。
 */
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../db.mjs';
import { L1_HOST_DEFAULTS } from '../haiku-summarizer.mjs';
import { logHookFailure } from '../hook-failure-log.mjs';
import { runLazyL1Step } from '../l1-step.mjs';
import { loadFlatMachine, nextState } from '../flat-machine.mjs';
import { ensurePrivateDir } from '../private-fs.mjs';
import { appStateRoot } from '../storage-roots.mjs';

const LOCK = loadFlatMachine(new URL('./l1-worker-lock.machine.json', import.meta.url));

// claude のやり直し（30秒×3回）より長くする。
export const L1_WORKER_LOCK_STALE_MS = 120_000;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i]?.replace(/^--/, '');
    if (!['db', 'session', 'project', 'host'].includes(name) || !argv[i + 1]) throw new Error('E_L1_WORKER_ARGS');
    out[name] = argv[i + 1];
  }
  if (!out.db || !out.session || !out.project || !Object.hasOwn(L1_HOST_DEFAULTS, out.host ?? '')) {
    throw new Error('E_L1_WORKER_ARGS');
  }
  return out;
}

/** 持ち主が死んだか、古すぎる lock は取り直せる。 */
function isStale(path, now) {
  try {
    const { pid, startedAt } = JSON.parse(readFileSync(path, 'utf8'));
    if (now - startedAt > L1_WORKER_LOCK_STALE_MS) return true;
    try { process.kill(pid, 0); return false; }
    catch (error) { return error.code === 'ESRCH'; }
  } catch {
    // 書きかけか、消えた直後。mtime で古さを見る。
    try { return now - statSync(path).mtimeMs > L1_WORKER_LOCK_STALE_MS; }
    catch { return true; }
  }
}

export function acquireL1WorkerLock(key, { directory = join(appStateRoot(), 'l1-workers'), now = Date.now() } = {}) {
  ensurePrivateDir(directory);
  const path = join(directory, `${createHash('sha256').update(key).digest('hex')}.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, JSON.stringify({ pid: process.pid, startedAt: now }), { flag: 'wx', mode: 0o600 });
      return () => {
        if (nextState(LOCK, 'locked', 'RELEASE') === 'unlocked') rmSync(path, { force: true });
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!isStale(path, now)) return null;
      rmSync(path, { force: true });
    }
  }
  return null;
}

export function run(argv) {
  try {
    const { db: dbPath, session, project, host } = parseArgs(argv);
    const release = acquireL1WorkerLock(`${dbPath}\0${session}`);
    if (!release) return 0;
    try {
      const db = openDb(dbPath);
      try { runLazyL1Step(db, session, project, { host }); }
      finally { db.close(); }
    } finally {
      release();
    }
    return 0;
  } catch (error) {
    logHookFailure('L1_WORKER_FAILED', error);
    process.stderr.write(`[l1-worker] ${error.message}\n`);
    return 1;
  }
}
