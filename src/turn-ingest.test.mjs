import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { openDb, openReadOnlyDb } from './db.mjs';
import { readRecentProjectHandoffContext } from './cli/handoff-context.mjs';
import { hostOfSessionId, NON_CLAUDE_SESSION_PREFIXES } from './hosts/identity.mjs';
import { ingestTurns } from './turn-ingest.mjs';

const bin = fileURLToPath(new URL('../bin/throughline.mjs', import.meta.url));
const turn = (n, user = `ask ${n}`, completedAt = `2026-12-24T10:0${n}:00Z`) =>
  ({ turnNumber: n, user, assistant: `answer ${n}`, completedAt });
const request = (turns, extra = {}) => ({ schema: 'throughline.turn_ingest.v1', source: 'gemini-web',
  projectPath: join(tmpdir(), 'tl-project'), threadId: 'chat-1', turns, ...extra });

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'tl-turn-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, dbPath: join(home, 'throughline.db') };
}
function rows(dbPath, sql) {
  const db = openReadOnlyDb(dbPath);
  try { return db.prepare(sql).all().map((row) => ({ ...row })); } finally { db.close(); }
}

test('turns reach the recent handoff, ordered against a CLI session by completedAt', (t) => {
  const { dbPath } = fixture(t);
  const db = openDb(dbPath);
  const projectPath = request([]).projectPath;
  const cliAt = Date.parse('2026-12-24T10:05:00Z');
  db.prepare('INSERT INTO sessions (session_id, project_path, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('claude-1', projectPath, cliAt, cliAt);
  db.prepare(`INSERT INTO bodies (session_id, origin_session_id, turn_number, role, text, token_count, created_at)
    VALUES ('claude-1', 'claude-1', 1, 'user', 'cli question', 1, ?)`).run(cliAt);
  db.close();

  assert.deepEqual(ingestTurns(request([turn(1), turn(2)]), { dbPath }),
    { sessionId: 'gemini-web:chat-1', ackedTurnNumber: 2 });
  let handoff = readRecentProjectHandoffContext(projectPath, { dbPath, handoffDisclosure: 'silent' });
  assert.equal(handoff.sessionId, 'claude-1');
  assert.match(handoff.context, /answer 2/);

  ingestTurns(request([turn(3, 'newest', '2026-12-24T10:09:00Z')]), { dbPath });
  handoff = readRecentProjectHandoffContext(projectPath, { dbPath, handoffDisclosure: 'silent' });
  assert.equal(handoff.sessionId, 'gemini-web:chat-1');
  assert.ok(handoff.context.indexOf('ask 1') < handoff.context.indexOf('answer 1'));
});

test('a resend is a no-op; a changed turn rolls back the whole batch and names the number', (t) => {
  const { dbPath } = fixture(t);
  ingestTurns(request([turn(1)]), { dbPath });
  ingestTurns(request([turn(1, 'ask 1', '2026-12-24T11:00:00Z')]), { dbPath });
  assert.throws(() => ingestTurns(request([turn(1, 'edited'), turn(2)]), { dbPath }),
    { code: 'E_TURN_CONFLICT', turnNumber: 1 });
  assert.throws(() => ingestTurns(request([turn(2)], { projectPath: join(tmpdir(), 'other') }), { dbPath }),
    { code: 'E_TURN_PROJECT' });
  assert.equal(rows(dbPath, 'SELECT * FROM bodies').length, 2);
  assert.deepEqual(rows(dbPath, 'SELECT updated_at FROM sessions'),
    [{ updated_at: Date.parse('2026-12-24T11:00:00Z') }]);
});

test('a future completedAt is clamped to now', (t) => {
  const { dbPath } = fixture(t);
  ingestTurns(request([turn(1, 'ask', '2099-01-01T00:00:00Z')]), { dbPath, now: 5_000_000 });
  assert.deepEqual(rows(dbPath, 'SELECT updated_at FROM sessions'), [{ updated_at: 5_000_000 }]);
});

test('invalid requests are refused before the DB exists', (t) => {
  const { dbPath } = fixture(t);
  for (const bad of [
    request([]), request([turn(2), turn(1)]), request([turn(1, ' ')]), request([turn(1, 'a', '2026-12-24T10:00:00')]),
    request([turn(1)], { source: 'codex' }), request([turn(1)], { projectPath: 'relative' }),
  ]) assert.throws(() => ingestTurns(bad, { dbPath }), { code: 'E_TURN_INPUT' });
  assert.equal(existsSync(dbPath), false);
});

test('gemini-web sessions are never a Claude session', () => {
  assert.equal(hostOfSessionId('gemini-web:chat-1'), 'gemini-web');
  assert.ok(NON_CLAUDE_SESSION_PREFIXES.includes('gemini-web:'));
});

test('CLI: ready answer, --fork refused, fixed error without conversation text', (t) => {
  const { home } = fixture(t);
  const run = (args, body) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8',
    input: JSON.stringify(body), env: { ...process.env, THROUGHLINE_HOME: home } });
  const ok = run(['turn-ingest', '--json'], request([turn(1)]));
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).status, 'ready');
  assert.equal(JSON.parse(run(['turn-ingest', '--fork', '--json'], request([turn(2)])).stderr).code, 'E_TURN_INPUT');
  const conflict = run(['turn-ingest', '--json'], request([turn(1, 'secret text')]));
  assert.deepEqual(JSON.parse(conflict.stderr),
    { schema: 'throughline.turn_ingest.v1', status: 'error', code: 'E_TURN_CONFLICT', turnNumber: 1 });
});
