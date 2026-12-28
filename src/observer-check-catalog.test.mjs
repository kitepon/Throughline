import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createObserverCheckCatalog } from './observer-turn-feed.mjs';

function fixture() {
  const root = fs.mkdtempSync(join(tmpdir(), 'tl-check-catalog-'));
  const project = join(root, 'project'); const child = join(project, 'child');
  const codexHome = join(root, 'codex'); const sessions = join(codexHome, 'sessions');
  fs.mkdirSync(child, { recursive: true }); fs.mkdirSync(sessions, { recursive: true });
  const receiptOptions = { env: { HOME: root, USERPROFILE: root, XDG_STATE_HOME: join(root, 'state'), LOCALAPPDATA: join(root, 'state') } };
  function rollout(id, cwd, text = 'answer') {
    const path = join(sessions, `rollout-2026-07-15T00-00-00-00000000-0000-4000-8000-${id.padStart(12, '0')}.jsonl`);
    const event = (type, message, timestamp) => ({ type: 'event_msg', timestamp, payload: { type, message } });
    fs.writeFileSync(path, [
      { type: 'session_meta', payload: { cwd } },
      event('user_message', 'request', '2026-07-15T00:00:01Z'),
      event('task_started', undefined, '2026-07-15T00:00:02Z'),
      event('agent_message', text, '2026-07-15T00:00:03Z'),
      event('task_complete', undefined, '2026-07-15T00:00:04Z'),
    ].map((row) => `${JSON.stringify(row)}\n`).join(''));
    return path;
  }
  return { root, project, child, codexHome, receiptOptions, rollout };
}

test('check catalog shares discovery and full parses across parent, child and repeated projects', (t) => {
  const box = fixture(); let catalog;
  try {
    const parentFile = box.rollout('1', box.project); const childFile = box.rollout('2', box.child);
    const open = fs.openSync; const counts = new Map();
    t.mock.method(fs, 'openSync', (path, ...args) => { counts.set(path, (counts.get(path) ?? 0) + 1); return open(path, ...args); });
    syncBuiltinESMExports();
    catalog = createObserverCheckCatalog(box);
    assert.equal(counts.get(parentFile), 1); assert.equal(counts.get(childFile), 1); // session_meta
    counts.clear();
    const parent = catalog.read(box.project); const child = catalog.read(box.child);
    assert.deepEqual(catalog.read(box.project), parent);
    assert.notEqual(parent.projectSha256, child.projectSha256);
    assert.notEqual(parent.fingerprint, child.fingerprint);
    assert.equal(counts.get(parentFile), 1); assert.equal(counts.get(childFile), 1);
    catalog.close(); assert.throws(() => catalog.read(box.project), /closed/);
  } finally {
    catalog?.close(); t.mock.restoreAll(); syncBuiltinESMExports(); fs.rmSync(box.root, { recursive: true, force: true });
  }
});

test('check catalog fingerprints content changes and binds empty sources to each project', () => {
  const box = fixture(); let catalog;
  try {
    catalog = createObserverCheckCatalog(box);
    const empty = catalog.read(box.project); const child = catalog.read(box.child);
    assert.equal(empty.fingerprint, child.fingerprint); assert.notEqual(empty.projectSha256, child.projectSha256);
    catalog.close(); box.rollout('1', box.project);
    catalog = createObserverCheckCatalog(box); const completed = catalog.read(box.project); catalog.close();
    assert.notEqual(completed.fingerprint, empty.fingerprint);
    box.rollout('1', box.project, 'changed body');
    catalog = createObserverCheckCatalog(box); assert.notEqual(catalog.read(box.project).fingerprint, completed.fingerprint);
  } finally { catalog?.close(); fs.rmSync(box.root, { recursive: true, force: true }); }
});

test('check catalog rejects discovery without project identity', () => {
  const box = fixture(); let catalog;
  try {
    const path = box.rollout('1', box.project);
    catalog = createObserverCheckCatalog(box); catalog.close(); fs.writeFileSync(path, '{}\n');
    assert.throws(() => createObserverCheckCatalog(box), /project unavailable/);
  } finally { catalog?.close(); fs.rmSync(box.root, { recursive: true, force: true }); }
});

test('check catalog fails closed if a rollout changes after discovery', () => {
  const box = fixture(); let catalog;
  try {
    const path = box.rollout('1', box.project); catalog = createObserverCheckCatalog(box);
    fs.utimesSync(path, new Date(0), new Date(0));
    assert.throws(() => catalog.read(box.project), /changed after discovery/);
    assert.throws(() => catalog.read(box.project), /changed after discovery/);
  } finally { catalog?.close(); fs.rmSync(box.root, { recursive: true, force: true }); }
});

test('check catalog reuses an unchanged rollout summary across requests and re-parses a changed one', (t) => {
  const box = fixture(); let catalog;
  const cachePath = join(box.root, 'state', 'throughline', 'observer-check-rollouts.json');
  try {
    const path = box.rollout('1', box.project);
    catalog = createObserverCheckCatalog(box); const first = catalog.read(box.project); catalog.close();
    assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf8')).schema, 'throughline.observer_check_rollout_cache.v2');
    if (process.platform !== 'win32') assert.equal(fs.statSync(cachePath).mode & 0o777, 0o600);
    const open = fs.openSync; let rolloutReads = 0;
    t.mock.method(fs, 'openSync', (file, ...args) => { if (file === path) rolloutReads++; return open(file, ...args); });
    syncBuiltinESMExports();
    catalog = createObserverCheckCatalog(box); assert.deepEqual(catalog.read(box.project), first); catalog.close();
    assert.equal(rolloutReads, 0);
    box.rollout('1', box.project, 'a longer changed body');
    catalog = createObserverCheckCatalog(box); assert.notEqual(catalog.read(box.project).fingerprint, first.fingerprint); catalog.close();
    assert.equal(rolloutReads, 1);
    t.mock.restoreAll(); syncBuiltinESMExports();
    fs.writeFileSync(cachePath, '{broken');
    catalog = createObserverCheckCatalog(box); const rebuilt = catalog.read(box.project); catalog.close();
    catalog = createObserverCheckCatalog({ ...box, cachePath: null }); assert.deepEqual(catalog.read(box.project), rebuilt);
  } finally {
    catalog?.close(); t.mock.restoreAll(); syncBuiltinESMExports(); fs.rmSync(box.root, { recursive: true, force: true });
  }
});

const turn = (request, answer, second, { complete = true } = {}) => [
  { type: 'event_msg', payload: { type: 'user_message', message: request } },
  { type: 'event_msg', payload: { type: 'task_started' } },
  { type: 'event_msg', payload: { type: 'agent_message', message: answer } },
  ...(complete ? [{ type: 'event_msg', timestamp: `2026-07-15T00:01:${second}Z`, payload: { type: 'task_complete' } }] : []),
].map((row) => `${JSON.stringify(row)}\n`).join('');

const check = (box, options = {}) => {
  const catalog = createObserverCheckCatalog({ ...box, ...options });
  try { return catalog.read(box.project); } finally { catalog.close(); }
};
const readCache = (box) => Object.values(JSON.parse(fs.readFileSync(join(box.root, 'state', 'throughline', 'observer-check-rollouts.json'), 'utf8')).entries)[0];

test('check catalog evaluates an appended rollout up to its discovery size, ignoring a cut last line', () => {
  const box = fixture();
  try {
    const path = box.rollout('1', box.project);
    const first = check(box);
    const next = turn('second', 'two', '01');
    fs.appendFileSync(path, next.slice(0, 20));
    const catalog = createObserverCheckCatalog(box);
    fs.appendFileSync(path, next.slice(20));
    try { assert.deepEqual(catalog.read(box.project), first); } finally { catalog.close(); }
    assert.equal(readCache(box).stat, null);
    assert.deepEqual(check(box), check(box, { cachePath: null }));
    assert.notEqual(check(box).fingerprint, first.fingerprint);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test('check catalog parses only past the last boundary, writes nothing on an idle poll, and survives a rollback', (t) => {
  const box = fixture();
  const cachePath = join(box.root, 'state', 'throughline', 'observer-check-rollouts.json');
  try {
    const path = box.rollout('1', box.project, 'x'.repeat(2_000_000));
    check(box);
    fs.appendFileSync(path, turn('second', 'two', '01'));
    const read = fs.readSync; let bytes = 0;
    t.mock.method(fs, 'readSync', (...args) => { const n = read(...args); bytes += n; return n; });
    syncBuiltinESMExports();
    const tail = check(box);
    t.mock.restoreAll(); syncBuiltinESMExports();
    assert.ok(bytes < 1_000_000, `read ${bytes} bytes`);
    assert.deepEqual(tail, check(box, { cachePath: null }));
    assert.equal(readCache(box).boundary.chain.length, 2);

    // Still growing and no new completed turn: the second such poll leaves the cache file alone.
    const growing = () => {
      const catalog = createObserverCheckCatalog(box);
      fs.appendFileSync(path, `${JSON.stringify({ type: 'event_msg', payload: { type: 'token_count' } })}\n`);
      try { return catalog.read(box.project); } finally { catalog.close(); }
    };
    fs.appendFileSync(path, turn('third', 'three', '02', { complete: false }));
    assert.deepEqual(growing(), tail);
    const written = fs.statSync(cachePath, { bigint: true }).mtimeNs;
    assert.deepEqual(growing(), tail);
    assert.equal(fs.statSync(cachePath, { bigint: true }).mtimeNs, written);

    fs.appendFileSync(path, `${JSON.stringify({ type: 'event_msg', payload: { type: 'thread_rolled_back', num_turns: 2 } })}\n`);
    const rolled = check(box);
    assert.deepEqual(rolled, check(box, { cachePath: null }));
    assert.notEqual(rolled.fingerprint, tail.fingerprint);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); fs.rmSync(box.root, { recursive: true, force: true }); }
});

test('check catalog skips a corrupt terminated line, caches without a boundary and re-parses a later append from 0', (t) => {
  const box = fixture();
  try {
    const path = box.rollout('1', box.project);
    const clean = check(box, { cachePath: null });
    fs.appendFileSync(path, '{broken\n');
    assert.deepEqual(check(box), clean);
    assert.notEqual(readCache(box).stat, null);
    assert.equal(readCache(box).boundary, null);

    const open = fs.openSync; let rolloutReads = 0;
    t.mock.method(fs, 'openSync', (file, ...args) => { if (file === path) rolloutReads++; return open(file, ...args); });
    syncBuiltinESMExports();
    assert.deepEqual(check(box), clean);
    t.mock.restoreAll(); syncBuiltinESMExports();
    assert.equal(rolloutReads, 0);

    fs.appendFileSync(path, turn('second', 'two', '01'));
    const next = check(box);
    assert.notEqual(next.fingerprint, clean.fingerprint);
    assert.deepEqual(next, check(box, { cachePath: null }));
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); fs.rmSync(box.root, { recursive: true, force: true }); }
});

test('check catalog excludes clone workspaces only under work/.clones/<id>', () => {
  const box = fixture();
  try {
    box.rollout('1', box.project);
    const main = check(box, { cachePath: null });
    const clone = join(box.project, 'work', '.clones', 'c1');
    const other = join(box.project, 'foo', '.clones', 'bar');
    fs.mkdirSync(clone, { recursive: true }); fs.mkdirSync(other, { recursive: true });
    box.rollout('2', clone, 'clone answer');
    assert.deepEqual(check(box, { cachePath: null }), main);
    fs.rmSync(clone, { recursive: true });
    assert.deepEqual(check(box, { cachePath: null }), main);
    box.rollout('3', other, 'standalone answer');
    assert.notEqual(check(box, { cachePath: null }).fingerprint, main.fingerprint);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

test('check catalog accepts a quiescent rollout with a cut last line, caches it and tail-parses a later append', (t) => {
  for (const glued of [false, true]) {
    const box = fixture();
    try {
      const path = box.rollout('1', box.project);
      const clean = check(box, { cachePath: null });
      // The cut line is either the head of the next event (completed later) or garbage that the next write is glued to.
      const next = turn('second', 'two', '01');
      fs.appendFileSync(path, glued ? '{broken' : next.slice(0, 20));
      assert.deepEqual(check(box), clean);
      assert.notEqual(readCache(box).stat, null);
      assert.notEqual(readCache(box).boundary, null);

      const open = fs.openSync; let rolloutReads = 0;
      t.mock.method(fs, 'openSync', (file, ...args) => { if (file === path) rolloutReads++; return open(file, ...args); });
      syncBuiltinESMExports();
      assert.deepEqual(check(box), clean);
      t.mock.restoreAll(); syncBuiltinESMExports();
      assert.equal(rolloutReads, 0);

      fs.appendFileSync(path, glued ? next : next.slice(20));
      assert.deepEqual(check(box), check(box, { cachePath: null }));
    } finally { t.mock.restoreAll(); syncBuiltinESMExports(); fs.rmSync(box.root, { recursive: true, force: true }); }
  }
});
