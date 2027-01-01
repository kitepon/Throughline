import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
// Seat clone isolation (docs/architecture/clone-session-isolation.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { openDb } from './db.mjs';
import {
  cloneIdentityFromEnv, isCloneWorkspaceDescendant, markCloneSession, markForkSession, mainSessionFilter,
  readSessionKind, registerCloneSession, resolveCloneIdentity,
} from './session-kind.mjs';
import { readAuditorContext, readCompletedPairProjection, hashAuditorBody } from './auditor-context.mjs';
import { readCaveatContext } from './caveat-context.mjs';
import { mergeSpecificPredecessor } from './session-merger.mjs';
import { executeFirstPromptHandoff } from './handoff-executor.mjs';
import { findLatestSessionIdForProject } from './trim-model.mjs';
import { captureCodexRolloutToDb } from './codex-capture.mjs';
import { readCompletedTurnReceiptSnapshot } from './completed-turn-receipts.mjs';

const bin = fileURLToPath(new URL('../bin/throughline.mjs', import.meta.url));

function withBox(fn) {
  const root = mkdtempSync(join(tmpdir(), 'tl-clone-'));
  const project = join(root, 'bot');
  const cloneDir = join(project, 'work', '.clones', 'c1');
  mkdirSync(cloneDir, { recursive: true });
  const home = join(root, 'memory');
  const env = {
    ...process.env, THROUGHLINE_HOME: home, HOME: root, USERPROFILE: root,
    XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config'), LOCALAPPDATA: join(root, 'state'),
    CODEX_HOME: join(root, 'codex'), TERM_PROGRAM: 'vscode',
  };
  delete env.THROUGHLINE_SESSION_KIND;
  const cloneEnv = { ...env, THROUGHLINE_SESSION_KIND: 'clone', THROUGHLINE_CLONE_ID: 'c1', THROUGHLINE_PROJECT_PATH: project };
  const run = (args, { payload, env: runEnv = cloneEnv, cwd = cloneDir } = {}) => spawnSync(process.execPath, [bin, ...args], {
    cwd, env: runEnv, encoding: 'utf8', input: payload ? JSON.stringify(payload) : '',
  });
  const query = (sql, ...params) => {
    const db = new DatabaseSync(join(home, 'throughline.db'), { readOnly: true });
    try { return db.prepare(sql).all(...params); } finally { db.close(); }
  };
  try {
    return fn({ root, project, cloneDir, home, env, cloneEnv, run, query });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function openBoxDb(box) {
  mkdirSync(box.home, { recursive: true });
  return openDb(join(box.home, 'throughline.db'));
}

function addSession(db, sessionId, project, at, text) {
  db.prepare(
    `INSERT OR IGNORE INTO sessions (session_id, project_path, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)`,
  ).run(sessionId, project, at, at);
  if (!text) return;
  const insert = db.prepare(
    'INSERT INTO bodies (session_id, origin_session_id, turn_number, role, text, created_at) VALUES (?, ?, 1, ?, ?, ?)',
  );
  insert.run(sessionId, sessionId, 'user', `${text} question`, at);
  insert.run(sessionId, sessionId, 'assistant', `${text} answer`, at + 1);
}

test('clone identity comes only from complete launcher env', () => {
  const base = { THROUGHLINE_SESSION_KIND: 'clone', THROUGHLINE_CLONE_ID: ' c1 ', THROUGHLINE_PROJECT_PATH: tmpdir() };
  assert.deepEqual(cloneIdentityFromEnv(base), { cloneId: 'c1', projectPath: tmpdir() });
  assert.equal(cloneIdentityFromEnv({}), null);
  assert.equal(cloneIdentityFromEnv({ THROUGHLINE_SESSION_KIND: 'fork' }), null);
  for (const broken of [{ THROUGHLINE_CLONE_ID: '  ' }, { THROUGHLINE_CLONE_ID: undefined }, { THROUGHLINE_PROJECT_PATH: 'bot' }, { THROUGHLINE_PROJECT_PATH: undefined }]) {
    assert.throws(() => cloneIdentityFromEnv({ ...base, ...broken }), { code: 'E_CLONE_ENV_INVALID' });
  }
  for (const [candidate, expected] of [['/p/work/.clones/a', true], ['/p/work/.clones/a/src', true], ['/p/work/.clones', false],
    ['/p/foo/.clones/a', false], ['/p/work/x', false], ['/p', false], ['/q/work/.clones/a', false]]) {
    assert.equal(isCloneWorkspaceDescendant(candidate, '/p'), expected, candidate);
  }
});

test('marking refuses main records, forks and another clone, and survives resume without env', () => withBox((box) => {
  const db = openBoxDb(box);
  try {
    const identity = { cloneId: 'c1', projectPath: box.project };
    addSession(db, 'main', box.project, 1, 'MAIN');
    assert.equal(markCloneSession(db, 'main', identity), 'main_records_exist');
    addSession(db, 'fork', box.project, 2);
    markForkSession(db, 'fork', {});
    assert.equal(markCloneSession(db, 'fork', identity), 'kind_conflict');
    addSession(db, 'empty', box.cloneDir, 3);
    assert.equal(registerCloneSession(db, 'empty', identity), 'marked');
    assert.equal(registerCloneSession(db, 'empty', { ...identity, cloneId: 'c2' }), 'clone_id_conflict');
    assert.equal(markForkSession(db, 'empty', {}), 'main_records_exist');
    assert.equal(markCloneSession(db, 'absent', identity), 'session_missing');
    assert.deepEqual(readSessionKind(db, 'empty'), { kind: 'clone', cloneId: 'c1' });
    assert.deepEqual(resolveCloneIdentity(db, 'empty', {}), identity);
    assert.equal(resolveCloneIdentity(db, 'main', {}), null);
  } finally { db.close(); }
}));

test('main selectors, merge and pending handoff ignore clones', () => withBox((box) => {
  const db = openBoxDb(box);
  try {
    addSession(db, 'main', box.project, 1_000, 'MAIN');
    registerCloneSession(db, 'clone', { cloneId: 'c1', projectPath: box.project }, 2_000);
    addSession(db, 'clone', box.project, 2_000, 'CLONE');
    addSession(db, 'main-new', box.project, 3_000);
    assert.equal(findLatestSessionIdForProject(db, box.project), 'main-new');
    db.prepare("DELETE FROM sessions WHERE session_id = 'main-new'").run();
    assert.equal(findLatestSessionIdForProject(db, box.project), 'main');
    assert.match(mainSessionFilter(db), /session_kind IS NULL/);
    addSession(db, 'main-new', box.project, 3_000);
    assert.equal(mergeSpecificPredecessor(db, { newSessionId: 'main-new', predecessorId: 'clone' }).skipReason, 'clone_session');
    assert.equal(mergeSpecificPredecessor(db, { newSessionId: 'clone', predecessorId: 'main' }).skipReason, 'clone_session');
    assert.equal(executeFirstPromptHandoff(db, { sessionId: 'clone', projectPath: box.project }).attempted, false);
  } finally { db.close(); }
}));

test('context readers accept the seat project or that clone\'s own workspace', () => withBox((box) => {
  const db = openBoxDb(box);
  try {
    registerCloneSession(db, 'clone', { cloneId: 'c1', projectPath: box.project }, 1);
    for (let turn = 1; turn <= 3; turn++) {
      for (const [role, at] of [['user', turn * 2], ['assistant', turn * 2 + 1]]) {
        db.prepare('INSERT INTO bodies (session_id, origin_session_id, turn_number, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run('clone', 'clone', turn, role, `${role}-${turn}`, at);
      }
    }
  } finally { db.close(); }
  mkdirSync(join(box.cloneDir, 'sub')); // callers pass an existing cwd; a missing path under macOS's /var link cannot be resolved
  const dbPath = join(box.home, 'throughline.db');
  const expectedPairs = [{ origin_sha256: hashAuditorBody('clone'), user_sha256: hashAuditorBody('user-1'), assistant_sha256: hashAuditorBody('assistant-1') }];
  const read = (projectRoot) => ({
    auditor: readAuditorContext({ dbPath, sessionId: 'clone', projectRoot }).status,
    caveat: readCaveatContext({ dbPath, sessionId: 'clone', projectRoot }).status,
  });
  for (const root of [box.project, box.cloneDir, join(box.cloneDir, 'sub')]) {
    assert.deepEqual(read(root), { auditor: 'stale', caveat: 'ready' }, root);
    assert.equal(readCompletedPairProjection({ dbPath, sessionId: 'clone', projectRoot: root, expectedPairs }).status, 'fresh');
  }
  for (const root of [join(box.project, 'work', '.clones', 'c2'), join(box.root, 'other')]) {
    assert.deepEqual(read(root), { auditor: 'session_mismatch', caveat: 'session_mismatch' }, root);
    assert.throws(() => readCompletedPairProjection({ dbPath, sessionId: 'clone', projectRoot: root, expectedPairs }), { code: 'E_AUDITOR_CONTEXT_PROJECT' });
  }
}));

test('Claude hooks file a clone under the seat project without baton, receipt, state or tasks.json', () => withBox((box) => {
  const transcript = join(box.root, 'clone.jsonl');
  const at = '2026-12-01T00:00:00.000Z';
  writeFileSync(transcript, [
    { type: 'user', uuid: 'u1', timestamp: at, message: { role: 'user', content: 'CLONE request' } },
    { type: 'assistant', uuid: 'a1', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'CLONE answer' }] } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  const payload = { session_id: 'clone-session', cwd: box.cloneDir, transcript_path: transcript };
  for (const [command, extra] of [['session-start', { source: 'clear' }], ['prompt-submit', { prompt: '/tl' }],
    ['process-turn', { last_assistant_message: 'CLONE answer' }]]) {
    const result = box.run([command], { payload: { ...payload, ...extra } });
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  }
  assert.deepEqual({ ...box.query('SELECT project_path, session_kind, clone_id FROM sessions')[0] },
    { project_path: box.project, session_kind: 'clone', clone_id: 'c1' });
  assert.equal(box.query('SELECT * FROM bodies').length, 2);
  assert.equal(box.query('SELECT * FROM handoff_batons').length, 0);
  assert.equal(box.query('SELECT * FROM pending_handoffs').length, 0);
  assert.equal(existsSync(join(box.cloneDir, '.vscode')), false);
  assert.deepEqual(readCompletedTurnReceiptSnapshot({ projectPath: box.project, env: box.cloneEnv }).receipts, []);
  assert.deepEqual(readdirSync(box.root, { recursive: true }).filter((name) => name.endsWith('clone-session.json')), []);

  // resume without env stays a clone; a Stop with another clone id is refused before any body
  assert.equal(box.run(['process-turn'], { payload: { ...payload, last_assistant_message: 'CLONE answer' }, env: box.env }).status, 0);
  assert.equal(box.query('SELECT project_path FROM sessions')[0].project_path, box.project);
  const other = box.run(['process-turn'], { payload: { ...payload, last_assistant_message: 'CLONE answer' }, env: { ...box.cloneEnv, THROUGHLINE_CLONE_ID: 'c2' } });
  assert.equal(other.status, 1);
  assert.match(other.stderr, /E_CLONE_SESSION_CONFLICT: clone_id_conflict/);

  const plain = box.run(['detail', '00:00-23:59'], { env: box.env, cwd: box.project });
  assert.doesNotMatch(plain.stdout, /CLONE request/);
  for (const args of [['--clone', 'c1'], ['--clone', 'c1', '2026-12-01T00:00-23:59'], ['2026-12-01T00:00-23:59', '--clone', 'c1', '--project', box.project],
    // 区切りが起動元と違う path でも同じ project (Windows は `/`、他は末尾の `/`)。
    ['--clone', 'c1', '--project', process.platform === 'win32' ? box.project.replaceAll('\\', '/') : `${box.project}/`]]) {
    const found = box.run(['detail', ...args], { env: { ...box.cloneEnv, TZ: 'UTC' } });
    assert.equal(found.status, 0, found.stderr);
    assert.match(found.stdout, /CLONE answer/, args.join(' '));
  }
  const none = box.run(['detail', '--clone', 'nobody'], { env: box.env, cwd: box.project });
  assert.equal(none.status, 0);
  assert.doesNotMatch(none.stdout, /CLONE/);
  for (const args of [['--clone'], ['--clone', 'c1', '--nope'], ['--clone', 'c1', 'bad'], ['--clone', 'c1', '--project', 'rel']]) {
    assert.equal(box.run(['detail', ...args]).status, 1, args.join(' '));
  }
}));

test('invalid clone env fails every hook before any session row or tasks.json', () => withBox((box) => {
  const env = { ...box.cloneEnv, THROUGHLINE_CLONE_ID: '' };
  const conversationId = 'ec33ebf9-0cba-4100-8142-c61503f6c587';
  const payload = { session_id: 's', cwd: box.cloneDir, source: 'startup', prompt: 'hi' };
  for (const command of ['session-start', 'prompt-submit', 'process-turn']) {
    assert.equal(box.run([command], { payload, env }).status, 1, command);
  }
  const agy = { conversationId, cwd: box.cloneDir, workspacePaths: [box.cloneDir], terminationReason: 'NO_TOOL_CALL', lastUserInput: '/tl' };
  for (const event of ['session-start', 'stop']) assert.equal(box.run(['antigravity-hook', event], { payload: agy, env }).status, 1, event);
  assert.equal(box.run(['codex-hook', 'stop'], { payload, env }).status, 1);
  assert.equal(existsSync(join(box.cloneDir, '.vscode')), false);
  assert.ok(!existsSync(join(box.home, 'throughline.db')) || box.query('SELECT * FROM sessions').length === 0);
}));

test('Antigravity clone captures under the seat project and writes no baton', () => withBox((box) => {
  const conversationId = 'ec33ebf9-0cba-4100-8142-c61503f6c587';
  const transcriptPath = join(box.root, conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  mkdirSync(dirname(transcriptPath), { recursive: true });
  const row = (step_index, type, source, content) => ({ step_index, type, source, status: 'DONE', content, created_at: new Date(Date.UTC(2026, 11, 1, 0, 0, step_index)).toISOString() });
  writeFileSync(transcriptPath, [row(0, 'USER_INPUT', 'USER_EXPLICIT', 'CLONE request'), row(1, 'PLANNER_RESPONSE', 'MODEL', 'CLONE answer')]
    .map((x) => JSON.stringify(x)).join('\n') + '\n');
  const base = { conversationId, cwd: box.cloneDir, workspacePaths: [box.cloneDir] };
  assert.equal(box.run(['antigravity-hook', 'session-start'], { payload: base }).status, 0);
  const stop = box.run(['antigravity-hook', 'stop'], { payload: { ...base, transcriptPath, terminationReason: 'NO_TOOL_CALL', lastUserInput: '/tl' } });
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(box.query('SELECT project_path FROM sessions')[0].project_path, box.project);
  assert.equal(box.query('SELECT * FROM bodies').length, 2);
  assert.equal(box.query('SELECT * FROM handoff_batons').length, 0);
  assert.equal(box.query('SELECT * FROM pending_handoffs').length, 0);
}));

test('Codex clone capture needs no forked_from_id and rolls back on conflict', () => withBox((box) => {
  const id = '019e0000-0000-7000-8000-000000000001';
  const codexHome = box.env.CODEX_HOME;
  const dir = join(codexHome, 'sessions', '2026', '12', '01');
  mkdirSync(dir, { recursive: true });
  const at = '2026-12-01T00:00:00.000Z';
  writeFileSync(join(dir, `rollout-2026-12-01T00-00-00-${id}.jsonl`), [
    { timestamp: at, type: 'session_meta', payload: { id, timestamp: at, cwd: box.cloneDir, source: 'cli', cli_version: '0.200.0' } },
    ...[['user_message', { message: 'question' }], ['task_started', {}], ['agent_message', { message: 'answer' }], ['task_complete', {}]]
      .map(([type, payload]) => ({ timestamp: at, type: 'event_msg', payload: { type, ...payload } })),
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  const db = openBoxDb(box);
  try {
    const capture = (clone) => captureCodexRolloutToDb(db, { threadId: id, codexHome, projectPath: box.cloneDir, clone });
    const row = () => ({ ...db.prepare('SELECT project_path, session_kind, clone_id FROM sessions').get() });
    const expected = { project_path: box.project, session_kind: 'clone', clone_id: 'c1' };
    assert.equal(capture({ cloneId: 'c1', projectPath: box.project }).projectPath, box.project);
    assert.deepEqual(row(), expected);
    assert.equal(capture(null).projectPath, box.project); // resume without env
    assert.deepEqual(row(), expected);
    assert.throws(() => capture({ cloneId: 'c2', projectPath: box.cloneDir }), /E_CLONE_SESSION_CONFLICT: clone_id_conflict/);
    assert.deepEqual(row(), expected);
  } finally { db.close(); }
}));
