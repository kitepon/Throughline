import '../test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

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
  writeTranscript(second);
  assert.equal(stop({ terminationReason: 'error' }).status, 0);
  assert.equal(read().context, handoff.context);
  assert.equal(stop({ cwd: root, workspacePaths: [root] }).status, 1);
  assert.equal(read(root).status, 'empty');
  assert.equal(stop().status, 0);
  assert.match(read().context, /First request/);
  assert.match(read().context, /Second request/);
  assert.match(read().context, /Final second answer/);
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
