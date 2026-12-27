import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CURRENT_VERSION } from './db.mjs';
import { decodeObserverCursor, encodeObserverCursor, readObserverTurnPage, resolveObserverTurnFeed } from './observer-turn-feed.mjs';
import { appStateRoot } from './storage-roots.mjs';
import { writeCompletedTurnReceipt } from './completed-turn-receipts.mjs';
import { seedCompletedTurnReceiptStore } from './completed-turn-receipts-test-fixture.mjs';
import { hashAuditorBody } from './body-digest.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'tl-observer-feed-'));
  const project = join(root, 'project'); const other = join(root, 'other'); const home = join(root, 'codex');
  mkdirSync(project); mkdirSync(other); mkdirSync(home);
  // LOCALAPPDATA も state へ向け、win32 (LOCALAPPDATA layout) と POSIX (XDG layout) で
  // receipt store の実パスを一致させる (テスト内の削除・検査パスを OS 非依存にする)
  return { root, project, other, home, receiptOptions: { env: { HOME: root, USERPROFILE: root, XDG_STATE_HOME: join(root, 'state'), LOCALAPPDATA: join(root, 'state') } } };
}
function writeRollout(home, project, id, events) {
  const dir = join(home, 'sessions', '2026', '07', '15'); mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-2026-07-15T00-00-00-${id}.jsonl`);
  const rows = [{ type: 'session_meta', timestamp: '2026-07-15T00:00:00.000Z', payload: { id, cwd: project } }, ...events];
  writeFileSync(path, rows.map(JSON.stringify).join('\n'));
  return path;
}
function event(type, message, timestamp) { return { type: 'event_msg', timestamp, payload: { type, ...(message === undefined ? {} : { message }) } }; }
function completeEvents(at = '2026-07-15T00:01:00.000Z') { return [event('user_message', 'request', '2026-07-15T00:00:01.000Z'), event('task_started', undefined, '2026-07-15T00:00:02.000Z'), event('agent_message', 'answer', '2026-07-15T00:00:03.000Z'), event('task_complete', undefined, at)]; }
function createProjectionDb(path, project, sessionId) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA user_version = 9;
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, project_path TEXT NOT NULL);
    CREATE TABLE bodies (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, origin_session_id TEXT NOT NULL, turn_number INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);`);
  db.prepare('INSERT INTO sessions (session_id, project_path) VALUES (?, ?)').run(sessionId, project);
  return db;
}
function addClaudeTurn(box, db, { sessionId = 'claude-session', origin, turn, user, assistant, at }) {
  writeCompletedTurnReceipt({
    projectPath: box.project, targetSessionId: sessionId, originSessionId: origin,
    userBody: user, assistantBody: assistant, completedAt: at,
  }, box.receiptOptions);
  if (!db) return;
  const insert = db.prepare('INSERT INTO bodies (session_id, origin_session_id, turn_number, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  insert.run(sessionId, origin, turn, 'user', user, at * 2);
  insert.run(sessionId, origin, turn, 'assistant', assistant, at * 2 + 1);
}
function rewritePageToken(token, mutate) {
  const prefix = 'tlp1.';
  const value = JSON.parse(Buffer.from(token.slice(prefix.length), 'base64url').toString('utf8'));
  mutate(value);
  return `${prefix}${Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')}`;
}

test('observer feed: in-flight DB recordとStop continuationは最終task_completeまでchainを進めない', () => {
  const box = fixture();
  const dbPath = join(box.root, 'throughline.db');
  let db;
  try {
    const id = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
    const sessionId = `codex:${id}`;
    db = createProjectionDb(dbPath, box.project, sessionId);
    const insert = db.prepare('INSERT INTO bodies (session_id, origin_session_id, turn_number, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run(sessionId, sessionId, 1, 'user', 'in-flight request', 1);
    insert.run(sessionId, sessionId, 1, 'assistant', 'in-flight answer', 2);
    writeRollout(box.home, box.project, id, completeEvents().slice(0, 3));
    const dbAhead = resolveObserverTurnFeed({ projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions, dbPath });
    assert.equal(dbAhead.status, 'snapshot');
    assert.equal(dbAhead.chain.length, 0, 'DBにpair本文があってもrollout未完了turnをcompleted feedへ出さない');
    const emptyCursor = decodeObserverCursor(dbAhead.throughCursor);
    assert.equal(emptyCursor.host, null);
    assert.equal(emptyCursor.thread_sha256, null);
    assert.equal(emptyCursor.length, 0);

    writeRollout(box.home, box.project, id, completeEvents());
    const baseline = resolveObserverTurnFeed({ projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions });
    writeRollout(box.home, box.project, id, [
      ...completeEvents(),
      event('user_message', 'continuation request', '2026-07-15T00:01:01.000Z'),
      event('task_started', undefined, '2026-07-15T00:01:02.000Z'),
      event('agent_message', 'Stop continuation', '2026-07-15T00:01:03.000Z'),
    ]);
    const beforeFinalComplete = resolveObserverTurnFeed({ projectPath: box.project, cursor: baseline.throughCursor, codexHome: box.home, receiptOptions: box.receiptOptions });
    assert.equal(beforeFinalComplete.status, 'unchanged');
    assert.equal(beforeFinalComplete.throughCursor, baseline.throughCursor);
    assert.equal(beforeFinalComplete.chain.length, 1);

    writeRollout(box.home, box.project, id, [
      ...completeEvents(),
      event('user_message', 'continuation request', '2026-07-15T00:01:01.000Z'),
      event('task_started', undefined, '2026-07-15T00:01:02.000Z'),
      event('agent_message', 'Stop continuation', '2026-07-15T00:01:03.000Z'),
      event('task_complete', undefined, '2026-07-15T00:01:04.000Z'),
    ]);
    const afterFinalComplete = resolveObserverTurnFeed({ projectPath: box.project, cursor: baseline.throughCursor, codexHome: box.home, receiptOptions: box.receiptOptions });
    assert.equal(afterFinalComplete.status, 'append');
    assert.notEqual(afterFinalComplete.throughCursor, baseline.throughCursor);
    assert.equal(afterFinalComplete.chain.length, 2);
  } finally {
    db?.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('observer feed: same-thread append, rollback prefix change, and project separation', () => {
  const box = fixture();
  try {
    const id = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
    writeRollout(box.home, box.project, id, completeEvents());
    const first = resolveObserverTurnFeed({ projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions });
    writeRollout(box.home, box.project, id, [...completeEvents(), ...completeEvents('2026-07-15T00:02:00.000Z')]);
    assert.equal(resolveObserverTurnFeed({ projectPath: box.project, cursor: first.throughCursor, codexHome: box.home, receiptOptions: box.receiptOptions }).status, 'append');
    writeRollout(box.home, box.project, id, [event('user_message', 'changed', '2026-07-15T00:00:01.000Z'), ...completeEvents().slice(1)]);
    assert.equal(resolveObserverTurnFeed({ projectPath: box.project, cursor: first.throughCursor, codexHome: box.home, receiptOptions: box.receiptOptions }).status, 'resync_required');
    const child = join(box.project, 'child'); mkdirSync(child);
    const childId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f7';
    writeRollout(box.home, child, childId, completeEvents('2026-07-15T00:03:00.000Z'));
    assert.equal(resolveObserverTurnFeed({ projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions }).chain.at(-1).completed_at, Date.parse('2026-07-15T00:03:00.000Z'), 'root配下cwdを含む');
    assert.equal(resolveObserverTurnFeed({ projectPath: box.other, codexHome: box.home, receiptOptions: box.receiptOptions }).chain.length, 0, '別projectは除外');
    assert.equal(resolveObserverTurnFeed({ projectPath: box.other, cursor: first.throughCursor, codexHome: box.home, receiptOptions: box.receiptOptions }).status, 'resync_required');
  } finally { rmSync(box.root, { recursive: true, force: true }); }
});

test('observer feed: Claude history floor, host/thread switch, cross-host tie, and opaque cursor', () => {
  const box = fixture();
  try {
    const options = box.receiptOptions;
    seedCompletedTurnReceiptStore({ projectPath: box.project, receiptOptions: options, targetSessionId: 'claude-session' });
    const full = resolveObserverTurnFeed({ projectPath: box.project, receiptOptions: options, codexHome: box.home });
    writeCompletedTurnReceipt({ projectPath: box.project, targetSessionId: 'claude-session', originSessionId: 'o257', userBody: 'user-body-257', assistantBody: 'assistant-body-257', completedAt: 257 }, options);
    // 同じ会話の先頭の控えが落ちた時は、先頭からの照合が合わなくなるので resync（ADR 0035）
    assert.equal(resolveObserverTurnFeed({ projectPath: box.project, cursor: full.throughCursor, receiptOptions: options, codexHome: box.home }).status, 'resync_required');
    const latest = resolveObserverTurnFeed({ projectPath: box.project, receiptOptions: options, codexHome: box.home });
    const decoded = decodeObserverCursor(latest.throughCursor);
    assert.equal(decoded.history_floor, 2);
    // 下限の番号は位置に入れたままだが、検証には使わない。先頭からの照合が合えば有効
    const olderFloor = encodeObserverCursor({ ...decoded, history_floor: 1 });
    assert.equal(resolveObserverTurnFeed({ projectPath: box.project, cursor: olderFloor, receiptOptions: options, codexHome: box.home }).status, 'unchanged');
    assert.equal(resolveObserverTurnFeed({ projectPath: box.project, cursor: `${latest.throughCursor}x`, receiptOptions: options, codexHome: box.home }).status, 'resync_required');
    const oldVersion = `tlc1.${Buffer.from(JSON.stringify({ ...decoded, schema: 'throughline.observer_cursor.v0' })).toString('base64url')}`;
    assert.equal(resolveObserverTurnFeed({ projectPath: box.project, cursor: oldVersion, receiptOptions: options, codexHome: box.home }).status, 'resync_required');
    const changedPrefix = encodeObserverCursor({ ...decoded, prefix_sha256: 'f'.repeat(64) });
    assert.equal(resolveObserverTurnFeed({ projectPath: box.project, cursor: changedPrefix, receiptOptions: options, codexHome: box.home }).status, 'resync_required');
    assert.throws(() => encodeObserverCursor({ ...decoded, length: 0 }), /cursor invalid/);
    // cursor は project の path・session id・本文を持たない。目印は16進に現れない文字列にし、正規表現を使わず
    // 値をそのまま探す（sha256 の16進に `a257` が偶然現れる、Windows の path が正規表現として壊れる、の2つを避ける）。
    const cursorValues = Object.values(decoded).map(String).join('\n');
    for (const secret of [box.project, 'claude-session', 'user-body-257', 'assistant-body-257']) {
      assert.equal(cursorValues.includes(secret), false, secret);
    }
    const id = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
    writeRollout(box.home, box.project, id, completeEvents('2026-07-15T00:03:00.000Z'));
    const switched = resolveObserverTurnFeed({ projectPath: box.project, cursor: latest.throughCursor, receiptOptions: options, codexHome: box.home });
    assert.equal(switched.status, 'host_switched');
    const secondId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f8';
    writeRollout(box.home, box.project, secondId, completeEvents('2026-07-15T00:04:00.000Z'));
    assert.equal(resolveObserverTurnFeed({ projectPath: box.project, cursor: switched.throughCursor, receiptOptions: options, codexHome: box.home }).status, 'thread_switched');
    writeCompletedTurnReceipt({ projectPath: box.project, targetSessionId: 'claude-tie', originSessionId: 'tie', userBody: 'tu', assistantBody: 'ta', completedAt: Date.parse('2026-07-15T00:03:00.000Z') }, options);
    // Tie the current Codex parent, not a stale earlier one.
    writeCompletedTurnReceipt({ projectPath: box.project, targetSessionId: 'claude-tie-current', originSessionId: 'tie-current', userBody: 'tuc', assistantBody: 'tac', completedAt: Date.parse('2026-07-15T00:04:00.000Z') }, options);
    assert.equal(resolveObserverTurnFeed({ projectPath: box.project, receiptOptions: options, codexHome: box.home }).status, 'ambiguous_parent');
  } finally { rmSync(box.root, { recursive: true, force: true }); }
});

test('observer feed: 控えが上限に達して別の古い会話の控えが落ちても、今の会話の位置は有効なまま', () => {
  const box = fixture();
  const dbPath = join(box.root, 'throughline.db');
  let db;
  try {
    // 古い会話の控えで上限まで埋まっている席で、新しい会話が始まる
    seedCompletedTurnReceiptStore({ projectPath: box.project, receiptOptions: box.receiptOptions, targetSessionId: 'old-session' });
    db = createProjectionDb(dbPath, box.project, 'live-session');
    const read = (afterCursor) => readObserverTurnPage({
      projectPath: box.project, afterCursor, codexHome: box.home, receiptOptions: box.receiptOptions, dbPath,
    });
    const floorOf = (cursor) => decodeObserverCursor(cursor).history_floor;

    addClaudeTurn(box, db, { sessionId: 'live-session', origin: 'live-1', turn: 1, user: 'user-1', assistant: 'assistant-1', at: 1001 });
    let cursor = read(null).throughCursor;
    assert.equal(floorOf(cursor), 2);
    for (let turn = 2; turn <= 5; turn++) {
      // 1 ターンごとに古い会話の控えが1件落ち、控え全体の下限が1上がる
      addClaudeTurn(box, db, { sessionId: 'live-session', origin: `live-${turn}`, turn, user: `user-${turn}`, assistant: `assistant-${turn}`, at: 1000 + turn });
      assert.equal(resolveObserverTurnFeed({
        projectPath: box.project, cursor, codexHome: box.home, receiptOptions: box.receiptOptions,
      }).status, 'append');
      const page = read(cursor);
      assert.equal(page.status, 'delta');
      assert.deepEqual(page.turns.map((item) => item.user), [`user-${turn}`]);
      assert.equal(page.page.complete, true);
      assert.equal(floorOf(page.throughCursor), turn + 1);
      cursor = page.throughCursor;
    }
    // 追いついた位置は、次のターンが来るまで unchanged
    assert.equal(resolveObserverTurnFeed({
      projectPath: box.project, cursor, codexHome: box.home, receiptOptions: box.receiptOptions,
    }).status, 'unchanged');
    // 読み遅れた位置（2 ターン前）からも、残りを続きとして読める
    addClaudeTurn(box, db, { sessionId: 'live-session', origin: 'live-6', turn: 6, user: 'user-6', assistant: 'assistant-6', at: 1006 });
    addClaudeTurn(box, db, { sessionId: 'live-session', origin: 'live-7', turn: 7, user: 'user-7', assistant: 'assistant-7', at: 1007 });
    const late = read(cursor);
    assert.equal(late.status, 'delta');
    assert.deepEqual(late.turns.map((item) => item.user), ['user-6', 'user-7']);
  } finally {
    db?.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('observer feed: Codex pair hashes reuse DB capture role aggregation', () => {
  const box = fixture();
  try {
    const id = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
    writeRollout(box.home, box.project, id, [
      event('user_message', 'user one', '2026-07-15T00:00:01.000Z'),
      event('task_started', undefined, '2026-07-15T00:00:02.000Z'),
      event('user_message', 'user two', '2026-07-15T00:00:03.000Z'),
      event('agent_message', 'assistant one', '2026-07-15T00:00:04.000Z'),
      event('agent_message', 'assistant two', '2026-07-15T00:00:05.000Z'),
      event('task_complete', undefined, '2026-07-15T00:00:06.000Z'),
    ]);
    const result = resolveObserverTurnFeed({ projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions });
    assert.equal(result.chain[0].user_sha256, hashAuditorBody('user one\n\nuser two'));
    assert.equal(result.chain[0].assistant_sha256, hashAuditorBody('assistant one\n\nassistant two'));
  } finally { rmSync(box.root, { recursive: true, force: true }); }
});

test('observer feed: prior source loss never downgrades into a switch', () => {
  const box = fixture();
  try {
    const primary = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
    const backup = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f8';
    const primaryPath = writeRollout(box.home, box.project, primary, completeEvents('2026-07-15T00:03:00.000Z'));
    writeRollout(box.home, box.project, backup, completeEvents('2026-07-15T00:02:00.000Z'));
    const prior = resolveObserverTurnFeed({ projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions });
    rmSync(primaryPath);
    assert.equal(resolveObserverTurnFeed({ projectPath: box.project, cursor: prior.throughCursor, codexHome: box.home, receiptOptions: box.receiptOptions }).status, 'resync_required', 'old同hostへ露出してもswitchにしない');
    const backupPath = join(box.home, 'sessions', '2026', '07', '15', `rollout-2026-07-15T00-00-00-${backup}.jsonl`);
    writeCompletedTurnReceipt({ projectPath: box.project, targetSessionId: 'claude', originSessionId: 'origin', userBody: 'u', assistantBody: 'a', completedAt: Date.parse('2026-07-15T00:04:00.000Z') }, box.receiptOptions);
    rmSync(backupPath);
    assert.equal(resolveObserverTurnFeed({ projectPath: box.project, cursor: prior.throughCursor, codexHome: box.home, receiptOptions: box.receiptOptions }).status, 'resync_required', 'prior host消失で他hostが出てもresync');
    const claudePrior = resolveObserverTurnFeed({ projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions });
    const receiptPath = join(box.root, 'state', 'throughline', 'completed-turn-receipts');
    rmSync(receiptPath, { recursive: true, force: true });
    assert.equal(resolveObserverTurnFeed({ projectPath: box.project, cursor: claudePrior.throughCursor, codexHome: box.home, receiptOptions: box.receiptOptions }).status, 'resync_required', 'source全消失もresync');
  } finally { rmSync(box.root, { recursive: true, force: true }); }
});

test('observer feed: DB projection is all-or-nothing and never exposes raw session identity', () => {
  const box = fixture();
  const dbPath = join(box.root, 'throughline.db');
  let db;
  try {
    const options = box.receiptOptions;
    writeCompletedTurnReceipt({ projectPath: box.project, targetSessionId: 'private-session', originSessionId: 'private-origin', userBody: 'captured user', assistantBody: 'captured answer', completedAt: 1 }, options);
    const pending = resolveObserverTurnFeed({ projectPath: box.project, codexHome: box.home, receiptOptions: options, dbPath });
    assert.equal(pending.status, 'projection_pending');
    assert.deepEqual(pending.turns, []);
    db = new DatabaseSync(dbPath);
    db.exec(`PRAGMA user_version = 9;
      CREATE TABLE sessions (session_id TEXT PRIMARY KEY, project_path TEXT NOT NULL);
      CREATE TABLE bodies (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, origin_session_id TEXT NOT NULL, turn_number INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);`);
    db.prepare('INSERT INTO sessions (session_id, project_path) VALUES (?, ?)').run('private-session', box.project);
    db.prepare('INSERT INTO bodies (session_id, origin_session_id, turn_number, role, text, created_at) VALUES (?, ?, 1, ?, ?, ?)').run('private-session', 'private-origin', 'user', 'captured user', 1);
    db.prepare('INSERT INTO bodies (session_id, origin_session_id, turn_number, role, text, created_at) VALUES (?, ?, 1, ?, ?, ?)').run('private-session', 'private-origin', 'assistant', 'captured answer', 2);
    const fresh = resolveObserverTurnFeed({ projectPath: box.project, codexHome: box.home, receiptOptions: options, dbPath, maxTotalChars: 0 });
    assert.equal(fresh.status, 'snapshot');
    assert.equal(fresh.turns.length, 1);
    assert.equal(fresh.turns[0].truncated, true);
    assert.doesNotMatch(JSON.stringify(fresh), /private-session|private-origin|captured user|captured answer/);
  } finally {
    db?.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('observer read: snapshot returns only the latest bounded DB-projected turns without pagination', () => {
  const box = fixture();
  const dbPath = join(box.root, 'throughline.db');
  let db;
  try {
    db = createProjectionDb(dbPath, box.project, 'private-claude-session');
    for (let turn = 1; turn <= 3; turn++) {
      addClaudeTurn(box, db, {
        sessionId: 'private-claude-session', origin: `private-origin-${turn}`, turn,
        user: `user-${turn}`, assistant: `assistant-${turn}`, at: turn,
      });
    }
    const result = readObserverTurnPage({
      projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions,
      dbPath, limit: 2,
    });
    assert.equal(result.schema, 'throughline.observer_read.v1');
    assert.equal(result.status, 'snapshot');
    assert.equal(result.host, 'claude');
    assert.equal(result.historyTruncated, true);
    assert.deepEqual(result.page, { complete: true, nextToken: null });
    assert.deepEqual(result.turns.map((turn) => [turn.user, turn.assistant]), [
      ['user-2', 'assistant-2'], ['user-3', 'assistant-3'],
    ]);
    assert.equal(result.turns.every((turn) => turn.origin_sha256 && turn.source_sha256 && Number.isInteger(turn.completed_at)), true);
    assert.doesNotMatch(JSON.stringify(result), /private-claude-session|private-origin/);
    for (const limit of [0, 101, 1.5]) {
      assert.throws(() => readObserverTurnPage({
        projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions, dbPath, limit,
      }), /limit must be an integer between 1 and 100/);
    }
  } finally {
    db?.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('observer read: delta pages keep the first through boundary while newer turns arrive', () => {
  const box = fixture();
  const dbPath = join(box.root, 'throughline.db');
  let db;
  try {
    db = createProjectionDb(dbPath, box.project, 'claude-session');
    addClaudeTurn(box, db, { origin: 'origin-1', turn: 1, user: 'user-1', assistant: 'assistant-1', at: 1 });
    const baseline = resolveObserverTurnFeed({ projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions });
    for (let turn = 2; turn <= 4; turn++) {
      addClaudeTurn(box, db, { origin: `origin-${turn}`, turn, user: `user-${turn}`, assistant: `assistant-${turn}`, at: turn });
    }

    const first = readObserverTurnPage({
      projectPath: box.project, afterCursor: baseline.throughCursor, limit: 1,
      codexHome: box.home, receiptOptions: box.receiptOptions, dbPath,
    });
    assert.equal(first.status, 'delta');
    assert.equal(first.page.complete, false);
    assert.equal(first.turns[0].user, 'user-2');
    assert.equal(typeof first.page.nextToken, 'string');
    assert.doesNotMatch(first.page.nextToken, /claude-session|origin-2|user-2|assistant-2/);

    addClaudeTurn(box, db, { origin: 'origin-5', turn: 5, user: 'user-5', assistant: 'assistant-5', at: 5 });
    const second = readObserverTurnPage({
      projectPath: box.project, afterCursor: baseline.throughCursor, throughCursor: first.throughCursor,
      pageToken: first.page.nextToken, limit: 1, codexHome: box.home,
      receiptOptions: box.receiptOptions, dbPath,
    });
    const third = readObserverTurnPage({
      projectPath: box.project, afterCursor: baseline.throughCursor, throughCursor: second.throughCursor,
      pageToken: second.page.nextToken, limit: 1, codexHome: box.home,
      receiptOptions: box.receiptOptions, dbPath,
    });
    assert.equal(second.turns[0].user, 'user-3');
    assert.equal(third.turns[0].user, 'user-4');
    assert.deepEqual(third.page, { complete: true, nextToken: null });
    assert.equal(JSON.stringify([first, second, third]).includes('user-5'), false);

    const tamperedOffset = rewritePageToken(first.page.nextToken, (value) => { value.offset = 2; });
    assert.throws(() => readObserverTurnPage({
      projectPath: box.project, afterCursor: baseline.throughCursor, throughCursor: first.throughCursor,
      pageToken: tamperedOffset, limit: 1, codexHome: box.home,
      receiptOptions: box.receiptOptions, dbPath,
    }), /page token binding invalid/);
    assert.throws(() => readObserverTurnPage({
      projectPath: box.other, afterCursor: baseline.throughCursor, throughCursor: first.throughCursor,
      pageToken: first.page.nextToken, limit: 1, codexHome: box.home,
      receiptOptions: box.receiptOptions, dbPath,
    }), /page token binding invalid/);
  } finally {
    db?.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('observer read: a missing pair on a later page returns no partial body or continuation', () => {
  const box = fixture();
  const dbPath = join(box.root, 'throughline.db');
  let db;
  try {
    db = createProjectionDb(dbPath, box.project, 'claude-session');
    addClaudeTurn(box, db, { origin: 'origin-1', turn: 1, user: 'user-1', assistant: 'assistant-1', at: 1 });
    const baseline = resolveObserverTurnFeed({ projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions });
    addClaudeTurn(box, db, { origin: 'origin-2', turn: 2, user: 'user-2', assistant: 'assistant-2', at: 2 });
    addClaudeTurn(box, null, { origin: 'origin-3', turn: 3, user: 'user-3', assistant: 'assistant-3', at: 3 });
    const first = readObserverTurnPage({
      projectPath: box.project, afterCursor: baseline.throughCursor, limit: 1,
      codexHome: box.home, receiptOptions: box.receiptOptions, dbPath,
    });
    const pending = readObserverTurnPage({
      projectPath: box.project, afterCursor: baseline.throughCursor, throughCursor: first.throughCursor,
      pageToken: first.page.nextToken, limit: 1, codexHome: box.home,
      receiptOptions: box.receiptOptions, dbPath,
    });
    assert.equal(first.status, 'delta');
    assert.equal(pending.status, 'projection_pending');
    assert.deepEqual(pending.turns, []);
    assert.equal(pending.throughCursor, null);
    assert.deepEqual(pending.page, { complete: false, nextToken: null });
  } finally {
    db?.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

function createV11ProjectionDb(path, project, sessionId) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA user_version = ${CURRENT_VERSION};
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, project_path TEXT NOT NULL);
    CREATE TABLE bodies (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, origin_session_id TEXT NOT NULL, turn_number INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, turn_start TEXT);`);
  db.prepare('INSERT INTO sessions (session_id, project_path) VALUES (?, ?)').run(sessionId, project);
  return db;
}
function setTurnStart(db, sessionId, turn, start) {
  db.prepare("UPDATE bodies SET turn_start = ? WHERE session_id = ? AND turn_number = ? AND role = 'user'").run(start, sessionId, turn);
}

test('observer read v2: full bodies, real harness, and turn start while v1 stays unchanged', () => {
  const box = fixture();
  const dbPath = join(box.root, 'throughline.db');
  let db;
  try {
    const sessionId = 'grok:private-grok-session';
    db = createV11ProjectionDb(dbPath, box.project, sessionId);
    const long = (label) => `${label}-head ${'x'.repeat(3000)} ${label}-tail`;
    for (let turn = 1; turn <= 3; turn++) {
      addClaudeTurn(box, db, { sessionId, origin: sessionId, turn, user: long(`user-${turn}`), assistant: long(`assistant-${turn}`), at: turn });
    }
    setTurnStart(db, sessionId, 1, 'prompt');
    setTurnStart(db, sessionId, 2, 'self');
    const base = { projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions, dbPath };

    const v1 = readObserverTurnPage(base);
    assert.equal(v1.schema, 'throughline.observer_read.v1');
    assert.equal(v1.host, 'claude', 'v1 は既存の lane 名を返し続ける');
    assert.equal(v1.turns.some((turn) => turn.truncated), true);
    assert.deepEqual(Object.keys(v1.turns[0]).sort(), [
      'assistant', 'assistant_sha256', 'completed_at', 'host', 'origin_sha256', 'source_sha256',
      'thread_sha256', 'truncated', 'user', 'user_sha256',
    ]);
    assert.equal(v1.turns[0].host, 'claude');

    const v2 = readObserverTurnPage({ ...base, wire: 'v2' });
    assert.equal(v2.schema, 'throughline.observer_read.v2');
    assert.equal(v2.host, 'grok');
    assert.deepEqual(v2.turns.map((turn) => [turn.host, turn.turn_start, turn.truncated]), [
      ['grok', 'prompt', false], ['grok', 'self', false], ['grok', 'unknown', false],
    ]);
    assert.deepEqual(v2.turns.map((turn) => [turn.user, turn.assistant]), [1, 2, 3].map((turn) => [long(`user-${turn}`), long(`assistant-${turn}`)]));
    assert.equal(v2.throughCursor, v1.throughCursor, 'cursor は wire に依存しない');
    assert.doesNotMatch(JSON.stringify(v2), /private-grok-session/);
    assert.throws(() => readObserverTurnPage({ ...base, wire: 'v3' }), /wire must be v1 or v2/);
  } finally {
    db?.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('observer read v2: Cursor host, pre-v11 DB, Codex prompt, and empty states', () => {
  const box = fixture();
  const dbPath = join(box.root, 'throughline.db');
  let db;
  try {
    const sessionId = 'cursor:private-cursor-session';
    db = createProjectionDb(dbPath, box.project, sessionId);
    addClaudeTurn(box, db, { sessionId, origin: sessionId, turn: 1, user: 'u', assistant: 'a', at: 1 });
    const cursor = readObserverTurnPage({ projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions, dbPath, wire: 'v2' });
    assert.deepEqual(cursor.turns.map((turn) => [turn.host, turn.turn_start]), [['cursor', 'unknown']], 'turn_start 列の無い DB は unknown');

    const resync = readObserverTurnPage({ projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions, dbPath, afterCursor: 'tlc1.broken', wire: 'v2' });
    assert.equal(resync.schema, 'throughline.observer_read.v2');
    assert.equal(resync.status, 'resync_required');
  } finally {
    db?.close();
    rmSync(box.root, { recursive: true, force: true });
  }

  const codexBox = fixture();
  const codexDbPath = join(codexBox.root, 'throughline.db');
  let codexDb;
  try {
    const id = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
    const sessionId = `codex:${id}`;
    codexDb = createV11ProjectionDb(codexDbPath, codexBox.project, sessionId);
    const insert = codexDb.prepare('INSERT INTO bodies (session_id, origin_session_id, turn_number, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run(sessionId, sessionId, 1, 'user', 'request', 1);
    insert.run(sessionId, sessionId, 1, 'assistant', 'answer', 2);
    writeRollout(codexBox.home, codexBox.project, id, completeEvents());
    const codex = readObserverTurnPage({ projectPath: codexBox.project, codexHome: codexBox.home, receiptOptions: codexBox.receiptOptions, dbPath: codexDbPath, wire: 'v2' });
    assert.equal(codex.host, 'codex');
    assert.deepEqual(codex.turns.map((turn) => [turn.host, turn.turn_start, turn.user, turn.assistant]), [['codex', 'prompt', 'request', 'answer']]);
  } finally {
    codexDb?.close();
    rmSync(codexBox.root, { recursive: true, force: true });
  }
});

test('observer feed: Codex chain cache gives the same result, follows a changed rollout, and rebuilds from a broken file', () => {
  const box = fixture();
  try {
    const id = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
    const options = { projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions };
    const dir = join(appStateRoot(box.receiptOptions.env), 'observer-read-rollouts');
    writeRollout(box.home, box.project, id, completeEvents());
    const first = resolveObserverTurnFeed(options);
    const [file] = readdirSync(dir);
    assert.ok(file, 'the first read leaves the project cache');
    assert.deepEqual(resolveObserverTurnFeed(options), first, 'a cache hit returns what the parse returned');

    writeRollout(box.home, box.project, id, [...completeEvents(), ...completeEvents('2026-07-15T00:02:00.000Z').map((row) => ({ ...row, timestamp: '2026-07-15T00:01:30.000Z' }))]);
    assert.equal(resolveObserverTurnFeed({ ...options, cursor: first.throughCursor }).status, 'append', 'a changed rollout is parsed again');

    const second = resolveObserverTurnFeed(options);
    writeFileSync(join(dir, file), '{broken');
    assert.deepEqual(resolveObserverTurnFeed(options), second, 'an unreadable cache is rebuilt');
    assert.equal(JSON.parse(readFileSync(join(dir, file), 'utf8')).schema, 'throughline.observer_read_rollout_cache.v2');

    const secondId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f8';
    const secondPath = writeRollout(box.home, box.project, secondId, completeEvents('2026-07-15T00:09:00.000Z'));
    resolveObserverTurnFeed(options);
    assert.equal(Object.keys(JSON.parse(readFileSync(join(dir, file), 'utf8')).entries).length, 2);
    rmSync(secondPath);
    assert.equal(resolveObserverTurnFeed(options).chain.length, 2, 'a removed rollout leaves the feed');
    assert.equal(Object.keys(JSON.parse(readFileSync(join(dir, file), 'utf8')).entries).length, 1, 'and leaves the cache');
  } finally { rmSync(box.root, { recursive: true, force: true }); }
});


test('observer feed: an appended Codex rollout resumes from the cached boundary and matches a full parse', () => {
  const box = fixture();
  try {
    const id = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
    const options = { projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions };
    const dir = join(appStateRoot(box.receiptOptions.env), 'observer-read-rollouts');
    const path = writeRollout(box.home, box.project, id, completeEvents());
    appendFileSync(path, '\n');
    resolveObserverTurnFeed(options);
    const [file] = readdirSync(dir);
    const entry = () => Object.values(JSON.parse(readFileSync(join(dir, file), 'utf8')).entries)[0];
    assert.equal(entry().boundary.chainLength, 1);

    const next = completeEvents('2026-07-15T00:02:00.000Z').filter((row) => row.type !== 'session_meta');
    appendFileSync(path, next.map((row) => `${JSON.stringify(row)}\n`).join(''));
    const resumed = resolveObserverTurnFeed(options);
    assert.equal(entry().boundary.chainLength, 2);
    rmSync(join(dir, file));
    assert.deepEqual(resolveObserverTurnFeed(options), resumed);

    appendFileSync(path, '{broken\n'); // a corrupt static file is read but never resumed past
    assert.deepEqual(resolveObserverTurnFeed(options).chain, resumed.chain);
    assert.equal(entry().boundary, null);
  } finally { rmSync(box.root, { recursive: true, force: true }); }
});

test('observer read v2: resync_required names why the cursor went stale (ADR 0077), v1 stays unchanged', () => {
  const box = fixture();
  try {
    const base = { projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions };
    const w = (session, n) => writeCompletedTurnReceipt({ projectPath: box.project, targetSessionId: session, originSessionId: 'o' + n, userBody: 'u' + n, assistantBody: 'a' + n, completedAt: n }, box.receiptOptions);
    assert.equal(readObserverTurnPage({ ...base, afterCursor: 'tlc1.broken', wire: 'v2' }).reason, 'cursor_invalid');
    assert.equal('reason' in readObserverTurnPage({ ...base, afterCursor: 'tlc1.broken' }), false, 'wire v1 has no reason');
    for (let n = 1; n <= 3; n++) w('A', n);
    const cursorA = resolveObserverTurnFeed({ ...base }).throughCursor;
    const other = join(box.root, 'other-project');
    assert.equal(readObserverTurnPage({ ...base, projectPath: box.other, afterCursor: cursorA, wire: 'v2' }).reason, 'project_changed');
    for (let n = 10; n < 10 + 256; n++) w('B', n);
    const flooded = readObserverTurnPage({ ...base, afterCursor: cursorA, wire: 'v2' });
    assert.equal(flooded.status, 'resync_required');
    assert.equal(flooded.reason, 'thread_gone');
    const cursorB = resolveObserverTurnFeed({ ...base }).throughCursor;
    w('B', 9000);
    assert.equal(readObserverTurnPage({ ...base, afterCursor: cursorB, wire: 'v2' }).reason, 'head_evicted');
    void other;
  } finally { rmSync(box.root, { recursive: true, force: true }); }
});

test('observer read v2: since read returns turns of every conversation oldest first, pages by completed_at, and flags a dropped window', () => {
  const box = fixture();
  const dbPath = join(box.root, 'throughline.db');
  let db;
  try {
    db = createProjectionDb(dbPath, box.project, 'conv-a');
    db.prepare('INSERT INTO sessions (session_id, project_path) VALUES (?, ?)').run('conv-b', box.project);
    const base = { projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions, dbPath, wire: 'v2' };
    addClaudeTurn(box, db, { sessionId: 'conv-a', origin: 'oa1', turn: 1, user: 'a-user-1', assistant: 'a-asst-1', at: 100 });
    addClaudeTurn(box, db, { sessionId: 'conv-b', origin: 'ob1', turn: 1, user: 'b-user-1', assistant: 'b-asst-1', at: 200 });
    addClaudeTurn(box, db, { sessionId: 'conv-a', origin: 'oa2', turn: 2, user: 'a-user-2', assistant: 'a-asst-2', at: 300 });
    const all = readObserverTurnPage({ ...base, sinceCompletedAt: 100 });
    assert.equal(all.status, 'since');
    assert.deepEqual(all.turns.map((turn) => [turn.user, turn.completed_at]), [['b-user-1', 200], ['a-user-2', 300]], 'strictly after T, both conversations');
    assert.equal(new Set(all.turns.map((turn) => turn.thread_sha256)).size, 2);
    assert.equal(all.turns.every((turn) => turn.host === 'claude'), true);
    assert.deepEqual(all.page, { complete: true, nextToken: null });
    assert.equal(all.historyTruncated, false);
    const resumed = readObserverTurnPage({ ...base, afterCursor: all.throughCursor });
    assert.deepEqual([resumed.status, resumed.turns.length], ['delta', 0], 'throughCursor of a complete read is a valid cursor with nothing new');
    const first = readObserverTurnPage({ ...base, sinceCompletedAt: 0, limit: 2 });
    assert.deepEqual(first.turns.map((turn) => turn.completed_at), [100, 200]);
    assert.deepEqual(first.page, { complete: false, nextToken: null });
    assert.equal(first.throughCursor, null);
    const rest = readObserverTurnPage({ ...base, sinceCompletedAt: 200, limit: 2 });
    assert.deepEqual(rest.turns.map((turn) => turn.completed_at), [300]);
    assert.notEqual(rest.throughCursor, null);
    assert.equal(readObserverTurnPage({ ...base, sinceCompletedAt: 300 }).turns.length, 0);
    for (const bad of [{ wire: 'v1' }, { afterCursor: all.throughCursor }, { pageToken: 'tlp1.x' }, { sinceCompletedAt: -1 }, { sinceCompletedAt: 1.5 }]) {
      assert.throws(() => readObserverTurnPage({ ...base, sinceCompletedAt: 1, ...bad }), TypeError);
    }
    // A full window that dropped older turns: a read from before the oldest retained turn may have lost some.
    const full = fixture();
    const fullDbPath = join(full.root, 'throughline.db');
    let fullDb;
    try {
      fullDb = createProjectionDb(fullDbPath, full.project, 'one-conversation');
      for (let n = 1; n <= 258; n++) addClaudeTurn(full, fullDb, { sessionId: 'one-conversation', origin: 'o' + n, turn: n, user: 'u' + n, assistant: 'a' + n, at: n });
      const fullBase = { projectPath: full.project, codexHome: full.home, receiptOptions: full.receiptOptions, dbPath: fullDbPath, wire: 'v2', limit: 5 };
      assert.equal(readObserverTurnPage({ ...fullBase, sinceCompletedAt: 2 }).historyTruncated, true, 'turns 1-2 left the window');
      assert.equal(readObserverTurnPage({ ...fullBase, sinceCompletedAt: 3 }).historyTruncated, false, 'T at or after the oldest retained turn loses nothing');
    } finally { fullDb?.close(); rmSync(full.root, { recursive: true, force: true }); }
  } finally {
    db?.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});


test('observer read v2: since read delivers the newest run with bodies and flags pruned older bodies instead of blocking', () => {
  const box = fixture();
  const dbPath = join(box.root, 'throughline.db');
  let db;
  try {
    db = createProjectionDb(dbPath, box.project, 'conv-a');
    const base = { projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions, dbPath, wire: 'v2', sinceCompletedAt: 0 };
    addClaudeTurn(box, db, { sessionId: 'conv-a', origin: 'o1', turn: 1, user: 'u1', assistant: 'a1', at: 10 });
    addClaudeTurn(box, db, { sessionId: 'conv-a', origin: 'o2', turn: 2, user: 'u2', assistant: 'a2', at: 20 });
    const recent = Date.now() - 1000;
    addClaudeTurn(box, db, { sessionId: 'conv-a', origin: 'o3', turn: 3, user: 'u3', assistant: 'a3', at: recent });
    db.prepare('DELETE FROM bodies WHERE turn_number = 1').run();
    const gap = readObserverTurnPage(base);
    assert.equal(gap.status, 'since');
    assert.deepEqual(gap.turns.map((turn) => turn.user), ['u2', 'u3']);
    assert.equal(gap.historyTruncated, true, 'the pruned older turn is reported as a possible gap');
    db.prepare('DELETE FROM bodies WHERE turn_number = 3').run();
    assert.equal(readObserverTurnPage(base).status, 'projection_pending', 'a recent body not stored yet is retried, not skipped');
    db.prepare('DELETE FROM bodies WHERE turn_number = 2').run();
    const dead = readObserverTurnPage({ ...base, sinceCompletedAt: 0 });
    assert.equal(dead.status, 'projection_pending');
    // every body gone for longer than the grace: nothing to deliver, a gap is reported, the read does not block
    const old = readObserverTurnPage({ ...base, sinceCompletedAt: 0, limit: 1 });
    assert.deepEqual([old.status, old.turns.length, old.historyTruncated], ['since', 0, true]);
  } finally {
    db?.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});


test('observer read v2: since pages never split one completed_at across a page edge', () => {
  const box = fixture();
  const dbPath = join(box.root, 'throughline.db');
  let db;
  try {
    db = createProjectionDb(dbPath, box.project, 'conv-a');
    db.prepare('INSERT INTO sessions (session_id, project_path) VALUES (?, ?)').run('conv-b', box.project);
    const base = { projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions, dbPath, wire: 'v2', sinceCompletedAt: 0, limit: 1 };
    addClaudeTurn(box, db, { sessionId: 'conv-a', origin: 'oa', turn: 1, user: 'ua', assistant: 'aa', at: 50 });
    addClaudeTurn(box, db, { sessionId: 'conv-b', origin: 'ob', turn: 1, user: 'ub', assistant: 'ab', at: 50 });
    addClaudeTurn(box, db, { sessionId: 'conv-a', origin: 'oa2', turn: 2, user: 'ua2', assistant: 'aa2', at: 60 });
    const first = readObserverTurnPage(base);
    assert.deepEqual(first.turns.map((turn) => turn.completed_at), [50, 50], 'both turns of the same timestamp come together although limit is 1');
    assert.equal(first.page.complete, false);
    const next = readObserverTurnPage({ ...base, sinceCompletedAt: 50 });
    assert.deepEqual(next.turns.map((turn) => turn.completed_at), [60]);
    assert.equal(next.page.complete, true);
  } finally {
    db?.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});

test('observer read v2: since read returns projection_pending when the DB is busy at any lookup', (t) => {
  const box = fixture();
  const dbPath = join(box.root, 'throughline.db');
  let db;
  try {
    db = createProjectionDb(dbPath, box.project, 'conv-a');
    for (let n = 1; n <= 4; n++) addClaudeTurn(box, db, { sessionId: 'conv-a', origin: 'o' + n, turn: n, user: 'u' + n, assistant: 'a' + n, at: n * 10 });
    db.prepare('DELETE FROM bodies WHERE turn_number = 1').run();
    const prepare = DatabaseSync.prototype.prepare;
    let lookups = 0; let busyAt = 0;
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      if (sql.startsWith('SELECT session_id, project_path') && ++lookups === busyAt) throw Object.assign(new Error('database is locked'), { errcode: 5 });
      return prepare.call(this, sql);
    });
    const base = { projectPath: box.project, codexHome: box.home, receiptOptions: box.receiptOptions, dbPath, wire: 'v2', sinceCompletedAt: 0 };
    const clean = readObserverTurnPage(base);
    assert.deepEqual([clean.status, clean.turns.length, clean.historyTruncated], ['since', 3, true]);
    // first read, newest-turn probe, two binary-search steps, final suffix read
    assert.equal(lookups, 5);
    for (let call = 1; call <= 5; call++) {
      lookups = 0; busyAt = call;
      const busy = readObserverTurnPage(base);
      assert.deepEqual([busy.status, busy.throughCursor, busy.turns, busy.page], ['projection_pending', null, [], { complete: false, nextToken: null }], `busy at lookup ${call}`);
    }
  } finally {
    t.mock.restoreAll();
    db?.close();
    rmSync(box.root, { recursive: true, force: true });
  }
});
