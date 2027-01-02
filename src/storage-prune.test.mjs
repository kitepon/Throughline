import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync,
  utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { CURRENT_VERSION, openDb } from './db.mjs';
import { applyAndVerifyWindowsAcl, isWindows } from './os/windows-acl.mjs';
import { backfillDetails } from './detail-backfill.mjs';
import { ingestRemoteTranscript, ingestRemoteTurns } from './remote-ingest.mjs';
import { pruneStorage } from './storage-prune.mjs';
import { hasPreWatermarkTurn, readPruneWatermark, upsertPruneWatermark } from './storage-prune-watermark.mjs';
import { backfillBodies } from './turn-backfill.mjs';
import { ingestTurns } from './turn-ingest.mjs';

const BIN = fileURLToPath(new URL('../bin/throughline.mjs', import.meta.url));
const posix = process.platform !== 'win32';
const NOW = Date.now();
const DAY = 86_400_000;
const OLD = NOW - 30 * DAY;
const RECENT = NOW - DAY;
const W = NOW - 7 * DAY;
const sha = (value) => createHash('sha256').update(value).digest('hex');

function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'tl-prune-'));
  // t.after runs in registration order, and Windows cannot remove a folder holding an open DB.
  const held = [];
  t.after(() => {
    for (const db of held) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const data = join(root, 'data');
  const env = { ...process.env, HOME: root, USERPROFILE: root, THROUGHLINE_HOME: data };
  return { root, data, env, dbPath: join(data, 'throughline.db'), held };
}

function open(path) {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  return openDb(path);
}

function session(db, id, at = OLD, { mergedInto = null, textSize = 10 } = {}) {
  db.prepare('INSERT INTO sessions (session_id, project_path, created_at, updated_at, merged_into) VALUES (?, ?, ?, ?, ?)')
    .run(id, '/project', at, at, mergedInto);
  turn(db, id, 1, at, { textSize });
}

function turn(db, id, number, at, { userAt = at, textSize = 10 } = {}) {
  const body = db.prepare(`INSERT INTO bodies (session_id, origin_session_id, turn_number, role, text, token_count, created_at)
    VALUES (?, ?, ?, ?, ?, 1, ?)`);
  body.run(id, id, number, 'user', 'u'.repeat(textSize), userAt);
  body.run(id, id, number, 'assistant', 'a'.repeat(textSize), at);
}

function detail(db, id, at, kind = 'tool_input') {
  db.prepare(`INSERT INTO details (session_id, origin_session_id, turn_number, tool_name, input_text, created_at, kind)
    VALUES (?, ?, 1, 'Bash', 'x', ?, ?)`).run(id, id, at, kind);
}

const ids = (path) => {
  const db = new DatabaseSync(path);
  try {
    return db.prepare('SELECT session_id FROM sessions ORDER BY session_id').all().map((row) => row.session_id);
  } finally { db.close(); }
};
const query = (path, sql, ...values) => {
  const db = new DatabaseSync(path);
  try { return db.prepare(sql).all(...values).map((row) => ({ ...row })); } finally { db.close(); }
};
const prune = (env, options = {}) => pruneStorage({ days: 7, env, now: NOW, ...options });

test('CLI rejects invalid prune arguments and keeps the export error shape', (t) => {
  const { env, data } = store(t);
  const cli = (...args) => {
    const result = spawnSync(process.execPath, [BIN, 'storage', ...args], { env, encoding: 'utf8' });
    return { code: result.status, json: JSON.parse(result.stdout) };
  };
  for (const args of [[], ['--days', '7'], ['--json'], ...['0', '-1', '1.5', '07', '36501'].map((d) => ['--days', d, '--json']),
    ['--days', '7', '--days', '7', '--json'], ['--days', '7', '--json', '--json'], ['--days', '7', '--json', '--x'],
    ['--days', '7', 'extra', '--json']]) {
    const { code, json } = cli('prune', ...args);
    assert.equal(code, 2, args.join(' '));
    assert.equal(json.code, 'THROUGHLINE_INVALID_ARGS');
    assert.equal(json.schema, 'throughline.storage_prune.v1');
  }
  assert.equal(cli('export').json.schema, 'throughline.storage_export.v1');
  for (const extra of [[], ['--dry-run']]) {
    const { code, json } = cli('prune', '--json', '--days', '36500', ...extra);
    assert.equal(code, 0);
    assert.deepEqual(json.pruned, { sessions: 0, bodies: 0, details: 0, skeletons: 0, remoteSources: 0 });
    assert.equal(json.vacuumed, false);
    assert.equal(json.bytesBefore, 0);
  }
  assert.equal(existsSync(data), false);
});

test('dry run counts without writing; a live run deletes, compacts and keeps the schema version', async (t) => {
  const { env, dbPath } = store(t);
  const db = open(dbPath);
  session(db, 'old', OLD, { textSize: 200_000 });
  detail(db, 'old', OLD);
  session(db, 'new', RECENT);
  db.close();
  const planned = await prune(env, { dryRun: true });
  assert.deepEqual(planned.pruned, { sessions: 1, bodies: 2, details: 1, skeletons: 0, remoteSources: 0 });
  assert.equal(planned.bytesAfter, planned.bytesBefore);
  assert.equal(planned.vacuumed, false);
  assert.deepEqual(ids(dbPath), ['new', 'old']);
  assert.deepEqual(query(dbPath, "SELECT name FROM sqlite_master WHERE name = 'storage_prune_state'"), []);

  const done = await prune(env);
  assert.deepEqual(done.pruned, planned.pruned);
  assert.equal(done.vacuumed, true);
  assert.ok(done.reclaimedBytes > 0);
  assert.deepEqual(ids(dbPath), ['new']);
  assert.deepEqual(query(dbPath, 'PRAGMA user_version'), [{ user_version: CURRENT_VERSION }]);
  assert.equal(query(dbPath, 'SELECT cutoff_ms FROM storage_prune_state')[0].cutoff_ms, W);
  assert.equal(existsSync(join(env.THROUGHLINE_HOME, 'vacuum-tmp')), false);
  if (posix) assert.equal(statSync(dbPath).mode & 0o777, 0o600);
});

test('every kind of use keeps a session whole', async (t) => {
  const { env, data, dbPath } = store(t);
  const db = open(dbPath);
  const kept = ['updated', 'body', 'detail', 'healed', 'skeleton', 'state', 'baton', 'pending', 'predecessor', 'handoff',
    'codex:target', 'ancestor', 'auto-source', 'auto-successor', 'chain-a', 'chain-b', 'chain-c'];
  for (const id of kept.filter((id) => !id.startsWith('chain'))) session(db, id);
  session(db, 'chain-a', OLD, { mergedInto: 'chain-b' });
  session(db, 'chain-b', OLD, { mergedInto: 'chain-c' });
  session(db, 'chain-c', RECENT, { mergedInto: 'chain-a' }); // a cycle
  session(db, 'expired');
  db.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = 'updated'").run(RECENT);
  turn(db, 'body', 2, RECENT);
  detail(db, 'detail', RECENT);
  detail(db, 'healed', RECENT);
  detail(db, 'healed', OLD); // an older turn backfilled later gets the higher id
  db.prepare("INSERT INTO skeletons (session_id, origin_session_id, turn_number, role, summary, created_at) VALUES ('skeleton', 'skeleton', 1, 'user', 's', ?)").run(RECENT);
  db.prepare('INSERT INTO handoff_batons (project_path, session_id, created_at) VALUES (?, ?, ?)').run('/p', 'baton', RECENT);
  db.prepare("INSERT INTO pending_handoffs VALUES ('pending', '/p', 'clear', 'predecessor', ?)").run(RECENT);
  const handoff = db.prepare(`INSERT INTO codex_handoffs (handoff_id, source_thread_id, source_turn_id, source_session_id,
    project_path, rollout_path, codex_home, open_host, state, previous_handoff_id, target_thread_id, delivery_id, created_at, updated_at)
    VALUES (?, ?, 't', ?, '/p', '/r', '/c', 'cli', ?, ?, ?, ?, ?, ?)`);
  handoff.run('h0', 'a', 'ancestor', 'continued', null, null, 'd0', OLD, OLD);
  handoff.run('h1', 'b', 'handoff', 'requested', 'h0', 'target', 'd1', OLD, OLD);
  db.close();
  mkdirSync(join(data, 'state'), { recursive: true });
  writeFileSync(join(data, 'state', 'state.json'), JSON.stringify({ sessionId: 'state', updatedAt: NOW - 1000 }));
  writeFileSync(join(data, 'state', 'broken.json'), '{');
  mkdirSync(join(data, 'claude-auto-handoff'));
  writeFileSync(join(data, 'claude-auto-handoff', 'a.json'), JSON.stringify({ schema: 'throughline.claude_auto_handoff.v1',
    source_session_id: 'auto-source', successor: { session_id: 'auto-successor' }, state: 'sent', updated_at: OLD }));
  const done = await prune(env);
  assert.equal(done.pruned.sessions, 1);
  assert.deepEqual(ids(dbPath), [...kept].sort());
  assert.ok(existsSync(join(data, 'state', 'broken.json')), 'state files are read, never cleaned');
});

test('a session that becomes active after planning is kept; leftovers go, audit tables stay', async (t) => {
  const { env, dbPath } = store(t);
  const db = open(dbPath);
  session(db, 'wakes');
  session(db, 'expired');
  turn(db, 'orphan', 1, OLD);
  db.prepare("INSERT INTO handoff_batons (project_path, session_id, created_at) VALUES ('/p', 'expired', ?)").run(OLD);
  db.prepare("INSERT INTO pending_handoffs VALUES ('ghost', '/p', 'clear', NULL, ?)").run(OLD);
  db.prepare("INSERT INTO injection_log (session_id, event_type, created_at) VALUES ('new', 'x', ?)").run(OLD);
  db.prepare("INSERT INTO codex_handoff_summaries VALUES ('expired', 1, 'h', 's', ?)").run(OLD);
  db.prepare("INSERT INTO room_turns VALUES ('/p', 'r', 'm', 'me', 'text')").run();
  db.close();
  const done = await prune(env, { hooks: { beforeBatch: () => {
    const live = openDb(dbPath);
    turn(live, 'wakes', 2, NOW);
    live.close();
  } } });
  assert.deepEqual(ids(dbPath), ['wakes']);
  assert.equal(done.pruned.bodies, 4);
  const size = (table) => query(dbPath, `SELECT COUNT(*) AS n FROM ${table}`)[0].n;
  assert.deepEqual(['handoff_batons', 'pending_handoffs', 'injection_log', 'codex_handoff_summaries', 'room_turns'].map(size),
    [0, 0, 0, 1, 1]);
});

test('a store of an old schema is pruned without migrating it', async (t) => {
  const { env, data, dbPath } = store(t);
  mkdirSync(data, { mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE sessions (session_id TEXT PRIMARY KEY, project_path TEXT, status TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE bodies (id INTEGER PRIMARY KEY, session_id TEXT, origin_session_id TEXT, turn_number INTEGER, role TEXT, text TEXT, token_count INTEGER, created_at INTEGER);
    CREATE TABLE details (id INTEGER PRIMARY KEY, session_id TEXT, turn_number INTEGER, tool_name TEXT, input_text TEXT, output_text TEXT, token_count INTEGER, created_at INTEGER);
    PRAGMA user_version = 4`);
  db.prepare("INSERT INTO sessions VALUES ('old', '/p', 'active', ?, ?)").run(OLD, OLD);
  db.close();
  assert.equal((await prune(env)).pruned.sessions, 1);
  assert.deepEqual(query(dbPath, 'PRAGMA user_version'), [{ user_version: 4 }]);
});

const remoteLine = (role, text, at) => JSON.stringify({ type: role,
  message: { role, content: [{ type: 'text', text }] }, timestamp: new Date(at).toISOString() }) + '\n';
const remotePair = (at) => [remoteLine('user', 'request', at), remoteLine('assistant', 'answer', at + 1)];
const remoteInput = (claudeSessionId, entries, offset = Buffer.byteLength(entries.join(''))) => ({
  botId: 'bot-a', sessionName: 'bot-a-seat', launchId: 'a'.repeat(32), claudeSessionId, entries,
  cursor: { claudeSessionId, offset },
});

test('remote sources follow their session, with or without metadata, and dead replays stay dead', async (t) => {
  const { env, root } = store(t);
  env.THROUGHLINE_HOME = join(root, '.throughline');
  const directory = join(root, '.throughline', 'remote-transcripts');
  const dbPath = join(directory, `${sha('bot-a')}.sqlite`);
  const previous = process.env.THROUGHLINE_HOME;
  delete process.env.THROUGHLINE_HOME;
  t.after(() => { if (previous !== undefined) process.env.THROUGHLINE_HOME = previous; });
  const ingest = (id, entries, offset) => ingestRemoteTranscript(remoteInput(id, entries, offset), { home: root, trigger: () => {} });
  ingest('old', remotePair(OLD));
  ingest('legacy', remotePair(OLD));
  ingest('live', remotePair(RECENT));
  const db = new DatabaseSync(dbPath);
  const age = db.prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?');
  const idOf = (id) => `remote-claude-${sha(JSON.stringify(['bot-a', id]))}`;
  age.run(OLD, idOf('old'));
  age.run(OLD, idOf('legacy'));
  db.prepare("DELETE FROM remote_transcript_meta WHERE claude_session_id = 'legacy'").run();
  db.close();
  const done = await prune(env);
  assert.equal(done.pruned.remoteSources, 2);
  assert.deepEqual(query(dbPath, 'SELECT claude_session_id FROM remote_transcripts'), [{ claude_session_id: 'live' }]);

  // The client replays the pruned transcript from the start: the cursor advances, nothing comes back.
  const dead = remotePair(OLD);
  assert.throws(() => ingest('old', [dead[1]], Buffer.byteLength(dead.join(''))), /E_REMOTE_GAP/);
  const meta = JSON.stringify({ type: 'summary' }) + '\n';
  assert.deepEqual(ingest('old', [meta]).ackedCursor, { claudeSessionId: 'old', offset: meta.length });
  ingest('old', dead, meta.length + Buffer.byteLength(dead.join('')));
  assert.deepEqual(ids(dbPath), [idOf('live')]);
  assert.equal(query(dbPath, "SELECT updated_at FROM remote_transcript_meta WHERE claude_session_id = 'old'")[0].updated_at, OLD + 1);
  assert.equal((await prune(env)).pruned.remoteSources, 1);

  const turns = (completedAt) => ingestRemoteTurns({ botId: 'bot-a', sessionName: 'bot-a', launchId: 'a'.repeat(32),
    conversationId: 'c', turns: [{ turnNumber: 1, user: 'u', assistant: 'a', completedAt: new Date(completedAt).toISOString() }],
    cursor: { conversationId: 'c', offset: 1 } }, { home: root, trigger: () => {} });
  assert.equal(turns(OLD).ackedCursor.offset, 1);
  assert.deepEqual(ids(dbPath), [idOf('live')]);
});

test('unresolved remote rows are kept while a live remote Claude session exists', async (t) => {
  const { env, data } = store(t);
  const path = join(data, 'remote-transcripts', `${sha('unknown-bot')}.sqlite`);
  const db = open(path);
  db.exec('CREATE TABLE remote_transcripts (claude_session_id TEXT PRIMARY KEY, session_name TEXT, launch_id TEXT, source BLOB, offset INTEGER)');
  db.prepare("INSERT INTO remote_transcripts VALUES ('x', 'no-match', 'l', x'00', 1)").run();
  session(db, 'remote-claude-live', RECENT);
  session(db, 'other');
  db.close();
  if (posix) chmodSync(path, 0o600);
  if (isWindows()) { // as remote-ingest creates them
    applyAndVerifyWindowsAcl(join(path, '..'), true);
    applyAndVerifyWindowsAcl(path, false);
  }
  assert.equal((await prune(env)).pruned.remoteSources, 0);
  const again = new DatabaseSync(path);
  again.prepare('UPDATE sessions SET updated_at = ?').run(OLD);
  again.prepare('UPDATE bodies SET created_at = ?').run(OLD);
  again.close();
  assert.equal((await prune(env)).pruned.remoteSources, 1);
  assert.ok(existsSync(path), 'an emptied store is kept');
  assert.equal(query(path, 'SELECT COUNT(*) AS n FROM storage_prune_state')[0].n, 1);
});

test('the watermark is judged per turn and never moves back', (t) => {
  const { dbPath, held } = store(t);
  const db = open(dbPath);
  held.push(db);
  assert.equal(readPruneWatermark(db), null);
  turn(db, 's', 1, W + 10, { userAt: W - 10 }); // straddles
  assert.equal(hasPreWatermarkTurn(db, 's', W), false);
  upsertPruneWatermark(db, { cutoffMs: W, prunedAt: NOW, days: 7 });
  upsertPruneWatermark(db, { cutoffMs: W - DAY, prunedAt: NOW, days: 30 });
  assert.equal(readPruneWatermark(db), W);

  const ingest = (threadId, turns) => {
    db.exec('PRAGMA wal_checkpoint');
    return ingestTurns({ schema: 'throughline.turn_ingest.v1', source: 'opencode', projectPath: '/project', threadId,
      turns: turns.map(([turnNumber, at]) => ({ turnNumber, user: 'u', assistant: 'a', completedAt: new Date(at).toISOString() })) },
    { dbPath, trigger: () => {}, env: {} });
  };
  assert.equal(ingest('dead', [[1, OLD]]).ackedTurnNumber, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
  ingest('mixed', [[1, OLD], [2, RECENT]]);
  assert.deepEqual(db.prepare('SELECT DISTINCT turn_number AS n FROM bodies WHERE session_id LIKE ?').all('%mixed').map((r) => r.n), [2]);

  const blocks = [{ turnNumber: 9, createdAt: OLD, entries: [] }];
  assert.equal(backfillDetails(db, { targetSessionId: 's', originSessionId: 's', turnTuples: blocks }), 0);
});

test('a Claude transcript does not bring pruned turns back', (t) => {
  const { root, dbPath, held } = store(t);
  const db = open(dbPath);
  held.push(db);
  upsertPruneWatermark(db, { cutoffMs: W, prunedAt: NOW, days: 7 });
  const path = join(root, 'transcript.jsonl');
  writeFileSync(path, [...remotePair(OLD), ...remotePair(RECENT)].join(''));
  const run = () => backfillBodies(db, { targetSessionId: 's', originSessionId: 's', transcriptPath: path, now: NOW });
  for (const result of [run(), run()]) {
    assert.equal(result.turnNumbers.length, 1);
    assert.equal(result.turnRefs[0].at, RECENT + 1);
    assert.equal(result.turnRefs[0].turnNumber, result.turnNumbers[0]);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bodies').get().n, 2);
  // A session that already holds an older turn keeps storing all of them.
  turn(db, 's', 500, OLD - DAY);
  run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bodies').get().n, 6);
});

test('too little space fails after the deletes and the next run compacts; orphan temp dirs are swept first', async (t) => {
  const { env, data, dbPath } = store(t);
  const db = open(dbPath);
  session(db, 'old', OLD, { textSize: 100_000 });
  db.close();
  const parent = join(data, 'vacuum-tmp');
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  for (const name of [`${dead}-a`, `${process.pid}-live`, `${process.pid}-stale`]) mkdirSync(join(parent, name), { recursive: true });
  utimesSync(join(parent, `${process.pid}-stale`), new Date(NOW - 2 * DAY), new Date(NOW - 2 * DAY));
  await assert.rejects(prune(env, { statfs: () => {
    assert.deepEqual(readdirSync(parent), [`${process.pid}-live`]);
    return { bavail: 1, bsize: 1 };
  } }), (error) => error.code === 'THROUGHLINE_INSUFFICIENT_SPACE' && error.extra.requiredBytes > error.extra.availableBytes);
  assert.deepEqual(ids(dbPath), []);
  const next = await prune(env);
  assert.equal(next.vacuumed, true);
  assert.equal(query(dbPath, 'PRAGMA freelist_count')[0].freelist_count, 0);
});

test('a newer schema or an unsafe path is refused without writing', async (t) => {
  const { env, data, root, dbPath } = store(t);
  const db = open(dbPath);
  session(db, 'old');
  db.exec(`PRAGMA user_version = ${CURRENT_VERSION + 1}`);
  db.close();
  await assert.rejects(prune(env), { code: 'THROUGHLINE_FUTURE_SCHEMA' });
  assert.deepEqual(ids(dbPath), ['old']);
  if (!posix) return;
  linkSync(dbPath, join(root, 'second-link'));
  await assert.rejects(prune(env), { code: 'THROUGHLINE_STORE_UNSAFE' });
  rmSync(join(root, 'second-link'));
  renameSync(dbPath, join(root, 'moved.db'));
  symlinkSync(join(root, 'moved.db'), dbPath);
  await assert.rejects(prune(env), { code: 'THROUGHLINE_STORE_UNSAFE' });
  assert.ok(existsSync(data));
});

for (const [name, raise] of [['emitted', () => process.emit('SIGTERM')], ['delivered', () => process.kill(process.pid, 'SIGTERM')]]) {
  test(`an ${name} SIGTERM stops between batches and a rerun finishes`, { skip: name === 'delivered' && !posix }, async (t) => {
    const { env, dbPath } = store(t);
    const db = open(dbPath);
    for (let index = 0; index < 60; index++) session(db, `old-${index}`);
    db.close();
    const listeners = process.listenerCount('SIGTERM');
    let batches = 0;
    await assert.rejects(prune(env, { hooks: { beforeBatch: () => { if (++batches === 2) raise(); } } }),
      { code: 'THROUGHLINE_INTERRUPTED' });
    assert.equal(ids(dbPath).length, 10);
    assert.equal(process.listenerCount('SIGTERM'), listeners);
    assert.equal((await prune(env)).pruned.sessions, 10);
  });
}
