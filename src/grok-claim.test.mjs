import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = join(dirname(dirname(fileURLToPath(import.meta.url))), 'bin', 'throughline.mjs');
const SESSION = '01a00b38-87ea-7670-8f7d-a9fe937263c5';

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'tl-claim-home-'));
  const project = mkdtempSync(join(tmpdir(), 'tl-claim-project-'));
  t.after(() => {
    for (const dir of [home, project]) rmSync(dir, { recursive: true, force: true });
  });
  const data = join(home, '.throughline');
  return { home, project, data, claims: join(data, 'grok-events'), db: join(data, 'throughline.db') };
}

function childEnv(home, grok) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    THROUGHLINE_NO_VSCODE: '1',
  };
  delete env.GROK_HOOK_EVENT;
  delete env.GROK_SESSION_ID;
  if (grok) env.GROK_HOOK_EVENT = 'set';
  return env;
}

function hook(box, command, payload, { grok = true } = {}) {
  const result = spawnSync(process.execPath, [BIN, command], {
    cwd: box.project,
    env: childEnv(box.home, grok),
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function event(box, hookEventName, extra = {}) {
  return { sessionId: SESSION, cwd: box.project, hookEventName, timestamp: '2026-12-30T01:00:00.000Z', ...extra };
}

const launched = (result) => /grok-continue exited/.test(result.stderr);
const tl = (box, extra) => event(box, 'user_prompt_submit', { promptId: 'p1', prompt: '/tl', ...extra });

for (const [command, name, extra] of [
  ['session-start', 'session_start', { source: 'startup' }],
  ['prompt-submit', 'user_prompt_submit', { promptId: 'p1', prompt: 'hello' }],
  ['process-turn', 'stop', { promptId: 'p1' }],
]) {
  test(`${command}: a Grok event is handled once; the second copy writes nothing`, (t) => {
    const box = sandbox(t);
    hook(box, command, event(box, name, extra));
    assert.equal(existsSync(box.db), true);
    assert.equal(readdirSync(box.claims).length, 1);

    rmSync(box.db);
    const second = hook(box, command, event(box, name, extra));
    assert.equal(second.stdout + second.stderr, '');
    assert.equal(existsSync(box.db), false);
  });

  test(`${command}: a Grok event is handled when the claim folder cannot be used`, (t) => {
    const box = sandbox(t);
    mkdirSync(box.data, { recursive: true });
    writeFileSync(box.claims, 'not a folder');
    hook(box, command, event(box, name, extra));
    assert.equal(existsSync(box.db), true);
  });

  test(`${command}: without a timestamp there is no claim`, (t) => {
    const box = sandbox(t);
    hook(box, command, event(box, name, { ...extra, timestamp: undefined }));
    assert.equal(existsSync(box.db), true);
    assert.equal(existsSync(box.claims), false);
  });
}

test('two entries for one /tl running at the same time launch once', async (t) => {
  const box = sandbox(t);
  const run = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, 'prompt-submit'], { cwd: box.project, env: childEnv(box.home, true) });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stderr }));
    child.stdin.end(JSON.stringify(tl(box)));
  });
  const results = await Promise.all([run(), run()]);
  assert.deepEqual(results.map((r) => r.status), [0, 0]);
  assert.equal(results.filter(launched).length, 1, results.map((r) => r.stderr).join('\n'));
});

test('two /tl in a row launch twice', (t) => {
  const box = sandbox(t);
  assert.equal(launched(hook(box, 'prompt-submit', tl(box))), true);
  const next = tl(box, { promptId: 'p2', timestamp: '2026-12-30T01:00:05.000Z' });
  assert.equal(launched(hook(box, 'prompt-submit', next)), true);
});

test('Stop firing again in the same turn is handled', (t) => {
  const box = sandbox(t);
  hook(box, 'process-turn', event(box, 'stop', { promptId: 'p1' }));
  rmSync(box.db);
  hook(box, 'process-turn', event(box, 'stop', { promptId: 'p1', timestamp: '2026-12-30T01:00:05.000Z' }));
  assert.equal(existsSync(box.db), true);
});

test('Claude and Cursor events create no claim', (t) => {
  const box = sandbox(t);
  hook(box, 'prompt-submit', { session_id: 'claude-session', cwd: box.project, prompt: 'hi' }, { grok: false });
  hook(box, 'session-start', {
    hook_event_name: 'sessionStart', conversation_id: 'c1', session_id: 'c1', workspace_roots: [box.project],
    cursor_version: '1.0.0',
  }, { grok: false });
  assert.equal(existsSync(box.claims), false);
});

test('a session start removes only claim files older than 24 hours', (t) => {
  const box = sandbox(t);
  mkdirSync(box.claims, { recursive: true });
  const old = 'a'.repeat(64);
  const fresh = 'b'.repeat(64);
  const other = 'notes.txt';
  for (const name of [old, fresh, other]) writeFileSync(join(box.claims, name), '');
  const past = new Date(Date.now() - 25 * 60 * 60 * 1000);
  for (const name of [old, other]) utimesSync(join(box.claims, name), past, past);

  hook(box, 'session-start', event(box, 'session_start', { source: 'startup' }));

  const left = readdirSync(box.claims);
  assert.equal(left.includes(old), false);
  assert.equal(left.includes(fresh), true);
  assert.equal(left.includes(other), true);
});
