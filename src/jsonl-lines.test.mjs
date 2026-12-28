import './test-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constants } from 'node:buffer';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forEachJsonlLine } from './jsonl-lines.mjs';
import { extractDetailBlocks, parseJsonlEntries, readRawEntries, readTranscript } from './transcript-reader.mjs';
import { readClaudeRelocatedCwd } from './hosts/claude.mjs';
import { clearUsageCache, readLatestUsage } from './transcript-usage.mjs';
import { _internal as doctor } from './cli/doctor.mjs';
import { readTailLineSummary } from './prompt-submit.mjs';
import { readLastUuid } from './spike-transcript-writer.mjs';

const dir = mkdtempSync(join(tmpdir(), 'tl-jsonl-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

let files = 0;
const fileOf = (content) => {
  const path = join(dir, `${files++}.jsonl`);
  writeFileSync(path, content);
  return path;
};
const jsonl = (rows) => fileOf(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
const linesOf = (path) => {
  const lines = [];
  forEachJsonlLine(path, (line) => lines.push(line));
  return lines;
};

test('forEachJsonlLine keeps multi-byte text and partial tails across chunk boundaries', () => {
  // 3-byte characters make 256 KiB boundaries fall inside a character; the lines span several reads.
  const lines = ['あ'.repeat(200_000), 'short', 'x'.repeat(256 * 1024 - 1), 'い'.repeat(300_000), 'no newline at end'];
  assert.deepEqual(linesOf(fileOf(lines.join('\n'))), lines);
  assert.deepEqual(linesOf(fileOf('a\n\nb\n')), ['a', 'b']);
  assert.deepEqual(linesOf(fileOf('')), []);
  assert.throws(() => linesOf(join(dir, 'missing.jsonl')), { code: 'ENOENT' });
});

test('forEachJsonlLine skips a single line longer than the V8 string limit and continues', () => {
  const path = fileOf('before\n');
  const fd = openSync(path, 'a');
  const block = Buffer.alloc(8 * 1024 * 1024, 'a');
  for (let written = 0; written <= constants.MAX_STRING_LENGTH; written += block.length) writeSync(fd, block);
  writeSync(fd, '\nafter\n');
  closeSync(fd);
  assert.deepEqual(linesOf(path), ['before', 'after']);
  rmSync(path);
});

const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } };
const toolRows = (uuid) => [
  { type: 'user', ...uuid('u1'), message: { role: 'user', content: [{ type: 'text', text: 'look' }, image] } },
  { type: 'assistant', ...uuid('a1'), message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { p: 1 } }] } },
  { type: 'user', ...uuid('u2'), toolUseResult: { backgroundTaskId: 'bg1', file: image }, hostContent: [image],
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }, image] }] } },
  { type: 'assistant', ...uuid('a2'), message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
];

test('readRawEntries leaves entries without a uuid untouched, so their source_id does not change', () => {
  const rows = toolRows(() => ({}));
  const path = jsonl(rows);
  const before = parseJsonlEntries(rows.map((row) => JSON.stringify(row)).join('\n'));
  assert.deepEqual(readRawEntries(path), before);
  assert.deepEqual(extractDetailBlocks(readRawEntries(path)), extractDetailBlocks(before));
});

test('readRawEntries strips heavy payloads from uuid entries without changing the detail blocks', () => {
  const rows = toolRows((uuid) => ({ uuid }));
  const stripped = readRawEntries(jsonl([{ type: 'api-request-blob', uuid: 'b', data: 'x' }, ...rows]));
  assert.equal(stripped.length, rows.length);
  assert.deepEqual(extractDetailBlocks(stripped), extractDetailBlocks(rows));
  assert.ok(!JSON.stringify(stripped).includes('QUJD'));
  assert.deepEqual(stripped[2].toolUseResult, { backgroundTaskId: 'bg1' });
  assert.ok(!('hostContent' in stripped[2]));
});

test('sibling readers keep their contracts over streamed lines', () => {
  const path = fileOf([
    JSON.stringify({ type: 'assistant', uuid: 'a1', timestamp: '2026-01-01T00:00:00.000Z' }),
    JSON.stringify({ type: 'relocated', relocatedCwd: 'C:\\repo' }),
    JSON.stringify({ type: 'assistant', uuid: 'a2' }),
    'null',
    '{"type":"attachment","uuid":"z","attachment":{"type":"hook_success"}}',
    '{"broken',
  ].join('\n'));
  const tail = doctor.tailLatestAssistantTs(path);
  assert.equal(tail.ts, Date.parse('2026-01-01T00:00:00.000Z'));
  assert.ok(tail.size > 0 && tail.fileMtime > 0);
  assert.throws(() => doctor.tailLatestAssistantTs(join(dir, 'missing.jsonl')), /^Error: transcript read failed: /);
  assert.deepEqual(readTailLineSummary(path).map((row) => row.type), ['parse-error', 'attachment.hook_success', 'parse-error']);
  assert.equal(readLastUuid(path), 'z');
  assert.equal(readClaudeRelocatedCwd(path), 'C:\\repo');
});

test('a transcript longer than the V8 string limit is read by every Claude reader', () => {
  const path = join(dir, 'huge.jsonl');
  const fd = openSync(path, 'w');
  let chars = 0;
  const put = (row) => {
    const line = JSON.stringify(row) + '\n';
    chars += line.length;
    writeSync(fd, line);
  };
  const data = 'A'.repeat(4 * 1024 * 1024);
  const bigImage = { type: 'image', source: { type: 'base64', media_type: 'image/png', data } };
  const turn = (label) => {
    put({ type: 'user', uuid: `u-${label}`, message: { role: 'user', content: `ask ${label}` } });
    put({ type: 'assistant', uuid: `a-${label}`, message: { role: 'assistant', model: 'claude-x',
      usage: { input_tokens: 10, output_tokens: 1 }, content: [{ type: 'text', text: `answer ${label}` }] } });
  };
  turn('start');
  put({ type: 'relocated', relocatedCwd: 'C:\\repo' });
  let images = 0;
  while (chars <= constants.MAX_STRING_LENGTH) {
    put({ type: 'api-request-blob', uuid: `b-${images}`, data, system: 'claude-x[1m]' });
    put({ type: 'user', uuid: `t-${images}`, toolUseResult: { file: data }, hostContent: [bigImage],
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `id-${images}`, content: [bigImage] }] } });
    images++;
    if (images === 15) turn('middle');
  }
  turn('end');
  closeSync(fd);

  assert.deepEqual(readTranscript(path).map((t) => [t.turn_number, t.content]), [
    [0, 'ask start'], [1, 'answer start'], [2, 'ask middle'], [3, 'answer middle'], [4, 'ask end'], [5, 'answer end'],
  ]);
  const entries = readRawEntries(path);
  assert.equal(entries.length, images + 7);
  assert.ok(entries.every((entry) => entry.type !== 'api-request-blob' && !entry.toolUseResult && !entry.hostContent));
  assert.ok(JSON.stringify(entries).length < 1024 * 1024);
  assert.equal(extractDetailBlocks(entries).filter((block) => block.output_text === '[image]').length, images);
  assert.equal(readClaudeRelocatedCwd(path), 'C:\\repo');
  clearUsageCache();
  const usage = readLatestUsage(path);
  assert.equal(usage.tokens, 10);
  assert.equal(usage.contextWindowSize, 1_000_000);
  rmSync(path);
});
