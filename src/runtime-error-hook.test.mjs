import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { testTempDir } from './test-temp-dir.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultRuntimeErrorConfigPath, defaultRuntimeErrorStorePath } from './runtime-error-store.mjs';
import { applyWindowsPrivateAcl } from './os/windows-acl-test-helper.mjs';

const BIN = fileURLToPath(new URL('../bin/throughline.mjs', import.meta.url));

function createEnabledEnvironment(prefix) {
  const root = testTempDir(prefix);
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    LOCALAPPDATA: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_STATE_HOME: join(root, 'state'),
  };
  const configPath = defaultRuntimeErrorConfigPath(env);
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    schema: 'throughline.runtime_error_config.v1',
    collection: { enabled: true },
  }));
  applyWindowsPrivateAcl(configPath);
  return { root, env };
}

test('top-level hook owners record one fixed aggregate per failure without replacing hook failure', () => {
  const { env } = createEnabledEnvironment('throughline-runtime-hook-');
  const cases = [
    ['session-start'],
    ['prompt-submit'],
    ['process-turn'],
    ['codex-hook', 'stop'],
  ];
  for (const args of cases) {
    const result = spawnSync(process.execPath, [BIN, ...args], {
      env,
      input: '{invalid-json',
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0, args.join(' '));
    assert.notEqual(result.stderr, '', args.join(' '));
    assert.doesNotMatch(result.stderr, /store_unavailable/);
  }

  const storePath = defaultRuntimeErrorStorePath(env);
  let store = JSON.parse(readFileSync(storePath, 'utf8'));
  assert.equal(store.records.length, 4);
  assert.deepEqual(store.records.map((record) => record.error_code).sort(), [
    'HOOK_CODEX_FAILED',
    'HOOK_PROCESS_TURN_FAILED',
    'HOOK_PROMPT_SUBMIT_FAILED',
    'HOOK_SESSION_START_FAILED',
  ]);
  assert.ok(store.records.every((record) => record.count === 1));

  spawnSync(process.execPath, [BIN, 'process-turn'], {
    env,
    input: '{invalid-json',
    encoding: 'utf8',
  });
  store = JSON.parse(readFileSync(storePath, 'utf8'));
  assert.equal(store.records.find((record) => record.error_code === 'HOOK_PROCESS_TURN_FAILED').count, 2);
});

test('Claude Stopで、transcriptのファイルが無い会話は失敗に数えず、ファイルがあって完了が見えない時だけ数える', () => {
  const { root, env } = createEnabledEnvironment('throughline-runtime-stop-absent-');
  const storePath = defaultRuntimeErrorStorePath(env);
  const stop = (payload) => spawnSync(process.execPath, [BIN, 'process-turn'], {
    env, cwd: root, input: JSON.stringify(payload), encoding: 'utf8',
  });
  const readLog = (name) => readFileSync(join(root, '.throughline', 'logs', name), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));

  // `--no-session-persistence` のClaude Code（2.1.289で実測）: pathは渡るが、ファイルは作られない。
  const absentPath = join(root, 'never-written.jsonl');
  const absent = stop({
    session_id: 'a1b2c3d4-0000-4000-8000-000000000001', transcript_path: absentPath, cwd: root,
    hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'PROBE_OK',
  });
  assert.equal(absent.status, 0, absent.stderr);
  assert.equal(absent.stderr, '');
  assert.equal(existsSync(storePath), false, 'an absent transcript must not be counted as a hook failure');
  assert.equal(existsSync(join(root, '.throughline', 'logs', 'hook-failures.log')), false);
  assert.deepEqual(readLog('backfill.log').map(({ ts, ...entry }) => entry), [{
    hook: 'stop',
    session_id: 'a1b2c3d4-0000-4000-8000-000000000001',
    target: 'a1b2c3d4-0000-4000-8000-000000000001',
    origin: 'a1b2c3d4-0000-4000-8000-000000000001',
    transcript_path: absentPath,
    skipped: 'transcript_absent',
  }]);

  // ターンの途中でtranscriptが消され、応答の行だけでファイルが作り直された。依頼が残っていないので、失敗に数えない（ADR 0038）。
  const headLostPath = join(root, 'head-lost.jsonl');
  writeFileSync(headLostPath, JSON.stringify({ type: 'assistant',
    message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'PROBE_OK' }] } }) + '\n');
  const headLost = stop({
    session_id: 'a1b2c3d4-0000-4000-8000-000000000003', transcript_path: headLostPath, cwd: root,
    hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'PROBE_OK',
  });
  assert.equal(headLost.status, 0, headLost.stderr);
  assert.equal(existsSync(storePath), false, 'a transcript that lost its head must not be counted as a hook failure');
  assert.equal(existsSync(join(root, '.throughline', 'logs', 'hook-failures.log')), false);
  assert.deepEqual([readLog('backfill.log').at(-1).session_id, readLog('backfill.log').at(-1).skipped],
    ['a1b2c3d4-0000-4000-8000-000000000003', 'transcript_head_lost']);

  // ファイルはあるのに、Stopが渡した応答がそこに無い。保存できなかった会話なので、失敗のまま数える。
  const presentPath = join(root, 'present.jsonl');
  writeFileSync(presentPath, JSON.stringify({ type: 'user', message: { role: 'user', content: 'request' } }) + '\n');
  const present = stop({
    session_id: 'a1b2c3d4-0000-4000-8000-000000000002', transcript_path: presentPath, cwd: root,
    hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'PROBE_OK',
  });
  assert.equal(present.status, 1);
  assert.match(present.stderr, /not visible before deadline/);
  const store = JSON.parse(readFileSync(storePath, 'utf8'));
  assert.deepEqual(store.records.map((record) => [record.error_code, record.count]), [['HOOK_PROCESS_TURN_FAILED', 1]]);
  const [failure] = readLog('hook-failures.log');
  assert.equal(failure.code, 'HOOK_PROCESS_TURN_FAILED');
  assert.equal(failure.session_id, 'a1b2c3d4-0000-4000-8000-000000000002');
  assert.equal(failure.transcript_path, presentPath);
});

function makeBin(dir, name, body) {
  const script = join(dir, `${name}.mjs`);
  writeFileSync(script, body);
  if (process.platform === 'win32') {
    const command = join(dir, `${name}.cmd`);
    writeFileSync(command, `@echo off\r\n${JSON.stringify(process.execPath)} ${JSON.stringify(script)} %*\r\n`);
    writeFileSync(join(dir, `${name}.ps1`), `& ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} @args\nexit $LASTEXITCODE\n`);
    return command;
  }
  const command = join(dir, name);
  writeFileSync(command, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(command, 0o755);
  return command;
}

test('Codex StopのL1要約backendの失敗は1回ごとには数えず、24時間復帰を確認できない時だけ数え、成功で解決にする', () => {
  const { root, env } = createEnabledEnvironment('throughline-runtime-hook-summarizer-');
  const threadId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
  const project = join(root, 'project');
  const codexHome = join(root, 'codex');
  const rolloutDir = join(codexHome, 'sessions', '2026', '05', '06');
  mkdirSync(project, { recursive: true });
  mkdirSync(rolloutDir, { recursive: true });
  const at = '2026-05-06T00:41:00.000Z';
  const event = (type, payload = {}) => ({ timestamp: at, type: 'event_msg', payload: { type, ...payload } });
  const rows = [{ timestamp: at, type: 'session_meta',
    payload: { id: threadId, timestamp: at, cwd: project, source: 'vscode', cli_version: '0.128.0-alpha.1' } }];
  // L2 window（20 turn）を超えると、Stop は最古の turn を Codex CLI で要約する。
  for (let turn = 0; turn < 22; turn += 1) {
    rows.push(event('user_message', { message: `request ${turn}` }), event('task_started'),
      { timestamp: at, type: 'turn_context', payload: { model: 'gpt-5.5', cwd: project } },
      event('agent_message', { message: `answer ${turn}` }), event('task_complete'));
  }
  const rolloutPath = join(rolloutDir, `rollout-2026-05-06T09-40-50-${threadId}.jsonl`);
  writeFileSync(rolloutPath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  const codex = makeBin(binDir, 'codex', "process.stderr.write('ERROR: usage limit reached\\n');\nprocess.exit(42);\n");

  const stop = (bin) => spawnSync(process.execPath, [BIN, 'codex-hook', 'stop'], {
    env: { ...env, CODEX_HOME: codexHome, THROUGHLINE_CODEX_CLI_BIN: bin },
    input: JSON.stringify({ session_id: threadId, transcript_path: rolloutPath, cwd: project }),
    encoding: 'utf8',
  });
  const records = () => {
    const storePath = defaultRuntimeErrorStorePath(env);
    if (!existsSync(storePath)) return [];
    return JSON.parse(readFileSync(storePath, 'utf8')).records
      .map((record) => [record.error_code, record.component, record.severity, record.count, record.status, record.reason_code]);
  };
  const recoveryPath = join(root, '.throughline', 'l1-backend-recovery.json');
  const result = stop(codex);

  // hook は失敗しない。L2 全文を L1 に残して終わる（ADR 0084）。
  assert.equal(result.status, 0, result.stderr);

  // 1回の失敗は、修理の対象として数えない。通信の断・利用上限・取り消しでも起きる。
  assert.deepEqual(records(), []);
  const first = JSON.parse(readFileSync(recoveryPath, 'utf8'));
  assert.equal(first.schema, 'throughline.l1_backend_recovery.v1'); assert.equal(first.reported, false);
  assert.deepEqual(Object.keys(first).sort(), ['first_failure_at', 'last_failure_at', 'reported', 'schema']);

  // 取り込みは要約の前に commit 済み。
  const db = new DatabaseSync(join(root, '.throughline', 'throughline.db'));
  try {
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM bodies WHERE session_id = ? AND role = 'assistant'")
      .get(`codex:${threadId}`);
    assert.equal(n, 22);
  } finally {
    db.close();
  }

  const [entry] = readFileSync(join(root, '.throughline', 'logs', 'hook-failures.log'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(entry.code, 'L1_SUMMARIZER_RAW_L2');
  assert.equal(entry.reason, 'codex_cli_failed');
  assert.match(entry.stderr, /usage limit reached/);

  // 続けて失敗しても、最初の失敗から24時間に届くまでは数えない。
  assert.equal(stop(codex).status, 0);
  assert.deepEqual(records(), []);
  assert.equal(JSON.parse(readFileSync(recoveryPath, 'utf8')).first_failure_at, first.first_failure_at);

  // 最初の失敗から24時間を過ぎても成功を確認できていない。warn で数える。
  writeFileSync(recoveryPath, JSON.stringify({ ...first, first_failure_at: Date.now() - 25 * 3_600_000 }));
  assert.equal(stop(codex).status, 0);
  assert.deepEqual(records(), [['L1_SUMMARIZER_BACKEND_UNRECOVERED', 'codex_l1_summarizer', 'warn', 1, 'open', null]]);
  assert.equal(JSON.parse(readFileSync(recoveryPath, 'utf8')).reported, true);
  assert.equal(stop(codex).status, 0);
  assert.deepEqual(records(), [['L1_SUMMARIZER_BACKEND_UNRECOVERED', 'codex_l1_summarizer', 'warn', 2, 'open', null]]);

  // backend が要約を返した。失敗の記録を消し、数えていた記録を recovered で解決にする。
  const working = makeBin(binDir, 'codex-ok', "process.stdout.write('要約\\n');\n");
  // 解決が保存先に届かない時は、記録を残して次の成功でやり直す（ADR 0087）。
  const storePath = defaultRuntimeErrorStorePath(env);
  const store = readFileSync(storePath, 'utf8');
  writeFileSync(storePath, '{broken');
  const unsaved = stop(working);
  assert.equal(unsaved.status, 0, unsaved.stderr);
  assert.match(unsaved.stderr, /store_unavailable/);
  const pending = JSON.parse(readFileSync(recoveryPath, 'utf8'));
  assert.deepEqual([pending.first_failure_at, pending.reported], [null, true]);
  writeFileSync(storePath, store);
  const recovered = stop(working);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(recovered.stderr, '');
  assert.equal(existsSync(recoveryPath), false);
  assert.deepEqual(records(), [['L1_SUMMARIZER_BACKEND_UNRECOVERED', 'codex_l1_summarizer', 'warn', 2, 'resolved', 'recovered']]);

  // 復帰した後の失敗は、また最初から数える（すぐには数えない）。
  assert.equal(stop(codex).status, 0);
  assert.deepEqual(records(), [['L1_SUMMARIZER_BACKEND_UNRECOVERED', 'codex_l1_summarizer', 'warn', 2, 'resolved', 'recovered']]);
  assert.equal(JSON.parse(readFileSync(recoveryPath, 'utf8')).reported, false);
});

test('store failure preserves product failure and emits only fixed storage diagnostic', () => {
  const { env } = createEnabledEnvironment('throughline-runtime-hook-store-fail-');
  const storePath = defaultRuntimeErrorStorePath(env);
  mkdirSync(dirname(storePath), { recursive: true });
  writeFileSync(storePath, '{broken');

  const result = spawnSync(process.execPath, [BIN, 'prompt-submit'], {
    env,
    input: '{invalid-json',
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /store_unavailable/);
  assert.match(result.stderr, /SyntaxError|JSON/);
  assert.doesNotMatch(result.stderr, /runtime error store schema invalid/);
});

test('Codexの観測開始時にhookが中断されても、元の例外と処理位置を端末内に残す', () => {
  const { root, env } = createEnabledEnvironment('throughline-codex-interrupted-');
  const preload = join(root, 'interrupt-observer.mjs');
  writeFileSync(preload, `
    import childProcess from 'node:child_process';
    const original = childProcess.spawnSync;
    childProcess.spawnSync = function(command, args, options) {
      if (args?.[0]?.endsWith('runtime-error-observer.mjs')) process.exit(23);
      return original.call(this, command, args, options);
    };
  `);
  // DBを開く通常処理で例外を起こす。実DB/rolloutは使わない。
  mkdirSync(join(root, '.throughline', 'throughline.db'), { recursive: true });
  const payload = { session_id: 'thread-private-log', transcript_path: join(root, 'rollout.jsonl'), cwd: root };
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, BIN, 'codex-hook', 'post-tool-use'], {
    env, input: JSON.stringify(payload), encoding: 'utf8',
  });
  assert.equal(result.status, 23, result.stderr);
  const log = join(root, '.throughline', 'logs', 'hook-failures.log');
  assert.equal(existsSync(log), true, 'reporting must not precede preservation of the original exception');
  const [entry] = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(entry.code, 'HOOK_CODEX_FAILED');
  assert.equal(entry.event, 'post-tool-use'); assert.equal(entry.stage, 'processing');
  assert.equal(entry.session_id, payload.session_id); assert.equal(entry.transcript_path, payload.transcript_path);
  assert.ok(entry.message.length > 0); assert.ok(entry.stack.length > 0);
  assert.equal(existsSync(defaultRuntimeErrorStorePath(env)), false);
});

test('FIFO config cannot block the original hook failure', { skip: process.platform === 'win32' }, () => {
  const { env } = createEnabledEnvironment('throughline-runtime-hook-fifo-');
  const config = defaultRuntimeErrorConfigPath(env);
  execFileSync('rm', ['-f', config]);
  execFileSync('mkfifo', [config]);
  const started = Date.now();
  const result = spawnSync(process.execPath, [BIN, 'prompt-submit'], {
    env,
    input: '{invalid-json',
    encoding: 'utf8',
    timeout: 2_000,
  });
  assert.notEqual(result.status, 0);
  assert(Date.now() - started < 1_500);
  assert.match(result.stderr, /SyntaxError|JSON/);
});
