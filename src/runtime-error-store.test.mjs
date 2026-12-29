import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { testTempDir } from './test-temp-dir.mjs';

import {
  acknowledgeRuntimeErrors,
  compactRuntimeErrors,
  defaultRuntimeErrorConfigPath,
  defaultRuntimeErrorStorePath,
  getRuntimeErrorDiagnostics,
  observeRuntimeError,
  readRuntimeErrorSnapshot,
  reopenRuntimeError,
  resolveRuntimeError,
  setRuntimeErrorCollectionEnabled,
} from './runtime-error-store.mjs';
import { runWindowsAclBatch } from './os/windows-acl.mjs';
import { applyWindowsPrivateAcl, installFakePwsh, verifyWindowsPrivateAcl } from './os/windows-acl-test-helper.mjs';

const TEST_PLATFORM = process.platform === 'win32' ? 'win32' : 'darwin';

function sandbox() {
  const root = testTempDir('throughline-runtime-errors-');
  const env = {
    HOME: root,
    USERPROFILE: root,
    LOCALAPPDATA: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_STATE_HOME: join(root, 'state'),
  };
  const configPath = defaultRuntimeErrorConfigPath(env);
  const storePath = defaultRuntimeErrorStorePath(env);
  return { root, env, configPath, storePath };
}

function enableCollection(box) {
  mkdirSync(dirname(box.configPath), { recursive: true });
  writeFileSync(box.configPath, JSON.stringify({
    schema: 'throughline.runtime_error_config.v1',
    collection: { enabled: true },
  }));
  applyWindowsPrivateAcl(box.configPath);
}

test('発生版は直近の発生で更新し、snapshotの実行版から推測しない', () => {
  const box = sandbox(); enableCollection(box);
  observeRuntimeError({ code: 'HOOK_PROCESS_TURN_FAILED', now: '2026-09-01T00:00:00.000Z' }, { env: box.env, version: '1.0.0' });
  assert.equal(readRuntimeErrorSnapshot({ env: box.env, version: '2.0.0' }).runtime_errors[0].product_version, '1.0.0');
  observeRuntimeError({ code: 'HOOK_PROCESS_TURN_FAILED', now: '2026-09-02T00:00:00.000Z' }, { env: box.env, version: '2.0.0' });
  const entry = readRuntimeErrorSnapshot({ env: box.env, version: '3.0.0' }).runtime_errors[0];
  assert.equal(entry.product_version, '2.0.0');
  assert.equal(entry.occurrence_count, 2);
  assert.equal(entry.last_seen, '2026-09-02T00:00:00.000Z');
});

test('runtime error store: missing/false/malformed config is fail-closed and creates no state', () => {
  for (const config of [
    null,
    { collection: { enabled: true } },
    { schema: 'throughline.runtime_error_config.v1', collection: { enabled: false } },
    { schema: 'throughline.runtime_error_config.v1', collection: { enabled: 'true' } },
    '{malformed',
  ]) {
    const box = sandbox();
    if (config !== null) {
      mkdirSync(dirname(box.configPath), { recursive: true });
      writeFileSync(box.configPath, typeof config === 'string' ? config : JSON.stringify(config));
      applyWindowsPrivateAcl(box.configPath);
    }
    assert.deepEqual(observeRuntimeError({ code: 'HOOK_PROCESS_TURN_FAILED' }, { env: box.env }), {
      status: 'disabled',
    });
    assert.equal(getRuntimeErrorDiagnostics({ env: box.env }).collection, 'disabled');
    assert.throws(() => statSync(box.storePath), { code: 'ENOENT' });
  }
});

test('runtime error store: Windows native uses product-owned LocalAppData paths', () => {
  const env = {
    OS: 'Windows_NT',
    USERPROFILE: 'C:\\Users\\kite_',
    LOCALAPPDATA: 'C:\\Users\\kite_\\AppData\\Local',
  };
  assert.equal(
    defaultRuntimeErrorConfigPath(env),
    join(env.LOCALAPPDATA, 'throughline', 'runtime-errors.config.json'),
  );
  assert.equal(
    defaultRuntimeErrorStorePath(env),
    join(env.LOCALAPPDATA, 'throughline', 'runtime-errors.json'),
  );
});

test('runtime error store: product-owned config enables and disables collection', () => {
  const box = sandbox();
  assert.deepEqual(setRuntimeErrorCollectionEnabled(true, { env: box.env }), {
    schema: 'throughline.runtime_error_config.v1',
    collection: { enabled: true },
  });
  assert.equal(observeRuntimeError({ code: 'HOOK_PROCESS_TURN_FAILED' }, { env: box.env }).status, 'recorded');
  assert.deepEqual(setRuntimeErrorCollectionEnabled(false, { env: box.env }), {
    schema: 'throughline.runtime_error_config.v1',
    collection: { enabled: false },
  });
  assert.equal(getRuntimeErrorDiagnostics({ env: box.env }).collection, 'disabled');
});

test('runtime error store: legacy dotagents config cannot control collection', () => {
  const box = sandbox();
  const legacyPath = join(box.env.XDG_CONFIG_HOME, 'dotagents', 'factory-reporter.json');
  mkdirSync(dirname(legacyPath), { recursive: true });
  writeFileSync(legacyPath, JSON.stringify({
    schema_version: '1.0',
    host: { id: 'test-host', profile: 'mac' },
    collection: { enabled: true },
    reporting: { enabled: false },
  }));
  assert.equal(observeRuntimeError({ code: 'HOOK_PROCESS_TURN_FAILED' }, { env: box.env }).status, 'disabled');
  assert.throws(() => statSync(box.storePath), { code: 'ENOENT' });
});

test('runtime error store: one Windows mutation spends ACL processes only on distinct state transitions', (t) => {
  const box = sandbox();
  box.env.OS = 'Windows_NT';
  enableCollection(box);
  const calls = [];
  installFakePwsh(t);
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0, signal: null, error: undefined };
  });
  const options = { env: box.env, configPath: box.configPath, storePath: box.storePath };

  assert.equal(observeRuntimeError({ code: 'HOOK_CODEX_FAILED' }, options).status, 'recorded');
  assert.equal(calls.length, 2, 'directory and new lock share one process, the new store takes another');
  assert.ok(calls.every((call) => basename(call.command) === 'pwsh.exe'));
  calls.length = 0;

  assert.equal(observeRuntimeError({ code: 'HOOK_CODEX_FAILED' }, options).status, 'recorded');
  assert.equal(calls.length, 3, 'directory and lock, store verify inside the lock, replacement store apply');
  assert.ok(calls.every((call) => call.options.timeout === 15_000));
  calls.length = 0;

  const context = { event: 'pre-compact', stage: 'handoff_request', effect: 'continue_requested',
    source_check: { project_match: 'false', turn_match: 'true', project_basis: 'session_meta' } };
  assert.equal(observeRuntimeError({ code: 'HOOK_CODEX_FAILED', context }, options).status, 'recorded');
  assert.equal(calls.length, 3, 'store and both context files are applied in one process');
  assert.equal(JSON.parse(calls[2].options.env.THROUGHLINE_ACL_OPS).length, 3);
  calls.length = 0;

  const { fingerprint } = observeRuntimeError({ code: 'HOOK_CODEX_FAILED' }, options);
  resolveRuntimeError(fingerprint, options);
  calls.length = 0;
  assert.equal(resolveRuntimeError(fingerprint, options).status, 'resolved');
  assert.equal(calls.length, 2, 'a no-op resolve writes nothing');
});

test('runtime error store: Windows lock file reaches its final path only after its ACL is applied', (t) => {
  const box = sandbox();
  box.env.OS = 'Windows_NT';
  enableCollection(box);
  const lockPath = `${box.storePath}.lock.sqlite`;
  const applied = new Set();
  const exposed = [];
  // 同時に走る別のhookは、lockが見えた時点でそのACLを検証する。ACL processの起動を、その検証が入りうる瞬間として見る。
  installFakePwsh(t);
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    const ops = options.env.THROUGHLINE_ACL_OPS ? JSON.parse(options.env.THROUGHLINE_ACL_OPS)
      : [{ action: args.at(-1).includes('Set-Acl') ? 'apply' : 'verify', path: options.env.THROUGHLINE_ACL_PATH }];
    if (existsSync(lockPath) && !applied.has(statSync(lockPath, { bigint: true }).ino)) exposed.push(ops);
    for (const op of ops) if (op.action === 'apply') applied.add(statSync(op.path, { bigint: true }).ino);
    return { status: 0, signal: null, error: undefined };
  });
  const options = { env: box.env, configPath: box.configPath, storePath: box.storePath };

  assert.equal(observeRuntimeError({ code: 'HOOK_CODEX_FAILED' }, options).status, 'recorded');
  assert.deepEqual(exposed, [], 'the lock must not be visible with an inherited ACL');
  assert.ok(applied.has(statSync(lockPath, { bigint: true }).ino));
  assert.deepEqual(readdirSync(dirname(lockPath)).filter((name) => name.endsWith('.tmp')), []);
});

test('runtime error store: Windows temporary ACL failure leaves the previous atomic store intact', (t) => {
  const box = sandbox();
  box.env.OS = 'Windows_NT';
  enableCollection(box);
  let calls = 0;
  let failAt = Number.POSITIVE_INFINITY;
  installFakePwsh(t);
  t.mock.method(childProcess, 'spawnSync', () => {
    calls += 1;
    return { status: calls === failAt ? 1 : 0, signal: null, error: undefined };
  });
  const options = { env: box.env, configPath: box.configPath, storePath: box.storePath };

  observeRuntimeError({ code: 'HOOK_CODEX_FAILED', now: '2026-07-13T00:00:00.000Z' }, options);
  const before = readFileSync(box.storePath, 'utf8');
  failAt = calls + 3;
  assert.throws(
    () => observeRuntimeError({ code: 'HOOK_CODEX_FAILED', now: '2026-07-13T00:01:00.000Z' }, options),
    /Windows owner-only ACL verification failed/,
  );
  assert.equal(readFileSync(box.storePath, 'utf8'), before);
  assert.deepEqual(readdirSync(dirname(box.storePath)).filter((name) => name.endsWith('.tmp')), []);
});

test('runtime error store: a failed batch over the context files keeps every previous file', (t) => {
  const box = sandbox();
  box.env.OS = 'Windows_NT';
  enableCollection(box);
  let fail = false;
  installFakePwsh(t);
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => ({
    status: fail && JSON.parse(options.env.THROUGHLINE_ACL_OPS ?? '[]').filter((op) => op.path.includes('.runtime-errors.')).length > 1 ? 40 : 0,
  }));
  const options = { env: box.env, configPath: box.configPath, storePath: box.storePath };
  const context = { event: 'pre-compact', stage: 'handoff_request', effect: 'continue_requested' };
  observeRuntimeError({ code: 'HOOK_CODEX_FAILED', context }, options);
  const directory = dirname(box.storePath);
  const snapshot = () => readdirSync(directory).filter((name) => !name.endsWith('.sqlite'))
    .filter((name) => statSync(join(directory, name)).isFile()).map((name) => [name, readFileSync(join(directory, name), 'utf8')]);
  const before = snapshot();
  fail = true;
  assert.throws(() => observeRuntimeError({ code: 'HOOK_CODEX_FAILED', context }, options),
    /Windows owner-only ACL verification failed/);
  assert.deepEqual(snapshot(), before);
});

test('Windows ACL batch: rejects invalid operations before starting PowerShell and passes paths only as data', (t) => {
  const calls = [];
  installFakePwsh(t);
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    calls.push({ args, options });
    return { status: 0 };
  });
  for (const ops of [[], null, [{ action: 'remove', path: 'a', directory: false }],
    [{ action: 'apply', path: '', directory: false }], [{ action: 'apply', path: 'a' }]]) {
    assert.throws(() => runWindowsAclBatch(ops), TypeError);
  }
  assert.equal(calls.length, 0);
  const path = "C:\\a b\\'q\"$env:X";
  runWindowsAclBatch([{ action: 'verify', path, directory: false }]);
  const script = calls[0].args.at(-1);
  assert.ok(!script.includes(path));
  assert.match(script, /\$ErrorActionPreference = 'Stop'/);
  assert.match(script, /@\(ConvertFrom-Json -InputObject \$env:THROUGHLINE_ACL_OPS\)/);
  assert.equal(script.match(/\$acl=\$null; \$acl=Get-Acl [^\n;]*-ErrorAction Stop/g).length, 2);
  assert.match(script, /Set-Acl [^\n;]*-ErrorAction Continue/);
  assert.equal(JSON.parse(calls[0].options.env.THROUGHLINE_ACL_OPS)[0].path, path);
});

test('Windows ACL batch: applies and verifies real files, and fails on one that is not private', { skip: process.platform !== 'win32' }, () => {
  const directory = testTempDir("throughline-acl-batch-a b'$-");
  const [first, second] = ['one', 'two'].map((name) => join(directory, name));
  writeFileSync(first, '');
  writeFileSync(second, '');
  assert.throws(() => runWindowsAclBatch([{ action: 'verify', path: first, directory: false }]));
  runWindowsAclBatch([{ action: 'apply', path: first, directory: false }]);
  runWindowsAclBatch([{ action: 'apply', path: second, directory: false }, { action: 'verify', path: first, directory: false }]);
  verifyWindowsPrivateAcl(second);
});

test('runtime error store: factory reporting fields cannot enable product collection', () => {
  const box = sandbox();
  mkdirSync(dirname(box.configPath), { recursive: true });
  writeFileSync(box.configPath, JSON.stringify({
    schema_version: '1.0',
    host: { id: 'test-host', profile: 'mac' },
    collection: { enabled: true },
    reporting: {
      enabled: true,
      endpoint: 'https://should-never-be-read.invalid/private',
      credential_file: '/private/token',
    },
  }));
  applyWindowsPrivateAcl(box.configPath);
  const result = observeRuntimeError(
    { code: 'HOOK_PROCESS_TURN_FAILED', now: '2026-07-13T00:00:00.000Z' },
    { env: box.env, version: '0.6.1', platform: TEST_PLATFORM, arch: 'arm64' },
  );
  assert.equal(result.status, 'disabled');
  assert.throws(() => statSync(box.storePath), { code: 'ENOENT' });
});

test('runtime error store: observation API rejects raw or arbitrary fields', () => {
  const box = sandbox();
  enableCollection(box);
  for (const forbidden of [
    { exception: new Error('secret') },
    { stderr: 'raw stderr' },
    { stack: 'raw stack' },
    { prompt: 'private prompt' },
    { session: 'session-id' },
    { path: '/Users/private/file' },
    { context: { arbitrary: true } },
  ]) {
    assert.throws(
      () => observeRuntimeError({ code: 'HOOK_PROCESS_TURN_FAILED', ...forbidden }, { env: box.env }),
      Object.hasOwn(forbidden, 'context') ? /context invalid/ : /固定 code と時刻だけ/,
    );
  }
  assert.throws(
    () => observeRuntimeError(
      { code: 'HOOK_PROCESS_TURN_FAILED' },
      { env: box.env, stderr: 'raw stderr' },
    ),
    /未定義 option/,
  );
  assert.throws(
    () => observeRuntimeError({ code: 'UNKNOWN_FAILURE' }, { env: box.env }),
    /未登録の runtime error code/,
  );
  assert.throws(() => statSync(box.storePath), { code: 'ENOENT' });
});

test('runtime error store: guarded resolution rejects a newer observation without changing the store', () => {
  const box = sandbox(); enableCollection(box);
  const first = observeRuntimeError({ code: 'HOOK_PROCESS_TURN_FAILED' }, { env: box.env });
  const cursor = readRuntimeErrorSnapshot({ env: box.env }).cursor.high_watermark;
  observeRuntimeError({ code: 'HOOK_PROCESS_TURN_FAILED' }, { env: box.env });
  const before = readFileSync(box.storePath);
  assert.throws(() => resolveRuntimeError(first.fingerprint, { env: box.env, expectedCursor: cursor }), /observation_conflict/);
  assert.throws(() => resolveRuntimeError(first.fingerprint, { env: box.env, expectedCursor: -1 }), /expectedCursor invalid/);
  assert.deepEqual(readFileSync(box.storePath), before);
  const current = readRuntimeErrorSnapshot({ env: box.env });
  assert.equal(current.runtime_errors[0].occurrence_count, 2);
  assert.equal(resolveRuntimeError(first.fingerprint, { env: box.env, expectedCursor: current.cursor.high_watermark }).status, 'resolved');
  assert.equal(readRuntimeErrorSnapshot({ env: box.env }).runtime_errors.length, 0);
});

test('runtime error store: fixed template SHA-256 fingerprint aggregates and reopens', () => {
  const box = sandbox();
  enableCollection(box);
  const options = { env: box.env, version: '0.6.1', platform: TEST_PLATFORM, arch: 'arm64' };
  const first = observeRuntimeError(
    { code: 'HOOK_PROCESS_TURN_FAILED', now: '2026-07-13T00:00:00.000Z' }, options,
  );
  const second = observeRuntimeError(
    { code: 'HOOK_PROCESS_TURN_FAILED', now: '2026-07-13T00:01:00.000Z' }, options,
  );
  assert.match(first.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(second.fingerprint, first.fingerprint);

  let snapshot = readRuntimeErrorSnapshot({ env: box.env });
  assert.equal(snapshot.runtime_errors.length, 1);
  assert.deepEqual(snapshot.runtime_errors[0], {
    error_code: 'HOOK_PROCESS_TURN_FAILED',
    component: 'claude_stop_hook',
    status: 'open',
    severity: 'high',
    fingerprint: first.fingerprint,
    message_template: 'Throughline Claude Stop hook processing failed',
    occurrence_count: 2,
    first_seen: '2026-07-13T00:00:00.000Z',
    last_seen: '2026-07-13T00:01:00.000Z',
    product_version: '0.6.1',
    state_schema_version: '1.0',
  });

  const resolved = resolveRuntimeError(first.fingerprint, {
    env: box.env,
    now: '2026-07-13T00:02:00.000Z',
  });
  assert.equal(resolved.status, 'resolved');
  snapshot = readRuntimeErrorSnapshot({ env: box.env });
  assert.equal(snapshot.runtime_errors.length, 0);
  assert.deepEqual(snapshot.resolutions, [{
    fingerprint: first.fingerprint,
    resolved_at: '2026-07-13T00:02:00.000Z',
    reason_code: 'manual',
  }]);
  assert.equal(reopenRuntimeError(first.fingerprint, { env: box.env }).status, 'open');
  assert.equal(readRuntimeErrorSnapshot({ env: box.env }).resolutions.length, 0);
  resolveRuntimeError(first.fingerprint, { env: box.env, now: '2026-07-13T00:02:30.000Z', reasonCode: 'recovered' });

  observeRuntimeError(
    { code: 'HOOK_PROCESS_TURN_FAILED', now: '2026-07-13T00:03:00.000Z' }, options,
  );
  snapshot = readRuntimeErrorSnapshot({ env: box.env });
  assert.equal(snapshot.runtime_errors[0].status, 'open');
  assert.equal(snapshot.runtime_errors[0].occurrence_count, 3);
  assert.equal(snapshot.runtime_errors[0].last_seen, '2026-07-13T00:03:00.000Z');
});

test('runtime error store: cursor/ack are monotonic and snapshots are bounded', () => {
  const box = sandbox();
  enableCollection(box);
  const options = { env: box.env, version: '0.6.1' };
  observeRuntimeError({ code: 'HOOK_PROCESS_TURN_FAILED', now: '2026-07-13T00:00:00.000Z' }, options);
  observeRuntimeError({ code: 'HOOK_SESSION_START_FAILED', now: '2026-07-13T00:01:00.000Z' }, options);
  observeRuntimeError({ code: 'HOOK_PROMPT_SUBMIT_FAILED', now: '2026-07-13T00:02:00.000Z' }, options);

  const page = readRuntimeErrorSnapshot({ env: box.env, afterCursor: 0, limit: 2 });
  assert.equal(page.runtime_errors.length, 2);
  assert.equal(page.diagnostics.truncated, true);
  assert.equal(page.cursor.high_watermark, 3);
  assert.equal(page.cursor.acknowledged_through, 0);
  assert.equal(acknowledgeRuntimeErrors(2, { env: box.env }).acknowledgedThrough, 2);
  assert.equal(acknowledgeRuntimeErrors(1, { env: box.env }).acknowledgedThrough, 2);
  assert.throws(() => acknowledgeRuntimeErrors(999, { env: box.env }), /high watermark/);
  assert.equal(readRuntimeErrorSnapshot({ env: box.env }).cursor.acknowledged_through, 2);
});

test('runtime error store: compact removes only acknowledged resolved expired records', () => {
  const box = sandbox();
  enableCollection(box);
  const options = { env: box.env, version: '0.6.1' };
  const old = observeRuntimeError(
    { code: 'HOOK_PROCESS_TURN_FAILED', now: '2026-06-01T00:00:00.000Z' }, options,
  );
  const pending = observeRuntimeError(
    { code: 'HOOK_SESSION_START_FAILED', now: '2026-06-01T00:00:00.000Z' }, options,
  );
  resolveRuntimeError(old.fingerprint, { env: box.env, now: '2026-06-02T00:00:00.000Z' });
  resolveRuntimeError(pending.fingerprint, { env: box.env, now: '2026-06-02T00:00:00.000Z' });
  acknowledgeRuntimeErrors(3, { env: box.env });

  const result = compactRuntimeErrors({
    env: box.env,
    now: '2026-07-13T00:00:00.000Z',
    retentionMs: 30 * 24 * 60 * 60 * 1000,
  });
  assert.equal(result.removed, 1);
  const snapshot = readRuntimeErrorSnapshot({ env: box.env });
  assert.equal(snapshot.runtime_errors.length, 0);
  assert.equal(snapshot.resolutions.length, 1);
  assert.equal(snapshot.resolutions[0].fingerprint, pending.fingerprint);
});

test('runtime error store: atomic private store has owner-only modes and bounded diagnostics', () => {
  const box = sandbox();
  enableCollection(box);
  observeRuntimeError({ code: 'HOOK_CODEX_FAILED' }, { env: box.env, version: '0.6.1' });
  if (process.platform !== 'win32') {
    assert.equal(statSync(dirname(box.storePath)).mode & 0o777, 0o700);
    assert.equal(statSync(box.storePath).mode & 0o777, 0o600);
  } else {
    verifyWindowsPrivateAcl(dirname(box.storePath), true);
    verifyWindowsPrivateAcl(`${box.storePath}.lock.sqlite`);
    verifyWindowsPrivateAcl(box.storePath);
  }
  assert.doesNotThrow(() => JSON.parse(readFileSync(box.storePath, 'utf8')));

  const diagnostics = getRuntimeErrorDiagnostics({ env: box.env });
  assert.deepEqual(Object.keys(diagnostics).sort(), [
    'acknowledged_through', 'collection', 'high_watermark', 'open_count',
    'pending_count', 'schema', 'status', 'total_count',
  ]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /Users|\\|\.throughline|runtime-errors\.json/);
});

test('runtime error store: unknown top-level fields and future ack are rejected before compaction', () => {
  const box = sandbox();
  enableCollection(box);
  const captured = observeRuntimeError({ code: 'HOOK_CODEX_FAILED', now: '2026-06-01T00:00:00.000Z' }, { env: box.env });
  resolveRuntimeError(captured.fingerprint, { env: box.env, now: '2026-06-02T00:00:00.000Z' });
  const store = JSON.parse(readFileSync(box.storePath, 'utf8'));
  store.secret = '/Users/private Bearer secret-token';
  store.acknowledged_through = 999;
  writeFileSync(box.storePath, JSON.stringify(store), { mode: 0o600 });
  assert.equal(getRuntimeErrorDiagnostics({ env: box.env }).status, 'unavailable');
  assert.throws(() => compactRuntimeErrors({ env: box.env, now: '2026-07-13T00:00:00.000Z', retentionMs: 0 }));
});

test('runtime error store: mode drift is unavailable and a crashed SQLite lock owner is released by the OS', { skip: process.platform === 'win32' }, async () => {
  const box = sandbox();
  enableCollection(box);
  observeRuntimeError({ code: 'HOOK_CODEX_FAILED' }, { env: box.env });
  chmodSync(box.storePath, 0o644);
  assert.equal(getRuntimeErrorDiagnostics({ env: box.env }).status, 'unavailable');
  chmodSync(box.storePath, 0o600);
  const lockPath = `${box.storePath}.lock.sqlite`;
  const script = `import {DatabaseSync} from 'node:sqlite'; const db=new DatabaseSync(${JSON.stringify(lockPath)}); db.exec('BEGIN IMMEDIATE'); console.log('READY'); setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    child.stdout.once('data', (chunk) => String(chunk).includes('READY') ? resolve() : reject(new Error('lock fixture did not start')));
    child.once('error', reject);
  });
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(observeRuntimeError({ code: 'HOOK_CODEX_FAILED' }, { env: box.env }).status, 'recorded');
});

test('runtime error store: atomic lock publication preserves all concurrent process observations', {
  skip: process.platform === 'win32' ? 'SQLite排他はPOSIX matrix、Windowsはnative ACL/store試験で固定' : undefined,
}, async () => {
  const box = sandbox();
  enableCollection(box);
  const modulePath = new URL('./runtime-error-store.mjs', import.meta.url).href;
  const script = `import {observeRuntimeError} from ${JSON.stringify(modulePath)}; observeRuntimeError({code:'HOOK_CODEX_FAILED'});`;
  const results = await Promise.all(Array.from({ length: 20 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ...box.env }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('exit', (code) => resolve({ code, stderr }));
  })));
  assert.deepEqual(results, Array.from({ length: 20 }, () => ({ code: 0, stderr: '' })));
  const snapshot = readRuntimeErrorSnapshot({ env: box.env });
  assert.equal(snapshot.runtime_errors[0].occurrence_count, 20);
});
