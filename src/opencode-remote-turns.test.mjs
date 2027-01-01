import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
// ADR 0090: OpenCode turns, completed turns from remote terminals, and the OpenCode L1 run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { testTempDir } from './test-temp-dir.mjs';

const bin = fileURLToPath(new URL('../bin/throughline.mjs', import.meta.url));

// haiku-summarizer picks its working folder at import, so the home is replaced first.
const TEST_HOME = testTempDir('tl-oc-home-');
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
delete process.env.THROUGHLINE_HOME;
const { resolveL1Backend, summarizeToL1 } = await import('./haiku-summarizer.mjs');
const { ingestRemoteTurns } = await import('./remote-ingest.mjs');
const { ingestTurns } = await import('./turn-ingest.mjs');

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tl-opencode-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function cleanEnv(home) {
  const env = { ...process.env, THROUGHLINE_HOME: home };
  for (const name of Object.keys(env)) if (/^THROUGHLINE_(SESSION_KIND|CLONE_ID|PROJECT_PATH|PARENT_SESSION_ID|FORK_ID)$/.test(name)) delete env[name];
  return env;
}
function query(dbPath, sql) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare(sql).all().map((row) => ({ ...row })); } finally { db.close(); }
}
const run = (env, args, body) => spawnSync(process.execPath, [bin, ...args], {
  env, encoding: 'utf8', input: body ? JSON.stringify(body) : '',
});
const ready = (result) => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };
const refused = (result) => { assert.equal(result.status, 1, result.stdout); return JSON.parse(result.stderr).code; };
function locked(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  db.exec('BEGIN IMMEDIATE');
  try { return fn(); } finally { db.exec('ROLLBACK'); db.close(); }
}

const project = join(tmpdir(), 'tl-oc-project');
const opencode = (threadId, turns, extra = {}) => ({ schema: 'throughline.turn_ingest.v1', source: 'opencode',
  projectPath: project, threadId, turns: turns.map(([turnNumber, text]) => (
    { turnNumber, user: `${text} question`, assistant: `${text} answer`, completedAt: `2026-12-24T10:${String(turnNumber).padStart(2, '0')}:00Z` })), ...extra });

test('turn-ingest: opencode turns, and the clone / fork marker keeps them out of handoff-context', (t) => {
  const home = temp(t);
  const env = cleanEnv(home);
  const dbPath = join(home, 'throughline.db');
  const workspace = join(project, 'work', '.clones', 'c1');
  const cloneEnv = { ...env, THROUGHLINE_SESSION_KIND: 'clone', THROUGHLINE_CLONE_ID: 'c1', THROUGHLINE_PROJECT_PATH: project };
  const forkEnv = { ...env, THROUGHLINE_SESSION_KIND: 'fork', THROUGHLINE_PARENT_SESSION_ID: 'p' };
  const send = (body, runEnv = env) => run(runEnv, ['turn-ingest', '--json'], body);

  assert.equal(ready(send(opencode('main', [[1, 'MAIN']]))).sessionId, 'opencode:main');
  ready(send(opencode('clone', [[2, 'CLONE']], { projectPath: workspace }), cloneEnv));
  ready(send(opencode('clone', [[3, 'RESUMED']], { projectPath: workspace }))); // no marker: the stored label stays
  ready(send(opencode('fork', [[4, 'FORK']]), forkEnv));

  assert.deepEqual(query(dbPath, 'SELECT session_id, project_path, session_kind, clone_id, updated_at FROM sessions ORDER BY updated_at'), [
    { session_id: 'opencode:main', project_path: project, session_kind: null, clone_id: null, updated_at: Date.parse('2026-12-24T10:01:00Z') },
    { session_id: 'opencode:clone', project_path: project, session_kind: 'clone', clone_id: 'c1', updated_at: Date.parse('2026-12-24T10:03:00Z') },
    { session_id: 'opencode:fork', project_path: project, session_kind: 'fork', clone_id: null, updated_at: Date.parse('2026-12-24T10:04:00Z') },
  ]);
  const context = ready(run(env, ['handoff-context', '--project', project, '--json', '--sessions', 'recent'])).context;
  assert.match(context, /MAIN answer/);
  assert.doesNotMatch(context, /CLONE|RESUMED|FORK/);

  const bodies = query(dbPath, 'SELECT * FROM bodies');
  // stored as main, fork or another clone
  for (const threadId of ['main', 'fork']) assert.equal(refused(send(opencode(threadId, [[5, 'X']]), cloneEnv)), 'E_CLONE_SESSION_CONFLICT');
  assert.equal(refused(send(opencode('clone', [[5, 'X']]), { ...cloneEnv, THROUGHLINE_CLONE_ID: 'c2' })), 'E_CLONE_SESSION_CONFLICT');
  assert.equal(refused(send(opencode('main', [[1, 'EDITED']]))), 'E_TURN_CONFLICT');
  assert.equal(refused(send(opencode('main', [[5, 'X']], { projectPath: join(tmpdir(), 'other') }))), 'E_TURN_PROJECT');
  assert.equal(refused(send(opencode('main', [[5, 'X']], { source: 'codex' }))), 'E_TURN_INPUT');
  assert.equal(refused(run(env, ['turn-ingest', '--fork', '--json'], opencode('main', [[5, 'X']]))), 'E_TURN_INPUT');
  locked(dbPath, () => assert.equal(refused(send(opencode('main', [[5, 'X']]))), 'E_TURN_STORE'));
  ready(send(opencode('main', [[1, 'MAIN']]))); // a resend is a no-op
  assert.deepEqual(query(dbPath, 'SELECT * FROM bodies'), bodies);

  const untouched = join(temp(t), 'memory');
  assert.equal(refused(run({ ...cloneEnv, THROUGHLINE_HOME: untouched, THROUGHLINE_CLONE_ID: '' }, ['turn-ingest', '--json'], opencode('a', [[1, 'A']]))), 'E_CLONE_ENV_INVALID');
  assert.equal(existsSync(join(untouched, 'throughline.db')), false);
});

test('turn-ingest: more than 20 turns start the L1 worker for the opencode host', (t) => {
  const dbPath = join(temp(t), 'throughline.db');
  const calls = [];
  const turns = Array.from({ length: 21 }, (_, i) => [i + 1, `T${i + 1}`]);
  ingestTurns(opencode('long', turns), { dbPath, env: {}, trigger: (call) => calls.push(call.host) });
  assert.deepEqual(calls, ['opencode']);
});

const remote = (turns, extra = {}) => ({ botId: 'bot-r', sessionName: 'bot-r', launchId: '01234567-89ab-cdef-0123-456789abcdef',
  conversationId: 'conv.1', turns, cursor: { conversationId: 'conv.1', offset: turns.at(-1)?.turnNumber ?? 0 }, ...extra });
const pair = (turnNumber, text, completedAt) =>
  ({ turnNumber, user: `${text} question`, assistant: `${text} answer`, ...(completedAt ? { completedAt } : {}) });
const storePath = (home) => join(home, 'remote-transcripts', `${createHash('sha256').update('bot-r').digest('hex')}.sqlite`);

test('remote turns: absent, replay, changed text, times and recency', (t) => {
  const home = join(temp(t), 'memory');
  const options = { trigger: () => {} };
  process.env.THROUGHLINE_HOME = home;
  t.after(() => { delete process.env.THROUGHLINE_HOME; });
  const at = (iso) => Date.parse(iso);
  const times = () => query(storePath(home), "SELECT turn_number, text, created_at FROM bodies WHERE role = 'assistant' ORDER BY turn_number");
  const recency = () => query(storePath(home), 'SELECT updated_at FROM sessions')[0].updated_at;

  const batch = [pair(1, 'A', '2026-12-24T10:00:00Z'), pair(3, 'B'), pair(4, 'C'), pair(9, 'F', '2099-01-01T00:00:00Z')];
  const now = at('2026-12-25T00:00:00Z');
  assert.deepEqual(ingestRemoteTurns(remote(batch), { ...options, now }), { ackedCursor: { conversationId: 'conv.1', offset: 9 } });
  assert.deepEqual(times().map((row) => row.created_at), [at('2026-12-24T10:00:00Z'), now - 4, now - 2, now]);
  assert.equal(recency(), now);
  const order = query(storePath(home), 'SELECT turn_number, role FROM bodies WHERE turn_number IN (3, 4) ORDER BY created_at');
  assert.deepEqual(order.map((row) => `${row.turn_number}${row.role}`), ['3user', '3assistant', '4user', '4assistant']);

  const first = times();
  ingestRemoteTurns(remote(batch), { ...options, now: now + 60_000 });
  assert.deepEqual(times(), first);
  assert.equal(recency(), now);

  ingestRemoteTurns(remote([pair(3, 'B2')]), { ...options, now: now + 60_000 });
  assert.deepEqual(times()[1], { turn_number: 3, text: 'B2 answer', created_at: now - 4 });
  ingestRemoteTurns(remote([pair(3, 'B3', '2026-12-26T00:00:00Z')]), { ...options, now: at('2026-12-27T00:00:00Z') });
  assert.deepEqual(times()[1], { turn_number: 3, text: 'B3 answer', created_at: at('2026-12-26T00:00:00Z') });
  assert.equal(recency(), at('2026-12-26T00:00:00Z'));
  assert.equal(times().length, 4);
});

test('remote turns CLI: forms, labels, handoff, detail --bot and errors', (t) => {
  const home = join(temp(t), 'memory');
  const env = cleanEnv(home);
  const send = (body, flags = []) => run(env, ['remote-ingest', ...flags, '--json'], body);
  const clone = { sessionKind: 'clone', cloneId: 'c1' };
  const fork = { sessionKind: 'fork', parentSessionId: 'p' };
  const conversation = (id, turns, extra = {}) => remote(turns, { conversationId: id, cursor: { conversationId: id, offset: 5 }, ...extra });

  ready(send(conversation('empty', [])));
  assert.deepEqual(query(storePath(home), 'SELECT * FROM sessions'), []);
  assert.deepEqual(ready(send(conversation('main', [pair(1, 'MAIN')]))).ackedCursor, { conversationId: 'main', offset: 5 });
  ready(send(conversation('clone', [pair(1, 'CLONE')], clone), ['--clone']));
  ready(send(conversation('fork', [pair(1, 'FORK')], fork), ['--fork']));

  const context = ready(run(env, ['remote-handoff-context', '--bot', 'bot-r', '--json'])).context;
  assert.match(context, /MAIN answer/);
  assert.doesNotMatch(context, /CLONE|FORK/);
  assert.match(run(env, ['detail', '--clone', 'c1', '--bot', 'bot-r']).stdout, /CLONE answer/);

  const bodies = query(storePath(home), 'SELECT * FROM bodies');
  for (const [id, cloneId] of [['main', 'c1'], ['fork', 'c1'], ['clone', 'c2']]) {
    assert.equal(refused(send(conversation(id, [pair(2, 'X')], { ...clone, cloneId }), ['--clone'])), 'E_CLONE_SESSION_CONFLICT', id);
  }
  const ok = conversation('main', [pair(2, 'X')]);
  for (const bad of [
    { ...ok, claudeSessionId: 's' }, { ...ok, entries: [] }, { ...ok, cursor: { ...ok.cursor, claudeSessionId: 's' } },
    { ...ok, conversationId: 'a b', cursor: { conversationId: 'a b', offset: 5 } }, { ...ok, cursor: { conversationId: 'main', offset: 1 } },
    { ...ok, cursor: { conversationId: 'other', offset: 5 } }, { ...ok, launchId: 'nope' }, { ...ok, turns: [pair(2, 'X'), pair(2, 'Y')] },
    { ...ok, turns: [{ ...pair(2, 'X'), user: '' }] }, { ...ok, turns: [pair(2, 'X', '2026-12-24T10:00:00')] }, { ...ok, ...clone },
    { botId: 'bot-r', sessionName: 'bot-r', launchId: 'a'.repeat(32), claudeSessionId: 's', entries: [], cursor: { claudeSessionId: 's', offset: 0 }, turns: [] },
  ]) assert.equal(refused(send(bad)), 'E_REMOTE_INPUT', JSON.stringify(bad));
  locked(storePath(home), () => assert.equal(refused(send(ok)), 'E_REMOTE_STORE'));
  assert.deepEqual(query(storePath(home), 'SELECT * FROM bodies'), bodies);

  ready(send({ botId: 'bot-r', sessionName: 'bot-r', launchId: '01234567-89ab-cdef-0123-456789abcdef', claudeSessionId: 's',
    entries: [], cursor: { claudeSessionId: 's', offset: 0 } })); // the line form takes a UUID launch too
});

function fakeOpencode(dir, body) {
  const script = join(dir, 'opencode.mjs');
  writeFileSync(script, body);
  if (process.platform === 'win32') {
    const command = join(dir, 'opencode.cmd');
    writeFileSync(command, `@echo off\r\n${JSON.stringify(process.execPath)} ${JSON.stringify(script)} %*\r\n`);
    writeFileSync(join(dir, 'opencode.ps1'), `& ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} @args\nexit $LASTEXITCODE\n`);
    return command;
  }
  const command = join(dir, 'opencode');
  writeFileSync(command, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(command, 0o755);
  return command;
}

test('opencode L1: the summary is taken only from a clean stop, and the session is always deleted', (t) => {
  const dir = temp(t);
  const log = join(dir, 'calls.jsonl');
  const cli = fakeOpencode(dir, `import { appendFileSync, readdirSync } from 'node:fs';
const args = process.argv.slice(2);
const env = process.env;
let stdin = '';
if (args[0] === 'run') for await (const chunk of process.stdin) stdin += chunk;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, stdin, cwd: process.cwd(), config: env.OPENCODE_CONFIG_CONTENT,
  configFiles: readdirSync(env.OPENCODE_CONFIG_DIR), keys: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'].filter((k) => env[k]),
  off: [env.BELLTEAM_OPENCODE_HOOKS, env.OPENCODE_CONFIG_PROJECT_DISABLE, env.OPENCODE_DISABLE_PROJECT_CONFIG, env.OPENCODE_DISABLE_AUTOUPDATE,
    env.OPENCODE_DISABLE_FREE_MODELS, env.OPENCODE_DISABLE_FILEWATCHER, env.THROUGHLINE_IN_L1_SUMMARIZER] }) + '\\n');
if (args[0] === 'session') process.exit(Number(env.FAKE_DELETE_EXIT || 0));
const emit = (type, part) => process.stdout.write(JSON.stringify({ type, sessionID: 'ses_abc123', part }) + '\\n');
const mode = env.FAKE_MODE;
emit('step_start', {});
if (mode === 'signal') process.kill(process.pid, 'SIGTERM');
else {
  if (mode === 'tool') emit('tool_use', {});
  emit('text', { text: 'short ' });
  emit('text', { text: 'summary' });
  if (mode === 'error') emit('error', {});
  if (mode !== 'nostop') emit('step_finish', { reason: 'stop' });
}
`);
  const base = { ...process.env, THROUGHLINE_OPENCODE_CLI_BIN: cli, GOOGLE_API_KEY: 'g', GOOGLE_GENERATIVE_AI_API_KEY: 'gg' };
  for (const name of ['GEMINI_API_KEY', 'THROUGHLINE_L1_MODEL', 'THROUGHLINE_L1_MODEL_OPENCODE']) delete base[name];
  const summarize = (extra = {}) => {
    rmSync(log, { force: true });
    const result = summarizeToL1('BODY', { host: 'opencode', env: { ...base, ...extra } });
    const calls = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    return { result, calls };
  };

  const plan = summarize();
  assert.deepEqual([plan.result.summary, plan.result.source], ['short summary', 'opencode-cli']);
  const [first, cleanup] = plan.calls;
  assert.deepEqual(first.args, ['run', '--standalone', '--format', 'json', '--archived', '--title', 'throughline-l1',
    '--model', 'google-ai-plan/gemini-flash-lite-latest']);
  assert.match(first.stdin, /BODY$/);
  assert.ok(first.cwd.endsWith('l1-workdir'));
  assert.deepEqual(JSON.parse(first.config), { enabled_providers: ['google-ai-plan'], permission: { '*': 'deny' } });
  assert.deepEqual([first.configFiles, first.keys, first.off], [[], [], ['off', '1', '1', '1', '1', '1', '1']]);
  assert.deepEqual(cleanup.args, ['session', 'delete', '--standalone', 'ses_abc123']);
  assert.deepEqual([cleanup.config, cleanup.keys], [first.config, []]);

  const keyed = summarize({ GEMINI_API_KEY: 'k' }).calls[0];
  assert.equal(keyed.args.at(-1), 'google/gemini-flash-lite-latest');
  assert.deepEqual(keyed.keys, ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY']);
  assert.deepEqual(JSON.parse(keyed.config).enabled_providers, ['google']);
  assert.equal(resolveL1Backend('opencode', { THROUGHLINE_L1_MODEL: 'a/b' }).model, 'a/b');
  assert.equal(resolveL1Backend('opencode', { THROUGHLINE_L1_MODEL: 'a/b', THROUGHLINE_L1_MODEL_OPENCODE: 'c/d' }).model, 'c/d');

  for (const mode of ['error', 'tool', 'nostop', ...(process.platform === 'win32' ? [] : ['signal'])]) {
    const { result, calls } = summarize({ FAKE_MODE: mode });
    assert.deepEqual([result.source, result.summary], ['raw_l2', 'BODY'], mode);
    assert.equal(result.reason, mode === 'signal' ? 'timeout' : 'invalid_output', mode);
    assert.deepEqual(calls.at(-1).args, ['session', 'delete', '--standalone', 'ses_abc123'], mode);
  }
  assert.equal(summarize({ FAKE_DELETE_EXIT: '1' }).result.summary, 'short summary');
});
