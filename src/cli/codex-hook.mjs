import { recordRuntimeErrorBestEffort, resolveRecoveredRuntimeErrorBestEffort } from '../runtime-error-store.mjs';
import { logHookFailure } from '../hook-failure-log.mjs';
import { cloneIdentityFromEnv, forkIdentityFromEnv, resolveCloneIdentity } from '../session-kind.mjs';
import { codexHome as resolveCodexHome } from '../host-homes.mjs';

function parseArgs(argv) {
  const out = {
    event: null,
    codexThreadId: null,
    codexHome: null,
    projectPath: null,
    json: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('-') && !out.event) {
      out.event = arg;
    } else if (arg === '--codex-thread-id') {
      const value = argv[++i];
      if (!value || value.startsWith('-')) throw new Error('--codex-thread-id requires an id');
      out.codexThreadId = value;
    } else if (arg === '--codex-home') {
      const value = argv[++i];
      if (!value || value.startsWith('-')) throw new Error('--codex-home requires a path');
      out.codexHome = value;
    } else if (arg === '--project') {
      const value = argv[++i];
      if (!value || value.startsWith('-')) throw new Error('--project requires a path');
      out.projectPath = value;
    } else if (arg === '--json') {
      out.json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  // a missing event is a misconfigured hook command, not a Stop (F14); the failure is logged by run()
  if (!out.event) throw new Error('codex-hook requires an event: stop, user-prompt-submit, post-tool-use or pre-compact');
  if (!['stop', 'user-prompt-submit', 'post-tool-use', 'pre-compact'].includes(out.event)) {
    throw new Error(`unknown Codex hook event: ${out.event}`);
  }
  return out;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parsePayload(raw) {
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unknown';
    throw new Error(`failed to parse Codex hook stdin JSON: ${msg}`);
  }
}

function codexHomeFromTranscriptPath(transcriptPath) {
  if (typeof transcriptPath !== 'string') return null;
  const match = /[\\/]sessions[\\/]/.exec(transcriptPath);
  if (!match || match.index <= 0) return null;
  return transcriptPath.slice(0, match.index);
}

function suppressExperimentalWarnings() {
  if (process.env.THROUGHLINE_SHOW_EXPERIMENTAL_WARNINGS === '1') return;
  process.on('warning', (warning) => {
    if (warning?.name === 'ExperimentalWarning') return;
    process.stderr.write(`${warning.name}: ${warning.message}\n`);
  });
}

function codexAutoRefreshDisabledResult() {
  return {
    status: 'skipped',
    reason: 'codex_auto_refresh_disabled',
  };
}

async function captureCodexHookSession({
  args = {},
  payload = {},
  env = process.env,
  db = null,
  writeMonitorState = null,
  ensureMonitorTask = null,
  buildMonitorUsage = null,
  summarize = true,
} = {}) {
  if (isSpotterChildEnvironment(env)) {
    return {
      status: 'skipped',
      reason: 'spotter_child_backend',
      db,
      identity: null,
      projectPath: null,
      codexHome: null,
      captured: null,
      summarized: null,
      monitorState: null,
      usage: null,
    };
  }

  const envClone = cloneIdentityFromEnv(env); // 不正な clone の印は、何かを書く前に失敗させる
  const [
    { getDb },
    { captureCodexRolloutToDb },
    { resolveCodexThreadIdentity },
    { summarizeCodexSession },
    { writeSessionState },
    { ensureMonitorTaskFile },
    { buildCodexMonitorUsage },
  ] = await Promise.all([
    import('../db.mjs'),
    import('../codex-capture.mjs'),
    import('../codex-thread-identity.mjs'),
    import('./codex-summarize.mjs'),
    import('../state-file.mjs'),
    import('../vscode-task.mjs'),
    import('../codex-usage.mjs'),
  ]);
  const actualDb = db ?? getDb();
  const identity = resolveCodexHookThreadIdentity({ args, payload, env, resolveCodexThreadIdentity });

  if (!identity.codexThreadId) {
    return {
      status: 'skipped',
      reason: 'codex_thread_id_not_available',
      db: actualDb,
      identity,
      projectPath: null,
      codexHome: null,
      captured: null,
      summarized: null,
      monitorState: null,
      usage: null,
    };
  }

  const projectPath =
    args.projectPath ??
    (typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd());
  const codexHome =
    args.codexHome ??
    codexHomeFromTranscriptPath(payload.transcript_path ?? payload.transcriptPath) ??
    undefined;

  const clone = resolveCloneIdentity(actualDb, `codex:${identity.codexThreadId}`, env);
  const ensureTask = ensureMonitorTask ?? ensureMonitorTaskFile;
  try {
    if (!clone) ensureTask({ cwd: projectPath, env });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'unknown';
    process.stderr.write(`[codex-hook:vscode-task] ${msg}\n`);
  }

  const captured = captureCodexRolloutToDb(actualDb, {
    threadId: identity.codexThreadId,
    codexHome,
    projectPath,
    fork: forkIdentityFromEnv(env),
    clone: envClone,
    rolloutPathHint: payload.transcript_path ?? payload.transcriptPath ?? null,
    // The payload names the rollout, so it cannot also name the home that vouches for it.
    hintCodexHome: args.codexHome ?? resolveCodexHome(env),
  });

  if (captured.status !== 'captured') {
    return {
      status: 'skipped',
      reason: captured.reason ?? 'codex_capture_not_available',
      db: actualDb,
      identity,
      projectPath,
      codexHome,
      captured,
      summarized: null,
      monitorState: null,
      usage: null,
    };
  }

  const usage = (buildMonitorUsage ?? buildCodexMonitorUsage)(captured.rolloutPath, captured.parsedRollout);
  let monitorState = null;
  try {
    monitorState = clone ? null : {
      sessionId: captured.sessionId,
      host: 'codex',
      projectPath: captured.projectPath ?? projectPath,
      transcriptPath: null,
      rolloutPath: captured.rolloutPath ?? null,
      pid: process.pid,
      usage,
    };
    if (monitorState) (writeMonitorState ?? writeSessionState)(monitorState);
  } catch (err) {
    monitorState = null;
    const msg = err instanceof Error ? err.message : 'unknown';
    process.stderr.write(`[codex-hook:monitor-state] ${msg}\n`);
  }

  const summarized = summarize
    ? summarizeCodexSession(actualDb, {
        sessionId: captured.sessionId,
        projectPath: captured.projectPath ?? projectPath,
        max: 1,
        env,
        // Stop は要約の失敗で hook を落とさず、L2 全文を残す（ADR 0084）。
        strict: false,
      })
    : null;

  return {
    status: 'ok',
    reason: 'codex_rollout_captured',
    db: actualDb,
    identity,
    projectPath,
    codexHome,
    captured,
    summarized,
    monitorState,
    usage,
  };
}

function isSpotterChildEnvironment(env = {}) {
  return ['SPOTTER_PARENT_PID', 'SPOTTER_BACKEND', 'SPOTTER_CHILD_BACKEND']
    .some((name) => typeof env?.[name] === 'string' && env[name].length > 0);
}

export async function runCodexStopHook({
  args = {},
  payload = {},
  env = process.env,
  db = null,
  writeMonitorState = null,
  ensureMonitorTask = null,
  buildMonitorUsage = null,
} = {}) {
  const capturedState = await captureCodexHookSession({
    args,
    payload,
    env,
    db,
    writeMonitorState,
    ensureMonitorTask,
    buildMonitorUsage,
    summarize: true,
  });

  if (capturedState.status !== 'ok') {
    return {
      status: capturedState.status,
      reason: capturedState.reason,
      codexThreadIdSource: capturedState.identity?.codexThreadIdSource,
      captured: capturedState.captured,
      summarized: capturedState.summarized,
    };
  }

  return {
    status: 'ok',
    reason: 'codex_rollout_captured',
    codexThreadIdSource: capturedState.identity.codexThreadIdSource,
    captured: capturedState.captured,
    summarized: capturedState.summarized,
    monitorState: capturedState.monitorState,
    autoRefresh: codexAutoRefreshDisabledResult(),
  };
}

export async function runCodexUserPromptSubmitHook({
  args = {},
  payload = {},
  env = process.env,
  db = null,
  writeMonitorState = null,
  ensureMonitorTask = null,
  buildMonitorUsage = null,
} = {}) {
  return runCodexContextRefreshInstructionHook({
    eventName: 'UserPromptSubmit',
    args,
    payload,
    env,
    db,
    writeMonitorState,
    ensureMonitorTask,
    buildMonitorUsage,
  });
}

export async function runCodexPostToolUseHook({
  args = {},
  payload = {},
  env = process.env,
  db = null,
  writeMonitorState = null,
  ensureMonitorTask = null,
  buildMonitorUsage = null,
} = {}) {
  return runCodexContextRefreshInstructionHook({
    eventName: 'PostToolUse',
    args,
    payload,
    env,
    db,
    writeMonitorState,
    ensureMonitorTask,
    buildMonitorUsage,
  });
}

async function runCodexContextRefreshInstructionHook({
  eventName,
  args = {},
  payload = {},
  env = process.env,
  db = null,
  writeMonitorState = null,
  ensureMonitorTask = null,
  buildMonitorUsage = null,
} = {}) {
  void eventName;
  const capturedState = await captureCodexHookSession({
    args,
    payload,
    env,
    db,
    writeMonitorState,
    ensureMonitorTask,
    buildMonitorUsage,
    summarize: false,
  });

  if (capturedState.status !== 'ok') {
    return {
      status: capturedState.status,
      reason: capturedState.reason,
      codexThreadIdSource: capturedState.identity?.codexThreadIdSource,
      captured: capturedState.captured,
      monitorState: capturedState.monitorState,
    };
  }

  return {
    status: 'ok',
    reason: 'codex_rollout_captured',
    codexThreadIdSource: capturedState.identity.codexThreadIdSource,
    captured: capturedState.captured,
    monitorState: capturedState.monitorState,
  };
}

const L1_SUMMARIZER_BACKEND_REASONS = new Set(['codex_cli_failed', 'empty_output']);

/**
 * Codex hook が失敗した時に記録する runtime error の code を決める（ADR 0028）。
 * L1 要約の backend（Codex CLI）が非0で終わった、または空を返した失敗は、取り込みの後に起きる
 * 外部 CLI の失敗なので、hook 処理の失敗とは別の code で数える。hook の終了 code と stderr は変えない。
 * @param {unknown} error
 * @returns {'HOOK_CODEX_FAILED' | 'L1_SUMMARIZER_BACKEND_FAILED'}
 */
export function codexHookFailureCode(error) {
  if (error?.source === 'codex-cli' && L1_SUMMARIZER_BACKEND_REASONS.has(error?.reason)) {
    return 'L1_SUMMARIZER_BACKEND_FAILED';
  }
  return 'HOOK_CODEX_FAILED';
}

export async function run(argv = []) {
  suppressExperimentalWarnings();
  let parsed;
  let payload;
  try {
    parsed = parseArgs(argv);
    payload = parsePayload(await readStdin());
  } catch (err) {
    logHookFailure('HOOK_CODEX_FAILED', err, { context: {
      event: parsed?.event ?? 'unknown', stage: parsed ? 'payload' : 'arguments',
    } });
    recordRuntimeErrorBestEffort('HOOK_CODEX_FAILED', { env: process.env, context: {
      event: parsed?.event ?? 'unknown', stage: parsed ? 'payload' : 'arguments', effect: 'hook_exit_nonzero',
    } });
    const msg = err instanceof Error ? err.message : 'unknown';
    process.stderr.write(`[codex-hook] ${msg}\n`);
    process.exit(1);
  }

  try {
    let result;
    if (parsed.event === 'pre-compact') {
      let handoff;
      try {
        handoff = await import('../codex-auto-handoff.mjs');
        result = await handoff.requestCodexAutoHandoff({ payload });
      } catch (error) {
        if (handoff && error instanceof Error && !error.hookIdentity) error.hookIdentity = handoff.hookIdentityShape(payload);
        logHookFailure('HOOK_CODEX_FAILED', error);
        result = handoff?.codexHandoffRequestFailureResult(error, payload) ?? { status: 'failed', continue: false,
          stopReason: 'Throughlineの要求処理を読み込めず、既存の引き継ぎの所有・配送が確認できません。元の会話の作業を停止しています。保存済みの状態を確認してください。' };
        const context = {
          event: 'pre-compact', stage: 'handoff_request',
          effect: result.continue === true ? 'continue_requested' : result.continue === false ? 'stop_requested' : 'unknown',
        };
        if (error?.code === 'handoff_hook_source_mismatch') {
          context.source_check = Object.fromEntries(Object.entries({
            project_match: ['true', 'false'], turn_match: ['true', 'false'], project_basis: ['session_meta', 'turn_context', 'thread_settings'],
          }).map(([key, values]) => [key, values.includes(error.hookIdentity?.[key]) ? error.hookIdentity[key] : 'unknown']));
        }
        recordRuntimeErrorBestEffort('HOOK_CODEX_FAILED', { env: process.env, context });
      }
    } else if (parsed.event === 'user-prompt-submit') {
      result = await runCodexUserPromptSubmitHook({
        args: parsed,
        payload,
        env: process.env,
      });
    } else if (parsed.event === 'post-tool-use') {
      result = await runCodexPostToolUseHook({
        args: parsed,
        payload,
        env: process.env,
      });
    } else {
      result = await runCodexStopHook({
        args: parsed,
        payload,
        env: process.env,
      });
      // backend が要約を返せば、失敗の後の復帰を確認できる。raw L2 に落ちた時は失敗を記録する（ADR 0041・0084）。
      const sources = result.summarized?.summarized?.map((turn) => turn.source) ?? [];
      if (sources.includes('codex-cli')) {
        const { noteL1BackendSuccess } = await import('../l1-backend-recovery.mjs');
        if (noteL1BackendSuccess().reported) {
          resolveRecoveredRuntimeErrorBestEffort('L1_SUMMARIZER_BACKEND_UNRECOVERED', { env: process.env });
        }
      } else if (sources.includes('raw_l2')) {
        const { noteL1BackendFailure } = await import('../l1-backend-recovery.mjs');
        if (noteL1BackendFailure().unrecovered) {
          recordRuntimeErrorBestEffort('L1_SUMMARIZER_BACKEND_UNRECOVERED', { env: process.env });
        }
      }
    }
    if (parsed.event === 'pre-compact' && result.continue === true && result.systemMessage) {
      process.stdout.write(JSON.stringify({ continue: true, systemMessage: result.systemMessage }) + '\n');
    } else if (parsed.event === 'pre-compact' && result.continue === false) {
      process.stdout.write(JSON.stringify({ continue: false, stopReason: result.stopReason }) + '\n');
    } else if (parsed.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    }
    // continue=falseは、明示した失敗理由を含めてhostへ停止を届けた返答。背景処理の成否は引き継ぎ状態へ記録する。
    process.exit(typeof result.continue === 'boolean' || result.status === 'ok' || result.status === 'skipped' ? 0 : 1);
  } catch (err) {
    const code = codexHookFailureCode(err);
    // 観測子processを待つ間に中断されても、元の例外の手掛かりを残す。
    logHookFailure(code, err, { context: {
      event: parsed.event, stage: 'processing',
      session_id: parsed.codexThreadId ?? payload?.session_id ?? payload?.sessionId
        ?? process.env.THROUGHLINE_CODEX_THREAD_ID ?? process.env.CODEX_THREAD_ID,
      transcript_path: payload?.transcript_path ?? payload?.transcriptPath,
    } });
    if (code === 'L1_SUMMARIZER_BACKEND_FAILED') {
      // 取り込みは済み、要約は次の Stop がやり直す。1回ごとの失敗（通信の断・利用上限・取り消しを含む）は
      // 端末の診断（hook-failures.log）にだけ残す。復帰を24時間確認できていない時だけ数える（ADR 0041）。
      const { noteL1BackendFailure } = await import('../l1-backend-recovery.mjs');
      if (noteL1BackendFailure().unrecovered) {
        recordRuntimeErrorBestEffort('L1_SUMMARIZER_BACKEND_UNRECOVERED', { env: process.env });
      }
    } else {
      recordRuntimeErrorBestEffort(code, { env: process.env, context: {
        event: parsed.event, stage: 'processing', effect: 'hook_exit_nonzero',
      } });
    }
    const msg = err instanceof Error ? err.message : 'unknown';
    if (parsed.json) {
      process.stdout.write(
        JSON.stringify(
          {
            status: 'error',
            reason: err?.reason ?? 'codex_hook_failed',
            source: err?.source ?? null,
            message: msg,
            stderr: err?.stderr ?? '',
            exitCode: err?.exitCode ?? null,
          },
          null,
          2,
        ) + '\n',
      );
    } else {
      process.stderr.write(`[codex-hook] ${msg}\n`);
    }
    process.exit(1);
  }
}

export const _internal = {
  codexHomeFromTranscriptPath,
  parseArgs,
  parsePayload,
  resolveCodexHookThreadIdentity,
};

function resolveCodexHookThreadIdentity({ args = {}, payload = {}, env, resolveCodexThreadIdentity }) {
  if (args.codexThreadId) {
    return resolveCodexThreadIdentity({ codexThreadId: args.codexThreadId }, env);
  }

  if (typeof payload.session_id === 'string' && payload.session_id) {
    return {
      codexThreadId: payload.session_id,
      codexThreadIdSource: 'payload:session_id',
    };
  }

  if (typeof payload.sessionId === 'string' && payload.sessionId) {
    return {
      codexThreadId: payload.sessionId,
      codexThreadIdSource: 'payload:sessionId',
    };
  }

  return resolveCodexThreadIdentity({ codexThreadId: null }, env);
}
