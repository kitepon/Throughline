import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { deriveAuditorFreshnessExpectation, readAuditorContext } from './auditor-context.mjs';
import { readCaveatContext } from './caveat-context.mjs';
import { openDb } from './db.mjs';
import { readLatestLogicalTurnCompletions } from './transcript-reader.mjs';
import { backfillBodies, captureInFlightTurn, readStoredTurns } from './turn-backfill.mjs';
import { isLogicalTurnCaptured } from './turn-processor.mjs';

const S = 'claude-lost-rows';
const at = (second) => new Date(Date.UTC(2026, 11, 30, 0, 0, second)).toISOString();
const row = (role, text, second) => ({
  type: role,
  ...(second === undefined ? {} : { timestamp: at(second) }),
  message: { role, content: [{ type: 'text', text }] },
});
/** ターン n の依頼と回答。時刻は n から決まる。 */
const turn = (n) => [row('user', `question ${n}`, n * 10), row('assistant', `answer ${n}`, n * 10 + 1)];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'tl-turn-identity-'));
  const dbPath = join(root, 'throughline.db');
  const transcript = join(root, 'session.jsonl');
  const db = openDb(dbPath);
  db.prepare(`INSERT INTO sessions (session_id, project_path, status, created_at, updated_at) VALUES (?, ?, 'active', 1, 1)`)
    .run(S, root);
  return {
    root, dbPath, transcript, db,
    // null は、電源断で NUL に置き換わって読めなくなった行。
    write: (rows) => writeFileSync(transcript, rows.map((r) => (r === null ? '\0'.repeat(64) : JSON.stringify(r))).join('\n')),
    stop: () => backfillBodies(db, { targetSessionId: S, originSessionId: S, transcriptPath: transcript, now: 999 }),
    capture: () => captureInFlightTurn(db, { targetSessionId: S, originSessionId: S, transcriptPath: transcript, now: 999 }),
    pairs: () => db.prepare(`SELECT u.turn_number AS n, u.text AS q, a.text AS a FROM bodies u
      LEFT JOIN bodies a ON a.turn_number = u.turn_number AND a.origin_session_id = u.origin_session_id AND a.role = 'assistant'
      WHERE u.role = 'user' ORDER BY u.created_at, u.id`).all().map((r) => [r.n, r.q, r.a]),
    close: () => { db.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

function withFixture(fn) {
  return () => {
    const f = fixture();
    try { fn(f); } finally { f.close(); }
  };
}

test('a turn written after stored rows were lost is stored once, with fresh auditor and caveat context', withFixture((f) => {
  f.write([1, 2, 3, 4].flatMap(turn));
  f.stop();
  f.write([...[1, 2, 3].flatMap(turn), null, ...turn(5)]);

  const result = f.stop();
  assert.deepEqual(result.insertedTurnNumbers, [1_000_007]);
  assert.deepEqual(f.pairs().map(([, q, a]) => [q, a]), [1, 2, 3, 4, 5].map((n) => [`question ${n}`, `answer ${n}`]));
  assert.equal(f.stop().insertedTurns, 0);

  const expectation = deriveAuditorFreshnessExpectation({ host: 'claude', transcriptPath: f.transcript, sessionId: S });
  const auditor = readAuditorContext({ dbPath: f.dbPath, sessionId: S, projectRoot: f.root, ...expectation });
  assert.equal(auditor.status, 'fresh');
  assert.equal(auditor.freshness.turnNumber, 1_000_007);
  assert.equal('userCreatedAt' in auditor.turns.at(-1), false);
  const caveat = readCaveatContext({ dbPath: f.dbPath, sessionId: S, projectRoot: f.root, host: 'claude', transcriptPath: f.transcript });
  assert.equal(caveat.status, 'ready');
}));

for (const [name, filler] of [['without', []], ['with', [row('assistant', 'No response requested.', 35)]]]) {
  test(`two lost turns ${name} a filler answer: every later turn is stored once`, withFixture((f) => {
    f.write([1, 2, 3, 4].flatMap(turn));
    f.stop();
    const survived = [...[1, 2].flatMap(turn), row('user', 'question 3', 30), ...filler];
    for (const last of [5, 6, 7]) {
      f.write([...survived, null, ...[5, 6, 7].filter((n) => n <= last).flatMap(turn)]);
      f.stop();
    }
    assert.deepEqual(f.pairs().map(([, q, a]) => [q, a]), [1, 2, 3, 4, 5, 6, 7].map((n) => [`question ${n}`, `answer ${n}`]));
  }));
}

test('a stopped turn captured with joined text is not stored again by backfill', withFixture((f) => {
  f.write([...turn(1), row('user', 'question 2', 20), row('assistant', 'part one', 21), row('assistant', 'part two', 22)]);
  f.capture();
  assert.equal(f.stop().insertedTurns, 1); // turn 1 only
  assert.equal(f.pairs().length, 2);
}));

test('flush wait: a finished turn on a lost turn position is not taken as captured', withFixture((f) => {
  f.write([1, 2].flatMap(turn));
  f.stop();
  f.write([...turn(1), null, ...turn(3), row('user', 'queued', 40)]);
  const { previous } = readLatestLogicalTurnCompletions(f.transcript);
  assert.equal(isLogicalTurnCaptured(f.db, S, previous), false);
  f.stop();
  assert.equal(isLogicalTurnCaptured(f.db, S, previous), true);
}));

test('rows without timestamps keep the position check', withFixture((f) => {
  f.write([row('user', 'q1'), row('assistant', 'a1')]);
  f.stop();
  f.write([row('user', 'q2'), row('assistant', 'a2')]);
  assert.equal(f.stop().insertedTurns, 0);
  assert.equal(deriveAuditorFreshnessExpectation({ host: 'claude', transcriptPath: f.transcript, sessionId: S }).expectedTurnNumber, 1);
}));

test('a stored pair with another user row time is found by the time of its answer', withFixture((f) => {
  f.write([row('user', 'skill text kept by an old version', 5), row('assistant', 'answer 1', 11)]);
  f.stop();
  f.write([...turn(1)]);
  assert.equal(f.stop().insertedTurns, 0);
  // 依頼の行を失った回答が、回答の無い依頼の後ろに並ぶ。
  f.write([row('user', 'unanswered', 2), row('assistant', 'answer 1', 11)]);
  assert.equal(f.stop().insertedTurns, 0);
}));

test('in-flight capture takes a free number when a lost turn holds its position', withFixture((f) => {
  f.write([1, 2].flatMap(turn));
  f.stop();
  f.write([...turn(1), null, ...turn(3)]);
  assert.equal(f.capture().turnNumber, 1_000_003);
  assert.equal(f.capture().insertedBodies, false);
  assert.equal(f.pairs().length, 3);
}));

test('lookup returns the pair over a user-only row with the same request time', withFixture((f) => {
  f.write([row('user', 'question 1', 10)]);
  f.capture();
  const userAt = Date.parse(at(10));
  assert.equal(readStoredTurns(f.db, S).find(userAt, []), null);
  assert.equal(f.capture().insertedBodies, false);
  f.write(turn(1));
  f.stop();
  const [paired] = f.pairs().find(([, , a]) => a !== null);
  assert.equal(readStoredTurns(f.db, S).find(userAt, []), paired);
}));

test('a Stop with nothing new does not take the write lock', withFixture((f) => {
  f.write(turn(1));
  f.stop();
  const other = openDb(f.dbPath);
  try {
    other.exec('BEGIN IMMEDIATE');
    f.db.exec('PRAGMA busy_timeout = 0');
    assert.equal(f.stop().skippedExisting, 1);
    other.exec('ROLLBACK');
  } finally { other.close(); }
}));
