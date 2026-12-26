import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createCaptureCursorSchema } from './db.mjs';

import {
  buildDetailRowsFromActiveTurns,
  buildBodyRowsFromActiveTurns,
  buildCodexThroughlineSessionId,
  captureCodexRolloutToDb,
  codexSessionIdToThreadId,
} from './codex-capture.mjs';
import { buildHandoffRecord } from './handoff-record.mjs';
import { toThroughlineHandoffBlock } from './codex-handoff.mjs';

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      project_path TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      merged_into TEXT
    );
    CREATE TABLE skeletons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      origin_session_id TEXT,
      turn_number INTEGER NOT NULL,
      role TEXT NOT NULL,
      summary TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE bodies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      origin_session_id TEXT NOT NULL,
      turn_number INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      token_count INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE details (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      origin_session_id TEXT,
      turn_number INTEGER,
      tool_name TEXT NOT NULL,
      input_text TEXT,
      output_text TEXT,
      token_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      kind TEXT,
      source_id TEXT
    );
  `);
  createCaptureCursorSchema(db);
  return db;
}

test('buildCodexThroughlineSessionId: namespaces Codex thread ids', () => {
  assert.equal(
    buildCodexThroughlineSessionId('019dfaba-f87e-7f41-a144-d5ca7c6dd7f9'),
    'codex:019dfaba-f87e-7f41-a144-d5ca7c6dd7f9',
  );
  assert.equal(
    codexSessionIdToThreadId('codex:019dfaba-f87e-7f41-a144-d5ca7c6dd7f9'),
    '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9',
  );
});

test('buildBodyRowsFromActiveTurns: groups roles and preserves developer injected memory', () => {
  const sessionId = buildCodexThroughlineSessionId('019dfaba-f87e-7f41-a144-d5ca7c6dd7f9');
  const rows = buildBodyRowsFromActiveTurns(
    [
      {
        messages: [
          { role: 'user', text: 'first request', time: '2026-05-06T00:00:01.000Z' },
          { role: 'assistant', text: 'first answer', time: '2026-05-06T00:00:02.000Z' },
        ],
      },
      {
        messages: [
          {
            role: 'developer',
            text: '## Throughline: Active Work Context\nactive memory',
            time: '2026-05-06T00:00:03.000Z',
          },
        ],
      },
    ],
    { sessionId, now: 1 },
  );

  assert.deepEqual(
    rows.map((row) => [row.turnNumber, row.role, row.text]),
    [
      [1, 'user', 'first request'],
      [1, 'assistant', 'first answer'],
      [2, 'developer', '## Throughline: Active Work Context\nactive memory'],
    ],
  );
  assert.equal(rows[0].originSessionId, sessionId);
  assert.equal(rows[0].createdAt, Date.parse('2026-05-06T00:00:01.000Z'));
});

test('buildDetailRowsFromActiveTurns: stores Codex function call input and output', () => {
  const sessionId = buildCodexThroughlineSessionId('019dfaba-f87e-7f41-a144-d5ca7c6dd7f9');
  const rows = buildDetailRowsFromActiveTurns(
    [
      {
        messages: [{ role: 'assistant', text: 'I will inspect files' }],
        details: [
          {
            kind: 'tool_input',
            tool_name: 'exec_command',
            source_id: 'call_123',
            input_text: '{"cmd":"rtk rg TODO"}',
            output_text: null,
            time: '2026-05-06T00:00:02.000Z',
          },
          {
            kind: 'tool_output',
            tool_name: 'exec_command',
            source_id: 'call_123:output',
            input_text: null,
            output_text: 'TODO item\n',
            time: '2026-05-06T00:00:03.000Z',
          },
        ],
      },
    ],
    { sessionId, now: 1 },
  );

  assert.deepEqual(
    rows.map((row) => [
      row.turnNumber,
      row.kind,
      row.toolName,
      row.sourceId,
      row.inputText,
      row.outputText,
    ]),
    [
      [1, 'tool_input', 'exec_command', 'call_123', '{"cmd":"rtk rg TODO"}', null],
      [1, 'tool_output', 'exec_command', 'call_123:output', null, 'TODO item\n'],
    ],
  );
  assert.equal(rows[0].createdAt, Date.parse('2026-05-06T00:00:02.000Z'));
});

test('captureCodexRolloutToDb: rebuilds namespaced Codex session from active rollout turns', () => {
  const db = makeDb();
  const home = mkdtempSync(join(tmpdir(), 'tl-codex-home-'));
  const project = mkdtempSync(join(tmpdir(), 'tl-codex-project-'));
  const threadId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
  try {
    writeRollout(home, {
      id: threadId,
      cwd: project,
      events: [
        event('user_message', { message: 'keep request' }),
        event('task_started'),
        responseItem({
          type: 'function_call',
          name: 'exec_command',
          arguments: '{"cmd":"rtk pwd"}',
          call_id: 'call_keep',
        }),
        responseItem({
          type: 'function_call_output',
          call_id: 'call_keep',
          output: 'Output:\n/tmp/project\n',
        }),
        event('agent_message', { message: 'keep answer' }),
        event('task_complete'),
        event('user_message', { message: 'rolled back request' }),
        event('task_started'),
        event('agent_message', { message: 'rolled back answer' }),
        event('task_complete'),
        event('thread_rolled_back', { num_turns: 1 }),
        responseItem({
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: '## Throughline Trim Memory Preview\nmemory' }],
        }),
      ],
    });

    const result = captureCodexRolloutToDb(db, {
      threadId,
      codexHome: home,
      projectPath: project,
      now: 1234,
    });

    assert.equal(result.status, 'captured');
    assert.equal(result.sessionId, `codex:${threadId}`);
    assert.equal(result.capturedTurns, 1);
    assert.equal(result.capturedRows, 2);
    assert.equal(result.capturedDetails, 2);

    const rows = db
      .prepare('SELECT session_id, origin_session_id, turn_number, role, text FROM bodies ORDER BY id')
      .all();
    assert.deepEqual(
      rows.map((row) => [row.session_id, row.origin_session_id, row.turn_number, row.role, row.text]),
      [
        [`codex:${threadId}`, `codex:${threadId}`, 1, 'user', 'keep request'],
        [`codex:${threadId}`, `codex:${threadId}`, 1, 'assistant', 'keep answer'],
      ],
    );
    assert.equal(rows.some((row) => row.text.includes('rolled back')), false);

    const details = db
      .prepare(
        'SELECT turn_number, kind, tool_name, source_id, input_text, output_text FROM details ORDER BY id',
      )
      .all();
    assert.deepEqual(
      details.map((row) => [
        row.turn_number,
        row.kind,
        row.tool_name,
        row.source_id,
        row.input_text,
        row.output_text,
      ]),
      [
        [1, 'tool_input', 'exec_command', 'call_keep', '{"cmd":"rtk pwd"}', null],
        [1, 'tool_output', 'exec_command', 'call_keep:output', null, 'Output:\n/tmp/project\n'],
      ],
    );

    const record = buildHandoffRecord(db, { sessionId: `codex:${threadId}` });
    assert.equal(record.source.adapter, 'codex');
    const block = toThroughlineHandoffBlock(record, { hostMode: 'codex-primary' });
    assert.equal(block.data.sourceAgent, 'codex');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('captureCodexRolloutToDb: Codex 0.151 response_item会話を取り込み旧event_msgとの重複を除く', () => {
  const db = makeDb();
  const home = mkdtempSync(join(tmpdir(), 'tl-codex-home-'));
  const project = mkdtempSync(join(tmpdir(), 'tl-codex-project-'));
  const threadId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
  try {
    writeRollout(home, {
      id: threadId,
      cwd: project,
      events: [
        event('task_started'),
        responseItem({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'current request' }],
        }),
        responseItem({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'current answer' }],
        }),
        event('task_complete'),
        event('user_message', { message: 'dual request' }),
        event('task_started'),
        responseItem({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'dual request' }],
        }),
        event('agent_message', { message: 'dual answer' }),
        responseItem({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'dual answer' }],
        }),
        event('task_complete'),
      ],
    });

    const result = captureCodexRolloutToDb(db, {
      threadId,
      codexHome: home,
      projectPath: project,
      now: 1234,
    });

    assert.equal(result.capturedTurns, 2);
    assert.equal(result.capturedRows, 4);
    assert.deepEqual(
      db.prepare('SELECT turn_number, role, text FROM bodies ORDER BY id').all().map((row) => ({ ...row })),
      [
        { turn_number: 1, role: 'user', text: 'current request' },
        { turn_number: 1, role: 'assistant', text: 'current answer' },
        { turn_number: 2, role: 'user', text: 'dual request' },
        { turn_number: 2, role: 'assistant', text: 'dual answer' },
      ],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('captureCodexRolloutToDb: second capture removes stale rows from previous active tail', () => {
  const db = makeDb();
  const home = mkdtempSync(join(tmpdir(), 'tl-codex-home-'));
  const project = mkdtempSync(join(tmpdir(), 'tl-codex-project-'));
  const threadId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
  try {
    const rollout = writeRollout(home, {
      id: threadId,
      cwd: project,
      events: [
        event('user_message', { message: 'stable request' }),
        event('task_started'),
        event('agent_message', { message: 'stable answer' }),
        event('task_complete'),
        event('user_message', { message: 'old tail request' }),
        event('task_started'),
        event('agent_message', { message: 'old tail answer' }),
        event('task_complete'),
      ],
    });

    captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project, now: 1 });
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM bodies').get().c, 4);

    writeRolloutRows(rollout, [
      sessionMeta(threadId, project),
      event('user_message', { message: 'stable request' }),
      event('task_started'),
      event('agent_message', { message: 'stable answer' }),
      event('task_complete'),
      event('user_message', { message: 'old tail request' }),
      event('task_started'),
      event('agent_message', { message: 'old tail answer' }),
      event('task_complete'),
      event('thread_rolled_back', { num_turns: 1 }),
    ]);

    captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project, now: 2 });

    const texts = db.prepare('SELECT text FROM bodies ORDER BY id').all().map((row) => row.text);
    assert.deepEqual(texts, ['stable request', 'stable answer']);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('Desktopのcustom tool callと複数ブロックの結果をL3へ保存する', () => {
  const db = makeDb();
  const home = mkdtempSync(join(tmpdir(), 'tl-codex-custom-'));
  const project = mkdtempSync(join(tmpdir(), 'tl-codex-project-'));
  const threadId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
  try {
    const output = [{ type: 'text', text: '処理結果' }, { type: 'text', text: '検証完了' }];
    writeRollout(home, { id: threadId, cwd: project, events: [
      event('task_started'), event('user_message', { message: '作業を続ける' }),
      responseItem({ type: 'custom_tool_call', call_id: 'custom-1', name: 'exec', input: 'await tools.exec_command({cmd:"pwd"})' }),
      responseItem({ type: 'custom_tool_call_output', call_id: 'custom-1', output }), event('task_complete'),
    ] });
    const captured = captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project });
    assert.equal(captured.capturedDetails, 2);
    const rows = db.prepare('SELECT kind, tool_name, input_text, output_text FROM details ORDER BY id').all();
    assert.equal(rows[0].kind, 'tool_input'); assert.equal(rows[0].tool_name, 'exec');
    assert.ok(rows[0].input_text.includes('exec_command'));
    assert.equal(rows[1].kind, 'tool_output'); assert.equal(rows[1].tool_name, 'exec');
    assert.deepEqual(JSON.parse(rows[1].output_text), output);
  } finally {
    db.close(); rmSync(home, { recursive: true, force: true }); rmSync(project, { recursive: true, force: true });
  }
});

test('codex-capture CLI captures an explicit Codex thread as JSON', () => {
  const home = mkdtempSync(join(tmpdir(), 'tl-codex-home-'));
  const userHome = mkdtempSync(join(tmpdir(), 'tl-user-home-'));
  const project = mkdtempSync(join(tmpdir(), 'tl-codex-project-'));
  const threadId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
  try {
    writeRollout(home, {
      id: threadId,
      cwd: project,
      events: [
        event('user_message', { message: 'cli request' }),
        event('task_started'),
        event('agent_message', { message: 'cli answer' }),
        event('task_complete'),
      ],
    });

    const result = spawnSync(
      process.execPath,
      [
        join(process.cwd(), 'bin/throughline.mjs'),
        'codex-capture',
        '--json',
        '--codex-thread-id',
        threadId,
        '--codex-home',
        home,
      ],
      {
        cwd: project,
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: userHome,
          USERPROFILE: userHome,
        },
      },
    );

    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.status, 'captured');
    assert.equal(output.sessionId, `codex:${threadId}`);
    assert.equal(output.capturedTurns, 1);
    assert.equal(output.capturedRows, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(userHome, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('同じ会話の再captureはL1を保持し、ユーザー本文が変わったターンのL1だけを除く', () => {
  const db = makeDb();
  const home = mkdtempSync(join(tmpdir(), 'tl-codex-l1-'));
  const project = mkdtempSync(join(tmpdir(), 'tl-codex-project-'));
  const threadId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
  const sessionId = `codex:${threadId}`;
  try {
    const events = request => [event('user_message', { message: request }), event('task_started'),
      event('agent_message', { message: '応答' }), event('task_complete')];
    const rollout = writeRollout(home, { id: threadId, cwd: project, events: events('依頼') });
    captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project });
    db.prepare('INSERT INTO skeletons (session_id, origin_session_id, turn_number, role, summary, created_at) VALUES (?, ?, 1, ?, ?, 1)')
      .run(sessionId, sessionId, 'assistant', '保存済み要約');
    captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project });
    assert.equal(db.prepare('SELECT summary FROM skeletons').get()?.summary, '保存済み要約');
    writeRolloutRows(rollout, [sessionMeta(threadId, project), ...events('変更後の依頼')]);
    captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project });
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM skeletons').get().c, 0);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

// 本物の schema と同じく、同じ source_id の2件目を INSERT OR IGNORE が捨てる DB。
function makeDbWithSourceIndex() {
  const db = makeDb();
  db.exec(`CREATE UNIQUE INDEX uq_details_source
             ON details(session_id, origin_session_id, source_id) WHERE source_id IS NOT NULL`);
  return db;
}

function detailSnapshot(db) {
  return db
    .prepare(
      `SELECT origin_session_id, turn_number, tool_name, input_text, output_text, token_count,
              created_at, kind, source_id
         FROM details ORDER BY id`,
    )
    .all();
}

function toolCall(callId, input, output) {
  return [
    responseItem({ type: 'function_call', call_id: callId, name: 'shell', arguments: input }),
    responseItem({ type: 'function_call_output', call_id: callId, output }),
  ];
}

test('同じ会話の再captureは、変わっていないL3の行を書き直さず、増えた行だけを足す', () => {
  const db = makeDbWithSourceIndex();
  const home = mkdtempSync(join(tmpdir(), 'tl-codex-incr-'));
  const project = mkdtempSync(join(tmpdir(), 'tl-codex-project-'));
  const threadId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
  try {
    const head = [
      event('task_started'), event('user_message', { message: '作業を続ける' }),
      ...toolCall('call-1', '{"cmd":"pwd"}', '/work'),
      ...toolCall('call-2', '{"cmd":"ls"}', 'a\nb'),
    ];
    const rollout = writeRollout(home, { id: threadId, cwd: project, events: head });
    const first = captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project, now: 1 });
    assert.deepEqual([first.keptDetails, first.writtenDetails, first.removedDetails], [0, 4, 0]);
    const idsBefore = db.prepare('SELECT id FROM details ORDER BY id').all().map((row) => row.id);

    // 道具をもう1回使った後の hook。前の4行はそのまま残り、2行だけ増える。
    writeRolloutRows(rollout, [sessionMeta(threadId, project), ...head, ...toolCall('call-3', '{"cmd":"date"}', 'now')]);
    const second = captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project, now: 2 });
    assert.deepEqual([second.keptDetails, second.writtenDetails, second.removedDetails], [4, 2, 0]);
    const idsAfter = db.prepare('SELECT id FROM details ORDER BY id').all().map((row) => row.id);
    assert.deepEqual(idsAfter.slice(0, 4), idsBefore);
    assert.equal(idsAfter.length, 6);
    assert.ok(idsAfter[4] > idsBefore[3]);

    // 何も増えていない hook は、L3 を1行も書かない。
    const third = captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project, now: 3 });
    assert.deepEqual([third.keptDetails, third.writtenDetails, third.removedDetails], [6, 0, 0]);
    assert.deepEqual(db.prepare('SELECT id FROM details ORDER BY id').all().map((row) => row.id), idsAfter);
  } finally {
    db.close(); rmSync(home, { recursive: true, force: true }); rmSync(project, { recursive: true, force: true });
  }
});

test('L3の再captureは、どの変わり方でも、全部入れ直した時と同じ中身と並びになる', () => {
  const threadId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
  const turn = (message, ...items) => [
    event('task_started'), event('user_message', { message }), ...items.flat(), event('task_complete'),
  ];
  const orphanOutput = (output) => responseItem({ type: 'function_call_output', output });
  const base = [
    ...turn('1つ目', toolCall('call-1', '{"cmd":"pwd"}', '/work'), [orphanOutput('aaaa')]),
    ...turn('2つ目', toolCall('call-2', '{"cmd":"ls"}', 'file-a'), toolCall('call-3', '{"cmd":"date"}', 'now')),
  ];
  const cases = {
    // 末尾へ足されただけ。前の6行は残る。
    '末尾へ行が増えた': { next: [...base, ...turn('3つ目', toolCall('call-4', '{"cmd":"id"}', 'kite'))], kept: 7 },
    // 同じ source_id・同じ長さで、本文だけが違う。その行から後ろを入れ直す。
    '途中の行の本文が同じ長さで変わった': {
      next: [
        ...turn('1つ目', toolCall('call-1', '{"cmd":"pwd"}', '/WORK'), [orphanOutput('aaaa')]),
        ...turn('2つ目', toolCall('call-2', '{"cmd":"ls"}', 'file-a'), toolCall('call-3', '{"cmd":"date"}', 'now')),
      ],
      kept: 1,
    },
    // source_id の無い行は、本文でしか区別できない。
    'source_idの無い行の本文が変わった': {
      next: [
        ...turn('1つ目', toolCall('call-1', '{"cmd":"pwd"}', '/work'), [orphanOutput('bbbb')]),
        ...turn('2つ目', toolCall('call-2', '{"cmd":"ls"}', 'file-a'), toolCall('call-3', '{"cmd":"date"}', 'now')),
      ],
      kept: 2,
    },
    // 出力が後から届いた（NULL だった所へ入る形ではなく、行が増える）。
    '途中へ行が差し込まれた': {
      next: [
        ...turn('1つ目', toolCall('call-1', '{"cmd":"pwd"}', '/work'), toolCall('call-1b', '{"cmd":"x"}', 'y'), [orphanOutput('aaaa')]),
        ...turn('2つ目', toolCall('call-2', '{"cmd":"ls"}', 'file-a'), toolCall('call-3', '{"cmd":"date"}', 'now')),
      ],
      kept: 2,
    },
    // rollback で最後のターンが消えた。
    '最後のターンが巻き戻された': { next: [...base, event('thread_rolled_back', { num_turns: 1 })], kept: 3 },
    // 同じ call_id がもう一度出た。2件目は捨てられるので、並びは変わらない。
    '同じsource_idがもう一度出た': {
      next: [
        ...turn('1つ目', toolCall('call-1', '{"cmd":"pwd"}', '/work'), [orphanOutput('aaaa')]),
        ...turn('2つ目', toolCall('call-2', '{"cmd":"ls"}', 'file-a'), toolCall('call-2', '{"cmd":"ls"}', 'file-a'),
          toolCall('call-3', '{"cmd":"date"}', 'now')),
      ],
      kept: 7,
    },
    '全部無くなった': { next: [...turn('1つ目')], kept: 0 },
  };

  for (const [name, { next, kept }] of Object.entries(cases)) {
    const home = mkdtempSync(join(tmpdir(), 'tl-codex-incr-'));
    const project = mkdtempSync(join(tmpdir(), 'tl-codex-project-'));
    const db = makeDbWithSourceIndex();
    const fresh = makeDbWithSourceIndex();
    try {
      const rollout = writeRollout(home, { id: threadId, cwd: project, events: base });
      captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project, now: 1 });
      assert.equal(detailSnapshot(db).length, 7, name);

      writeRolloutRows(rollout, [sessionMeta(threadId, project), ...next]);
      const again = captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project, now: 2 });
      captureCodexRolloutToDb(fresh, { threadId, codexHome: home, projectPath: project, now: 2 });

      assert.deepEqual(detailSnapshot(db), detailSnapshot(fresh), name);
      assert.equal(again.keptDetails, kept, name);
    } finally {
      db.close(); fresh.close();
      rmSync(home, { recursive: true, force: true }); rmSync(project, { recursive: true, force: true });
    }
  }
});

test('rolloutに時刻の無いL3の行は、再captureしても最初に取り込んだ時刻のまま残る', () => {
  const db = makeDbWithSourceIndex();
  const home = mkdtempSync(join(tmpdir(), 'tl-codex-incr-'));
  const project = mkdtempSync(join(tmpdir(), 'tl-codex-project-'));
  const threadId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
  try {
    const untimed = { type: 'response_item', payload: { type: 'function_call', call_id: 'call-1', name: 'shell', arguments: '{}' } };
    writeRollout(home, { id: threadId, cwd: project, events: [
      event('task_started'), event('user_message', { message: '作業を続ける' }), untimed,
    ] });
    captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project, now: 1000 });
    const again = captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project, now: 2000 });
    assert.equal(again.keptDetails, 1);
    assert.equal(db.prepare('SELECT created_at FROM details').get().created_at, 1000);
  } finally {
    db.close(); rmSync(home, { recursive: true, force: true }); rmSync(project, { recursive: true, force: true });
  }
});

test('L2の再captureは、どの変わり方でも、全部入れ直した時と同じ中身と並びになり、変わらない先頭の行は書き直さない', () => {
  const threadId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
  const turn = (message, answer) => [
    event('task_started'), event('user_message', { message }), event('agent_message', { message: answer }), event('task_complete'),
  ];
  const base = [...turn('一つ目', '答え1'), ...turn('二つ目', '答え2')];
  const cases = {
    '末尾へターンが増えた': { next: [...base, ...turn('三つ目', '答え3')], kept: 4 },
    '途中の本文が変わった': { next: [...turn('一つ目', '答え1改'), ...turn('二つ目', '答え2')], kept: 1 },
    '最後のターンが巻き戻された': { next: [...base, event('thread_rolled_back', { num_turns: 1 })], kept: 2 },
    '全部無くなった': { next: [event('task_started'), event('task_complete')], kept: 0 },
  };
  const bodies = (db) => db.prepare(
    'SELECT origin_session_id, turn_number, role, text, token_count, created_at FROM bodies ORDER BY id',
  ).all().map((row) => ({ ...row }));
  for (const [name, { next, kept }] of Object.entries(cases)) {
    const home = mkdtempSync(join(tmpdir(), 'tl-codex-incr-'));
    const project = mkdtempSync(join(tmpdir(), 'tl-codex-project-'));
    const db = makeDbWithSourceIndex();
    const fresh = makeDbWithSourceIndex();
    try {
      const rollout = writeRollout(home, { id: threadId, cwd: project, events: base });
      captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project, now: 1 });
      const idsBefore = db.prepare('SELECT id FROM bodies ORDER BY id').all().map((row) => row.id);
      assert.equal(idsBefore.length, 4, name);

      writeRolloutRows(rollout, [sessionMeta(threadId, project), ...next]);
      captureCodexRolloutToDb(db, { threadId, codexHome: home, projectPath: project, now: 2 });
      captureCodexRolloutToDb(fresh, { threadId, codexHome: home, projectPath: project, now: 2 });

      assert.deepEqual(bodies(db), bodies(fresh), name);
      const idsAfter = db.prepare('SELECT id FROM bodies ORDER BY id').all().map((row) => row.id);
      assert.deepEqual(idsAfter.slice(0, kept), idsBefore.slice(0, kept), name);
    } finally {
      db.close(); fresh.close();
      rmSync(home, { recursive: true, force: true }); rmSync(project, { recursive: true, force: true });
    }
  }
});

test('rolloutの場所のヒントは、CODEX_HOME/sessions の中のその thread の rollout だけを受け入れる', () => {
  const threadId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
  const home = mkdtempSync(join(tmpdir(), 'tl-codex-hint-'));
  const outside = mkdtempSync(join(tmpdir(), 'tl-codex-outside-'));
  const project = mkdtempSync(join(tmpdir(), 'tl-codex-project-'));
  const db = makeDbWithSourceIndex();
  try {
    const rollout = writeRollout(home, { id: threadId, cwd: project, events: [
      event('task_started'), event('user_message', { message: '本物' }), event('task_complete'),
    ] });
    const name = basename(rollout);
    // sessions の外に、同じ名前で別の中身の rollout を置く。
    const forged = join(outside, name);
    writeRolloutRows(forged, [sessionMeta(threadId, project), event('task_started'), event('user_message', { message: '偽物' }), event('task_complete')]);
    // sessions の中から外への symlink。
    const link = join(home, 'sessions', '2026', '05', '06', 'rollout-2026-05-06T09-40-50-019dfaba-f87e-7f41-a144-d5ca7c6dd7f8.jsonl');
    if (process.platform !== 'win32') symlinkSync(forged, link); // creating a symlink needs a privilege on Windows
    const hints = {
      accepted: [rollout],
      outside: [forged, '本物'],
      traversal: [join(home, 'sessions', '..', '..', basename(outside), name), '本物'],
      symlinkOut: [link, '本物'],
      otherThread: [link.replace('f8.jsonl', 'f9.jsonl'), '本物'],
      notAString: [{ path: rollout }, '本物'],
    };
    for (const [label, [hint]] of Object.entries(hints)) {
      const fresh = makeDbWithSourceIndex();
      try {
        const result = captureCodexRolloutToDb(fresh, { threadId, codexHome: home, projectPath: project, rolloutPathHint: hint });
        assert.equal(result.status, 'captured', label);
        assert.equal(realpathSync(result.rolloutPath), realpathSync(rollout), label);
        assert.match(fresh.prepare('SELECT text FROM bodies').get().text, /本物/, label);
      } finally {
        fresh.close();
      }
    }
  } finally {
    db.close();
    for (const dir of [home, outside, project]) rmSync(dir, { recursive: true, force: true });
  }
});

test('カーソルを使う増分captureは、どの切り方・変わり方でも、毎回全部入れ直した時と同じDBになる', () => {
  const threadId = '019dfaba-f87e-7f41-a144-d5ca7c6dd7f9';
  const turn = (n, extra = []) => [
    event('task_started'), event('user_message', { message: `依頼${n} \uFFFD` }), // U+FFFD is ordinary text: real rollouts carry it and the cursor must still be used
    ...toolCall(`call-${n}a`, `{"cmd":"echo ${n}"}`, `out${n}`), ...extra,
    responseItem({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `答え${n}` }] }),
    event('task_complete'),
  ];
  const rollback = [event('thread_rolled_back', { num_turns: 1 })];
  const steps = [
    { rows: [...turn(1)] }, { rows: [...turn(1), ...turn(2)] },
    { rows: [...turn(1), ...turn(2), ...turn(3)], partial: true },
    { rows: [...turn(1), ...turn(2), ...turn(3), ...turn(4)] },
    { rows: [...turn(1), ...turn(2), ...turn(3), ...turn(4)] },
    { rows: [...turn(1), ...turn(2), ...turn(3), ...turn(4), ...rollback, ...turn(5)] },
    { rows: [...turn(1), ...turn(2), ...turn(3), ...turn(4), ...rollback, ...turn(5), ...turn(6)] },
    { rows: [...turn(1), ...turn(2)] }, // shrink
    { rows: [...turn(1), ...turn(2), ...turn(7), ...turn(8)] },
    { rows: [...turn(9), ...turn(2), ...turn(7), ...turn(8)] }, // head replaced
    { rows: [...turn(9), ...turn(2), ...turn(7), ...turn(8), ...turn(10)] },
    { rows: [...turn(9), ...turn(2), ...turn(7), ...turn(8), ...turn(10), { timestamp: '2026-05-06T00:40:53.000Z', type: 'compacted', payload: { message: '', replacement_history: [] } }, ...turn(11)] },
  ];
  const snapshot = (db) => ({
    bodies: db.prepare('SELECT origin_session_id, turn_number, role, text, token_count, created_at FROM bodies ORDER BY id').all(),
    details: detailSnapshot(db),
    skeletons: db.prepare('SELECT turn_number, role, summary FROM skeletons ORDER BY id').all(),
  });
  const home = mkdtempSync(join(tmpdir(), 'tl-codex-cursor-'));
  const project = mkdtempSync(join(tmpdir(), 'tl-codex-project-'));
  const incr = makeDbWithSourceIndex();
  let cursorUsed = 0;
  let tailParses = 0;
  try {
    const rollout = writeRollout(home, { id: threadId, cwd: project, events: [] });
    for (const [index, step] of steps.entries()) {
      const rows = [sessionMeta(threadId, project), ...step.rows];
      if (step.partial) {
        // a hook can fire while the last line is still being written
        writeFileSync(rollout, rows.map((row) => JSON.stringify(row)).join('\n') + '\n{"timestamp":"2026-05-06T00:40:5');
      } else {
        writeRolloutRows(rollout, rows);
      }
      const got = captureCodexRolloutToDb(incr, { threadId, codexHome: home, projectPath: project, now: 5 });
      const full = makeDbWithSourceIndex();
      const want = captureCodexRolloutToDb(full, { threadId, codexHome: home, projectPath: project, now: 5 });
      assert.deepEqual(snapshot(incr), snapshot(full), `step ${index}`);
      assert.equal(got.capturedTurns, want.capturedTurns, `step ${index} turns`);
      assert.equal(got.capturedRows, want.capturedRows, `step ${index} rows`);
      assert.equal(got.capturedDetails, want.capturedDetails, `step ${index} details`);
      const cursor = incr.prepare('SELECT byte_offset FROM codex_capture_cursor').get();
      if (cursor && cursor.byte_offset > 0) cursorUsed += 1;
      if (got.parsedRollout?.tailOnly) tailParses += 1;
      full.close();
    }
    assert.ok(tailParses >= 3, 'the tail parse must run for plain appends');
    assert.ok(cursorUsed >= 5, 'the cursor must actually be written and used');
  } finally {
    incr.close(); rmSync(home, { recursive: true, force: true }); rmSync(project, { recursive: true, force: true });
  }
});

function writeRollout(home, { id, cwd, events }) {
  const dir = join(home, 'sessions', '2026', '05', '06');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-2026-05-06T09-40-50-${id}.jsonl`);
  writeRolloutRows(path, [sessionMeta(id, cwd), ...events]);
  return path;
}

function writeRolloutRows(path, rows) {
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

function sessionMeta(id, cwd) {
  return {
    timestamp: '2026-05-06T00:40:50.000Z',
    type: 'session_meta',
    payload: {
      id,
      timestamp: '2026-05-06T00:40:50.000Z',
      cwd,
      source: 'vscode',
      cli_version: '0.128.0-alpha.1',
    },
  };
}

function event(type, payload = {}) {
  return {
    timestamp: '2026-05-06T00:40:51.000Z',
    type: 'event_msg',
    payload: {
      type,
      ...payload,
    },
  };
}

function responseItem(payload) {
  return {
    timestamp: '2026-05-06T00:40:52.000Z',
    type: 'response_item',
    payload,
  };
}
