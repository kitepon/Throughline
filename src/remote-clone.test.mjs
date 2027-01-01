import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
// Remote terminal seat clones (docs/architecture/remote-ingest.md "Seat clones").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const bin = fileURLToPath(new URL('../bin/throughline.mjs', import.meta.url));
const CONFLICT = 'E_CLONE_SESSION_CONFLICT';

function withBox(fn) {
  const root = mkdtempSync(join(tmpdir(), 'tl-remote-clone-'));
  const home = join(root, 'memory');
  const env = { ...process.env, THROUGHLINE_HOME: home, HOME: root, USERPROFILE: root };
  delete env.THROUGHLINE_SESSION_KIND;
  const run = (args, input) => spawnSync(process.execPath, [bin, ...args], {
    cwd: root, env, encoding: 'utf8', input: input ? JSON.stringify(input) : '',
  });
  const dbPath = (botId) => join(home, 'remote-transcripts', `${createHash('sha256').update(botId).digest('hex')}.sqlite`);
  const dump = (botId) => {
    const db = new DatabaseSync(dbPath(botId), { readOnly: true });
    try {
      return ['sessions', 'bodies', 'details', 'remote_transcripts'].map((t) => db.prepare(`SELECT * FROM ${t}`).all());
    } finally { db.close(); }
  };
  try { return fn({ root, home, run, dbPath, dump }); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

const jsonl = (role, content) => `${JSON.stringify({ type: role, message: { role, content }, timestamp: '2026-12-01T00:00:00.000Z' })}\n`;
const turn = (text) => [
  jsonl('user', [{ type: 'text', text: `${text} question` }]),
  jsonl('assistant', [{ type: 'tool_use', id: `${text}-tool`, name: 'Bash', input: { command: `echo ${text}-L3` } }]),
  jsonl('user', [{ type: 'tool_result', tool_use_id: `${text}-tool`, content: `${text}-L3` }]),
  jsonl('assistant', [{ type: 'text', text: `${text} answer` }]),
];
function request(claudeSessionId, entries, { botId = 'bot-r', previous = [], ...extra } = {}) {
  return { botId, sessionName: botId, launchId: 'a'.repeat(32), claudeSessionId, entries,
    cursor: { claudeSessionId, offset: Buffer.byteLength([...previous, ...entries].join('')) }, ...extra };
}
const CLONE = { sessionKind: 'clone', cloneId: 'c1' };
const ready = (result) => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };
const code = (result) => { assert.equal(result.status, 1, result.stdout); return JSON.parse(result.stderr); };

test('--clone and the body must agree, and nothing is stored otherwise', () => withBox(({ home, run }) => {
  const entries = turn('X');
  for (const [flags, extra] of [
    [[], CLONE], [[], { cloneId: 'c1' }], [['--clone'], {}], [['--clone'], { sessionKind: 'clone' }], [['--clone'], { cloneId: 'c1' }],
    [['--clone'], { ...CLONE, parentSessionId: 'p' }], [['--clone'], { ...CLONE, forkId: 'f' }], [['--clone'], { ...CLONE, cloneId: ' ' }],
    [['--fork'], { sessionKind: 'fork', parentSessionId: 'p', cloneId: 'c1' }], [['--fork', '--clone'], CLONE],
  ]) {
    assert.equal(code(run(['remote-ingest', ...flags, '--json'], request('s', entries, extra))).code, 'E_REMOTE_INPUT', JSON.stringify([flags, extra]));
  }
  assert.equal(existsSync(home), false);
}));

test('a clone is stored, appended, kept out of handoff and read with detail --bot', () => withBox(({ run, dump }) => {
  ready(run(['remote-ingest', '--json'], request('main', turn('MAIN'))));
  const first = turn('CLONE');
  const second = turn('LATER');
  ready(run(['remote-ingest', '--clone', '--json'], request('s', first, CLONE)));
  ready(run(['remote-ingest', '--clone', '--json'], request('s', first, CLONE)));
  ready(run(['remote-ingest', '--clone', '--json'], request('s', second, { ...CLONE, previous: first })));
  const third = turn('PLAIN');
  ready(run(['remote-ingest', '--json'], request('s', third, { previous: [...first, ...second] })));
  const sessions = dump('bot-r')[0].filter((row) => row.session_kind === 'clone');
  assert.deepEqual(sessions.map((row) => row.clone_id), ['c1']);

  const handoff = ready(run(['remote-handoff-context', '--bot', 'bot-r', '--json']));
  assert.match(handoff.context, /MAIN answer/);
  assert.doesNotMatch(handoff.context, /CLONE|LATER|PLAIN/);

  const detail = run(['detail', '--clone', 'c1', '--bot', 'bot-r']);
  assert.equal(detail.status, 0, detail.stderr);
  for (const text of [/CLONE answer/, /LATER answer/, /PLAIN answer/, /CLONE-L3/]) assert.match(detail.stdout, text);
  assert.doesNotMatch(detail.stdout, /MAIN/);
  assert.doesNotMatch(run(['detail', '--clone', 'other', '--bot', 'bot-r']).stdout, /answer/);
  const otherBot = run(['detail', '--clone', 'c1', '--bot', 'bot-other']);
  assert.equal(otherBot.status, 0);
  assert.doesNotMatch(otherBot.stdout, /answer/);
  for (const args of [['--bot', 'bot-r'], ['12:00', '--bot', 'bot-r'], ['--clone', 'c1', '--bot'], ['--clone', 'c1', '--bot', 'bot-r', '--project', tmpdir()]]) {
    assert.equal(run(['detail', ...args]).status, 1, args.join(' '));
  }
}));

test('a session already stored as main, fork or another clone is refused with the store unchanged', () => withBox(({ run, dump }) => {
  const entries = turn('A');
  const more = turn('B');
  ready(run(['remote-ingest', '--json'], request('main', entries)));
  ready(run(['remote-ingest', '--fork', '--json'], request('fork', entries, { sessionKind: 'fork', parentSessionId: 'p' })));
  ready(run(['remote-ingest', '--clone', '--json'], request('clone', entries, CLONE)));
  const before = dump('bot-r');
  for (const [session, extra] of [['main', CLONE], ['fork', CLONE], ['clone', { ...CLONE, cloneId: 'c2' }]]) {
    for (const body of [request(session, entries, extra), request(session, more, { ...extra, previous: entries })]) {
      const error = code(run(['remote-ingest', '--clone', '--json'], body));
      assert.equal(error.code, CONFLICT, session);
      assert.equal(error.expectedCursor, undefined);
    }
  }
  assert.deepEqual(dump('bot-r'), before);
}));

test('a main row without bodies becomes a clone', () => withBox(({ run, dump }) => {
  const empty = [jsonl('system', 'nothing to show')];
  ready(run(['remote-ingest', '--json'], request('s', empty)));
  assert.equal(dump('bot-r')[1].length, 0);
  ready(run(['remote-ingest', '--clone', '--json'], request('s', turn('C'), { ...CLONE, previous: empty })));
  assert.deepEqual(dump('bot-r')[0].map((row) => [row.session_kind, row.clone_id]), [['clone', 'c1']]);
}));

test('detail --bot neither creates a missing store nor migrates an old one', () => withBox(({ home, run, dbPath }) => {
  const missing = run(['detail', '--clone', 'c1', '--bot', 'bot-r']);
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(existsSync(home), false);

  mkdirSync(join(home, 'remote-transcripts'), { recursive: true });
  const db = new DatabaseSync(dbPath('bot-r'));
  db.exec('CREATE TABLE sessions (session_id TEXT PRIMARY KEY, project_path TEXT); PRAGMA user_version = 14');
  db.close();
  const bytes = readFileSync(dbPath('bot-r'));
  const old = run(['detail', '--clone', 'c1', '--bot', 'bot-r']);
  assert.equal(old.status, 0, old.stderr);
  assert.deepEqual(readFileSync(dbPath('bot-r')), bytes);
  assert.equal(readdirSync(join(home, 'remote-transcripts')).length, 1);
}));
