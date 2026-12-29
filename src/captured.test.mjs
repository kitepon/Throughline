import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { testTempDir } from './test-temp-dir.mjs';

// The DB path is fixed at import and the host logs follow HOME, so both are set before the import.
const ROOT = testTempDir('tl-captured-');
const HOME = join(ROOT, 'home');
const DATA = join(ROOT, 'data');
const PROJECT = join(ROOT, 'project');
mkdirSync(PROJECT, { recursive: true });
Object.assign(process.env, { HOME, USERPROFILE: HOME, THROUGHLINE_HOME: DATA });
const { checkCaptured } = await import('./captured.mjs');
const { captureCodexRolloutToDb } = await import('./codex-capture.mjs');
const { openDb } = await import('./db.mjs');
after(() => rmSync(ROOT, { recursive: true, force: true }));

const bin = fileURLToPath(new URL('../bin/throughline.mjs', import.meta.url));
const agyHome = join(HOME, '.gemini', 'antigravity-cli');
const DB = join(DATA, 'throughline.db');
let serial = 0;
const newId = () => `${String(++serial).padStart(8, '0')}-0000-4000-8000-000000000000`;
const logPath = (id) => join(agyHome, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
const jsonl = (rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');

function writeLog(id, rows) {
  mkdirSync(dirname(logPath(id)), { recursive: true });
  writeFileSync(logPath(id), jsonl(rows.map((row, step_index) => ({
    step_index, status: 'DONE', created_at: new Date(Date.UTC(2026, 11, 29, 0, 0, step_index)).toISOString(), ...row,
  }))));
}
const user = (content) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content });
const say = (content) => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', content });
const call = (extra = {}) => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'run_command', args: { c: 'x' } }], ...extra });
const result = (content) => ({ type: 'GENERIC', source: 'MODEL', content });
const turn = [user('ask'), call({ thinking: 'think' }), result('tool output'), say('answer')];

function stop(id) {
  const run = spawnSync(process.execPath, [bin, 'antigravity-hook', 'stop'], {
    cwd: PROJECT, encoding: 'utf8', env: process.env,
    input: JSON.stringify({ conversationId: id, transcriptPath: logPath(id), cwd: PROJECT,
      workspacePaths: [PROJECT], terminationReason: 'NO_TOOL_CALL' }),
  });
  assert.equal(run.status, 0, run.stderr);
}
const check = (session, host = 'antigravity', options = {}) => checkCaptured({ host, session, ...options });
const answerOf = (value) => [value.captured, value.reason];
function sql(statement, ...args) {
  const db = openDb();
  try { return db.prepare(statement).run(...args); } finally { db.close(); }
}
function captured(rows) {
  const id = newId();
  writeLog(id, rows);
  stop(id);
  return id;
}

test('store_unavailable before the database exists', () => {
  const id = newId();
  writeLog(id, turn);
  assert.deepEqual(answerOf(check(id)), ['unknown', 'store_unavailable']);
});

test('yes after capture, without touching the database; behind when rows are missing', () => {
  const id = captured(turn);
  const digest = () => createHash('sha256').update(readFileSync(DB)).digest('hex');
  const before = digest();
  const value = check(id);
  assert.equal(digest(), before);
  assert.deepEqual(answerOf(value), ['yes', 'complete']);
  assert.deepEqual(value.turns, { source: 1, missing: 0, different: 0, uncaptured: 0 });
  assert.deepEqual(value.tool_rows, { source: 2, missing: 0 });
  assert.equal(value.source.size, readFileSync(logPath(id)).length);

  sql("DELETE FROM details WHERE origin_session_id = ? AND kind = 'thinking'", `antigravity:${id}`);
  assert.deepEqual(answerOf(check(id)), ['yes', 'complete']);
  assert.equal(check(id).other_rows_missing, 1);
  sql("DELETE FROM details WHERE origin_session_id = ? AND kind = 'tool_output'", `antigravity:${id}`);
  assert.deepEqual(answerOf(check(id)), ['no', 'tool_rows_behind']);
  writeLog(id, [...turn, user('again'), say('second')]);
  assert.deepEqual(answerOf(check(id)), ['no', 'conversation_behind']);
});

test('a handed-off session is still found under its successor', () => {
  const id = captured(turn);
  const successor = `antigravity:${newId()}`;
  sql('INSERT INTO sessions (session_id, project_path, created_at, updated_at) VALUES (?, ?, 1, 1)', successor, PROJECT);
  sql('UPDATE bodies SET session_id = ? WHERE origin_session_id = ?', successor, `antigravity:${id}`);
  sql('UPDATE details SET session_id = ? WHERE origin_session_id = ?', successor, `antigravity:${id}`);
  sql('UPDATE sessions SET merged_into = ? WHERE session_id = ?', successor, `antigravity:${id}`);
  assert.deepEqual(answerOf(check(id)), ['yes', 'complete']);
});

test('turns capture does not store answer partial', () => {
  const joined = [user('joined by the next message'), call(), result('r')];
  const cases = {
    middle: [...turn, ...joined, ...turn],
    end: [...turn, user('cancelled')],
    toolEnded: [...turn, ...joined],
    beforeFirstInput: [call(), result('r'), ...turn],
    interimStored: [...turn, call(), result('r')],
  };
  for (const [name, rows] of Object.entries(cases)) {
    const id = newId();
    writeLog(id, name === 'interimStored' ? turn : rows);
    stop(id);
    if (name === 'interimStored') writeLog(id, rows);
    const value = check(id);
    assert.deepEqual(answerOf(value), ['partial', 'turns_not_captured'], name);
    assert.equal(value.turns.uncaptured, 1, name);
  }
});

test('unrecorded conversations: not_recorded, not_applicable and source_missing', () => {
  const toolOnly = newId();
  writeLog(toolOnly, [user('ask'), call(), result('r')]);
  assert.deepEqual(answerOf(check(toolOnly)), ['no', 'not_recorded']);

  const missing = newId();
  assert.deepEqual(answerOf(check(missing)), ['unknown', 'source_missing']);
  assert.equal(check(missing).source, null);
  const silent = newId();
  writeLog(silent, [{ type: 'CONVERSATION_HISTORY', source: 'SYSTEM' }]);
  assert.deepEqual(answerOf(check(silent)), ['not_applicable', 'empty']);

  mkdirSync(agyHome, { recursive: true });
  const meta = new DatabaseSync(join(agyHome, 'conversation_summaries.db'));
  meta.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT,
    parent_conversation_id TEXT, spawner_conversation_id TEXT, step_count INTEGER)`);
  const add = (id, workspace, spawner, steps) => meta.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)')
    .run(id, JSON.stringify([pathToFileURL(workspace).href]), '', spawner, steps);
  const [summary, summaryGone, subagent, empty, gone] = [newId(), newId(), newId(), newId(), newId()];
  writeLog(summary, turn);
  writeLog(subagent, turn);
  add(summary, join(DATA, 'l1-workdir'), '', 4);
  add(summaryGone, join(DATA, 'haiku-workdir'), '', 4);
  add(subagent, PROJECT, newId(), 4);
  add(empty, PROJECT, '', 0);
  add(gone, PROJECT, '', 4);
  meta.close();
  assert.deepEqual(answerOf(check(summary)), ['not_applicable', 'own_summary_run']);
  assert.deepEqual(answerOf(check(summaryGone)), ['not_applicable', 'own_summary_run']);
  assert.deepEqual(answerOf(check(subagent)), ['not_applicable', 'subagent']);
  assert.deepEqual(answerOf(check(empty)), ['not_applicable', 'empty']);
  assert.deepEqual(answerOf(check(gone)), ['unknown', 'source_missing']);
});

test('unreadable and changing logs answer unknown', () => {
  const id = captured(turn);
  assert.deepEqual(answerOf(check(id, 'antigravity', { beforeRecheck: () => appendFileSync(logPath(id), '\n') })),
    ['unknown', 'source_changed']);
  appendFileSync(logPath(id), '{broken\n');
  assert.deepEqual(answerOf(check(id)), ['unknown', 'source_unreadable']);
});

test('Codex: yes with old source ids, subagent, and two rollouts for one id', () => {
  const codexHome = join(HOME, '.codex');
  const write = (id, meta = {}, day = '29') => {
    const path = join(codexHome, 'sessions', '2026', '12', day, `rollout-2026-12-${day}T00-00-00-${id}.jsonl`);
    mkdirSync(dirname(path), { recursive: true });
    const row = (type, payload) => ({ timestamp: '2026-12-29T00:00:00.000Z', type, payload });
    writeFileSync(path, jsonl([
      row('session_meta', { id, cwd: PROJECT, source: 'cli', ...meta }),
      row('event_msg', { type: 'task_started' }),
      row('event_msg', { type: 'user_message', message: 'ask' }),
      row('response_item', { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{}' }),
      row('response_item', { type: 'function_call_output', call_id: 'c1', output: 'done' }),
      row('event_msg', { type: 'agent_message', message: 'answer' }),
      row('event_msg', { type: 'task_complete' }),
    ]));
  };
  const id = newId();
  write(id);
  assert.deepEqual(answerOf(check(id, 'codex')), ['no', 'not_recorded']);
  const db = openDb();
  try { captureCodexRolloutToDb(db, { threadId: id, codexHome, projectPath: PROJECT }); } finally { db.close(); }
  sql("UPDATE details SET source_id = 'old-' || id WHERE origin_session_id = ?", `codex:${id}`);
  const value = check(id, 'codex');
  assert.deepEqual(answerOf(value), ['yes', 'complete']);
  assert.deepEqual(value.tool_rows, { source: 2, missing: 0 });

  const child = newId();
  write(child, { source: { subagent: { thread_spawn: {} } } });
  assert.deepEqual(answerOf(check(child, 'codex')), ['not_applicable', 'subagent']);
  write(id, {}, '28');
  assert.deepEqual(answerOf(check(id, 'codex')), ['unknown', 'source_unreadable']);
});

test('CLI: one JSON line with counts only, exit 1 for invalid arguments', () => {
  const run = (...args) => spawnSync(process.execPath, [bin, 'captured', ...args], { encoding: 'utf8', env: process.env });
  const id = captured(turn);
  const ok = run('--host', 'antigravity', '--session', id, '--json');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).captured, 'yes');
  assert.doesNotMatch(ok.stdout, /ask|answer|tool output|transcript/);
  for (const args of [['--host', 'claude', '--session', id, '--json'], ['--host', 'codex', '--session', '../x', '--json'],
    ['--host', 'codex', '--session', id]]) {
    const bad = run(...args);
    assert.equal(bad.status, 1);
    assert.equal(JSON.parse(bad.stderr).code, 'E_CAPTURED_ARGS');
  }
});
