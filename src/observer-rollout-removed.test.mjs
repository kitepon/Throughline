import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { run } from './cli/observer-read.mjs';
import { findCodexThreadCandidate } from './codex-thread-index.mjs';
import { createObserverCheckCatalog, readObserverTurnPage } from './observer-turn-feed.mjs';

const KEPT = '00000000-0000-4000-8000-000000000001';
const GONE = '00000000-0000-4000-8000-000000000002';

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'tl-rollout-removed-'));
  const project = join(root, 'project');
  const codexHome = join(root, 'codex');
  const env = { HOME: root, USERPROFILE: root, XDG_STATE_HOME: join(root, 'state'), LOCALAPPDATA: join(root, 'state') };
  fs.mkdirSync(project, { recursive: true });
  const rollout = (id, day) => {
    const path = join(codexHome, 'sessions', '2026', '11', day, `rollout-2026-11-${day}T00-00-00-${id}.jsonl`);
    const event = (type, extra = {}) => ({ type: 'event_msg', timestamp: '2026-11-08T00:00:00.000Z', payload: { type, ...extra } });
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, [
      { type: 'session_meta', payload: { id, cwd: project } },
      event('user_message', { message: `request ${id}` }), event('task_started'),
      event('agent_message', { message: `answer ${id}` }), event('task_complete'),
    ].map((row) => JSON.stringify(row)).join('\n') + '\n');
    return path;
  };
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); fs.rmSync(root, { recursive: true, force: true }); });
  const options = { codexHome, receiptOptions: { env } };
  const read = () => {
    let out = '';
    let err = '';
    const code = run(['--project', project, '--json'], {
      read: (args) => readObserverTurnPage({ ...args, ...options }),
      stdout: { write: (value) => { out += value; } },
      stderr: { write: (value) => { err += value; } },
    });
    assert.equal(code, 0, err);
    return JSON.parse(out);
  };
  return { root, project, codexHome, options, rollout, read };
}

/** Runs `remove` just before the nth call of fs[name] on `target`, as a concurrent `codex delete` would. */
function removeBefore(t, name, target, remove, nth = 1) {
  const original = fs[name];
  let calls = 0;
  t.mock.method(fs, name, (path, ...args) => {
    if (path === target && ++calls === nth) remove();
    return original(path, ...args);
  });
  syncBuiltinESMExports();
}

/** Both rollouts complete at the same time, so only a read that dropped the removed one can name the kept thread. */
const assertOnlyKept = (page) => assert.equal(page.thread_sha256, createHash('sha256').update(KEPT).digest('hex'), page.status);

for (const [label, name, nth] of [['listing and stat', 'statSync', 1], ['stat and open', 'openSync', 1], ['meta read and chain stat', 'statSync', 2], ['chain stat and chain open', 'openSync', 2]]) {
  test(`observer-read skips a rollout removed between ${label}`, (t) => {
    const box = fixture(t);
    box.rollout(KEPT, '10');
    const gone = box.rollout(GONE, '08');
    removeBefore(t, name, gone, () => fs.rmSync(gone), nth);
    assertOnlyKept(box.read());
    assert.equal(fs.existsSync(gone), false);
  });
}

test('observer-read skips a day directory removed between listing and readdir', (t) => {
  const box = fixture(t);
  box.rollout(KEPT, '10');
  const day = dirname(box.rollout(GONE, '08'));
  removeBefore(t, 'readdirSync', day, () => fs.rmSync(day, { recursive: true }));
  assertOnlyKept(box.read());
});

test('the check catalog skips a rollout removed after discovery', (t) => {
  const box = fixture(t);
  box.rollout(KEPT, '10');
  const gone = box.rollout(GONE, '08');
  const catalog = createObserverCheckCatalog(box.options);
  fs.rmSync(gone);
  assert.equal(catalog.read(box.project).ambiguous, false);
  catalog.close();
});

test('the check catalog skips a rollout removed during discovery', (t) => {
  const box = fixture(t);
  box.rollout(KEPT, '10');
  const gone = box.rollout(GONE, '08');
  removeBefore(t, 'openSync', gone, () => fs.rmSync(gone));
  const catalog = createObserverCheckCatalog(box.options);
  assert.equal(catalog.read(box.project).ambiguous, false);
  catalog.close();
});

test('findCodexThreadCandidate does not return a rollout removed before its meta is read', (t) => {
  const box = fixture(t);
  const gone = box.rollout(GONE, '08');
  removeBefore(t, 'openSync', gone, () => fs.rmSync(gone));
  assert.equal(findCodexThreadCandidate({ threadId: GONE, codexHome: box.codexHome, projectPath: box.project, requireProjectMatch: false }), null);
});

test('E_OBSERVER_READ_INTERNAL keeps the original error in the local failure log only', (t) => {
  const box = fixture(t);
  const previous = process.env.THROUGHLINE_HOME;
  process.env.THROUGHLINE_HOME = join(box.root, 'log-home');
  fs.mkdirSync(process.env.THROUGHLINE_HOME, { recursive: true });
  t.after(() => { if (previous === undefined) delete process.env.THROUGHLINE_HOME; else process.env.THROUGHLINE_HOME = previous; });
  let out = '';
  let err = '';
  const code = run(['--project', box.project, '--json'], {
    read: () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); },
    stdout: { write: (value) => { out += value; } },
    stderr: { write: (value) => { err += value; } },
  });
  assert.equal(code, 1);
  assert.equal(out, '');
  assert.equal(err, '{"schema":"throughline.observer_read.v1","status":"error","code":"E_OBSERVER_READ_INTERNAL","message":"observer read failed"}\n');
  const entry = JSON.parse(fs.readFileSync(join(box.root, 'log-home', 'logs', 'hook-failures.log'), 'utf8').trim());
  assert.equal(entry.code, 'E_OBSERVER_READ_INTERNAL');
  assert.equal(entry.message, 'EACCES: permission denied');
});
