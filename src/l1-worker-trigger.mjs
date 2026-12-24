/**
 * 同期の取り込み（turn-ingest / remote-ingest）から、L1 要約を切り離した process で起こす。
 * 呼び出し元は ACK をすぐ返せる。起こせなくても取り込みは成功のまま（次の取り込みでまた起こす）。
 */
import { fileURLToPath } from 'node:url';
import { L2_WINDOW, countDistinctBodyTurns } from './l1-step.mjs';
import { logHookFailure } from './hook-failure-log.mjs';
import { spawnPortable } from './os/portable-spawn-sync.mjs';

const CLI_PATH = fileURLToPath(new URL('../bin/throughline.mjs', import.meta.url));

export function needsLazyL1(db, sessionId) {
  return countDistinctBodyTurns(db, sessionId) > L2_WINDOW;
}

export function triggerLazyL1BestEffort({ dbPath, sessionId, projectPath, host }, { spawnImpl = spawnPortable, env = process.env } = {}) {
  const report = (error) => logHookFailure('L1_WORKER_START_FAILED', error);
  try {
    const child = spawnImpl(process.execPath,
      [CLI_PATH, 'l1-worker', '--db', dbPath, '--session', sessionId, '--project', projectPath, '--host', host],
      { detached: true, stdio: 'ignore', windowsHide: true, env });
    child.on('error', report);
    child.unref();
  } catch (error) {
    report(error);
  }
}
