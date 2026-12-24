import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testTempDir } from './test-temp-dir.mjs';
import {
  normalizeTerminalText,
  normalizeToolResultContent,
  readTranscript,
  getLogicalTurnGroups,
  readLatestUserGroup,
  sliceCurrentTurnEntries,
  sliceInFlightTurnEntries,
  extractDetailBlocks,
} from './transcript-reader.mjs';
import { DETAIL_KIND } from './constants.mjs';

test('normalizeTerminalText: ANSI 色コードを除去する', () => {
  assert.equal(normalizeTerminalText('\x1b[32mgreen\x1b[0m text'), 'green text');
  assert.equal(normalizeTerminalText('plain'), 'plain');
  assert.equal(normalizeTerminalText(''), '');
});

test('normalizeTerminalText: cursor 移動・private mode・OSC・2 byte ESC を除去する', () => {
  // npm の spinner (macOS 実測) と Windows ConPTY の title / cursor 表示切替
  assert.equal(normalizeTerminalText('\x1b[1G\x1b[0K|\x1b[1G\x1b[0Jdone\x1b[38G'), '|done');
  assert.equal(normalizeTerminalText('\x1b]0;C:\\Windows\\pwsh.exe\x07\x1b[?25lok\x1b[?25h'), 'ok');
  assert.equal(normalizeTerminalText('\x1b]8;;https://e.x\x1b\\link\x1b]8;;\x1b\\'), 'link');
  assert.equal(normalizeTerminalText('\x1b(Bx\x1b7y\x1b8'), 'xy');
});

test('normalizeTerminalText: CRLF を LF にし、行内 CR は最後の上書きだけを残す', () => {
  assert.equal(normalizeTerminalText('a\r\nb\r\n'), 'a\nb\n');
  assert.equal(normalizeTerminalText('10%\r50%\r100%\nnext'), '100%\nnext');
  assert.equal(normalizeTerminalText('line\r'), 'line');
});

function writeTranscript(entries) {
  const dir = testTempDir('tl-transcript-');
  const path = join(dir, 't.jsonl');
  writeFileSync(path, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return path;
}

test('readTranscript: Claude task 通知は識別子・path・端末生出力を落として残す', () => {
  const notice = [
    '<task-notification>',
    '<task-id>b1</task-id>',
    '<tool-use-id>toolu_1</tool-use-id>',
    '<output-file>/tmp/tasks/b1.output</output-file>',
    '<status>completed</status>',
    '<summary>Background command "x" completed (exit code 0)</summary>',
    '<result>subagent report</result>',
    '<usage><subagent_tokens>1</subagent_tokens></usage>',
    '<note>A task-notification fires each time this agent stops.</note>',
    '</task-notification>',
    'Last output:',
    '\x1b[34mEstablishing\x1b[39m\r\nPress ENTER',
    '',
    'The command is likely blocked on an interactive prompt.',
  ].join('\n');
  const path = writeTranscript([
    { type: 'user', message: { role: 'user', content: notice } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '\x1b[1mkeep\x1b[0m' }] } },
  ]);
  const [user, assistant] = readTranscript(path);
  assert.equal(
    user.content,
    [
      '<task-notification>',
      '<status>completed</status>',
      '<summary>Background command "x" completed (exit code 0)</summary>',
      '<result>subagent report</result>',
      '</task-notification>',
    ].join('\n'),
  );
  // assistant 本文は Stop payload との照合に使うため変えない
  assert.equal(assistant.content, '\x1b[1mkeep\x1b[0m');
});

test('readTranscript: task 通知の後ろの system-reminder と通常の user 発言は残す', () => {
  const path = writeTranscript([
    { type: 'user', message: { role: 'user', content: '<task-notification>\n<task-id>b2</task-id>\n<summary>s</summary>\n</task-notification>\n<system-reminder>r</system-reminder>' } },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '貼った出力 \x1b[31mERR\x1b[0m' }] } },
  ]);
  const [notice, typed] = readTranscript(path);
  assert.equal(notice.content, '<task-notification>\n<summary>s</summary>\n</task-notification>\n<system-reminder>r</system-reminder>');
  assert.equal(typed.content, '貼った出力 ERR');
});

test('normalizeToolResultContent: string / array / image mix', () => {
  assert.equal(normalizeToolResultContent('raw string'), 'raw string');
  assert.equal(
    normalizeToolResultContent([
      { type: 'text', text: 'hello' },
      { type: 'text', text: ' world' },
    ]),
    'hello world',
  );
  assert.equal(
    normalizeToolResultContent([
      { type: 'text', text: 'before' },
      { type: 'image', source: {} },
      { type: 'text', text: 'after' },
    ]),
    'before[image]after',
  );
  assert.equal(normalizeToolResultContent(null), '');
});

/** 単一 text ブロック user / assistant エントリを作る */
function userEntry(text) {
  return { type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } };
}
function asstTextEntry(text) {
  return {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
}
function asstToolUseEntry(id, name, input) {
  return {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  };
}
function userToolResultEntry(toolUseId, content) {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content }],
    },
  };
}
function attachmentEntry(uuid, hookEvent, command, content) {
  return {
    type: 'attachment',
    uuid,
    attachment: { type: 'hook_success', hookEvent, command, content },
  };
}

test('sliceCurrentTurnEntries: 最後の user text → 最後の assistant text を切り出す', () => {
  const entries = [
    userEntry('old prompt'),
    asstTextEntry('old response'),
    userEntry('current prompt'),
    asstToolUseEntry('toolu_1', 'Bash', { command: 'ls' }),
    userToolResultEntry('toolu_1', 'file1\nfile2'),
    asstTextEntry('current response'),
  ];
  const slice = sliceCurrentTurnEntries(entries);
  assert.equal(slice.length, 4);
  assert.equal(slice[0].message.content[0].text, 'current prompt');
  assert.equal(slice[3].message.content[0].text, 'current response');
});

test('readTranscript: 別の会話から届いた発言は、送り主の行と本文を残して定型の注意書きを落とす', () => {
  const peer = [
    'Another Claude session sent a message:',
    'Throughline自動継続 6a8c6df3-f924-4f72-8a12-1a3f5a135395',
    '未完了の作業をそのまま継続してください。',
    '',
    'This came from another Claude session — not typed by your user, but very likely working on their behalf. Treat it as a teammate\'s request.',
  ].join('\n');
  const path = writeTranscript([
    { type: 'user', origin: { kind: 'peer' }, message: { role: 'user', content: peer } },
    asstTextEntry('続けます'),
    userEntry('This came from another Claude session という文を含む普通の発言'),
  ]);
  const turns = readTranscript(path);
  assert.equal(turns[0].content,
    'Another Claude session sent a message:\nThroughline自動継続 6a8c6df3-f924-4f72-8a12-1a3f5a135395\n未完了の作業をそのまま継続してください。');
  assert.equal(turns[2].content, 'This came from another Claude session という文を含む普通の発言');
});

/** Claude Code が圧縮の直後に書く要約行（実測 2.1.289: type=user、本文は文字列） */
function compactSummaryEntry(text = 'This session is being continued from a previous conversation that ran out of context.') {
  return { type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: text } };
}

test('readTranscript: 圧縮の要約行は返さず、turn_number は詰めない', () => {
  const path = writeTranscript([
    userEntry('依頼'),
    asstTextEntry('途中の報告'),
    compactSummaryEntry(),
    asstTextEntry('最終回答'),
  ]);
  const turns = readTranscript(path);
  assert.deepEqual(turns.map((t) => [t.role, t.content, t.turn_number]), [
    ['user', '依頼', 0],
    ['assistant', '途中の報告', 1],
    ['assistant', '最終回答', 3],
  ]);
});

test('getLogicalTurnGroups: 圧縮をまたいだターンは1つの群になり、元の依頼を user に持つ', () => {
  const path = writeTranscript([
    userEntry('依頼'),
    asstTextEntry('途中の報告'),
    compactSummaryEntry(),
    asstTextEntry('圧縮後の報告'),
    compactSummaryEntry(),
    asstTextEntry('最終回答'),
    userEntry('次の依頼'),
    asstTextEntry('次の回答'),
  ]);
  const groups = getLogicalTurnGroups(path);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].user.content, '依頼');
  assert.deepEqual(groups[0].fragments.map((f) => f.index), [1, 3, 5]);
  assert.equal(groups[0].representative.content, '最終回答');
  assert.equal(groups[1].user.content, '次の依頼');
  assert.equal(groups[1].representative.index, 7);
});

test('readLatestUserGroup: 作業途中のターンを、本文がまだ無くても返す', () => {
  const noAnswer = writeTranscript([
    userEntry('前の依頼'),
    asstTextEntry('前の回答'),
    userEntry('今の依頼'),
    asstToolUseEntry('toolu_1', 'Read', { file_path: '/a' }),
    userToolResultEntry('toolu_1', 'contents'),
    compactSummaryEntry(),
  ]);
  assert.deepEqual(readLatestUserGroup(noAnswer), {
    user: { content: '今の依頼', timestamp: null, turn_number: 2, start: 'unknown', prompt_id: null },
    fragments: [],
  });
  const withAnswer = writeTranscript([
    userEntry('今の依頼'),
    asstTextEntry('途中1'),
    compactSummaryEntry(),
    asstTextEntry('途中2'),
  ]);
  const latest = readLatestUserGroup(withAnswer);
  assert.equal(latest.user.content, '今の依頼');
  assert.deepEqual(latest.fragments.map((f) => [f.index, f.content]), [[1, '途中1'], [3, '途中2']]);
  assert.equal(readLatestUserGroup(writeTranscript([asstTextEntry('user 行が無い')])), null);
  const withPromptId = writeTranscript([{ ...userEntry('依頼'), promptId: 'prompt-1' }]);
  assert.equal(readLatestUserGroup(withPromptId).user.prompt_id, 'prompt-1');
});

test('sliceCurrentTurnEntries: 圧縮の要約行で区切らず、圧縮より前の tool も同じターンに含める', () => {
  const entries = [
    userEntry('old prompt'),
    asstTextEntry('old response'),
    userEntry('current prompt'),
    asstToolUseEntry('toolu_1', 'Read', { file_path: '/a' }),
    userToolResultEntry('toolu_1', 'before compaction'),
    { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } },
    compactSummaryEntry(),
    asstToolUseEntry('toolu_2', 'Write', { file_path: '/b' }),
    userToolResultEntry('toolu_2', 'after compaction'),
    asstTextEntry('current response'),
  ];
  const slice = sliceCurrentTurnEntries(entries);
  assert.equal(slice[0].message.content[0].text, 'current prompt');
  assert.deepEqual(
    extractDetailBlocks(slice).filter((d) => d.kind === DETAIL_KIND.TOOL_INPUT).map((d) => d.tool_name),
    ['Read', 'Write'],
  );
});

test('sliceCurrentTurnEntries: 空配列なら空を返す', () => {
  assert.deepEqual(sliceCurrentTurnEntries([]), []);
});

test('sliceCurrentTurnEntries: assistant text が無ければ空', () => {
  const entries = [userEntry('hello'), asstToolUseEntry('t1', 'Read', { path: '/x' })];
  assert.deepEqual(sliceCurrentTurnEntries(entries), []);
});

test('extractDetailBlocks: tool_use と tool_result をペアで抽出', () => {
  const entries = [
    userEntry('do it'),
    asstToolUseEntry('toolu_42', 'Bash', { command: 'echo hi' }),
    userToolResultEntry('toolu_42', 'hi\n'),
    asstTextEntry('done'),
  ];
  const details = extractDetailBlocks(entries);
  assert.equal(details.length, 2);

  const [input, output] = details;
  assert.equal(input.kind, DETAIL_KIND.TOOL_INPUT);
  assert.equal(input.tool_name, 'Bash');
  assert.equal(input.source_id, 'toolu_42');
  assert.ok(input.input_text.includes('echo hi'));
  assert.equal(input.output_text, null);

  assert.equal(output.kind, DETAIL_KIND.TOOL_OUTPUT);
  assert.equal(output.tool_name, 'Bash'); // tool_use からマップされる
  assert.equal(output.source_id, 'toolu_42:result');
  assert.equal(output.output_text, 'hi\n');
});

test('extractDetailBlocks: assistant の thinking ブロックを kind=thinking で抽出、text は無視', () => {
  const entries = [
    userEntry('prompt'),
    {
      type: 'assistant',
      uuid: 'asst-1',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'internal thoughts', signature: 'sig' },
          { type: 'text', text: 'response' },
        ],
      },
    },
  ];
  const details = extractDetailBlocks(entries);
  assert.equal(details.length, 1);
  assert.equal(details[0].kind, DETAIL_KIND.THINKING);
  assert.equal(details[0].tool_name, 'thinking');
  assert.equal(details[0].source_id, 'asst-1:thinking:0');
  assert.equal(details[0].input_text, null);
  assert.equal(details[0].output_text, 'internal thoughts');
});

test('extractDetailBlocks: 同 entry 内で thinking + tool_use + image が混在しても全て抽出', () => {
  const entries = [
    userEntry('prompt'),
    {
      type: 'assistant',
      uuid: 'asst-2',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'first thought' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { path: '/x' } },
          { type: 'thinking', thinking: 'second thought' },
          { type: 'image', source: {} },
          { type: 'text', text: 'done' },
        ],
      },
    },
    asstTextEntry('wrap'),
  ];
  const details = extractDetailBlocks(entries);
  // thinking x2, tool_input x1, image x1 = 4
  assert.equal(details.length, 4);
  const thinkings = details.filter((d) => d.kind === DETAIL_KIND.THINKING);
  assert.equal(thinkings.length, 2);
  assert.equal(thinkings[0].source_id, 'asst-2:thinking:0');
  assert.equal(thinkings[1].source_id, 'asst-2:thinking:2');
  assert.equal(thinkings[0].output_text, 'first thought');
  assert.equal(thinkings[1].output_text, 'second thought');
});

test('extractDetailBlocks: thinking エントリに uuid が無くても、読み直して同じになる source_id が付く', () => {
  const entries = [
    userEntry('prompt'),
    {
      type: 'assistant',
      // uuid 欠損
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'thought without uuid' },
          { type: 'text', text: 'reply' },
        ],
      },
    },
  ];
  const details = extractDetailBlocks(entries);
  const thinking = details.find((d) => d.kind === DETAIL_KIND.THINKING);
  assert.ok(thinking);
  assert.equal(typeof thinking.source_id, 'string');
  assert.equal(extractDetailBlocks(structuredClone(entries))[0].source_id, thinking.source_id);
  assert.equal(thinking.output_text, 'thought without uuid');
});

test('extractDetailBlocks: attachment (hook_success) を system として抽出', () => {
  const entries = [
    userEntry('prompt'),
    attachmentEntry('att-uuid-1', 'UserPromptSubmit', 'node hook.mjs', 'injected context'),
    asstTextEntry('reply'),
  ];
  const details = extractDetailBlocks(entries);
  assert.equal(details.length, 1);
  assert.equal(details[0].kind, DETAIL_KIND.SYSTEM);
  assert.equal(details[0].tool_name, 'hook_success:UserPromptSubmit');
  assert.equal(details[0].source_id, 'att-uuid-1');
  assert.equal(details[0].input_text, 'node hook.mjs');
  assert.equal(details[0].output_text, 'injected context');
});

test('extractDetailBlocks: attachment (async_hook_response) を system として抽出', () => {
  const entries = [
    userEntry('prompt'),
    {
      type: 'attachment',
      uuid: 'async-1',
      attachment: {
        type: 'async_hook_response',
        hookName: 'Stop',
        hookEvent: 'Stop',
        stdout: 'hook output text',
        stderr: '',
        exitCode: 0,
      },
    },
    asstTextEntry('reply'),
  ];
  const details = extractDetailBlocks(entries);
  assert.equal(details.length, 1);
  assert.equal(details[0].kind, DETAIL_KIND.SYSTEM);
  assert.equal(details[0].tool_name, 'async_hook_response:Stop');
  assert.equal(details[0].source_id, 'async-1');
  assert.equal(details[0].output_text, 'hook output text');
});

test('extractDetailBlocks: attachment (nested_memory) も system として拾う', () => {
  const entries = [
    userEntry('prompt'),
    {
      type: 'attachment',
      uuid: 'mem-1',
      attachment: {
        type: 'nested_memory',
        path: 'C:\\Users\\x\\.claude\\rules\\x.md',
        content: 'memory file body',
      },
    },
    asstTextEntry('reply'),
  ];
  const details = extractDetailBlocks(entries);
  assert.equal(details.length, 1);
  assert.equal(details[0].tool_name, 'nested_memory');
  assert.equal(details[0].input_text, 'C:\\Users\\x\\.claude\\rules\\x.md');
  assert.equal(details[0].output_text, 'memory file body');
});

test('extractDetailBlocks: attachment (mcp_instructions_delta) の addedBlocks も拾う', () => {
  const entries = [
    userEntry('prompt'),
    {
      type: 'attachment',
      uuid: 'mcp-1',
      attachment: {
        type: 'mcp_instructions_delta',
        addedNames: ['plugin:foo'],
        addedBlocks: ['## plugin:foo\nDo things'],
        removedNames: [],
      },
    },
    asstTextEntry('reply'),
  ];
  const details = extractDetailBlocks(entries);
  assert.equal(details.length, 1);
  assert.equal(details[0].tool_name, 'mcp_instructions_delta');
  assert.ok(details[0].output_text.includes('plugin:foo'));
});

test('extractDetailBlocks: 未知の attachment 種別は JSON dump で残す (情報ロスゼロ)', () => {
  const entries = [
    userEntry('prompt'),
    {
      type: 'attachment',
      uuid: 'unknown-1',
      attachment: {
        type: 'some_future_type',
        foo: 'bar',
        count: 42,
      },
    },
    asstTextEntry('reply'),
  ];
  const details = extractDetailBlocks(entries);
  assert.equal(details.length, 1);
  assert.equal(details[0].tool_name, 'some_future_type');
  assert.ok(details[0].output_text.includes('bar'));
  assert.ok(details[0].output_text.includes('42'));
});

test('extractDetailBlocks: tool_output の ANSI コードは剥離される', () => {
  const entries = [
    userEntry('run it'),
    asstToolUseEntry('t1', 'Bash', { command: 'ls' }),
    userToolResultEntry('t1', '\x1b[32mgreen\x1b[0m file'),
    asstTextEntry('ok'),
  ];
  const details = extractDetailBlocks(entries);
  const output = details.find((d) => d.kind === DETAIL_KIND.TOOL_OUTPUT);
  assert.equal(output.output_text, 'green file');
});

test('extractDetailBlocks: system (stop_hook_summary) と queue-operation はスキップ', () => {
  const entries = [
    userEntry('prompt'),
    { type: 'system', subtype: 'stop_hook_summary', hookCount: 3 },
    { type: 'queue-operation', op: 'enqueue' },
    { type: 'file-history-snapshot', uuid: 'abc' },
    asstTextEntry('reply'),
  ];
  const details = extractDetailBlocks(entries);
  assert.equal(details.length, 0);
});

test('extractDetailBlocks: tool_result の content が配列でも処理できる', () => {
  const entries = [
    userEntry('fetch'),
    asstToolUseEntry('t1', 'Read', { file_path: '/x' }),
    userToolResultEntry('t1', [
      { type: 'text', text: 'line1\n' },
      { type: 'text', text: 'line2' },
    ]),
    asstTextEntry('done'),
  ];
  const details = extractDetailBlocks(entries);
  const output = details.find((d) => d.kind === DETAIL_KIND.TOOL_OUTPUT);
  assert.equal(output.output_text, 'line1\nline2');
});

test('extractDetailBlocks: 複数ツール連続呼び出しを全て拾う', () => {
  const entries = [
    userEntry('investigate'),
    asstToolUseEntry('t1', 'Read', { path: '/a' }),
    userToolResultEntry('t1', 'a contents'),
    asstToolUseEntry('t2', 'Grep', { pattern: 'foo' }),
    userToolResultEntry('t2', 'foo found'),
    asstTextEntry('summary'),
  ];
  const details = extractDetailBlocks(entries);
  assert.equal(details.length, 4);
  assert.deepEqual(
    details.map((d) => d.kind),
    [DETAIL_KIND.TOOL_INPUT, DETAIL_KIND.TOOL_OUTPUT, DETAIL_KIND.TOOL_INPUT, DETAIL_KIND.TOOL_OUTPUT],
  );
});

test('sliceInFlightTurnEntries: 最後の user 本文から末尾まで。最後の発言の後に呼んだ道具と、圧縮の要約行より前の本文も扱う', () => {
  const entries = [
    { type: 'user', message: { role: 'user', content: '前の依頼' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '前の回答' }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '今の依頼' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '途中です。' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'hook error' }] } },
    { type: 'attachment', attachment: { type: 'hook_stopped_continuation' } },
  ];
  const slice = sliceInFlightTurnEntries(entries);
  assert.equal(slice.length, 5);
  assert.equal(slice[0].message.content[0].text, '今の依頼');
  assert.equal(sliceCurrentTurnEntries(entries).length, 2, '完了したターン用の切り出しは、最後の発言で終わる');
  const ids = extractDetailBlocks(slice).map((d) => d.source_id);
  assert.deepEqual(ids.slice(0, 2), ['t1', 't1:result']);
  assert.match(ids[2], /^tl:-:system:/);

  // 圧縮の要約行はターンの始まりにしない
  const summary = { type: 'user', isCompactSummary: true, message: { role: 'user', content: '要約…' } };
  assert.equal(sliceInFlightTurnEntries([entries[2], entries[3], summary, entries[4]]).length, 4);
  assert.deepEqual(sliceInFlightTurnEntries([entries[1]]), []);
});


// --- ADR 0060: Claude Code の、ターンの途中で届いた入力・host が書く meta の行・続けて届いた待ち入力 ---

function humanEntry(text, extra = {}) {
  return { type: 'user', origin: { kind: 'human' }, promptSource: 'typed', message: { role: 'user', content: text }, ...extra };
}
function queuedCommandEntry(prompt, extra = {}) {
  return {
    type: 'attachment',
    attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin: { kind: 'human' }, humanTurn: true, ...extra },
  };
}
/** skill を読んだ時などに Claude Code が書く行。origin が無い。 */
function hostMetaEntry(text) {
  return { type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text }] } };
}

test('readTranscript: ターンの途中で届いた人の入力は、そのターンの依頼へ届いた順に足す。番号は進めない', () => {
  const path = writeTranscript([
    humanEntry('最初の依頼'),
    asstToolUseEntry('toolu_1', 'Read', { file_path: '/a' }),
    queuedCommandEntry('途中の追加1'),
    userToolResultEntry('toolu_1', 'ok'),
    asstTextEntry('途中の報告'),
    queuedCommandEntry([{ type: 'text', text: '途中の追加2' }, { type: 'image', source: {} }]),
    asstTextEntry('最終回答'),
    humanEntry('次の依頼'),
    asstTextEntry('次の回答'),
  ]);
  const turns = readTranscript(path);
  assert.deepEqual(turns.map((t) => [t.role, t.turn_number]), [
    ['user', 0], ['assistant', 1], ['assistant', 2], ['user', 3], ['assistant', 4],
  ]);
  assert.equal(turns[0].content,
    '最初の依頼\n\n（作業の途中で届いた入力）\n途中の追加1\n\n（作業の途中で届いた入力）\n途中の追加2');
  assert.equal(turns[0].start, 'prompt');
  assert.equal(turns[3].content, '次の依頼');
  const groups = getLogicalTurnGroups(path);
  assert.equal(groups[0].representative.index, 2);
  assert.equal(groups[0].user.content.startsWith('最初の依頼\n\n（作業の途中で届いた入力）\n途中の追加1'), true);
});

test('readTranscript: 途中で届いた完了通知と、subagent の中の入力は依頼へ足さない。別の会話からの文は注意書きを落として足す', () => {
  const path = writeTranscript([
    humanEntry('依頼'),
    queuedCommandEntry('<task-notification>\n<status>completed</status>\n</task-notification>',
      { commandMode: 'task-notification', origin: { kind: 'task-notification' }, humanTurn: undefined }),
    { ...queuedCommandEntry('subagent への入力'), isSidechain: true },
    queuedCommandEntry('印の無い入力', { origin: undefined }),
    queuedCommandEntry('Another Claude session sent a message:\n本文\n\nThis came from another Claude session, not a human.',
      { origin: { kind: 'peer' } }),
    asstTextEntry('回答'),
  ]);
  assert.equal(readTranscript(path)[0].content,
    '依頼\n\n（作業の途中で届いた入力）\nAnother Claude session sent a message:\n本文');
});

test('readTranscript: 依頼より前に書かれた途中の入力は、足す先が無いので捨てる', () => {
  const path = writeTranscript([queuedCommandEntry('宙に浮いた入力'), asstTextEntry('回答')]);
  assert.deepEqual(readTranscript(path).map((t) => [t.role, t.content]), [['assistant', '回答']]);
});

test('readTranscript: host が書いた meta の行（origin なし）は返さず、ターンも区切らない。番号は詰めない', () => {
  const path = writeTranscript([
    humanEntry('依頼'),
    asstToolUseEntry('toolu_1', 'Skill', { skill: 'x' }),
    userToolResultEntry('toolu_1', 'Launching skill: x'),
    hostMetaEntry('Base directory for this skill: /x\n\n手順…'),
    asstTextEntry('最終回答'),
  ]);
  assert.deepEqual(readTranscript(path).map((t) => [t.role, t.content, t.turn_number]), [
    ['user', '依頼', 0],
    ['assistant', '最終回答', 2],
  ]);
  const groups = getLogicalTurnGroups(path);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].user.content, '依頼');
  assert.equal(groups[0].representative.index, 2);
  assert.equal(readLatestUserGroup(path).user.content, '依頼');
});

test('readTranscript: origin を持つ meta の行（別の会話から届いた発言）は、今までどおりターンの始まり', () => {
  const path = writeTranscript([
    humanEntry('依頼'),
    asstTextEntry('回答'),
    { type: 'user', isMeta: true, origin: { kind: 'peer', from: 'x' },
      message: { role: 'user', content: 'Another Claude session sent a message:\n本文\n\nThis came from another Claude session.' } },
    asstTextEntry('返事'),
  ]);
  assert.deepEqual(getLogicalTurnGroups(path).map((g) => [g.user.content, g.user.start]), [
    ['依頼', 'prompt'],
    ['Another Claude session sent a message:\n本文', 'unknown'],
  ]);
});

test('readTranscript: ターンの終わりに続けて届いた待ち入力（同じ promptIndex）は、1つの依頼にまとめる', () => {
  const queued = (text, promptIndex, id) => humanEntry(text,
    { promptSource: 'queued', promptId: id, turnPosition: { promptIndex, turnIndex: promptIndex } });
  const path = writeTranscript([
    humanEntry('前の依頼', { promptId: 'p0', turnPosition: { promptIndex: 8, turnIndex: 8 } }),
    asstTextEntry('前の回答'),
    queued('待っていた1通目', 9, 'p1'),
    { type: 'attachment', attachment: { type: 'hook_success', hookEvent: 'UserPromptSubmit', content: '' } },
    queued('待っていた2通目', 9, 'p2'),
    asstTextEntry('回答'),
    queued('別の番の入力', 10, 'p3'),
    asstTextEntry('次の回答'),
  ]);
  const turns = readTranscript(path);
  assert.deepEqual(turns.map((t) => [t.role, t.content, t.turn_number]), [
    ['user', '前の依頼', 0],
    ['assistant', '前の回答', 1],
    ['user', '待っていた1通目\n\n待っていた2通目', 2],
    ['assistant', '回答', 4],
    ['user', '別の番の入力', 5],
    ['assistant', '次の回答', 6],
  ]);
  assert.equal(turns[2].prompt_id, 'p1');
  assert.equal(getLogicalTurnGroups(path)[1].representative.index, 4);
});

test('readTranscript: promptIndex が違う・印が無い・間に本文がある user 行は、まとめない', () => {
  const at = (promptIndex) => ({ turnPosition: { promptIndex, turnIndex: promptIndex } });
  assert.deepEqual(readTranscript(writeTranscript([
    humanEntry('止められた依頼', at(1)), humanEntry('打ち直した依頼', at(2)), asstTextEntry('回答'),
  ])).map((t) => t.content), ['止められた依頼', '打ち直した依頼', '回答']);
  assert.deepEqual(readTranscript(writeTranscript([
    userEntry('印の無い行'), userEntry('印の無い行2'), asstTextEntry('回答'),
  ])).map((t) => t.content), ['印の無い行', '印の無い行2', '回答']);
  // 端末で打った命令の行（origin なし）は、同じ promptIndex を持っていても人の入力とまとめない
  assert.deepEqual(readTranscript(writeTranscript([
    { type: 'user', message: { role: 'user', content: '<local-command-stdout>x</local-command-stdout>' }, ...at(3) },
    humanEntry('依頼', at(3)), asstTextEntry('回答'),
  ])).map((t) => t.content), ['<local-command-stdout>x</local-command-stdout>', '依頼', '回答']);
});

test('sliceCurrentTurnEntries / sliceInFlightTurnEntries: host が書いた meta の行で区切らず、その前の道具も同じターンに含める', () => {
  const entries = [
    humanEntry('前の依頼'),
    asstTextEntry('前の回答'),
    humanEntry('今の依頼'),
    asstToolUseEntry('toolu_1', 'Read', { file_path: '/a' }),
    userToolResultEntry('toolu_1', 'before skill'),
    asstToolUseEntry('toolu_2', 'Skill', { skill: 'x' }),
    userToolResultEntry('toolu_2', 'Launching skill: x'),
    hostMetaEntry('skill の本文'),
    asstToolUseEntry('toolu_3', 'Write', { file_path: '/b' }),
    userToolResultEntry('toolu_3', 'after skill'),
  ];
  const inFlight = sliceInFlightTurnEntries(entries);
  assert.equal(inFlight[0].message.content, '今の依頼');
  assert.deepEqual(
    extractDetailBlocks(inFlight).filter((d) => d.kind === DETAIL_KIND.TOOL_INPUT).map((d) => d.tool_name),
    ['Read', 'Skill', 'Write'],
  );
  const done = sliceCurrentTurnEntries([...entries, asstTextEntry('最終回答')]);
  assert.equal(done[0].message.content, '今の依頼');
  assert.equal(done.length, 9);
});

// --- ADR 0075: Claude Code の機械インターフェース（claude -p）の行 ---

test('readTranscript: claude -p の依頼と割り込み入力は、TUI と同じ形で保存される (ADR 0075)', () => {
  const sdkUser = (text, extra = {}) => ({ type: 'user', entrypoint: 'sdk-cli', promptSource: 'sdk', turnOrigin: 'sdk',
    message: { role: 'user', content: text }, ...extra });
  // 実測した行: 割り込み入力の queued_command は origin を持たず、commandMode と delivery_id を持つ。
  const sdkQueued = (prompt, extra = {}) => ({ type: 'attachment', entrypoint: 'sdk-cli',
    attachment: { type: 'queued_command', prompt, commandMode: 'prompt', delivery_id: 'd1', hostsOwnTurn: true, ...extra } });
  const path = writeTranscript([
    sdkUser('最初の依頼'),
    asstToolUseEntry('toolu_1', 'Read', { file_path: '/a' }),
    sdkQueued('途中の追加'),
    userToolResultEntry('toolu_1', 'ok'),
    asstTextEntry('最終回答'),
    sdkUser('次の依頼'),
    asstTextEntry('次の回答'),
  ]);
  const turns = readTranscript(path);
  assert.equal(turns[0].content, '最初の依頼\n\n（作業の途中で届いた入力）\n途中の追加');
  assert.equal(turns[0].start, 'prompt');
  assert.deepEqual(turns.filter((t) => t.role === 'user').map((t) => t.start), ['prompt', 'prompt']);
});

test('readTranscript: origin を持たない queued_command は、claude -p の行（entrypoint sdk-）の時だけ依頼へ足す (ADR 0075)', () => {
  const noOrigin = { type: 'attachment', attachment: { type: 'queued_command', prompt: '印の無い入力', commandMode: 'prompt' } };
  const tui = readTranscript(writeTranscript([humanEntry('依頼'), noOrigin, asstTextEntry('回答')]));
  assert.equal(tui[0].content, '依頼', 'TUI の行は今までどおり足さない');
  const sdkNotification = { type: 'attachment', entrypoint: 'sdk-cli',
    attachment: { type: 'queued_command', prompt: '<task-notification>\n<status>completed</status>\n</task-notification>',
      commandMode: 'prompt', origin: { kind: 'task-notification' } } };
  const sdk = readTranscript(writeTranscript([humanEntry('依頼'), sdkNotification, asstTextEntry('回答')]));
  assert.equal(sdk[0].content, '依頼', 'origin を持つ完了通知は足さない');
});
