import '../test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const bin = fileURLToPath(new URL('../../bin/throughline.mjs', import.meta.url));

test('Antigravity Stop saves completed pairs to the public recent-project handoff', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'throughline-agy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const conversationId = 'ec33ebf9-0cba-4100-8142-c61503f6c587';
  const transcriptPath = join(root, conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  mkdirSync(dirname(transcriptPath), { recursive: true });
  mkdirSync(project);
  const env = { ...process.env, THROUGHLINE_HOME: join(root, 'memory') };
  const run = (args, payload) => spawnSync(process.execPath, [bin, ...args], {
    cwd: project, encoding: 'utf8', env, ...(payload && { input: JSON.stringify(payload) }),
  });
  const read = (path = project) => JSON.parse(run([
    'handoff-context', '--project', path, '--json', '--disclosure', 'silent', '--sessions', 'recent',
  ]).stdout);
  const stop = (payload = {}) => run(['antigravity-hook', 'stop'], {
    conversationId, transcriptPath, cwd: project, workspacePaths: [project],
    hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', ...payload,
  });
  const row = (step_index, type, source, content) => ({
    step_index, type, source, status: 'DONE', content,
    created_at: new Date(Date.UTC(2026, 10, 30, 0, 0, step_index)).toISOString(),
  });

  assert.equal(read().status, 'empty');
  const first = [
    row(0, 'USER_INPUT', 'USER_EXPLICIT', '<USER_REQUEST>\nFirst request\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ninternal metadata\n</ADDITIONAL_METADATA>'),
    row(1, 'PLANNER_RESPONSE', 'MODEL', 'Intermediate response'),
    row(2, 'RUN_COMMAND', 'MODEL', 'tool content'),
    row(3, 'PLANNER_RESPONSE', 'MODEL', 'Final first answer'),
  ];
  const writeTranscript = (rows) => writeFileSync(transcriptPath, rows.map(x => JSON.stringify(x)).join('\n') + '\n');
  writeTranscript(first);
  const captured = stop();
  assert.equal(captured.status, 0, captured.stderr);
  assert.equal(captured.stdout, '{}\n');
  const handoff = read();
  assert.equal(stop().status, 0);
  assert.deepEqual(read(), handoff);
  assert.equal(handoff.schema, 'throughline.handoff_context.v1');
  assert.equal(handoff.sessionId, `antigravity:${conversationId}`);
  assert.match(handoff.context, /First request/);
  assert.match(handoff.context, /Final first answer/);
  assert.doesNotMatch(handoff.context, /internal metadata|Intermediate response|tool content/);
  assert.equal(read(root).status, 'empty');

  const second = [...first, row(4, 'USER_INPUT', 'USER_EXPLICIT', 'Second request'),
    row(5, 'PLANNER_RESPONSE', 'MODEL', 'Final second answer')];
  // A repeated Stop must not run no-op inserts over stored turns.
  const sequence = () => {
    const db = new DatabaseSync(join(env.THROUGHLINE_HOME, 'throughline.db'), { readOnly: true });
    try {
      return db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'bodies'").get().seq;
    } finally {
      db.close();
    }
  };
  const stored = sequence();
  assert.equal(stop().status, 0);
  assert.equal(sequence(), stored);
  writeTranscript(second);
  assert.equal(stop({ terminationReason: 'error' }).status, 0);
  assert.equal(read().context, handoff.context);
  assert.equal(stop({ cwd: root, workspacePaths: [root] }).status, 1);
  assert.equal(read(root).status, 'empty');
  assert.equal(stop().status, 0);
  assert.match(read().context, /First request/);
  assert.match(read().context, /Second request/);
  assert.match(read().context, /Final second answer/);
  assert.equal(sequence(), stored + 2, 'only the new pair advances the sequence');
});

test('Antigravity hook failures are logged like the other hosts and never exit 2', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'throughline-agy-fail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, THROUGHLINE_HOME: join(root, 'memory') };
  const run = (args, input) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env, ...(input !== undefined && { input }) });
  const broken = run(['antigravity-hook', 'stop'], 'not json');
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /E_ANTIGRAVITY_CAPTURE/);
  const log = join(root, 'memory', 'logs', 'hook-failures.log');
  assert.ok(existsSync(log));
  assert.match(readFileSync(log, 'utf8'), /HOOK_ANTIGRAVITY_FAILED/);
  assert.equal(run(['antigravity-hook', 'bogus']).status, 1);
});

test('Antigravity /tl hands the memory and tool I/O to the next new conversation once', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'throughline-agy-handoff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  mkdirSync(project);
  const env = { ...process.env, THROUGHLINE_HOME: join(root, 'memory') };
  delete env.AITERM_AGENT_LAUNCH_ID;
  const run = (event, conversationId, payload = {}) => spawnSync(process.execPath, [bin, 'antigravity-hook', event], {
    cwd: project, encoding: 'utf8', env,
    input: JSON.stringify({ conversationId, cwd: project, workspacePaths: [project], ...payload }),
  });
  const id = (n) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
  const log = (conversationId) => join(root, conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  const at = (n) => new Date(Date.UTC(2026, 11, 22, 0, 0, n)).toISOString();
  const row = (step_index, type, extra) => ({ step_index, type, source: type === 'USER_INPUT' ? 'USER_EXPLICIT' : 'MODEL',
    status: 'DONE', created_at: at(step_index), ...extra });
  const rows = [
    row(0, 'USER_INPUT', { content: 'Remember the harbor route' }),
    row(1, 'PLANNER_RESPONSE', { thinking: 'look first', tool_calls: [{ name: 'read_file', args: { Path: 'a' } }, { name: 'run_command', args: { c: 'b' } }] }),
    row(2, 'GENERIC', { content: 'first tool result' }),
    row(3, 'GENERIC', { content: 'second tool result' }),
    row(4, 'PLANNER_RESPONSE', { content: 'The harbor route is noted' }),
  ];
  const stop = (conversationId, list, payload) => {
    mkdirSync(dirname(log(conversationId)), { recursive: true });
    writeFileSync(log(conversationId), list.map(x => JSON.stringify(x)).join('\n') + '\n');
    return run('stop', conversationId, { transcriptPath: log(conversationId), terminationReason: 'NO_TOOL_CALL', ...payload });
  };
  const start = (conversationId, payload) => {
    const result = run('session-start', conversationId, payload);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  assert.equal(stop(id(1), rows).status, 0);
  assert.deepEqual(start(id(2)), {}, 'no baton, no injection');
  const tl = [...rows, row(5, 'USER_INPUT', { content: '/tl' }), row(6, 'PLANNER_RESPONSE', { content: 'set' })];
  assert.equal(stop(id(1), tl, { lastUserInput: '/tl' }).status, 0);
  assert.deepEqual(start(id(3), { rootConversationId: id(9) }), {}, 'a subagent leaves the baton');
  const injected = start(id(4)).injectSteps[0].systemMessage.systemMessage;
  assert.match(injected, /harbor route/);
  assert.deepEqual(start(id(4)), {}, 'a replayed event does not inject twice');
  assert.deepEqual(start(id(5)), {}, 'the baton is consumed once');

  // The old conversation keeps talking into the successor's memory.
  const later = [...tl, row(7, 'USER_INPUT', { content: 'late note' }), row(8, 'PLANNER_RESPONSE', { content: 'late answer' })];
  assert.equal(stop(id(1), later).status, 0);
  const db = new DatabaseSync(join(root, 'memory', 'throughline.db'));
  const owners = db.prepare("SELECT DISTINCT session_id FROM bodies WHERE text IN ('late note', 'Remember the harbor route')").all();
  assert.deepEqual(owners.map(r => r.session_id), [`antigravity:${id(4)}`]);
  const details = db.prepare('SELECT kind, tool_name, output_text FROM details ORDER BY id').all();
  assert.deepEqual(details.filter(d => d.kind === 'tool_output').map(d => [d.tool_name, d.output_text]),
    [['read_file', 'first tool result'], ['run_command', 'second tool result']]);
  assert.equal(details.filter(d => d.kind === 'thinking').length, 1);
  assert.equal(details.filter(d => d.kind === 'tool_input').length, 2);
  db.close(); // before the temp directory is removed (Windows)
});
