/**
 * l1-backend-recovery.mjs — L1 要約の backend（Codex CLI）が失敗してから、復帰を確認できたかの記録 (ADR 0041)
 *
 * Codex Stop の要約は外部 CLI を呼ぶ。通信の断、利用上限、認証切れ、利用者の取り消しでも失敗する。
 * 会話の取り込みは済んでいて、要約は次の Stop がやり直すので、1回ごとの失敗は修理の対象として数えない。
 * 最初の失敗から期限（24時間）を過ぎても成功を確認できていない時だけ、runtime error として数える。
 *
 * 端末ごとに1つのファイル（~/.throughline/l1-backend-recovery.json）に、成功を確認できていない間の
 * 最初と最後の失敗の時刻だけを持つ。解決の書き込みが保存先に届かなかった時は、次の成功でやり直すために
 * first_failure_at を null にして残す (ADR 0087)。会話の内容も失敗の文面も書かない（文面は hook-failures.log に残る）。
 * 読み書きの失敗は stderr に出し、hook の結果を変えない。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { dataRoot } from './storage-roots.mjs';
import { loadFlatMachine, nextState } from './flat-machine.mjs';

const MACHINE = loadFlatMachine(new URL('./l1-backend-recovery.machine.json', import.meta.url));

export const L1_BACKEND_RECOVERY_SCHEMA = 'throughline.l1_backend_recovery.v1';
export const L1_BACKEND_UNRECOVERED_MS = 24 * 60 * 60 * 1000;

export function l1BackendRecoveryPath({ home = homedir() } = {}) {
  return join(dataRoot({ home }), 'l1-backend-recovery.json');
}

function read(path) {
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'));
    if (state?.schema !== L1_BACKEND_RECOVERY_SCHEMA || typeof state.reported !== 'boolean') return null;
    const failing = Number.isFinite(state.first_failure_at) && Number.isFinite(state.last_failure_at);
    const pendingResolve = state.first_failure_at === null && state.reported &&
      (state.last_failure_at === null || Number.isFinite(state.last_failure_at));
    return failing || pendingResolve ? state : null;
  } catch (error) {
    if (error.code !== 'ENOENT') process.stderr.write(`[l1-backend-recovery] ${error.message}\n`);
    return null;
  }
}

function stateOf(record) {
  if (!record) return MACHINE.initial;
  if (record.first_failure_at === null) return 'pending_resolve';
  return record.reported ? 'reported' : 'failing';
}

function write(path, state) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ schema: L1_BACKEND_RECOVERY_SCHEMA, ...state })}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

/**
 * backend の失敗を1回記す。最初の失敗から期限を過ぎていれば unrecovered を返す。
 * @returns {{ unrecovered: boolean, firstFailureAt: number|null }}
 */
export function noteL1BackendFailure({ home, now = Date.now() } = {}) {
  const path = l1BackendRecoveryPath({ home });
  try {
    const previous = read(path);
    const firstFailureAt = previous?.first_failure_at ?? now;
    const unrecovered = now - firstFailureAt >= L1_BACKEND_UNRECOVERED_MS;
    const from = stateOf(previous);
    const event = from !== 'failing' ? 'FAILURE' : unrecovered ? 'FAILURE_OVER_24H' : 'FAILURE_UNDER_24H';
    write(path, { first_failure_at: firstFailureAt, last_failure_at: now,
      reported: nextState(MACHINE, from, event) === 'reported' });
    return { unrecovered, firstFailureAt };
  } catch (error) {
    process.stderr.write(`[l1-backend-recovery] ${error.message}\n`);
    return { unrecovered: false, firstFailureAt: null };
  }
}

/**
 * backend が要約を返した。失敗の記録があれば消す。期限を過ぎて runtime error に数えていた時は resolve を呼び、
 * 解決を保存できた（recorded / disabled）時だけ記録を消す。それ以外は次の成功でやり直すために残す。
 * 記録が無い時（ふだん）は、ファイルの有無を1回見るだけで終わる。
 * @param {{ home?: string, resolve: () => { status: string } }} options
 * @returns {{ recovered: boolean, reported: boolean, resolved: 'not_needed'|'recorded'|'disabled'|'store_unavailable' }}
 */
export function noteL1BackendSuccess({ home, resolve } = {}) {
  if (typeof resolve !== 'function') throw new TypeError('resolve is required');
  const path = l1BackendRecoveryPath({ home });
  if (!existsSync(path)) return { recovered: false, reported: false, resolved: 'not_needed' };
  try {
    const previous = read(path);
    if (!previous?.reported) {
      if (nextState(MACHINE, stateOf(previous), 'SUCCESS') === 'healthy') rmSync(path, { force: true });
      return { recovered: true, reported: false, resolved: 'not_needed' };
    }
    let outcome;
    try {
      outcome = resolve();
    } catch (error) {
      process.stderr.write(`[l1-backend-recovery] ${error.message}\n`);
    }
    const resolved = outcome?.status === 'recorded' || outcome?.status === 'disabled';
    if (nextState(MACHINE, stateOf(previous), resolved ? 'RESOLVE_OK' : 'RESOLVE_UNAVAILABLE') === 'healthy') {
      rmSync(path, { force: true });
      return { recovered: true, reported: true, resolved: outcome.status };
    }
    try {
      write(path, { first_failure_at: null, last_failure_at: previous.last_failure_at, reported: true });
    } catch (error) {
      process.stderr.write(`[l1-backend-recovery] ${error.message}\n`);
    }
    return { recovered: true, reported: true, resolved: 'store_unavailable' };
  } catch (error) {
    process.stderr.write(`[l1-backend-recovery] ${error.message}\n`);
    return { recovered: false, reported: false, resolved: 'not_needed' };
  }
}
