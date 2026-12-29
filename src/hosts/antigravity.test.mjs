import '../test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    { ...row(1, 'PLANNER_RESPONSE', 'MODEL', 'Intermediate response'), tool_calls: [{ name: 'run_command', args: {} }] },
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

// A project, a conversation folder under its own HOME, and the hook / CLI entry points.
function antigravityBox(t) {
  const root = mkdtempSync(join(tmpdir(), 'throughline-agy-box-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const id = 'ec33ebf9-0cba-4100-8142-c61503f6c589';
  const brain = join(root, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated');
  const logs = join(brain, 'logs');
  mkdirSync(logs, { recursive: true });
  mkdirSync(project);
  const env = { ...process.env, HOME: root, USERPROFILE: root, THROUGHLINE_HOME: join(root, 'memory') };
  delete env.AITERM_AGENT_LAUNCH_ID;
  const cli = (args, input, extra = {}) => spawnSync(process.execPath, [bin, ...args], {
    cwd: project, encoding: 'utf8', env: { ...env, ...extra }, maxBuffer: 64 * 1024 * 1024, ...(input && { input }),
  });
  const json = (args, extra) => {
    const run = cli(args, undefined, extra);
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  return {
    id, project, env, cli, brain,
    short: (text) => writeFileSync(join(logs, 'transcript.jsonl'), text),
    log: (rows) => writeFileSync(join(logs, 'transcript_full.jsonl'), rows.map((row, step_index) => JSON.stringify({
      step_index, status: 'DONE', created_at: new Date(Date.UTC(2026, 11, 29, 0, 0, step_index)).toISOString(), ...row,
    })).join('\n') + '\n'),
    step: (index, text) => {
      mkdirSync(join(brain, 'steps', String(index)), { recursive: true });
      writeFileSync(join(brain, 'steps', String(index), 'output.txt'), text);
    },
    stop: (transcript = 'transcript_full.jsonl') => {
      const run = cli(['antigravity-hook', 'stop'], JSON.stringify({ conversationId: id, cwd: project,
        transcriptPath: join(logs, transcript), workspacePaths: [project], terminationReason: 'NO_TOOL_CALL' }));
      assert.equal(run.status, 0, run.stderr);
    },
    recapture: (extra) => json(['antigravity-capture', '--session', id, '--json'], extra),
    query: (statement) => {
      const db = new DatabaseSync(join(env.THROUGHLINE_HOME, 'throughline.db'));
      try { return db.prepare(statement).all(); } finally { db.close(); }
    },
  };
}
const user = (content) => ({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content });
const say = (content) => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', content });
const call = (content, ...names) => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', content,
  tool_calls: (names.length ? names : ['run_command']).map((name) => ({ name, args: {} })) });
const result = (content) => ({ type: 'GENERIC', source: 'MODEL', content });
const MARK = '\n\n（作業の途中で届いた入力）\n';
const bodiesOf = (box) => box.query('SELECT id, turn_number, role, text, created_at FROM bodies ORDER BY turn_number, role DESC');
const outputsOf = (box) => box.query("SELECT output_text AS text FROM details WHERE kind = 'tool_output' ORDER BY source_id")
  .map((row) => row.text);

test('Antigravity messages that join a working turn are stored with it, with every complete answer', (t) => {
  const box = antigravityBox(t);
  const rows = [
    user('first'), call('', 'one', 'lost'), result('r1'),
    user('second'), // no model row
    user('third'), call('', 'two'), result('r2'), say('interim answer'),
    { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'background done' }, say('final answer'),
    user('fourth'), call(''),
  ];
  box.log(rows);
  box.stop();
  const [ask, answer, ...rest] = bodiesOf(box);
  assert.deepEqual(rest, [], 'the group still open at the end is not stored');
  assert.equal(ask.text, ['first', 'second', 'third'].join(MARK));
  assert.equal(answer.text, 'interim answer\n\nfinal answer');
  assert.equal(ask.turn_number, 5);
  assert.deepEqual(outputsOf(box), ['r1', 'r2'], 'a call without a result does not shift the next group');

  // The open group is closed by a later message; its narration counts because it is final then.
  box.log([...rows, user('fifth'), say('done')]);
  box.stop();
  assert.equal(bodiesOf(box).length, 4);
  assert.equal(bodiesOf(box)[2].text, ['fourth', 'fifth'].join(MARK));
  const handoff = JSON.parse(box.cli(['handoff-context', '--session', `antigravity:${box.id}`, '--json']).stdout).context;
  assert.match(handoff, /最新ユーザー指示\*\* \[[0-9:]+\]: (fifth|（全文は下の)/);
});

test('Antigravity stored turns only grow; antigravity-capture keeps summaries and times', (t) => {
  const box = antigravityBox(t);
  const sessionId = `antigravity:${box.id}`;
  assert.equal(box.cli(['antigravity-hook', 'session-start'], JSON.stringify({ conversationId: 'ec33ebf9-0cba-4100-8142-000000000000',
    cwd: box.project, workspacePaths: [box.project] })).status, 0);
  assert.deepEqual(box.recapture().status, 'not_recorded');

  const rows = [user('ask'), say('first answer')];
  box.log(rows);
  box.stop();
  const before = bodiesOf(box);
  box.query(`INSERT INTO skeletons (session_id, origin_session_id, turn_number, role, summary, created_at)
    VALUES ('${sessionId}', '${sessionId}', 1, 'assistant', 'kept', 1)`);
  const updatedAt = () => box.query(`SELECT updated_at FROM sessions WHERE session_id = '${sessionId}'`)[0].updated_at;
  const stamp = updatedAt();

  box.log([...rows, call('', 'late'), result('late result'), say('second answer')]);
  const clone = { THROUGHLINE_SESSION_KIND: 'clone', THROUGHLINE_CLONE_ID: 'c1', THROUGHLINE_PROJECT_PATH: box.project };
  assert.deepEqual(box.recapture(clone), { schema: 'throughline.antigravity_capture.v1', session: box.id,
    status: 'captured', inserted: 0, updated: 1 });
  const after = bodiesOf(box);
  assert.deepEqual(after.map((row) => [row.id, row.created_at]), before.map((row) => [row.id, row.created_at]));
  assert.equal(after[1].text, 'first answer\n\nsecond answer');
  assert.equal(box.query('SELECT summary FROM skeletons')[0].summary, 'kept');
  assert.equal(updatedAt(), stamp);
  assert.deepEqual(box.recapture().updated, 0);

  // A log that no longer contains the stored text never replaces it.
  box.log([user('ask'), say('another answer')]);
  box.stop();
  assert.equal(bodiesOf(box)[1].text, 'first answer\n\nsecond answer');

  // Stop drops the summary of a turn whose text grew.
  box.log([...rows, say('second answer'), say('third answer')]);
  box.stop();
  assert.equal(box.query('SELECT COUNT(*) AS n FROM skeletons')[0].n, 0);
  assert.equal(box.query('SELECT COUNT(*) AS n FROM handoff_batons')[0].n, 0);

  rmSync(join(box.brain, 'logs', 'transcript_full.jsonl'));
  assert.equal(box.recapture().status, 'source_missing');
  const bad = box.cli(['antigravity-capture', '--session', '../x', '--json']);
  assert.deepEqual([bad.status, bad.stderr], [1, 'E_ANTIGRAVITY_CAPTURE_ARGS\n']);
});

test('Antigravity Stop naming transcript.jsonl reads the full transcript beside it', (t) => {
  const box = antigravityBox(t);
  box.log([user('ask'), say('the whole answer')]);
  box.short([user('ask'), say('the who')].map((row, step_index) => JSON.stringify({
    step_index, status: 'DONE', created_at: '2026-12-29T00:00:00.000Z', ...row })).join('\n') + '\n');
  box.stop('transcript.jsonl');
  assert.deepEqual(bodiesOf(box).map((row) => row.text), ['ask', 'the whole answer']);
});

test('Antigravity whole step outputs are stored, completed later, and shortened by detail', (t) => {
  const box = antigravityBox(t);
  const long = 'x'.repeat(60_000);
  box.log([user('ask'),
    call('', 'pointer', 'background', 'inline', 'broken', 'foreign'),
    result('The output was large and was saved to: file:///nowhere'), result('Tool is running as a background task'),
    result('whole already'), result('preview'), result('see file:///etc/passwd'), say('done')]);
  box.step(2, long);
  box.step(4, 'whole already\n');
  mkdirSync(join(box.brain, 'steps', '5', 'output.txt'), { recursive: true }); // not a file: log text only
  box.stop();
  let outputs = outputsOf(box);
  assert.ok(outputs.includes(`The output was large and was saved to: file:///nowhere\n\n${long}`));
  assert.ok(outputs.includes('whole already'));
  assert.ok(outputs.includes('see file:///etc/passwd'));

  box.step(3, 'finished later');
  box.stop();
  assert.ok(outputsOf(box).includes('Tool is running as a background task\n\nfinished later'));
  rmSync(join(box.brain, 'steps', '3'), { recursive: true });
  box.stop();
  assert.ok(outputsOf(box).includes('Tool is running as a background task\n\nfinished later'), 'a disappeared step file shortens nothing');

  const at = new Date(bodiesOf(box)[0].created_at);
  const short = box.cli(['detail', `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`]);
  assert.equal(short.status, 0, short.stderr);
  const command = /全部を出す: throughline (detail [^）]+)）/.exec(short.stdout);
  assert.ok(command && !short.stdout.includes(long), short.stdout.slice(0, 300));
  const whole = box.cli(command[1].split(' '));
  assert.ok(whole.stdout.includes(long), `${whole.status} ${whole.stdout.length}`);
});

test('Antigravity: one unreadable step file affects only its row, and it is completed once readable', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const box = antigravityBox(t);
  box.log([user('ask'), call('', 'a', 'b'), result('first preview'), result('second preview'), say('done')]);
  box.step(2, 'first whole');
  box.step(3, 'second whole');
  const locked = join(box.brain, 'steps', '2', 'output.txt');
  chmodSync(locked, 0o000);
  box.stop();
  assert.deepEqual(outputsOf(box), ['first preview', 'second preview\n\nsecond whole']);
  assert.match(readFileSync(join(box.env.THROUGHLINE_HOME, 'logs', 'hook-failures.log'), 'utf8'), /HOOK_ANTIGRAVITY_STEP_OUTPUT/);
  chmodSync(locked, 0o600);
  box.stop();
  assert.equal(outputsOf(box)[0], 'first preview\n\nfirst whole');
});

test('detail shortens only Antigravity outputs above 50,000 characters, also from a fork environment capture', (t) => {
  const box = antigravityBox(t);
  box.log([user('ask'), call('', 'a'), result('y'.repeat(50_000)), say('done')]);
  box.stop();
  assert.equal(box.recapture({ THROUGHLINE_SESSION_KIND: 'fork' }).status, 'captured');
  const at = new Date(bodiesOf(box)[0].created_at);
  const time = [at.getHours(), at.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');
  assert.ok(box.cli(['detail', time]).stdout.includes('y'.repeat(50_000)));
  box.query("UPDATE details SET output_text = output_text || 'y' WHERE kind = 'tool_output'");
  assert.match(box.cli(['detail', time]).stdout, /中略 1 字/);
  box.query("UPDATE bodies SET origin_session_id = 'codex:x'");
  box.query("UPDATE details SET origin_session_id = 'codex:x'");
  assert.ok(box.cli(['detail', time]).stdout.includes('y'.repeat(50_001)));
});

test('detail shortens an output when --project is given without --clone', (t) => {
  const box = antigravityBox(t);
  box.log([user('ask'), call('', 'a'), result('y'.repeat(50_001)), say('done')]);
  box.stop();
  const at = new Date(bodiesOf(box)[0].created_at);
  const time = [at.getHours(), at.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':');
  const run = box.cli(['detail', time, '--project', box.project]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /中略 1 字/);
});
