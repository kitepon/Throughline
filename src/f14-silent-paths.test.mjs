import './test-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeGrokHookPayload } from './hosts/grok.mjs';
import { wakeStoppedClaudeSuccessor } from './claude-auto-handoff.mjs';
import { defaultRuntimeErrorReportConfigPath } from './runtime-error-report-trigger.mjs';

const BIN = join(dirname(dirname(fileURLToPath(import.meta.url))), 'bin/throughline.mjs');
const failureLog = (env) => join(env.THROUGHLINE_HOME, 'logs', 'hook-failures.log');
const sandbox = (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tl-f14-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, env: { ...process.env, HOME: home, USERPROFILE: home, THROUGHLINE_HOME: join(home, 'data') } };
};

test('codex-hook without an event is rejected and logged, not run as Stop (F14)', (t) => {
  const { env } = sandbox(t);
  const r = spawnSync(process.execPath, [BIN, 'codex-hook'], { input: '{}', encoding: 'utf8', env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /codex-hook requires an event/);
  assert.match(readFileSync(failureLog(env), 'utf8'), /codex-hook requires an event/);
});

test('a Grok payload without a session id is rejected, never keyed grok:undefined (F14)', () => {
  assert.throws(() => normalizeGrokHookPayload({ cwd: '/x' }, { force: true, env: {} }), /no session id/);
  assert.equal(normalizeGrokHookPayload({ sessionId: 'abc', cwd: '/x' }, { force: true, env: {} }).session_id, 'grok:abc');
});

test('a symlinked report config keeps reporting off and is recorded (F14)', { skip: process.platform === 'win32' }, (t) => {
  const { home, env } = sandbox(t);
  const config = defaultRuntimeErrorReportConfigPath(env);
  mkdirSync(dirname(config), { recursive: true });
  const real = join(home, 'real.json');
  writeFileSync(real, '{}');
  symlinkSync(real, config);
  // a child process, so the failure log lands under THROUGHLINE_HOME and not in the runner's own home
  const code = `import(${JSON.stringify(new URL('./runtime-error-report-trigger.mjs', import.meta.url).href)}).then((m) =>
    console.log(JSON.stringify(m.triggerRuntimeErrorReportBestEffort({ spawn() { throw new Error('must not start'); } }))))`;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', env });
  assert.deepEqual(JSON.parse(r.stdout), { status: 'config_unsafe' });
  assert.match(readFileSync(failureLog(env), 'utf8'), /RUNTIME_ERROR_REPORT_CONFIG_UNSAFE/);
});

test('an unreadable handoff record is reported as such, not as a pending handoff (F14)', (t) => {
  const { home } = sandbox(t);
  const dir = join(home, 'handoffs'); mkdirSync(dir);
  const id = '11111111-2222-4333-8444-555555555555';
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ schema: 'not-a-handoff-record', source_session_id: id }));
  const result = wakeStoppedClaudeSuccessor({ record: {}, successorSessionId: id, sourceSessionId: id, text: 'hello', dir, env: {} });
  assert.deepEqual({ outcome: result.outcome, reason: result.reason }, { outcome: 'skipped', reason: 'handoff_record_unreadable' });
});
