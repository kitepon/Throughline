import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('v13→v14 migrationはcursor表とindexを作り、既にあっても通る', async () => {
  await withIsolatedDb(async (db) => {
    const { migrateDefaultDb } = await import(`./db.mjs?migrate=${Date.now()}-${Math.random()}`);
    const check = () => {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 15);
      assert.ok(columnNames(db, 'codex_capture_cursor').includes('write_seq'));
      for (const name of ['idx_bodies_session_id', 'idx_details_session_id']) assert.ok(indexNames(db).includes(name), name);
    };
    db.exec('DROP TABLE codex_capture_cursor; DROP INDEX idx_bodies_session_id; DROP INDEX idx_details_session_id; PRAGMA user_version = 13');
    assert.equal(migrateDefaultDb().status, 'migrated');
    check();
    db.exec('PRAGMA user_version = 13');
    assert.equal(migrateDefaultDb().status, 'migrated');
    check();
  });
});

test('readCursorRow / deleteCursorはDDLを実行しない', async () => {
  const { readCursorRow, deleteCursor } = await import('./codex-capture-cursor.mjs');
  await withIsolatedDb((db) => {
    const guarded = { prepare: (sql) => db.prepare(sql), exec: (sql) => assert.fail(`unexpected exec: ${sql}`) };
    assert.equal(readCursorRow(guarded, 'none'), null);
    deleteCursor(guarded, 'none');
  });
});

async function withIsolatedDb(testFn) {
  const home = mkdtempSync(join(tmpdir(), 'tl-db-schema-'));
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const mod = await import(`./db.mjs?isolated=${Date.now()}-${Math.random()}`);
    const db = mod.getDb();
    try {
      await testFn(db);
    } finally {
      db.close();
    }
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    rmSync(home, { recursive: true, force: true });
  }
}

function columnNames(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

function indexNames(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name")
    .all()
    .map((row) => row.name);
}

test('schema v14は既存の記憶と自動継続の状態を保持する', async () => {
  await withIsolatedDb((db) => {
    const version = db.prepare('PRAGMA user_version').get();
    assert.equal(version.user_version, 15);

    assert.deepEqual(columnNames(db, 'sessions'), [
      'session_id',
      'project_path',
      'status',
      'created_at',
      'updated_at',
      'merged_into',
      'session_kind',
      'fork_id',
      'fork_parent_session_id',
      'clone_id',
    ]);
    assert.deepEqual(columnNames(db, 'skeletons'), [
      'id',
      'session_id',
      'turn_number',
      'role',
      'summary',
      'created_at',
      'origin_session_id',
    ]);
    assert.deepEqual(columnNames(db, 'bodies'), [
      'id',
      'session_id',
      'origin_session_id',
      'turn_number',
      'role',
      'text',
      'token_count',
      'created_at',
      'turn_start',
    ]);
    assert.deepEqual(columnNames(db, 'details'), [
      'id',
      'session_id',
      'turn_number',
      'tool_name',
      'input_text',
      'output_text',
      'token_count',
      'created_at',
      'origin_session_id',
      'kind',
      'source_id',
    ]);
    assert.deepEqual(columnNames(db, 'handoff_batons'), [
      'project_path',
      'session_id',
      'created_at',
    ]);
    assert.deepEqual(columnNames(db, 'pending_handoffs'), [
      'session_id',
      'project_path',
      'source',
      'auto_predecessor_id',
      'created_at',
    ]);
    assert.deepEqual(columnNames(db, 'room_turns'), [
      'project_path', 'room_id', 'message_id', 'speaker', 'text',
    ]);

    const indexes = indexNames(db);
    assert.ok(columnNames(db, 'codex_handoffs').includes('snapshot_json'));
    assert.ok(columnNames(db, 'codex_handoffs').includes('previous_handoff_id'));
    assert.deepEqual(columnNames(db, 'codex_handoff_summaries'), ['origin_session_id', 'turn_number', 'source_hash', 'summary', 'created_at']);
    assert.ok(indexes.includes('uq_skeletons_turn_v3'));
    assert.ok(indexes.includes('uq_details_source'));
  });
});
