import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// haiku-summarizer は import の時に隔離 cwd の道を決めるので、先に home を差し替える。
const TEST_HOME = mkdtempSync(join(tmpdir(), 'tl-parity-home-'));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
const { summarizeToL1 } = await import('./haiku-summarizer.mjs');
const { extractDetailBlocks } = await import('./transcript-reader.mjs');
const { parseCodexRolloutFile } = await import('./codex-rollout-memory.mjs');
const { buildBodyRowsFromActiveTurns, buildDetailRowsFromActiveTurns } = await import('./codex-capture.mjs');
const { ingestTurns } = await import('./turn-ingest.mjs');
const { ingestRemoteTranscript } = await import('./remote-ingest.mjs');
const { acquireL1WorkerLock } = await import('./cli/l1-worker.mjs');
const { resolveProgram } = await import('./os/resolve-program.mjs');
const { spawnPortableSync } = await import('./os/portable-spawn-sync.mjs');

const BIN = fileURLToPath(new URL('../bin/throughline.mjs', import.meta.url));
const posixOnly = { skip: process.platform === 'win32' ? 'uses POSIX fake CLIs' : undefined };
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tl-parity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
function query(dbPath, sql) {
  const db = new DatabaseSync(dbPath);
  try { return db.prepare(sql).all().map((row) => ({ ...row })); } finally { db.close(); }
}
function fakeCli(dir, name, body) {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${body}`);
  chmodSync(path, 0o755);
  return path;
}

const claudeTurn = (n, sidechain = false) => [
  { type: 'user', uuid: `u${n}`, message: { role: 'user', content: `ask ${n}` } },
  { type: 'assistant', uuid: `a${n}`, message: { role: 'assistant', content: [
    { type: 'thinking', thinking: `think ${n}` }, { type: 'tool_use', id: `tool${n}`, name: 'Read', input: { n } }] } },
  { type: 'user', uuid: `r${n}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tool${n}`, content: `out ${n}` }] } },
  ...(sidechain ? [{ type: 'assistant', isSidechain: true, uuid: `s${n}`, message: { role: 'assistant', content: [
    { type: 'tool_use', id: `side${n}`, name: 'Bash', input: {} }] } }] : []),
  { type: 'assistant', uuid: `f${n}`, message: { role: 'assistant', content: [{ type: 'text', text: `answer ${n}` }] } },
];

test('Claude Stop backfills L3 of missed turns and heals an L2-only turn, without duplicates', (t) => {
  const root = temp(t);
  const transcript = join(root, 'transcript.jsonl');
  const env = { ...process.env, THROUGHLINE_HOME: join(root, 'memory') };
  const db = join(root, 'memory', 'throughline.db');
  const stop = () => spawnSync(process.execPath, [BIN, 'process-turn'], { encoding: 'utf8', env,
    input: JSON.stringify({ session_id: 's1', transcript_path: transcript, cwd: root }) });
  const rows = () => query(db, 'SELECT turn_number, kind, source_id FROM details ORDER BY turn_number, id');

  // Stop を2回逃した後の Stop
  writeFileSync(transcript, jsonl([...claudeTurn(1, true), ...claudeTurn(2), ...claudeTurn(3)]));
  assert.equal(stop().status, 0);
  const captured = rows();
  assert.equal(captured.length, 9);
  assert.equal(new Set(captured.map((r) => r.turn_number)).size, 3);
  assert.ok(captured.every((r) => r.source_id && !r.source_id.startsWith('side')));

  const writer = new DatabaseSync(db);
  writer.prepare('DELETE FROM details WHERE turn_number = ?').run(captured[0].turn_number);
  writer.close();
  assert.equal(stop().status, 0);
  assert.equal(stop().status, 0);
  assert.equal(rows().length, 9);
});

test('L3 extraction reads Grok and Cursor shapes and always sets a stable source_id', () => {
  const grok = [
    { type: 'reasoning', id: 'rs1', summary: [{ type: 'summary_text', text: 'plan' }], encrypted_content: 'SECRET' },
    { type: 'assistant', content: '', tool_calls: [{ id: 'c1', name: 'run', arguments: '{"a":1}' }] },
    { type: 'tool_result', tool_call_id: 'c1', content: 'done' },
  ];
  assert.deepEqual(extractDetailBlocks(grok, { turnNumber: 3 }).map((d) => [d.kind, d.tool_name, d.source_id]), [
    ['thinking', 'thinking', 'rs1:thinking'], ['tool_input', 'run', 'c1'], ['tool_output', 'run', 'c1:result'],
  ]);
  assert.doesNotMatch(JSON.stringify(extractDetailBlocks(grok)), /SECRET/);
  const call = { role: 'assistant', message: { content: [{ type: 'tool_use', name: 'Shell', input: { c: 'ls' } }] } };
  const cursor = extractDetailBlocks([call, call], { turnNumber: 1 });
  assert.equal(cursor.length, 2);
  assert.equal(new Set(cursor.map((d) => d.source_id)).size, 2);
  assert.deepEqual(extractDetailBlocks([call, call], { turnNumber: 1 }), cursor);
});

test('Codex rollout: thinking / image / system reach L3 without changing turn numbers or tail parses', (t) => {
  const dir = temp(t);
  const path = join(dir, 'rollout.jsonl');
  const event = (type, extra = {}) => ({ type: 'event_msg', payload: { type, ...extra } });
  const item = (payload) => ({ type: 'response_item', payload });
  const developer = (text) => item({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] });
  const first = [developer('permissions'), developer('## Throughline: Active Work Context'),
    developer('<hook_prompt>x</hook_prompt>'), event('task_started'), event('user_message', { message: 'one' }),
    item({ type: 'reasoning', summary: [{ type: 'summary_text', text: 'because' }], encrypted_content: 'SECRET' }),
    item({ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:x' }] }),
    event('agent_message', { message: 'answer one' }), event('task_complete')];
  const second = [event('task_started'), developer('context only turn'), event('task_complete'),
    developer('before three'), event('task_started'), event('user_message', { message: 'three' }),
    item({ type: 'reasoning', summary: [{ type: 'summary_text', text: 'again' }] }),
    event('agent_message', { message: 'answer three' }), event('task_complete')];
  writeFileSync(path, jsonl(first));
  const head = parseCodexRolloutFile(path, { trackBoundaries: true });
  writeFileSync(path, jsonl([...first, ...second]));
  const full = parseCodexRolloutFile(path, { trackBoundaries: true });
  const tail = parseCodexRolloutFile(path, { resume: head.boundary });
  const options = { sessionId: 'codex:t', now: 1 };
  const details = buildDetailRowsFromActiveTurns(full.activeTurns, options);
  assert.deepEqual(details.map((d) => [d.turnNumber, d.kind]),
    [[1, 'system'], [1, 'thinking'], [1, 'image'], [2, 'system'], [2, 'thinking']]);
  assert.doesNotMatch(JSON.stringify(details), /SECRET|Throughline|hook_prompt/);
  assert.equal(new Set(buildBodyRowsFromActiveTurns(full.activeTurns, options).map((r) => r.turnNumber)).size, 2);
  assert.deepEqual(buildDetailRowsFromActiveTurns(tail.activeTurns, { ...options, turnNumberBase: 1 }),
    details.filter((d) => d.turnNumber > 1));
});

test('Antigravity Stop backfills every completed turn with L3, system messages and images', (t) => {
  const root = temp(t);
  const project = join(root, 'project');
  const conversationId = 'ec33ebf9-0cba-4100-8142-c61503f6c587';
  const transcript = join(root, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(transcript), { recursive: true });
  mkdirSync(project);
  const env = { ...process.env, THROUGHLINE_HOME: join(root, 'memory') };
  const row = (step_index, type, source, extra) => ({ step_index, type, source, status: 'DONE',
    created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, step_index)).toISOString(), ...extra });
  writeFileSync(transcript, jsonl([
    row(0, 'USER_INPUT', 'USER_EXPLICIT', { content: 'one', media: [{ mime_type: 'image/png', uri: 'x' }] }),
    row(1, 'SYSTEM_MESSAGE', 'SYSTEM', { content: 'notice' }),
    row(2, 'SYSTEM_MESSAGE', 'SYSTEM_SDK', { content: '## Throughline: handoff' }),
    row(3, 'PLANNER_RESPONSE', 'MODEL', { content: 'answer one', tool_calls: [{ name: 'run', args: {} }] }),
    row(4, 'GENERIC', 'MODEL', { content: 'out' }),
    row(5, 'USER_INPUT', 'USER_EXPLICIT', { content: 'two' }),
    row(6, 'PLANNER_RESPONSE', 'MODEL', { content: 'answer two', thinking: 'hm' }),
  ]));
  const stop = () => spawnSync(process.execPath, [BIN, 'antigravity-hook', 'stop'], { encoding: 'utf8', env,
    input: JSON.stringify({ conversationId, transcriptPath: transcript, cwd: project, workspacePaths: [project],
      hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' }) });
  assert.equal(stop().status, 0);
  assert.equal(stop().status, 0);
  const db = join(root, 'memory', 'throughline.db');
  assert.equal(query(db, 'SELECT 1 FROM bodies').length, 4);
  assert.deepEqual(query(db, 'SELECT turn_number, kind FROM details ORDER BY id').map((r) => `${r.turn_number}:${r.kind}`),
    ['1:image', '1:system', '1:tool_input', '1:tool_output', '6:thinking']);
});

test('sync intakes store L3 (remote) and start the detached L1 worker only past the L2 window', (t) => {
  const home = temp(t);
  const dbPath = join(home, 'turns.db');
  const started = [];
  const trigger = (request) => started.push(request);
  const turns = (count) => Array.from({ length: count }, (_, i) => ({
    turnNumber: i + 1, user: `q${i}`, assistant: `a${i}`, completedAt: '2026-01-01T00:00:00Z' }));
  const request = { schema: 'throughline.turn_ingest.v1', source: 'gemini-web', projectPath: home, threadId: 'c' };
  ingestTurns({ ...request, turns: turns(20) }, { dbPath, trigger });
  assert.equal(started.length, 0);
  ingestTurns({ ...request, turns: turns(21) }, { dbPath, trigger });
  assert.deepEqual(started, [{ dbPath, sessionId: 'gemini-web:c', projectPath: home, host: 'gemini-web' }]);

  const lines = Array.from({ length: 21 }, (_, i) => claudeTurn(i)).flat().map((row) => JSON.stringify(row) + '\n');
  const offset = Buffer.byteLength(lines.join(''));
  ingestRemoteTranscript({ botId: 'bot', sessionName: 's', launchId: 'a'.repeat(32), claudeSessionId: 'c',
    entries: lines, cursor: { claudeSessionId: 'c', offset } }, { home, trigger });
  assert.equal(started.length, 2);
  assert.equal(started[1].host, 'claude');
  assert.equal(query(started[1].dbPath, 'SELECT 1 FROM details').length, 63);
});

test('each host summarizes with its own CLI, low-tier model and per-host overrides', posixOnly, (t) => {
  const dir = temp(t);
  const log = join(dir, 'argv.json');
  const cli = fakeCli(dir, 'cli', `const fs = require('node:fs');
const args = process.argv.slice(2);
const at = args.indexOf('--prompt-file');
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd: process.cwd(), guard: process.env.THROUGHLINE_IN_L1_SUMMARIZER,
  promptFile: at < 0 ? null : fs.readFileSync(args[at + 1], 'utf8') }));
process.stdout.write(args[args.indexOf('--output-format') + 1] === 'json' ? '{"response":"short"}' : 'short');`);
  const env = { ...process.env, THROUGHLINE_GROK_CLI_BIN: cli, THROUGHLINE_CURSOR_CLI_BIN: cli,
    THROUGHLINE_AGY_CLI_BIN: cli, THROUGHLINE_CLAUDE_CLI_BIN: cli };
  const call = (host, extra = {}) => {
    const result = summarizeToL1('BODY', { host, env: { ...env, ...extra } });
    assert.equal(result.summary, 'short', JSON.stringify(result));
    return JSON.parse(readFileSync(log, 'utf8'));
  };
  const value = (args, flag) => args[args.indexOf(flag) + 1];

  const grok = call('grok');
  assert.deepEqual([value(grok.args, '--model'), value(grok.args, '--effort'), grok.guard], ['grok-4.7', 'low', '1']);
  assert.match(grok.promptFile, /BODY$/);
  assert.equal(existsSync(value(grok.args, '--prompt-file')), false);
  assert.ok(grok.cwd.endsWith('l1-workdir'));
  const cursor = call('cursor', { THROUGHLINE_L1_MODEL: 'global', THROUGHLINE_L1_MODEL_CURSOR: 'mine' });
  assert.equal(value(cursor.args, '--model'), 'mine');
  assert.ok(cursor.args.includes('--trust') && !cursor.args.includes('--effort'));
  const agy = call('antigravity');
  assert.equal(value(agy.args, '--model'), 'gemini-helium-low');
  assert.ok(!agy.args.includes('--effort'));
  const web = call('gemini-web', { THROUGHLINE_L1_MODEL_GEMINI_WEB: 'plain', THROUGHLINE_L1_EFFORT_GEMINI_WEB: 'high' });
  assert.deepEqual([value(web.args, '--model'), value(web.args, '--effort')], ['plain', 'high']);
  const claude = call('claude', { THROUGHLINE_L1_MODEL: 'global' });
  assert.equal(value(claude.args, '--model'), 'global');

  const missing = summarizeToL1('BODY', { host: 'claude', env: { ...env, THROUGHLINE_CLAUDE_CLI_BIN: join(dir, 'none') } });
  assert.deepEqual([missing.source, missing.reason, missing.summary], ['raw_l2', 'not_found', 'BODY']);
});

test('the recursion guard ends every hook, answering {} to hosts that expect JSON', (t) => {
  const root = temp(t);
  const env = { ...process.env, THROUGHLINE_HOME: join(root, 'memory'), THROUGHLINE_IN_L1_SUMMARIZER: '1' };
  const run = (args, input = '') => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, input });
  const cursor = JSON.stringify({ cursor_version: '1', hook_event_name: 'stop' });
  for (const [args, input, stdout] of [
    [['antigravity-hook', 'stop'], '{}', '{}\n'], [['process-turn'], cursor, '{}\n'],
    [['process-turn'], '{"session_id":"x"}', ''], [['codex-hook', 'stop'], '{}', ''],
  ]) {
    const result = run(args, input);
    assert.deepEqual([result.status, result.stdout], [0, stdout], args.join(' '));
  }
  assert.equal(existsSync(join(root, 'memory')), false);
});

test('l1-worker lock: one holder per session, reclaimed when stale', (t) => {
  const directory = temp(t);
  const release = acquireL1WorkerLock('k', { directory });
  assert.ok(release);
  assert.equal(acquireL1WorkerLock('k', { directory }), null);
  const later = acquireL1WorkerLock('k', { directory, now: Date.now() + 121_000 });
  assert.ok(later);
  later();
  assert.ok(acquireL1WorkerLock('k', { directory }));
});

test('user-install candidates are found without PATH, only under absolute home folders', posixOnly, (t) => {
  const home = temp(t);
  mkdirSync(join(home, '.grok', 'bin'), { recursive: true });
  const grok = fakeCli(join(home, '.grok', 'bin'), 'grok', '');
  assert.equal(resolveProgram('grok', { env: { PATH: '', HOME: home } }), grok);
  assert.equal(resolveProgram('grok', { env: { PATH: '', HOME: 'relative' } }), null);
  assert.equal(resolveProgram('other', { env: { PATH: '', HOME: home } }), null);
});

test('a batch shim without a .ps1 goes through cmd.exe, and unsafe arguments are refused', posixOnly, (t) => {
  const root = temp(t);
  mkdirSync(join(root, 'System32'));
  const cmd = fakeCli(join(root, 'System32'), 'cmd.exe', `process.stdout.write(JSON.stringify(process.argv.slice(2)));`);
  const shim = join(root, 'tool.cmd');
  writeFileSync(shim, '@echo off\r\n');
  const options = { platform: 'win32', env: { PATH: [root, process.env.PATH].join(delimiter), SystemRoot: root }, encoding: 'utf8' };
  assert.ok(cmd);
  const ok = spawnPortableSync(shim, ['a&b'], options);
  assert.deepEqual(JSON.parse(ok.stdout), ['/d', '/s', '/c', `""${shim}" "a&b""`]);
  const refused = spawnPortableSync(shim, ['100%'], options);
  assert.equal(refused.error.code, 'E_UNSAFE_BATCH_ARGUMENT');
});
