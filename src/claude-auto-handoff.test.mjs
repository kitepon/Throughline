import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  requestClaudeAutoHandoff,
  stopClaudeTurnForHandoff as stopClaudeTurnForHandoffActual,
  completeClaudeTurnWithoutHandoff,
  acceptClaudeAutoContinuation,
  runClaudeAutoHandoffWorker as runClaudeAutoHandoffWorkerActual,
  launchClaudeAutoHandoffWorker,
  readClaudeAutoHandoff,
  listClaudeAutoHandoffs,
  publicClaudeAutoHandoff,
  claudeContinuationInput,
  readFinishedTurnMark,
  requestClaudeDesktopOpen,
  runClaudeDesktopOpen,
  findClaudeAutoContinuationSource,
  resolveClaudeAutoHandoffSuccessor,
  isAitermSeatConversation,
  redirectClaudeHandedOffPrompt,
  readRunningBackgroundTasks,
} from './claude-auto-handoff.mjs';
import { parseAutoHandoffArgs } from './cli/auto-handoff.mjs';
import { backfillBodies } from './turn-backfill.mjs';
const runClaudeAutoHandoffWorker = (sessionId, options) => runClaudeAutoHandoffWorkerActual(sessionId, { platform: 'linux', ...options });
const stopClaudeTurnForHandoff = args => stopClaudeTurnForHandoffActual({ waitTimeoutMs: 0, ...args });

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(REPO_ROOT, 'bin', 'throughline.mjs');
const SESSION = '0f3a6c1e-7b2d-4e5f-9a81-3c4d5e6f7a8b';
const SUCCESSOR = 'a41a97ae-6b2a-421b-b2d5-1a0b07988d06';
// Desktop へ移す処理は、利用者が有効にした時だけ動く（ADR 0051）。移す処理の試験は、Desktop から始まった会話の後継だけ移す設定で流す。
const OPEN = { THROUGHLINE_AUTO_HANDOFF_OPEN: 'origin' };
const ENABLED = { enabled: true, projects: [] };

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tl-claude-auto-'));
  const finish = () => rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  let result;
  try { result = fn(dir); }
  catch (error) { finish(); throw error; }
  if (result && typeof result.then === 'function') return result.finally(finish);
  finish();
  return result;
}

function makeBatonDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE handoff_batons (project_path TEXT PRIMARY KEY, session_id TEXT NOT NULL, created_at INTEGER NOT NULL)');
  return db;
}

const user = (text, timestamp, extra = {}) => ({ type: 'user', timestamp, ...extra, message: { role: 'user', content: text } });
const assistant = (text, timestamp, model = 'claude-fable-5-1') =>
  ({ type: 'assistant', timestamp, message: { role: 'assistant', model, content: [{ type: 'text', text }] } });
const toolUse = (id, name, input = {}) =>
  ({ type: 'assistant', message: { role: 'assistant', model: 'claude-fable-5-1', content: [{ type: 'tool_use', id, name, input }] } });
const toolResult = (id, text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
const jsonl = entries => entries.map(entry => JSON.stringify(entry)).join('\n') + '\n';

function request(dir, overrides = {}) {
  const db = overrides.db ?? makeBatonDb();
  const result = requestClaudeAutoHandoff({
    payload: { session_id: SESSION, trigger: 'auto', cwd: '/work/app', transcript_path: overrides.transcriptPath ?? null,
      ...overrides.payload },
    env: overrides.env ?? {}, config: overrides.config ?? ENABLED, openDb: () => db, dir, now: overrides.now ?? 1_000,
    // 試験の project は POSIX の書き方（/work/app）。Windows の CI でも同じ値で比べる
    platform: overrides.platform ?? 'linux',
    spawn: overrides.spawn ?? (() => assert.fail('must not read the sign-in state')),
  });
  return { result, db };
}

test('PreCompact: 会話が別の project へ移っている時は、移った先で有効かどうかを決める（Claude Desktop）', () => withDir(dir => {
  // Desktop は「フォルダなし」で始めた会話を後から project へ移す。CLAUDE_PROJECT_DIR は移る前のまま届く。
  const scratch = '/Users/kite/Library/Application Support/Claude/scratch-workspaces/a/b/scratch-2026-10-05-ac3fa8';
  const moved = '/Users/kite/tl-claude-probe';
  const transcriptPath = join(dir, 'moved.jsonl');
  writeFileSync(transcriptPath, jsonl([user('読んで', '2026-10-05T22:38:17.050Z'), assistant('読みました', '2026-10-05T22:39:18.926Z'),
    { type: 'relocated', sessionId: SESSION, relocatedCwd: moved }]));
  const onlyMoved = { enabled: true, projects: [moved] };
  // SessionStart は移る前の場所で sessions の行を作っている
  const relocatedDb = makeBatonDb();
  relocatedDb.exec('CREATE TABLE sessions (session_id TEXT PRIMARY KEY, project_path TEXT NOT NULL)');
  relocatedDb.prepare('INSERT INTO sessions VALUES (?, ?)').run(SESSION, scratch);

  const { result, db } = request(dir, { db: relocatedDb, config: onlyMoved, transcriptPath, env: { CLAUDE_PROJECT_DIR: scratch }, payload: { cwd: moved } });
  assert.equal(result.status, 'requested');
  assert.equal(result.block, true);
  assert.equal(result.projectPath, moved);
  assert.equal(readClaudeAutoHandoff(SESSION, dir).project_path, moved);
  assert.equal(db.prepare('SELECT project_path FROM sessions WHERE session_id = ?').get(SESSION).project_path, moved,
    '後継は同じ project の前任だけを合流させるので、sessions の project も移った先にそろえる');
}));

test('PreCompact: 移っていない会話は、これまでどおり起動した project で決める', () => withDir(dir => {
  const transcriptPath = join(dir, 'plain.jsonl');
  writeFileSync(transcriptPath, jsonl([user('読んで', '2026-10-05T22:38:17.050Z'), assistant('読みました', '2026-10-05T22:39:18.926Z')]));
  const { result } = request(dir, { config: { enabled: true, projects: ['/work/app/sub'] }, transcriptPath,
    env: { CLAUDE_PROJECT_DIR: '/work/app' }, payload: { cwd: '/work/app/sub' } });
  assert.equal(result.status, 'skipped');
  assert.equal(result.reason, 'auto_handoff_disabled');
  assert.equal(result.projectPath, '/work/app');
}));

test('PreCompact: CLAUDE_PROJECT_DIR が元の repository を指していても、会話を登録した作業ツリーで引き継ぐ（Claude Desktop が取り込んだ後継）', () => withDir(dir => {
  // 作業ツリーで動く後継を Desktop が取り込むと、hook の cwd は作業ツリー、CLAUDE_PROJECT_DIR は元の repository になる
  const repo = join(dir, 'repo');
  const worktree = join(repo, '.claude', 'worktrees', 'core-ui');
  mkdirSync(worktree, { recursive: true });
  const registered = () => {
    const db = makeBatonDb();
    db.exec('CREATE TABLE sessions (session_id TEXT PRIMARY KEY, project_path TEXT NOT NULL)');
    db.prepare('INSERT INTO sessions VALUES (?, ?)').run(SESSION, worktree);
    return db;
  };
  const adopted = { env: { CLAUDE_PROJECT_DIR: repo }, payload: { cwd: worktree }, platform: process.platform };

  const { result, db } = request(dir, { db: registered(), ...adopted });
  assert.equal(result.status, 'requested');
  assert.equal(result.projectPath, worktree, '後継は、前任が動いていた作業ツリーで立てる');
  assert.equal(readClaudeAutoHandoff(SESSION, dir).project_path, worktree);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM handoff_batons').get().c, 0);

  // 有効かどうかも、登録した project で決める
  rmSync(join(dir, `${SESSION}.json`));
  assert.equal(request(dir, { db: registered(), ...adopted, config: { enabled: true, projects: [repo] } }).result.reason, 'auto_handoff_disabled');
  assert.equal(request(dir, { db: registered(), ...adopted, config: { enabled: true, projects: [worktree] } }).result.status, 'requested');

  // 登録した場所がもう無い時（作業ツリーを消した後）は、hook の環境から読んだ project で進める
  rmSync(join(dir, `${SESSION}.json`));
  rmSync(worktree, { recursive: true });
  assert.equal(request(dir, { db: registered(), ...adopted }).result.projectPath, repo);
}));

test('PreCompact: 自動圧縮で有効な時だけ、記録を残して圧縮を止める。project ごとの印は書かない', () => withDir(dir => {
  const { result, db } = request(dir);
  assert.equal(result.status, 'requested');
  assert.equal(result.block, true);
  assert.equal(result.projectPath, '/work/app');
  // 後継は引き継ぎ ID で前任を引く（ADR 0053）。同じ project の別の会話が取れる印は残さない
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM handoff_batons').get().c, 0);
  const record = readClaudeAutoHandoff(SESSION, dir);
  assert.equal(record.state, 'requested');
  assert.equal(record.handoff_id, result.handoffId);

  // 同じ圧縮で hook が2回届いても、同じ引き継ぎのまま止め続ける
  const again = request(dir, { db, now: 6_000 }).result;
  assert.deepEqual([again.status, again.block, again.handoffId], ['already_requested', true, result.handoffId]);

  // 有効判定は会話を起動した project で行う（cwd は Bash の cd に追従する）
  rmSync(join(dir, `${SESSION}.json`));
  const started = request(dir, { payload: { cwd: '/work/app/sub' }, env: { CLAUDE_PROJECT_DIR: '/work/app' },
    config: { enabled: true, projects: ['/work/app'] } }).result;
  assert.deepEqual([started.status, started.projectPath], ['requested', '/work/app']);
}));

test('PreCompact: Windows の `C:/…` の形の project は、後継が印を探す時の書き方（`C:\\…`）にそろえて残す', () => withDir(dir => {
  const db = makeBatonDb();
  const result = requestClaudeAutoHandoff({
    // Windows の Git Bash で走る hook には、project の場所が `C:/…` の形で渡る（実機では CLAUDE_PROJECT_DIR）
    payload: { session_id: SESSION, trigger: 'auto', cwd: 'C:/Users/k/proj/' },
    env: {}, platform: 'win32',
    config: { enabled: true, projects: [] }, openDb: () => db, dir, now: 1_000,
  });
  assert.equal(result.status, 'requested');
  assert.equal(result.projectPath, 'C:\\Users\\k\\proj');
  assert.equal(readClaudeAutoHandoff(SESSION, dir).project_path, 'C:\\Users\\k\\proj');
}));

test('PreCompact: 手動・無効・対象外のproject・scriptから起動した会話・subagent では圧縮を止めない', () => withDir(dir => {
  for (const [overrides, reason] of [
    [{ payload: { trigger: 'manual' } }, 'manual_compact'],
    [{ config: { enabled: false, projects: [] } }, 'auto_handoff_disabled'],
    [{ config: { enabled: true, projects: ['/work/other'] } }, 'auto_handoff_disabled'],
    [{ env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' } }, 'handoff_host_unsupported'],
    [{ payload: { agent_id: 'agent-1' } }, 'subagent_compact'],
  ]) {
    const { result, db } = request(dir, overrides);
    assert.deepEqual([result.status, result.block, result.reason], ['skipped', false, reason]);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM handoff_batons').get().c, 0, reason);
    assert.deepEqual(listClaudeAutoHandoffs({ dir }), [], reason);
  }
  assert.equal(request(dir, { env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' } }).result.status, 'requested');
}));

test('席の判定: 起動の印があり、環境の会話 ID がこの会話と同じ時だけ席と数える', () => {
  const OTHER = 'cccccccc-1111-4222-8333-444444444444';
  for (const [env, expected, label] of [
    [{}, false, '印なし（人の端末、Desktop）'],
    [{ AITERM_SESSION_ID: 't1', AITERM_STATE_BASE: '/tmp' }, false, 'Aiterm の素の端末で人が起こした claude'],
    [{ AITERM_AGENT_LAUNCH_ID: 'abc', AITERM_AGENT_KIND: 'claude' }, false, '会話 ID を出さない版の Aiterm の席。印だけでは決めない'],
    [{ AITERM_AGENT_LAUNCH_ID: 'abc', AITERM_AGENT_VENDOR_SESSION_ID: '' }, false, '空の会話 ID'],
    [{ AITERM_AGENT_VENDOR_SESSION_ID: SESSION }, false, '起動の印が無い'],
    [{ AITERM_AGENT_LAUNCH_ID: '', AITERM_AGENT_VENDOR_SESSION_ID: SESSION }, false, '空の印'],
    [{ AITERM_AGENT_LAUNCH_ID: 'abc', AITERM_AGENT_KIND: 'claude', AITERM_AGENT_VENDOR_SESSION_ID: SESSION }, true, '席の会話'],
    [{ AITERM_AGENT_LAUNCH_ID: 'abc', AITERM_AGENT_KIND: 'claude', AITERM_AGENT_VENDOR_SESSION_ID: OTHER }, false,
      '席の印を継いだ別の会話（席が起こした子、席の中から起きた常駐が立てた裏の会話）'],
  ]) assert.equal(isAitermSeatConversation(env, SESSION), expected, label);
  assert.equal(isAitermSeatConversation(undefined, SESSION), false);
  assert.equal(isAitermSeatConversation({ AITERM_AGENT_LAUNCH_ID: 'abc' }, undefined), false);
});

const SEAT = { AITERM_AGENT_LAUNCH_ID: 'abc', AITERM_AGENT_KIND: 'claude', AITERM_AGENT_VENDOR_SESSION_ID: SESSION };
// 席の印を継いだだけの、別の会話の環境
const SEAT_DESCENDANT = { ...SEAT, AITERM_AGENT_VENDOR_SESSION_ID: SUCCESSOR };

test('PreCompact: Aiterm の席の会話は引き継がない。圧縮を止めず、記録も残さない', () => withDir(dir => {
  for (const env of [SEAT, { ...SEAT, CLAUDE_CODE_ENTRYPOINT: 'cli' }]) {
    const { result, db } = request(dir, { env });
    assert.deepEqual([result.status, result.block, result.reason], ['skipped', false, 'aiterm_seat']);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM handoff_batons').get().c, 0);
    assert.deepEqual(listClaudeAutoHandoffs({ dir }), []);
  }
  // 自動継続が無効な端末の席は、今までどおり「無効」で終わる
  assert.equal(request(dir, { env: SEAT, config: { enabled: false, projects: [] } }).result.reason, 'auto_handoff_disabled');
  // 席の印を継いだ別の会話と、会話 ID を出さない版の Aiterm の席は、今までどおり引き継ぐ
  for (const env of [SEAT_DESCENDANT, { AITERM_AGENT_LAUNCH_ID: 'abc', AITERM_AGENT_KIND: 'claude' }]) {
    assert.equal(request(dir, { env }).result.status, 'requested');
    rmSync(join(dir, `${SESSION}.json`));
  }
}));

test('PreCompact: read-only fork は後継を立てない。圧縮を止めず、記録も残さない', () => withDir(dir => {
  const { result, db } = request(dir, { env: { ...SEAT_DESCENDANT, THROUGHLINE_SESSION_KIND: 'fork', THROUGHLINE_PARENT_SESSION_ID: 'seat-main' } });
  assert.deepEqual([result.status, result.block, result.reason], ['skipped', false, 'fork_session']);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM handoff_batons').get().c, 0);
  assert.deepEqual(listClaudeAutoHandoffs({ dir }), []);
}));

test('PreCompact: 席の会話に残っていた、後継を立てる前の記録は取り下げる。後継を立てた後の記録は保つ', () => withDir(dir => {
  // 席を外す前の版（か、会話 ID を出さない版の Aiterm の時）に予約した記録
  assert.equal(request(dir).result.status, 'requested');
  writeFileSync(join(dir, `${SESSION}.claim`), '');
  const withdrawn = request(dir, { env: SEAT }).result;
  assert.deepEqual([withdrawn.status, withdrawn.block, withdrawn.reason], ['skipped', false, 'aiterm_seat']);
  assert.equal(readClaudeAutoHandoff(SESSION, dir), null);
  assert.equal(existsSync(join(dir, `${SESSION}.claim`)), false);

  // もう後継へ引き継いだ席の会話は、今までどおり圧縮させない（続きは後継にある）
  const { result } = request(dir);
  const path = join(dir, `${SESSION}.json`);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), state: 'sent',
    successor: { short_id: SUCCESSOR.slice(0, 8), session_id: SUCCESSOR } }));
  const kept = request(dir, { env: SEAT }).result;
  assert.deepEqual([kept.status, kept.block, kept.handoffId], ['already_requested', true, result.handoffId]);
  assert.equal(readClaudeAutoHandoff(SESSION, dir).state, 'sent');
}));

test('PreToolUse: 席の会話は止めない。後継を立てる前の記録は取り下げ、道具を通す', () => withDir(async dir => {
  const payload = { session_id: SESSION, cwd: '/work/app', tool_name: 'Read', tool_use_id: 'toolu_2' };
  const launched = [];
  const launchWorker = async sessionId => { launched.push(sessionId); };

  for (const state of ['requested', 'failed']) {
    request(dir);
    const path = join(dir, `${SESSION}.json`);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), state }));
    writeFileSync(join(dir, `${SESSION}.claim`), '');
    assert.equal(await stopClaudeTurnForHandoff({ payload, dir, launchWorker, env: SEAT }), null, state);
    assert.equal(readClaudeAutoHandoff(SESSION, dir), null, state);
    assert.equal(existsSync(join(dir, `${SESSION}.claim`)), false, state);
  }
  assert.deepEqual(launched, [], '後継は立てない');

  // 席の印を継いだ別の会話は、今までどおり止めて後継を立てる
  request(dir);
  const child = await stopClaudeTurnForHandoff({ payload, dir, launchWorker, env: SEAT_DESCENDANT });
  assert.equal(child.continue, false);
  assert.deepEqual(launched, [SESSION]);

  // もう後継へ引き継いだ席の会話の道具は、今までどおり止めて後継を案内する
  const path = join(dir, `${SESSION}.json`);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), state: 'sent',
    successor: { short_id: SUCCESSOR.slice(0, 8), session_id: SUCCESSOR } }));
  const stopped = await stopClaudeTurnForHandoff({ payload, dir, launchWorker, env: SEAT });
  assert.equal(stopped.continue, false);
  assert.match(stopped.stopReason, new RegExp(`claude attach ${SUCCESSOR.slice(0, 8)}`));
}));

test('PreCompact: 手動の/compactは止める前の記録を取り下げ、subagentの圧縮は親の記録に触らない', () => withDir(dir => {
  request(dir);
  assert.equal(request(dir, { payload: { trigger: 'auto', agent_id: 'agent-1' } }).result.reason, 'subagent_compact');
  assert.equal(readClaudeAutoHandoff(SESSION, dir).state, 'requested');
  assert.equal(request(dir, { payload: { trigger: 'manual' } }).result.reason, 'manual_compact');
  assert.equal(readClaudeAutoHandoff(SESSION, dir), null);
}));

test('PreCompact: session id が無い・pathを含む時は失敗し、期限を過ぎた記録は掃除する', () => withDir(dir => {
  assert.throws(() => requestClaudeAutoHandoff({ payload: { trigger: 'auto' }, env: {}, config: ENABLED, openDb: makeBatonDb, dir }),
    /Missing session_id/);
  assert.throws(() => request(dir, { payload: { session_id: '../escape' } }), /auto_handoff_session_id_invalid/);

  const now = Date.parse('2026-10-04T12:00:00Z');
  mkdirSync(join(dir, 'targets'), { recursive: true });
  const stale = [join(dir, 'aaaaaaaa-0000-4000-8000-000000000001.json'), join(dir, 'targets', 'aaaaaaaa-0000-4000-8000-000000000003.json')];
  const fresh = join(dir, 'aaaaaaaa-0000-4000-8000-000000000002.json');
  for (const path of [...stale, fresh]) writeFileSync(path, '{}');
  for (const path of stale) utimesSync(path, new Date(now - 25 * 3_600_000), new Date(now - 25 * 3_600_000));
  utimesSync(fresh, new Date(now - 3_600_000), new Date(now - 3_600_000));
  request(dir, { now });
  assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.json')).sort(),
    [`${SESSION}.json`, 'aaaaaaaa-0000-4000-8000-000000000002.json'].sort());
  assert.deepEqual(readdirSync(join(dir, 'targets')), []);
}));

test('PreCompact: 後継の会話が残っている引き継ぎの記録は、期限を過ぎても消さない', () => withDir(dir => {
  const now = Date.parse('2026-10-04T12:00:00Z');
  const old = new Date(now - 25 * 3_600_000);
  const projects = join(dir, 'claude', 'projects');
  mkdirSync(join(projects, '-work-app'), { recursive: true }); mkdirSync(join(projects, '-moved-app'), { recursive: true });
  const record = (id, fields) => {
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ schema: 'throughline.claude-auto-handoff.v2', handoff_id: `h-${id}`,
      source_session_id: id, project_path: '/work/app', transcript_path: join(projects, '-work-app', `${id}.jsonl`),
      state: 'sent', successor: { short_id: 'bbbbbbbb', session_id: `bbbbbbbb-${id.slice(9)}` }, ...fields }));
    utimesSync(join(dir, `${id}.json`), old, old);
    return fields?.successor?.session_id ?? `bbbbbbbb-${id.slice(9)}`;
  };
  const kept = 'aaaaaaaa-0000-4000-8000-000000000011', moved = 'aaaaaaaa-0000-4000-8000-000000000012';
  const gone = 'aaaaaaaa-0000-4000-8000-000000000013', unconfirmed = 'aaaaaaaa-0000-4000-8000-000000000014';
  const failed = 'aaaaaaaa-0000-4000-8000-000000000015', unconfirmedAlive = 'aaaaaaaa-0000-4000-8000-000000000016';
  // 後継の transcript が、旧い会話と同じフォルダにある。別の project のフォルダにある（会話を移していた時）。
  writeFileSync(join(projects, '-work-app', `${record(kept)}.jsonl`), '');
  writeFileSync(join(projects, '-moved-app', `${record(moved)}.jsonl`), '');
  // 受領を確かめられなかった（後継の session id が無い）が、後継の transcript は残っている。後継は動いているので、記録を消さない
  record(unconfirmedAlive, { state: 'unknown', successor: { short_id: 'dddddddd', session_id: null } });
  writeFileSync(join(projects, '-moved-app', 'dddddddd-0000-4000-8000-000000000016.jsonl'), '');
  // 後継が消されている。受領を確かめられず、後継の transcript も無い。立ち上げに失敗した。
  record(gone);
  record(unconfirmed, { state: 'unknown', successor: { short_id: 'cccccccc', session_id: null } });
  writeFileSync(join(projects, '-work-app', `${record(failed, { state: 'failed' })}.jsonl`), '');
  request(dir, { now });
  assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.json')).sort(),
    [`${SESSION}.json`, `${kept}.json`, `${moved}.json`, `${unconfirmedAlive}.json`].sort());
  // 残した記録の会話は、圧縮と道具を止め続ける。同じ会話から2つ目の後継は立たない。
  assert.equal(request(dir, { now, payload: { session_id: kept } }).result.status, 'already_requested');
}));

test('後継の最初の指示: 文の頭の引き継ぎ ID から前任を引く。引用・別の会話・後継が立つ前の記録では引かない', () => withDir(dir => {
  const handoffId = '11111111-2222-4333-8444-555555555555';
  const write = fields => writeFileSync(join(dir, `${SESSION}.json`), JSON.stringify({ schema: 'throughline.claude-auto-handoff.v2',
    handoff_id: handoffId, source_session_id: SESSION, project_path: '/work/app', state: 'launching', successor: null, ...fields }));
  const prompt = claudeContinuationInput({ handoff_id: handoffId });
  const find = (overrides = {}) => findClaudeAutoContinuationSource({ prompt, successorSessionId: SUCCESSOR, dir, ...overrides });

  write({});
  assert.equal(find(), SESSION, '後継の ID が記録へ入る前（launching）でも、引き継ぎ ID で引ける');
  write({ state: 'unknown', successor: { short_id: SUCCESSOR.slice(0, 8), session_id: null } });
  assert.equal(find(), SESSION, '受領を確かめられなかった後でも引ける');
  assert.equal(find({ successorSessionId: 'ffffffff-0000-4000-8000-000000000001' }), null, '記録の後継と違う会話は、後継と認めない');
  assert.equal(find({ successorSessionId: SESSION }), null, '前任自身は後継ではない');
  assert.equal(find({ prompt: `この文は何？\n${prompt}` }), null, '会話の途中で引用された文は、配送として扱わない');
  assert.equal(find({ prompt: prompt.replace(handoffId, '99999999-2222-4333-8444-555555555555') }), null, '記録に無い引き継ぎ ID');
  assert.equal(find({ prompt: null }), null);
  for (const state of ['requested', 'failed']) {
    write({ state });
    assert.equal(find(), null, `${state}: 後継が立っていない記録`);
  }
}));

test('今の続き: 引き継ぎの記録を先までたどり、後継の ID が記録に無い時は transcript の名前から引く', () => withDir(dir => {
  const projects = join(dir, 'claude', 'projects');
  mkdirSync(join(projects, '-work-app'), { recursive: true }); mkdirSync(join(projects, '-work-app-wt'), { recursive: true });
  const a = 'aaaaaaaa-0000-4000-8000-000000000021', b = 'bbbbbbbb-0000-4000-8000-000000000022', c = 'cccccccc-0000-4000-8000-000000000023';
  const record = (id, fields) => writeFileSync(join(dir, `${id}.json`), JSON.stringify({ schema: 'throughline.claude-auto-handoff.v2',
    handoff_id: `h-${id.slice(0, 8)}`, source_session_id: id, project_path: '/work/app', transcript_path: join(projects, '-work-app', `${id}.jsonl`),
    requested_at: 1_000, updated_at: 2_000, error_code: null, ...fields }));
  assert.deepEqual(resolveClaudeAutoHandoffSuccessor(a, { dir }),
    { session_id: a, handed_off: false, current_session_id: a, chain: [], pending: null }, '記録が無い会話は、自分自身が今の続き');

  // a → b（受領済み）→ c（受領を確かめられなかった。後継の transcript は別の project のフォルダにある）。c は引き継ぎを予約しただけ
  record(a, { state: 'sent', successor: { short_id: 'bbbbbbbb', session_id: b } });
  writeFileSync(join(projects, '-work-app', `${b}.jsonl`), '');
  record(b, { state: 'unknown', error_code: 'handoff_delivery_unconfirmed', successor: { short_id: 'cccccccc', session_id: null } });
  writeFileSync(join(projects, '-work-app-wt', `${c}.jsonl`), '');
  record(c, { state: 'requested', successor: null });
  const resolved = resolveClaudeAutoHandoffSuccessor(a, { dir });
  assert.deepEqual([resolved.handed_off, resolved.current_session_id], [true, c]);
  assert.deepEqual(resolved.chain.map(step => [step.source_session_id, step.successor_session_id, step.successor_short_id, step.state]),
    [[a, b, 'bbbbbbbb', 'sent'], [b, c, 'cccccccc', 'unknown']]);
  assert.deepEqual(resolved.pending, { handoff_id: 'h-cccccccc', source_session_id: c, state: 'requested', error_code: null, requested_at: 1_000, updated_at: 2_000 },
    '予約だけの会話は、まだ止まっていない。今の続きはその会話のまま');
  assert.equal(resolveClaudeAutoHandoffSuccessor(b, { dir }).current_session_id, c, '途中の会話から引いても同じ');

  // 後継の transcript が見つからない時は、そこで止まる（分からない ID を作らない）
  rmSync(join(projects, '-work-app-wt', `${c}.jsonl`));
  const lost = resolveClaudeAutoHandoffSuccessor(a, { dir });
  assert.deepEqual([lost.current_session_id, lost.chain.at(-1).successor_session_id, lost.chain.at(-1).successor_short_id], [b, null, 'cccccccc']);
  assert.throws(() => resolveClaudeAutoHandoffSuccessor('../escape', { dir }), /auto_handoff_session_id_invalid/);
}));

test('PreToolUse: 記録のある会話の道具を実行させずに止め、止めた時点の依頼と設定を写して worker を1回だけ起動する', () => withDir(async dir => {
  const transcriptPath = join(dir, 'transcript.jsonl');
  writeFileSync(transcriptPath, jsonl([
    user('前の依頼', '2026-10-04T03:00:00Z'),
    assistant('前の回答', '2026-10-04T03:00:01Z'),
    user('big1 と big2 を読んで result.txt を作って', '2026-10-04T03:00:10Z'),
    toolUse('toolu_1', 'Read'),
    toolResult('toolu_1', 'contents'),
    assistant('big1 を読み終えました。次に big2 を読みます。', '2026-10-04T03:00:12Z'),
    { type: 'assistant', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Read', input: {} }] } },
  ]));
  const launched = [];
  const launchWorker = async sessionId => { launched.push(sessionId); };
  const payload = { session_id: SESSION, transcript_path: transcriptPath, cwd: '/work/app', tool_name: 'Read', tool_use_id: 'toolu_2',
    permission_mode: 'acceptEdits', effort: { level: 'high' } };

  assert.equal(await stopClaudeTurnForHandoff({ payload, dir, launchWorker }), null, '記録が無い会話には何もしない');
  const { result } = request(dir, { transcriptPath });
  assert.equal(await stopClaudeTurnForHandoff({ payload: { ...payload, agent_id: 'agent-1' }, dir, launchWorker }), null,
    'subagent の中の道具は止めない');

  // 同じ応答に並んだ2つの道具
  const [first, second] = await Promise.all([
    stopClaudeTurnForHandoff({ payload, dir, launchWorker, now: 2_000 }),
    stopClaudeTurnForHandoff({ payload: { ...payload, tool_name: 'Write' }, dir, launchWorker, now: 2_000 }),
  ]);
  for (const output of [first, second]) {
    assert.equal(output.continue, false);
    assert.match(output.stopReason, new RegExp(`自動圧縮の代わりに新しい会話へ引き継ぎます（引き継ぎID: ${result.handoffId}）`));
    assert.deepEqual(output.hookSpecificOutput, { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: output.stopReason });
  }
  assert.deepEqual(launched, [SESSION]);
  const record = readClaudeAutoHandoff(SESSION, dir);
  assert.equal(record.state, 'stopped');
  assert.deepEqual(record.settings, { model: null, effort: 'high', permission_mode: 'acceptEdits' },
    '権限と推論強度は hook の入力から写す。モデルと依頼は worker が transcript から読む');
  assert.equal(record.stopped_tool_use_id, 'toolu_2');
  assert.equal(record.in_flight, null);

  // 止めた後に届いた道具も止める。worker はもう起動しない
  assert.equal((await stopClaudeTurnForHandoff({ payload, dir, launchWorker })).continue, false);
  assert.deepEqual(launched, [SESSION]);
}));

test('PreToolUse: worker の起動失敗は元の会話を通し、道具でも圧縮でも再停止しない', () => withDir(async dir => {
  request(dir);
  const payload = { session_id: SESSION, cwd: '/work/app', tool_name: 'Read' };
  const output = await stopClaudeTurnForHandoff({ payload, dir, launchWorker: async () => { throw new Error('spawn failed'); } });
  assert.equal(output.continue, true);
  assert.match(output.systemMessage, /handoff_worker_start_failed/);
  const failed = readClaudeAutoHandoff(SESSION, dir);
  assert.deepEqual([failed.state, failed.error_code], ['failed', 'handoff_worker_start_failed']);
  const launched = [];
  // 次の道具: 立ち上げ直さず、失敗もくり返し伝えない
  assert.equal(await stopClaudeTurnForHandoff({ payload, dir, launchWorker: async id => launched.push(id) }), null);
  assert.deepEqual(launched, []);
  assert.deepEqual(readClaudeAutoHandoff(SESSION, dir), failed);
  assert.deepEqual([request(dir).result.status, request(dir).result.block], ['failed', false]);
}));

test('失敗記録に後継か受領がある時は二重実行を防ぐ', () => withDir(async dir => {
  request(dir);
  const file = join(dir, `${SESSION}.json`), original = readClaudeAutoHandoff(SESSION, dir);
  for (const fields of [{ successor: { short_id: SUCCESSOR.slice(0, 8), session_id: SUCCESSOR } }, { accepted_at: 1234 }]) {
    writeFileSync(file, JSON.stringify({ ...original, state: 'failed', error_code: 'handoff_successor_launch_failed', ...fields }));
    assert.equal(request(dir).result.block, true);
    assert.equal((await stopClaudeTurnForHandoff({ payload: { session_id: SESSION }, dir, launchWorker: async () => assert.fail('must not launch') })).continue, false);
  }
  writeFileSync(file, JSON.stringify({ ...original, state: 'failed', error_code: 'handoff_successor_launch_failed' }));
  writeFileSync(join(dir, `${SESSION}.accepted`), JSON.stringify({ handoff_id: original.handoff_id, successor_session_id: SUCCESSOR, accepted_at: 1234 }));
  assert.equal(request(dir).result.block, true);
  assert.equal((await stopClaudeTurnForHandoff({ payload: { session_id: SESSION }, dir, launchWorker: async () => assert.fail('must not launch') })).continue, false);
}));

test('最初の並列道具: 起動失敗を待って両方を通し、途中の本文をDBへ凍結しない', () => withDir(async dir => {
  const transcript = join(dir, 'source.jsonl'), db = makeMemoryDb();
  writeFileSync(transcript, jsonl([user('complete original work', '2026-10-17T00:00:00Z'),
    assistant('partial original work', '2026-10-17T00:00:01Z'), toolUse('pending-tool', 'Read')]));
  request(dir, { transcriptPath: transcript, db });
  let launches = 0, workerDone;
  const workerFinished = new Promise(resolve => { workerDone = resolve; });
  const launchWorker = async () => {
    launches++;
    setTimeout(async () => {
      try {
        await runClaudeAutoHandoffWorker(SESSION, { dir, transcriptTimeoutMs: 10, pollMs: 1,
          openDb: () => assert.fail('no provisional capture before a successor exists'),
          spawn: () => ({ status: 1, stdout: '', stderr: 'background service unreachable' }) });
      } finally { workerDone(); }
    }, 10);
  };
  const payload = { session_id: SESSION, cwd: '/work/app', transcript_path: transcript, tool_use_id: 'pending-tool' };
  const first = stopClaudeTurnForHandoffActual({ payload, dir, launchWorker, waitTimeoutMs: 1000, pollMs: 1 });
  const second = stopClaudeTurnForHandoffActual({ payload, dir, launchWorker, waitTimeoutMs: 1000, pollMs: 1 });
  const outputs = await Promise.all([first, second]); await workerFinished;
  assert.equal(launches, 1);
  assert.deepEqual(outputs.map(o => o.continue), [true, true], '最初の応答を終了させない');
  assert.equal(db.prepare('SELECT count(*) n FROM bodies').get().n, 0);
  appendFileSync(transcript, jsonl([toolResult('pending-tool', 'original tool ran'),
    assistant('completed after failed launch', '2026-10-17T00:00:03Z')]));
  backfillBodies(db, { targetSessionId: SESSION, originSessionId: SESSION, transcriptPath: transcript, now: Date.now() });
  const rows = db.prepare('SELECT role,text FROM bodies ORDER BY id').all();
  assert.equal(rows.length, 2, '同じ依頼を重複させない');
  assert.match(rows.find(r => r.role === 'assistant').text, /completed after failed launch/);
  assert.equal(readClaudeAutoHandoff(SESSION, dir).in_flight.turn, null);
}));

test('最初の道具: 起動IDだけでは終了させず、受領の確定まで並列道具を保留する', () => withDir(async dir => {
  request(dir);
  const file = join(dir, `${SESSION}.json`), payload = { session_id: SESSION, cwd: '/work/app' };
  let launched = 0, settled = 0;
  const launchWorker = async () => {
    launched++;
    const record = readClaudeAutoHandoff(SESSION, dir);
    writeFileSync(file, JSON.stringify({ ...record, state: 'launched', successor: { short_id: SUCCESSOR.slice(0, 8), session_id: SUCCESSOR } }));
  };
  const run = () => stopClaudeTurnForHandoffActual({ payload, dir, launchWorker, waitTimeoutMs: 1000, pollMs: 1 }).then(o => { settled++; return o; });
  const first = run(), second = run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, 0, '起動しただけでは元の応答を終了させない');
  writeFileSync(file, JSON.stringify({ ...readClaudeAutoHandoff(SESSION, dir), state: 'sent', accepted_at: 1234 }));
  assert.deepEqual((await Promise.all([first, second])).map(o => o.continue), [false, false]);
  assert.equal(launched, 1);
}));

test('最初の道具: 起動結果の待機期限は失敗と偽らずunknownにする', () => withDir(async dir => {
  request(dir);
  const output = await stopClaudeTurnForHandoffActual({ payload: { session_id: SESSION }, dir,
    launchWorker: async () => {}, waitTimeoutMs: 5, pollMs: 1 });
  assert.equal(output.continue, false);
  const record = readClaudeAutoHandoff(SESSION, dir);
  assert.deepEqual([record.state, record.error_code], ['unknown', 'handoff_source_wait_timeout']);
  // 後継を確認できていない: 後継が裏で続けているとは言わない
  assert.match(output.stopReason, /後継の会話の起動を確認できませんでした（handoff_source_wait_timeout）.*道具は止めています.*claude agents.*新しい会話/);
  assert.doesNotMatch(output.stopReason, /裏で作業を続けます/);
}));

test('Stop: 圧縮を止めた後、道具を呼ばずにターンが終わったら記録を取り下げる', () => withDir(async dir => {
  const { db } = request(dir);
  assert.equal(completeClaudeTurnWithoutHandoff({ sessionId: 'aaaaaaaa-0000-4000-8000-000000000009', dir }), false);
  assert.equal(completeClaudeTurnWithoutHandoff({ sessionId: `grok:${SESSION}`, dir }), false);
  assert.equal(completeClaudeTurnWithoutHandoff({ sessionId: SESSION, dir }), true);
  assert.equal(readClaudeAutoHandoff(SESSION, dir), null);

  // 止めた後（worker が動いている）の記録は取り下げない
  request(dir);
  await stopClaudeTurnForHandoff({ payload: { session_id: SESSION, cwd: '/work/app' }, dir, launchWorker: async () => {} });
  assert.equal(completeClaudeTurnWithoutHandoff({ sessionId: SESSION, dir }), false);
  assert.equal(readClaudeAutoHandoff(SESSION, dir).state, 'stopped');
}));

/** 止めた直後の記録を作り、後継の起動を差し替えて worker を走らせる。 */
async function runWorker(dir, { spawn, onLaunched }) {
  request(dir);
  await stopClaudeTurnForHandoff({ payload: { session_id: SESSION, cwd: '/work/app', permission_mode: 'acceptEdits',
    effort: { level: 'high' } }, dir, launchWorker: async () => {} });
  const calls = { spawn: [] };
  const record = await runClaudeAutoHandoffWorker(SESSION, {
    dir, env: { PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_MESSAGING_SOCKET: '/old.sock',
      CLAUDE_CODE_MESSAGING_TOKEN: 'old-token', CLAUDE_PROJECT_DIR: '/work/app', CLAUDE_CODE_USE_BEDROCK: '1' },
    acceptTimeoutMs: 300, pollMs: 10,
    spawn: (command, args, options) => {
      calls.spawn.push({ command, args, options });
      const result = spawn(command, args, options);
      if (result.status === 0) onLaunched?.(args);
      return result;
    },
  });
  return { record, calls };
}

const launchedOk = () => ({ status: 0, stdout: 'Starting background service…\nbackgrounded · a41a97ae · tl-app-1234\n', stderr: '' });
// 後継の最初の UserPromptSubmit。起動時に渡された指示で、受領を残す。worker が後継の ID を記録へ写す前に届く。
const successorStarts = (dir, predecessorId = SESSION, openDb = null) => args => {
  let capturedTurn = null;
  if (openDb) {
    const before = readFileSync(join(dir, `${predecessorId}.json`), 'utf8');
    findClaudeAutoContinuationSource({ prompt: args.at(-1), successorSessionId: SUCCESSOR, dir, openDb,
      onCaptured: turn => { capturedTurn = turn; } });
    assert.equal(readFileSync(join(dir, `${predecessorId}.json`), 'utf8'), before, '後継はworkerの原本を書き換えない');
  }
  return acceptClaudeAutoContinuation({ predecessorId, successorSessionId: SUCCESSOR, prompt: args.at(-1), dir,
    now: 5_000, capturedTurn });
};

test('worker: hook の payload に effort が無い時は、止めた時点の effort を transcript から読んで後継へ渡す', () => withDir(async dir => {
  const transcriptPath = join(dir, 'transcript.jsonl');
  const turn = (text, timestamp, effort, extra = {}) => ({ ...assistant(text, timestamp, 'claude-opus-5-5'), effort, perTurnEffort: effort, ...extra });
  writeFileSync(transcriptPath, jsonl([
    user('設計を見直して', '2026-10-11T00:35:00Z'),
    turn('見直します。', '2026-10-11T00:35:10Z', 'medium'),
    // 利用者が途中で effort を上げた。subagent の中の行は、会話の effort ではない
    turn('続けます。', '2026-10-11T00:40:00Z', 'xhigh'),
    turn('調べます。', '2026-10-11T00:40:05Z', 'low', { isSidechain: true }),
    { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'toolu_3', name: 'Read', input: { file_path: '/work/app/a.txt' } }] } },
  ]));
  const launch = async payload => {
    rmSync(join(dir, `${SESSION}.json`), { force: true }); rmSync(join(dir, `${SESSION}.claim`), { force: true });
    request(dir, { transcriptPath });
    await stopClaudeTurnForHandoff({ payload: { session_id: SESSION, cwd: '/work/app', transcript_path: transcriptPath, tool_use_id: 'toolu_3', ...payload },
      dir, launchWorker: async () => {} });
    const calls = [];
    const record = await runClaudeAutoHandoffWorker(SESSION, { dir, env: { PATH: '/bin' }, acceptTimeoutMs: 50, pollMs: 10, transcriptTimeoutMs: 50,
      spawn: (command, args) => { calls.push(args); return launchedOk(); } });
    return { record, args: calls[0] };
  };
  const pick = args => ['--model', '--effort'].map(flag => args[args.indexOf(flag) + 1]);

  const missing = await launch({});
  assert.deepEqual(pick(missing.args), ['claude-opus-5-5', 'xhigh'], '最後の発言の effort（subagent の行は除く）');
  assert.deepEqual([missing.record.settings.model, missing.record.settings.effort], ['claude-opus-5-5', 'xhigh']);
  // payload に effort がある時は、その値を使う
  assert.deepEqual(pick((await launch({ effort: { level: 'max' } })).args), ['claude-opus-5-5', 'max']);
}));

test('worker: 継続の指示を最初の指示として付けて後継を同じprojectに立て、後継の受領を待つ', () => withDir(async dir => {
  const { record, calls } = await runWorker(dir, { spawn: launchedOk, onLaunched: successorStarts(dir) });
  assert.equal(calls.spawn.length, 1);
  const { command, args, options } = calls.spawn[0];
  assert.equal(command, 'claude');
  assert.deepEqual(args, ['--bg', '--name=app（自動引き継ぎ）', '--effort', 'high',
    '--permission-mode', 'acceptEdits', '--settings', '{"worktree":{"bgIsolation":"none"}}', claudeContinuationInput(record)],
    '指示は起動時に渡す（外から送ると、権限のバイパス中の後継が承認まで止める）。モデルは transcript が無いので付かない。' +
    '名前は、前任の題も依頼も読めないので project 名と印だけ');
  assert.match(args.at(-1), new RegExp(`^Throughline自動継続 ${record.handoff_id}\\n注入された記憶と元のユーザー依頼に従い、未完了の作業をそのまま継続してください。`));
  assert.equal(options.cwd, '/work/app');
  assert.deepEqual(options.env, { PATH: '/bin', CLAUDE_CODE_USE_BEDROCK: '1' }, '会話ごとの環境変数は後継へ渡さない');
  assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe'], 'stdin を渡さない（claude は stdin も指示に足す）');

  assert.deepEqual([record.state, record.error_code, record.accepted_at], ['sent', null, 5_000]);
  assert.deepEqual(record.successor, { short_id: 'a41a97ae', session_id: SUCCESSOR });
  assert.equal(existsSync(join(dir, `${SESSION}.accepted`)), false, '受領の控えは読んだら消す');
  assert.equal(existsSync(join(dir, 'targets')), false, '受け口は控えない');

  // 引き継ぎ済みの会話の道具は、後継を案内して止める
  const output = await stopClaudeTurnForHandoff({ payload: { session_id: SESSION, cwd: '/work/app' }, dir,
    launchWorker: async () => { throw new Error('must not launch again'); } });
  assert.match(output.stopReason, /引き継ぎ済みです.*claude attach a41a97ae/);
}));

test('worker: 止めた時点の依頼とモデルを transcript から写し、色付きの出力からも後継のIDを読む。後継が止められた時は元の依頼を運ぶ', () => withDir(async dir => {
  const colored = () => ({ status: 0, stderr: '',
    stdout: 'backgrounded · \u001b[36ma41a97ae\u001b[39m · tl-app-1234\u001b[2m\u001b[22m\n' });
  const run = async (sessionId, transcriptPath, toolUseId) => {
    const db = makeBatonDb();
    requestClaudeAutoHandoff({ payload: { session_id: sessionId, trigger: 'auto', cwd: '/work/app', transcript_path: transcriptPath },
      env: {}, config: ENABLED, openDb: () => db, dir, platform: 'linux' });
    await stopClaudeTurnForHandoff({ payload: { session_id: sessionId, cwd: '/work/app', transcript_path: transcriptPath,
      tool_use_id: toolUseId }, dir, launchWorker: async () => {} });
    const calls = [];
    const record = await runClaudeAutoHandoffWorker(sessionId, { dir, env: {}, pollMs: 10, acceptTimeoutMs: 300,
      transcriptTimeoutMs: 300,
      spawn: (command, args) => {
        calls.push(args);
        // 止めた道具の呼び出しは、hook の後で transcript に書かれる
        successorStarts(dir, sessionId)(args);
        return colored();
      } });
    return { record, calls };
  };

  // 対話の会話 A。止めた道具の行は、worker が待っている間に書かれる
  const transcriptA = join(dir, 'a.jsonl');
  writeFileSync(transcriptA, jsonl([
    user('14個のファイルを順に読んで', '2026-10-04T03:00:10Z'),
    assistant('part04 を読みました。', '2026-10-04T03:00:12Z', 'claude-opus-5'),
  ]));
  setTimeout(() => writeFileSync(transcriptA, jsonl([
    user('14個のファイルを順に読んで', '2026-10-04T03:00:10Z'),
    assistant('part04 を読みました。', '2026-10-04T03:00:12Z', 'claude-opus-5'),
    assistant('part05 を読みました。次に part06 を読みます。', '2026-10-04T03:00:14Z', 'claude-opus-5'),
    { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'tool_use', id: 'toolu_6', name: 'Read', input: {} }] } },
  ])), 50);
  const first = await run(SESSION, transcriptA, 'toolu_6');
  assert.equal(first.record.state, 'sent');
  assert.equal(first.record.successor.short_id, 'a41a97ae');
  assert.equal(first.record.settings.model, 'claude-opus-5');
  assert.deepEqual(first.calls[0].slice(1, 4), ['--name=app｜14個のファイルを順に読んで（自動引き継ぎ）', '--model', 'claude-opus-5'],
    '前任に題が無い時は、元の依頼を名前の概要にする');
  assert.deepEqual(first.record.in_flight, {
    user: { content: '14個のファイルを順に読んで', timestamp: Date.parse('2026-10-04T03:00:10Z') },
    last_fragment: { content: 'part05 を読みました。次に part06 を読みます。', timestamp: Date.parse('2026-10-04T03:00:14Z') },
    steps: [
      { kind: 'text', content: 'part04 を読みました。', timestamp: Date.parse('2026-10-04T03:00:12Z') },
      { kind: 'text', content: 'part05 を読みました。次に part06 を読みます。', timestamp: Date.parse('2026-10-04T03:00:14Z') },
    ],
    earlier_steps: null,
    stopped_tools: [{ name: 'Read', target: '' }],
    stopped_tools_total: 1,
    background: { tasks: [], total: 0 },
    turn: null,
  }, '止めた道具の直前の発言まで出そろってから写す');

  // 後継 B が止められた時、最後の user 発言は A からの継続の指示。現在地には元の依頼を運ぶ
  const transcriptB = join(dir, 'b.jsonl');
  writeFileSync(transcriptB, jsonl([
    // `--name` で立てた会話には、Claude Code が名前を題として書く
    { type: 'custom-title', customTitle: first.calls[0][1].slice('--name='.length), sessionId: SUCCESSOR },
    user(claudeContinuationInput(first.record), '2026-10-04T03:01:00Z'),
    assistant('part09 を読みました。次に part10 を読みます。', '2026-10-04T03:01:20Z', 'claude-opus-5'),
    { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'tool_use', id: 'toolu_10', name: 'Read', input: {} }] } },
  ]));
  const second = await run(SUCCESSOR, transcriptB, 'toolu_10');
  assert.deepEqual(second.record.in_flight, {
    user: { content: '14個のファイルを順に読んで', timestamp: Date.parse('2026-10-04T03:00:10Z') },
    last_fragment: { content: 'part09 を読みました。次に part10 を読みます。', timestamp: Date.parse('2026-10-04T03:01:20Z') },
    steps: [{ kind: 'text', content: 'part09 を読みました。次に part10 を読みます。', timestamp: Date.parse('2026-10-04T03:01:20Z') }],
    earlier_steps: null,
    stopped_tools: [{ name: 'Read', target: '' }],
    stopped_tools_total: 1,
    background: { tasks: [], total: 0 },
    turn: null,
  });
  assert.equal(second.calls[0][1], first.calls[0][1], '引き継ぎを重ねても、project 名と印は積み重ならない');
}));

test('worker: 後継の名前は project 名・前任の題・自動引き継ぎの印で作る。人が付けた題を Claude Code の題より先に使う', () => withDir(async dir => {
  const nameFor = async (sessionId, titleLines) => {
    const transcriptPath = join(dir, `${sessionId}.jsonl`);
    writeFileSync(transcriptPath, jsonl([
      user('14個のファイルを順に読んで', '2026-10-04T03:00:10Z'),
      ...titleLines,
      assistant('part04 を読みました。', '2026-10-04T03:00:12Z'),
    ]));
    const db = makeBatonDb();
    requestClaudeAutoHandoff({ payload: { session_id: sessionId, trigger: 'auto', cwd: '/work/app', transcript_path: transcriptPath },
      env: {}, config: ENABLED, openDb: () => db, dir, platform: 'linux' });
    await stopClaudeTurnForHandoff({ payload: { session_id: sessionId, cwd: '/work/app', transcript_path: transcriptPath },
      dir, launchWorker: async () => {} });
    let name = null;
    await runClaudeAutoHandoffWorker(sessionId, { dir, env: {}, pollMs: 10, acceptTimeoutMs: 300, transcriptTimeoutMs: 50,
      spawn: (command, args) => { name = args[1]; successorStarts(dir, sessionId)(args); return launchedOk(); } });
    return name;
  };
  // 端末の会話: Claude Code が付けた題（新しい方）
  assert.equal(await nameFor('aaaaaaaa-0000-4000-8000-000000000001', [
    { type: 'ai-title', aiTitle: 'ファイルの読み込み' }, { type: 'ai-title', aiTitle: '14ファイル順序読み込みと結果記録' },
  ]), '--name=app｜14ファイル順序読み込みと結果記録（自動引き継ぎ）');
  // Claude Desktop の会話と、人が名前を変えた会話: 題は custom-title に入る
  assert.equal(await nameFor('aaaaaaaa-0000-4000-8000-000000000002', [
    { type: 'custom-title', customTitle: 'MCP共有ラッパー設計' }, { type: 'ai-title', aiTitle: '別の題' },
  ]), '--name=app｜MCP共有ラッパー設計（自動引き継ぎ）');
  // 改行・二重引用符・長い題は、1行の引数として渡せる形にする
  assert.equal(await nameFor('aaaaaaaa-0000-4000-8000-000000000003', [
    { type: 'custom-title', customTitle: `"結果" を\n${'長'.repeat(60)}` },
  ]), '--name=app｜結果 を（自動引き継ぎ）');
}));

function makeMemoryDb() {
  const db = makeBatonDb();
  db.exec(`
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, merged_into TEXT);
    CREATE TABLE bodies (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, origin_session_id TEXT NOT NULL,
      turn_number INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, token_count INTEGER, created_at INTEGER NOT NULL,
      turn_start TEXT, UNIQUE(session_id, origin_session_id, turn_number, role));
    CREATE TABLE details (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, origin_session_id TEXT,
      turn_number INTEGER, tool_name TEXT NOT NULL, input_text TEXT, output_text TEXT, token_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, kind TEXT, source_id TEXT);
    CREATE UNIQUE INDEX uq_details_source ON details(session_id, origin_session_id, source_id) WHERE source_id IS NOT NULL;
  `);
  return db;
}

test('worker: 止めたターンを DB へ取り込み、ここまでにしたことと、実行されなかった道具を記録へ写す', () => withDir(async dir => {
  const block = (id, content, timestamp) =>
    ({ type: 'assistant', timestamp, message: { id, role: 'assistant', model: 'claude-opus-5', content: [content] } });
  const result = (id, text, isError = false) =>
    ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, ...(isError ? { is_error: true } : {}) }] } });
  const transcript = join(dir, 'work.jsonl');
  writeFileSync(transcript, jsonl([
    user('前の依頼', '2026-10-04T02:00:00Z'),
    assistant('前の回答', '2026-10-04T02:00:05Z', 'claude-opus-5'),
    user('a.mjs を直して', '2026-10-04T03:00:00Z'),
    block('m1', { type: 'text', text: '読みます。' }, '2026-10-04T03:00:01Z'),
    block('m1', { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/work/a.mjs' } }, '2026-10-04T03:00:01Z'),
    result('t1', 'export const a = 1;'),
    block('m2', { type: 'text', text: '直します。' }, '2026-10-04T03:00:03Z'),
    block('m2', { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/work/app/src/a.mjs', old_string: '1', new_string: '2' } }, '2026-10-04T03:00:03Z'),
    result('t2', 'ok'),
    block('m3', { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'npm test\n  --silent' } }, '2026-10-04T03:00:05Z'),
    result('t3', 'Exit code 1', true),
    // ここで自動圧縮を止めた。次の応答が呼んだ道具は、2つとも実行されていない
    block('m4', { type: 'text', text: '試験が落ちました。\n原因を見ます。' }, '2026-10-04T03:00:08Z'),
    block('m4', { type: 'tool_use', id: 't4', name: 'Read', input: { file_path: `/work/app/test/${'d'.repeat(200)}/a.test.mjs` } }, '2026-10-04T03:00:08Z'),
    block('m4', { type: 'tool_use', id: 't5', name: 'Grep', input: { pattern: 'expect\\(' } }, '2026-10-04T03:00:08Z'),
    result('t5', 'PreToolUse:Grep hook error', true),
    result('t4', 'PreToolUse:Read hook error', true),
  ]));
  const db = makeMemoryDb();
  requestClaudeAutoHandoff({ payload: { session_id: SESSION, trigger: 'auto', cwd: '/work/app', transcript_path: transcript },
    env: {}, config: ENABLED, openDb: () => db, dir, platform: 'linux' });
  // hook は並んで走る。記録に残る止めた道具は、応答の中の2つ目のこともある
  await stopClaudeTurnForHandoff({ payload: { session_id: SESSION, cwd: '/work/app', transcript_path: transcript, tool_use_id: 't5' },
    dir, launchWorker: async () => {} });
  const record = await runClaudeAutoHandoffWorker(SESSION, { dir, env: {}, pollMs: 10, acceptTimeoutMs: 300, transcriptTimeoutMs: 300,
    openDb: () => db,
    spawn: (command, args) => {
      successorStarts(dir, SESSION, () => db)(args);
      return { status: 0, stderr: '', stdout: 'backgrounded · a41a97ae · tl-app\n' };
    } });
  assert.equal(record.state, 'sent');
  assert.deepEqual(record.in_flight.steps, [
    { kind: 'text', content: '読みます。', timestamp: Date.parse('2026-10-04T03:00:01Z') },
    { kind: 'tool', name: 'Read', target: '/work/a.mjs', failed: false },
    { kind: 'text', content: '直します。', timestamp: Date.parse('2026-10-04T03:00:03Z') },
    { kind: 'tool', name: 'Edit', target: 'src/a.mjs', failed: false },
    { kind: 'tool', name: 'Bash', target: 'npm test --silent', failed: true },
    { kind: 'text', content: '試験が落ちました。 原因を見ます。', timestamp: Date.parse('2026-10-04T03:00:08Z') },
  ], '前のターンは入れない。止めた道具は、ここまでにしたことに入れない。作業ディレクトリの中は相対で書く');
  assert.deepEqual(record.in_flight.stopped_tools, [
    { name: 'Read', target: `…${'d'.repeat(159 - '/a.test.mjs'.length)}/a.test.mjs` }, { name: 'Grep', target: 'expect\\(' }],
    '長い場所は末尾を残す');
  assert.equal(record.in_flight.stopped_tools_total, 2);
  assert.deepEqual(record.in_flight.turn, { origin_session_id: SESSION, turn_number: 5,
    user_at: Date.parse('2026-10-04T03:00:00Z'), assistant_at: Date.parse('2026-10-04T03:00:08Z'), details: 10 });
  assert.equal(publicClaudeAutoHandoff(record).in_flight_captured, true);
  assert.equal(JSON.stringify(publicClaudeAutoHandoff(record)).includes('a.mjs'), false, '道具の対象は外へ見せない');

  // DB: 止めたターンは、発言を全部つないだ本文と、道具の入出力（止めた道具を含む）で入る
  assert.deepEqual(db.prepare('SELECT session_id, turn_number, role, text, created_at FROM bodies ORDER BY id').all().map(row => ({ ...row })), [
    { session_id: SESSION, turn_number: 5, role: 'user', text: 'a.mjs を直して', created_at: Date.parse('2026-10-04T03:00:00Z') },
    { session_id: SESSION, turn_number: 5, role: 'assistant', text: '読みます。\n\n直します。\n\n試験が落ちました。\n原因を見ます。',
      created_at: Date.parse('2026-10-04T03:00:08Z') },
  ]);
  assert.deepEqual(db.prepare(`SELECT kind, tool_name, turn_number FROM details WHERE origin_session_id = ? ORDER BY id`).all(SESSION)
    .map(row => `${row.kind}:${row.tool_name}:${row.turn_number}`), [
    'tool_input:Read:5', 'tool_output:Read:5', 'tool_input:Edit:5', 'tool_output:Edit:5', 'tool_input:Bash:5', 'tool_output:Bash:5',
    'tool_input:Read:5', 'tool_input:Grep:5', 'tool_output:Grep:5', 'tool_output:Read:5']);
}));

test('worker: 止めたターンを取り込めなくても後継を立て、取り込めなかったことを記録に残す', () => withDir(async dir => {
  const transcript = join(dir, 'work.jsonl');
  writeFileSync(transcript, jsonl([user('依頼', '2026-10-04T03:00:00Z'), assistant('途中です。', '2026-10-04T03:00:02Z'), toolUse('toolu_1', 'Read')]));
  const db = makeBatonDb(); // bodies も sessions も無い
  requestClaudeAutoHandoff({ payload: { session_id: SESSION, trigger: 'auto', cwd: '/work/app', transcript_path: transcript },
    env: {}, config: ENABLED, openDb: () => db, dir, platform: 'linux' });
  await stopClaudeTurnForHandoff({ payload: { session_id: SESSION, cwd: '/work/app', transcript_path: transcript, tool_use_id: 'toolu_1' },
    dir, launchWorker: async () => {} });
  const record = await runClaudeAutoHandoffWorker(SESSION, { dir, env: {}, pollMs: 10, acceptTimeoutMs: 300, transcriptTimeoutMs: 300,
    openDb: () => db,
    spawn: (command, args) => {
      successorStarts(dir, SESSION, () => db)(args);
      return { status: 0, stderr: '', stdout: 'backgrounded · a41a97ae · tl-app\n' };
    } });
  assert.equal(record.state, 'sent');
  assert.equal(record.in_flight.turn, null);
  assert.equal(record.in_flight.steps.length, 1);
  assert.equal(publicClaudeAutoHandoff(record).in_flight_captured, false);
}));

test('worker: 立ち上げの失敗は固定の理由を残し、受領を確かめられない時は後継を立て直さない', () => withDir(async dir => {
  const cases = [
    [{ spawn: () => ({ error: Object.assign(new Error('not found'), { code: 'ENOENT' }) }) }, 'failed', 'handoff_claude_cli_unavailable'],
    [{ spawn: () => ({ status: 1, stdout: '', stderr: 'Workspace not trusted' }) }, 'failed', 'handoff_successor_launch_failed'],
    [{ spawn: () => ({ status: 0, stdout: 'unexpected output', stderr: '' }) }, 'unknown', 'handoff_successor_launch_unconfirmed'],
    [{ spawn: () => ({ error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }) }, 'unknown', 'handoff_successor_launch_unconfirmed'],
    [{ spawn: () => ({ status: 1, stdout: 'backgrounded · a41a97ae · tl-app', stderr: 'late error' }) }, 'unknown', 'handoff_successor_launch_unconfirmed'],
    // 後継は立ったが、最初の指示の受領が期限までに残らない
    [{ spawn: launchedOk }, 'unknown', 'handoff_delivery_unconfirmed'],
  ];
  for (const [deps, state, code] of cases) {
    rmSync(join(dir, `${SESSION}.json`), { force: true });
    rmSync(join(dir, `${SESSION}.claim`), { force: true });
    const { record } = await runWorker(dir, deps);
    assert.deepEqual([record.state, record.error_code], [state, code], code);
    if (state === 'failed') {
      const output = await stopClaudeTurnForHandoff({ payload: { session_id: SESSION }, dir,
        launchWorker: async () => assert.fail('failed handoff must not relaunch') });
      assert.equal(output, null, code);
      assert.equal(request(dir).result.block, false, code);
      assert.deepEqual(readClaudeAutoHandoff(SESSION, dir), record, '失敗原本と記憶を保持する');
    }
  }
  // 結果が不明な引き継ぎは、次の道具でも立ち上げ直さない
  const launched = [];
  await stopClaudeTurnForHandoff({ payload: { session_id: SESSION, cwd: '/work/app' }, dir, launchWorker: async id => { launched.push(id); } });
  assert.deepEqual(launched, []);
  assert.equal((await runClaudeAutoHandoffWorker(SESSION, { dir, spawn: () => { throw new Error('must not spawn'); } })).state, 'unknown');
}));

test('worker: CLI の異常終了より受領を優先し、旧い会話を解放しない', () => withDir(async dir => {
  const { record, calls } = await runWorker(dir, { spawn: (_command, args) => {
    successorStarts(dir)(args);
    return { status: 1, stdout: '', stderr: 'launcher response lost after acceptance' };
  } });
  assert.equal(record.state, 'sent');
  assert.equal(record.successor.session_id, SUCCESSOR);
  assert.equal(record.accepted_at, 5000);
  assert.equal(calls.spawn.length, 1);
  assert.equal(request(dir).result.block, true);
}));

test('最初の指示: 後継だけが止めた時点の依頼を受け取り、この引き継ぎの指示だけが受領になる', () => withDir(async dir => {
  request(dir);
  await stopClaudeTurnForHandoff({ payload: { session_id: SESSION, cwd: '/work/app' }, dir, launchWorker: async () => {} });
  const accept = (overrides = {}) => acceptClaudeAutoContinuation({ predecessorId: SESSION, successorSessionId: SUCCESSOR, dir, ...overrides });
  const acceptance = () => existsSync(join(dir, `${SESSION}.accepted`))
    ? JSON.parse(readFileSync(join(dir, `${SESSION}.accepted`), 'utf8')) : null;
  const record = readClaudeAutoHandoff(SESSION, dir);
  const instruction = claudeContinuationInput(record);
  assert.equal(accept({ prompt: instruction }), null, '後継をまだ立てていない（stopped）');
  const inFlight = { user: { content: '依頼', timestamp: 1 }, last_fragment: null };
  const expected = { handoffId: record.handoff_id, projectPath: '/work/app', inFlight, transcriptPath: null };
  const write = fields => writeFileSync(join(dir, `${SESSION}.json`), JSON.stringify({ ...record, in_flight: inFlight, ...fields }));

  // 立ち上げ中（後継の ID はまだ記録に無い）: 指示が運ぶ引き継ぎ ID で後継と認める
  write({ state: 'launching' });
  assert.equal(accept(), null, '指示を持たない会話');
  assert.equal(accept({ prompt: '別の指示' }), null, '同じ project で人が始めた別の会話');
  assert.equal(accept({ prompt: 'Throughline自動継続 00000000-0000-4000-8000-000000000000\n…' }), null, '別の引き継ぎの指示');
  assert.equal(acceptance(), null);
  assert.deepEqual(accept({ prompt: instruction, now: 9_000 }), expected);
  assert.deepEqual(acceptance(), { handoff_id: record.handoff_id, successor_session_id: SUCCESSOR, accepted_at: 9_000 });
  assert.equal(readClaudeAutoHandoff(SESSION, dir).accepted_at, null, '記録は worker だけが書き換える');
  accept({ prompt: instruction, now: 9_999 });
  assert.equal(acceptance().accepted_at, 9_000, '受領は1回だけ残す');
  rmSync(join(dir, `${SESSION}.accepted`));

  // 後継の ID が記録に入った後: ID で後継と認める
  write({ state: 'launched', successor: { short_id: 'a41a97ae', session_id: null } });
  assert.equal(accept({ successorSessionId: 'bbbbbbbb-0000-4000-8000-000000000001', prompt: instruction }), null, '後継ではない会話');
  assert.equal(accept({ predecessorId: 'aaaaaaaa-0000-4000-8000-000000000009' }), null);
  assert.equal(accept({ predecessorId: `codex:${SESSION}` }), null);
  // 人が先に別の指示を打った時は、依頼は渡すが受領にはしない
  assert.deepEqual(accept({ prompt: '別の指示' }), expected);
  assert.equal(acceptance(), null);
  accept({ prompt: instruction, now: 9_500 });
  assert.equal(acceptance().accepted_at, 9_500);
}));

// ---- 後継を Claude Desktop で開く ----

function writeRecord(dir, sourceId, fields) {
  writeFileSync(join(dir, `${sourceId}.json`), JSON.stringify({ schema: 'throughline.claude-auto-handoff.v2', handoff_id: `h-${sourceId}`,
    source_session_id: sourceId, project_path: '/work/app', transcript_path: null, state: 'sent', requested_at: 1_000, updated_at: 1_000,
    settings: null, in_flight: null, successor: { short_id: SUCCESSOR.slice(0, 8), session_id: SUCCESSOR }, error_code: null, accepted_at: 2_000,
    desktop: { wanted: true, state: null, error_code: null, opened_at: null }, ...fields }));
}

test('PreCompact: Claude Desktop から始まった会話と、その後継の引き継ぎだけ、後継を Desktop で開く印を付ける（macOS）', () => withDir(dir => {
  const wanted = overrides => {
    rmSync(join(dir, `${SESSION}.json`), { force: true });
    request(dir, { ...overrides, env: { ...OPEN, ...overrides.env } });
    return readClaudeAutoHandoff(SESSION, dir).desktop;
  };
  const byDefault = overrides => {
    rmSync(join(dir, `${SESSION}.json`), { force: true });
    request(dir, overrides);
    return readClaudeAutoHandoff(SESSION, dir).desktop;
  };
  const desktopTranscript = join(dir, 'desktop.jsonl');
  writeFileSync(desktopTranscript, jsonl([{ ...user('読んで', '2026-10-08T12:00:00.000Z'), entrypoint: 'claude-desktop' },
    { ...assistant('読みました', '2026-10-08T12:00:05.000Z'), entrypoint: 'claude-desktop' }]));
  const cliTranscript = join(dir, 'cli.jsonl');
  writeFileSync(cliTranscript, jsonl([{ ...user('読んで', '2026-10-08T12:00:00.000Z'), entrypoint: 'cli' }]));

  // 既定では、Desktop から始まった会話の後継も移さない（移すと、話している最中の会話がスマホから消える）
  for (const platform of ['darwin', 'win32']) {
    const payload = platform === 'win32' ? { cwd: 'C:\\work\\app' } : undefined;
    assert.deepEqual(byDefault({ platform, payload, transcriptPath: desktopTranscript }), { wanted: false, state: null, error_code: null, opened_at: null }, platform);
    assert.equal(byDefault({ platform, payload, env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' } }).wanted, false, platform);
    assert.equal(byDefault({ platform, payload, transcriptPath: desktopTranscript, env: { THROUGHLINE_AUTO_HANDOFF_OPEN: 'on' } }).wanted, false, '知らない値では移さない');
  }
  writeRecord(dir, 'origin-desktop', { successor: { short_id: SESSION.slice(0, 8), session_id: SESSION } });
  assert.equal(byDefault({ platform: 'darwin', transcriptPath: cliTranscript }).wanted, false, '0.16.21 までの版が「移す」と記録した引き継ぎの後継が、さらに引き継ぐ時も移さない');
  rmSync(join(dir, 'origin-desktop.json'), { force: true });

  assert.deepEqual(wanted({ platform: 'darwin', transcriptPath: desktopTranscript }), { wanted: true, state: null, error_code: null, opened_at: null });
  assert.equal(wanted({ platform: 'darwin', env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' } }).wanted, true);
  assert.equal(wanted({ platform: 'darwin', transcriptPath: cliTranscript }).wanted, false, '端末から始めた会話の後継は、claude agents の一覧に出る');
  assert.equal(wanted({ platform: 'darwin' }).wanted, false);
  assert.equal(wanted({ platform: 'linux', transcriptPath: desktopTranscript }).wanted, false, 'Linux の Claude Code に --desktop は無い');
  assert.equal(wanted({ platform: 'linux', transcriptPath: desktopTranscript, env: { THROUGHLINE_AUTO_HANDOFF_OPEN: 'desktop' } }).wanted, false);
  assert.equal(wanted({ platform: 'win32', payload: { cwd: 'C:\\work\\app' }, env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' } }).wanted, true);
  assert.equal(wanted({ platform: 'win32', payload: { cwd: 'C:\\work\\app' } }).wanted, false);
  assert.equal(wanted({ platform: 'darwin', transcriptPath: cliTranscript, env: { THROUGHLINE_AUTO_HANDOFF_OPEN: 'desktop' } }).wanted, true);
  assert.equal(wanted({ platform: 'darwin', transcriptPath: desktopTranscript, env: { THROUGHLINE_AUTO_HANDOFF_OPEN: 'off' } }).wanted, false);

  // 裏で作業している後継がさらに引き継ぐ時は、元の会話の出どころを引き継ぐ（後継の transcript は cli）。
  writeRecord(dir, 'origin-desktop', { successor: { short_id: SESSION.slice(0, 8), session_id: SESSION } });
  assert.equal(wanted({ platform: 'darwin', transcriptPath: cliTranscript }).wanted, true);
  writeRecord(dir, 'origin-desktop', { successor: { short_id: SESSION.slice(0, 8), session_id: SESSION }, desktop: { wanted: false, state: null } });
  assert.equal(wanted({ platform: 'darwin', transcriptPath: cliTranscript }).wanted, false);
}));

test('PreToolUse: Desktop で開く引き継ぎは、止めた理由に、後継がターンを終えた時に Desktop へ開く事を書く', () => withDir(async dir => {
  const desktopTranscript = join(dir, 'desktop.jsonl');
  writeFileSync(desktopTranscript, jsonl([{ ...user('読んで', '2026-10-08T12:00:00.000Z'), entrypoint: 'claude-desktop' }]));
  // 接続登録の前に、アプリで見られるとは約束しない。
  request(dir, { platform: 'darwin', transcriptPath: desktopTranscript });
  const kept = await stopClaudeTurnForHandoff({ payload: { session_id: SESSION, cwd: '/work/app', tool_use_id: 't1' }, dir, launchWorker: async () => 1 });
  assert.match(kept.stopReason, /後継の会話は裏で作業を続けます。`claude agents` の一覧に出ます。後継のリモート接続は確認中です。登録確認まではアプリで見られるとは限りません。/);
  assert.doesNotMatch(kept.stopReason, /Claude Desktopへ開きます/);
  rmSync(join(dir, `${SESSION}.json`), { force: true });
  request(dir, { platform: 'darwin', transcriptPath: desktopTranscript, env: OPEN });
  const output = await stopClaudeTurnForHandoff({ payload: { session_id: SESSION, cwd: '/work/app', tool_use_id: 't1' }, dir, launchWorker: async () => 1 });
  assert.match(output.stopReason, /そのターンを終えた時にClaude Desktopへ開きます。途中の様子は `claude agents` の一覧で見られます。後継のリモート接続は確認中です。登録確認まではアプリで見られるとは限りません。$/);
}));

test('PreCompact: Claude Desktop から始まった会話と、その後継の引き継ぎだけ、後継をリモートコントロール付きで立てる印を付ける（OS に関係なく）', () => withDir(dir => {
  const wanted = overrides => {
    rmSync(join(dir, `${SESSION}.json`), { force: true });
    request(dir, overrides);
    return readClaudeAutoHandoff(SESSION, dir).remote_control;
  };
  const desktopTranscript = join(dir, 'desktop.jsonl');
  writeFileSync(desktopTranscript, jsonl([{ ...user('読んで', '2026-10-10T05:00:00.000Z'), entrypoint: 'claude-desktop' }]));
  const cliTranscript = join(dir, 'cli.jsonl');
  writeFileSync(cliTranscript, jsonl([{ ...user('読んで', '2026-10-10T05:00:00.000Z'), entrypoint: 'cli' }]));
  for (const platform of ['darwin', 'win32', 'linux']) {
    const payload = platform === 'win32' ? { cwd: 'C:\\work\\app' } : undefined;
    assert.deepEqual(wanted({ platform, payload, transcriptPath: desktopTranscript }), { wanted: true, state: null }, platform);
    assert.equal(wanted({ platform, payload, env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' } }).wanted, true, platform);
    assert.equal(wanted({ platform, payload, transcriptPath: cliTranscript }).wanted, false, `${platform}: 端末から始めた会話の後継には付けない`);
    assert.equal(wanted({ platform, payload }).wanted, false, platform);
    assert.equal(wanted({ platform, payload, transcriptPath: cliTranscript, env: { THROUGHLINE_AUTO_HANDOFF_REMOTE_CONTROL: 'on' } }).wanted, true, platform);
    assert.equal(wanted({ platform, payload, transcriptPath: desktopTranscript, env: { THROUGHLINE_AUTO_HANDOFF_REMOTE_CONTROL: 'off' } }).wanted, false, platform);
  }
  // 裏で作業している後継がさらに引き継ぐ時は、元の会話の出どころを引き継ぐ（後継の transcript は cli）。
  writeRecord(dir, 'origin-desktop', { successor: { short_id: SESSION.slice(0, 8), session_id: SESSION }, remote_control: { wanted: true, state: 'requested' } });
  assert.equal(wanted({ platform: 'darwin', transcriptPath: cliTranscript }).wanted, true);
  writeRecord(dir, 'origin-desktop', { successor: { short_id: SESSION.slice(0, 8), session_id: SESSION }, remote_control: { wanted: false, state: null } });
  assert.equal(wanted({ platform: 'darwin', transcriptPath: cliTranscript }).wanted, false);
}));

test('worker: 印のある引き継ぎは、後継を --remote-control=<後継の名前> 付きで立てる。印の無い引き継ぎには付けない', () => withDir(async dir => {
  const run = async (sessionId, env) => {
    const transcriptPath = join(dir, `${sessionId}.jsonl`);
    writeFileSync(transcriptPath, jsonl([{ ...user('14個のファイルを順に読んで', '2026-10-10T05:00:10Z'), entrypoint: env.CLAUDE_CODE_ENTRYPOINT ?? 'cli' },
      { type: 'custom-title', customTitle: 'マビノギ BOT 開発' }, assistant('part04 を読みました。', '2026-10-10T05:00:12Z')]));
    const db = makeBatonDb();
    requestClaudeAutoHandoff({ payload: { session_id: sessionId, trigger: 'auto', cwd: '/work/OpenLogicool', transcript_path: transcriptPath },
      env, config: ENABLED, openDb: () => db, dir, platform: 'linux' });
    await stopClaudeTurnForHandoff({ payload: { session_id: sessionId, cwd: '/work/OpenLogicool', transcript_path: transcriptPath },
      dir, launchWorker: async () => {} });
    const launches = [];
    const record = await runClaudeAutoHandoffWorker(sessionId, { dir, env: {}, pollMs: 10, acceptTimeoutMs: 300, transcriptTimeoutMs: 50,
      readTerminalRemoteControl: () => 'https://claude.ai/code/session_test',
      spawn: (command, args) => {
        if (args[0] === 'auth') return { status: 0, stdout: JSON.stringify({ loggedIn: true }) };
        launches.push(args); successorStarts(dir, sessionId)(args);
        writeFileSync(join(dir, `${SUCCESSOR}.jsonl`), jsonl([assistant('作業を続けます。', '2026-10-10T05:00:13Z')]));
        return launchedOk(); } });
    return { record, launches };
  };
  const desktop = await run('bbbbbbbb-0000-4000-8000-000000000001', { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' });
  assert.equal(desktop.launches.length, 1);
  assert.deepEqual(desktop.launches[0].slice(0, 3), ['--bg', '--name=OpenLogicool｜マビノギ BOT 開発（自動引き継ぎ）', '--remote-control=OpenLogicool｜マビノギ BOT 開発（自動引き継ぎ）']);
  assert.equal(desktop.record.state, 'sent');
  assert.deepEqual(desktop.record.remote_control, { wanted: true, state: 'registered', url: 'https://claude.ai/code/session_test' });
  assert.equal(publicClaudeAutoHandoff(desktop.record).remote_control_state, 'registered');

  const terminal = await run('bbbbbbbb-0000-4000-8000-000000000002', {});
  assert.ok(!terminal.launches[0].some(arg => arg.startsWith('--remote-control')));
  assert.deepEqual(terminal.record.remote_control, { wanted: false, state: null });
  assert.equal(publicClaudeAutoHandoff(terminal.record).remote_control_state, null);
}));

test('worker: macOSの表示接続を拒否された時は、不可視の後継へ再試行せず元を継続する', () => withDir(async dir => {
  const sessionId = 'cccccccc-0000-4000-8000-000000000001';
  const transcriptPath = join(dir, `${sessionId}.jsonl`);
  writeFileSync(transcriptPath, jsonl([{ ...user('読んで', '2026-10-10T05:00:10Z'), entrypoint: 'claude-desktop' }, assistant('読みました。', '2026-10-10T05:00:12Z')]));
  const db = makeBatonDb();
  requestClaudeAutoHandoff({ payload: { session_id: sessionId, trigger: 'auto', cwd: '/work/app', transcript_path: transcriptPath },
    env: OPEN, config: ENABLED, openDb: () => db, dir, platform: 'darwin' });
  await stopClaudeTurnForHandoff({ payload: { session_id: sessionId, cwd: '/work/app', transcript_path: transcriptPath }, dir, launchWorker: async () => {} });
  const launches = [];
  const record = await runClaudeAutoHandoffWorker(sessionId, { dir, platform: 'darwin', env: {}, pollMs: 10, acceptTimeoutMs: 300, transcriptTimeoutMs: 50,
    spawn: (command, args) => {
      if (args[0] === 'auth') return { status: 0, stdout: JSON.stringify({ loggedIn: true }) };
      launches.push(args.some(arg => arg.startsWith('--remote-control')));
      if (launches.length === 1) return { status: 1, stdout: '', stderr: 'Remote Control requires a claude.ai login' };
      successorStarts(dir, sessionId)(args); return launchedOk();
    } });
  assert.deepEqual(launches, [true], '表示無しでの再起動はしない');
  assert.equal(record.state, 'failed'); assert.equal(record.error_code, 'handoff_remote_control_unavailable');
  assert.equal(record.successor, null);
  assert.equal(await stopClaudeTurnForHandoff({ payload: { session_id: sessionId }, dir }), null);
  assert.deepEqual(record.remote_control, { wanted: true, state: 'unavailable' });
  assert.equal(publicClaudeAutoHandoff(record).remote_control_state, 'unavailable');
  assert.equal(publicClaudeAutoHandoff(record).desktop_state, 'waiting', 'Desktop へ開く印は変わらない');
}));

test('Stop: Desktop で開く引き継ぎの後継がターンを終えたら、移す process を1回だけ起動する', () => withDir(async dir => {
  const launched = [];
  const launch = async (id) => { launched.push(id); };
  // 対象でない会話
  assert.equal(await requestClaudeDesktopOpen({ env: OPEN, sessionId: SUCCESSOR, dir, launch }), null);
  // 移す処理は既定で無効。0.16.21 までの版が「移す」と記録した引き継ぎの後継がターンを終えても、止めない・移さない（ADR 0051）
  writeRecord(dir, SESSION, {});
  for (const env of [{}, { THROUGHLINE_AUTO_HANDOFF_OPEN: 'off' }, { THROUGHLINE_AUTO_HANDOFF_OPEN: 'on' }]) {
    assert.equal(await requestClaudeDesktopOpen({ env, sessionId: SUCCESSOR, dir, launch }), null, JSON.stringify(env));
  }
  assert.deepEqual(launched, []);
  assert.equal(readClaudeAutoHandoff(SESSION, dir).desktop.state, null, '記録も変えない');
  writeRecord(dir, SESSION, { desktop: { wanted: false, state: null } });
  assert.equal(await requestClaudeDesktopOpen({ env: OPEN, sessionId: SUCCESSOR, dir, launch }), null, '端末から始めた会話の後継は移さない');
  writeRecord(dir, SESSION, { state: 'failed', error_code: 'handoff_successor_launch_failed', successor: null });
  assert.equal(await requestClaudeDesktopOpen({ env: OPEN, sessionId: SUCCESSOR, dir, launch }), null, '後継が立たなかった引き継ぎでは動かない');
  // 対象の後継
  writeRecord(dir, SESSION, {});
  assert.equal(await requestClaudeDesktopOpen({ env: OPEN, sessionId: SESSION, dir, launch }), null, '旧い会話自身の Stop では動かない');
  assert.equal(await requestClaudeDesktopOpen({ env: OPEN, sessionId: SUCCESSOR, dir, launch }), `h-${SESSION}`);
  assert.deepEqual(launched, [SESSION]);
  assert.equal(readClaudeAutoHandoff(SESSION, dir).desktop.state, 'requested');
  assert.equal(await requestClaudeDesktopOpen({ env: OPEN, sessionId: SUCCESSOR, dir, launch }), null, '2回目の Stop では起動しない');
  assert.deepEqual(launched, [SESSION]);

  // 後継自身が引き継ぎの途中（作業は次の後継が続ける）なら、移さない
  writeRecord(dir, SESSION, {});
  writeRecord(dir, SUCCESSOR, { state: 'stopped', successor: null });
  assert.equal(await requestClaudeDesktopOpen({ env: OPEN, sessionId: SUCCESSOR, dir, launch }), null);
  assert.deepEqual(launched, [SESSION]);

  // 起動に失敗した時は理由を残す
  rmSync(join(dir, `${SUCCESSOR}.json`));
  assert.equal(await requestClaudeDesktopOpen({ env: OPEN, sessionId: SUCCESSOR, dir, launch: async () => { throw new Error('spawn'); } }), null);
  assert.deepEqual([readClaudeAutoHandoff(SESSION, dir).desktop.state, readClaudeAutoHandoff(SESSION, dir).desktop.error_code], ['failed', 'desktop_open_start_failed']);
}));

test('Stop: 受領を確かめられなかった引き継ぎ（unknown）でも、その後継がターンを終えたら Desktop へ移す', () => withDir(async dir => {
  const launched = [];
  const launch = async (id) => { launched.push(id); };
  // worker は、後継の最初の指示の受領を待ち切れなかった。記録にあるのは後継の短い ID だけ
  const unconfirmed = { state: 'unknown', error_code: 'handoff_delivery_unconfirmed', accepted_at: null,
    successor: { short_id: SUCCESSOR.slice(0, 8), session_id: null } };
  writeRecord(dir, SESSION, unconfirmed);
  assert.equal(await requestClaudeDesktopOpen({ env: OPEN, sessionId: 'bbbbbbbb-0000-4000-8000-000000000002', dir, launch }), null, '別の会話の Stop では動かない');
  assert.equal(await requestClaudeDesktopOpen({ env: OPEN, sessionId: SUCCESSOR, dir, launch }), `h-${SESSION}`);
  assert.deepEqual(launched, [SESSION]);
  const record = readClaudeAutoHandoff(SESSION, dir);
  assert.deepEqual(record.successor, { short_id: SUCCESSOR.slice(0, 8), session_id: SUCCESSOR }, '移す process が使う後継の ID を記録へ入れる');
  assert.deepEqual([record.state, record.error_code, record.desktop.state], ['unknown', 'handoff_delivery_unconfirmed', 'requested'],
    '受領を確かめられなかった事は、記録に残したままにする');
  assert.equal(await requestClaudeDesktopOpen({ env: OPEN, sessionId: SUCCESSOR, dir, launch }), null, '2回目の Stop では起動しない');

  // 移す process が、手すきを待ち切れずに戻った（fox の実物、2026-10-11 02:51）。記録には後継の session id が入っている。
  // 次の Stop で、同じ記録からやり直す
  const busy = await runClaudeDesktopOpen(SESSION, { dir, env: {}, pollMs: 10, idleTimeoutMs: 40, pty: () => { throw new Error('must not open'); },
    spawn: (command, args) => { assert.equal(args[0], 'agents'); return { status: 0, stdout: JSON.stringify([{ id: SUCCESSOR.slice(0, 8), kind: 'background', status: 'busy' }]) }; } });
  assert.deepEqual([busy.state, busy.desktop.state, busy.successor.session_id], ['unknown', null, SUCCESSOR]);
  assert.equal(await requestClaudeDesktopOpen({ env: OPEN, sessionId: `${SUCCESSOR.slice(0, 8)}-0000-4000-8000-000000000009`, dir, launch }), null, '短い ID が同じでも、別の会話の Stop では動かない');
  assert.equal(await requestClaudeDesktopOpen({ env: OPEN, sessionId: SUCCESSOR, dir, launch }), `h-${SESSION}`, '戻った後の Stop でやり直す');
  assert.deepEqual(launched, [SESSION, SESSION]);
  assert.equal(readClaudeAutoHandoff(SESSION, dir).desktop.state, 'requested');

  // 移す process は、その記録で後継を止めて Desktop で開く
  const calls = [];
  const opened = await runClaudeDesktopOpen(SESSION, { dir, env: {}, pollMs: 10, idleTimeoutMs: 500,
    spawn: (command, args) => { calls.push(args.slice(0, 2).join(' '));
      return args[0] === 'agents' ? { status: 0, stdout: JSON.stringify([{ id: SUCCESSOR.slice(0, 8), kind: 'background', status: 'idle' }]) } : { status: 0, stdout: '' }; },
    pty: (command, args) => { calls.push(args.join(' ')); return { status: 0, stdout: `Opening session ${SUCCESSOR} in Claude Desktop` }; } });
  assert.deepEqual(calls, ['agents --json', `stop ${SUCCESSOR.slice(0, 8)}`, `--desktop --resume ${SUCCESSOR}`]);
  assert.deepEqual([opened.state, opened.desktop.state], ['unknown', 'opened']);
}));

test('Desktop で開く: 後継が手すきになるのを待って止め、擬似端末の中で claude --desktop --resume を呼ぶ', () => withDir(async dir => {
  const shortId = SUCCESSOR.slice(0, 8);
  const run = async ({ statuses, stopStatus = 0, opened, beforePoll = () => {}, idleTimeoutMs }) => {
    writeRecord(dir, SESSION, { desktop: { wanted: true, state: 'requested', error_code: null, opened_at: null } });
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push([command, ...args]);
      if (args[0] === 'agents') {
        beforePoll();
        const status = statuses.length > 1 ? statuses.shift() : statuses[0];
        return { status: 0, stdout: JSON.stringify([{ id: shortId, kind: 'interactive', status: 'idle' }, { id: 'ffffffff', kind: 'background', status: 'idle' },
          ...(status === null ? [] : [{ id: shortId, kind: 'background', status, sessionId: SUCCESSOR }])]) };
      }
      assert.deepEqual(options.env, { PATH: '/bin' }, '会話ごとの環境変数は渡さない');
      return { status: stopStatus, stdout: `stopped ${shortId}\n` };
    };
    const pty = (command, args, options) => { calls.push(['pty', command, ...args, options.cwd]); return opened; };
    // busy→idle の成功試験は poll の順序を検査する。Windows CI の負荷で60msを越えても打ち切らない。
    // busy のまま / 一覧無しの期限切れ試験だけは短い実時間を使う。後継の交替を次のpollで見る試験も5秒待つ。
    const record = await runClaudeDesktopOpen(SESSION, { dir, env: { PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' }, spawn, pty,
      idleTimeoutMs: idleTimeoutMs ?? (statuses.length > 1 ? 5_000 : 60), pollMs: 5 });
    return { record, calls };
  };
  const ok = { status: 0, stdout: `\u0004\b\bOpening session ${SUCCESSOR} in Claude Desktop\r\n`, stderr: '' };

  // macOS の実測（2026-10-08）: 作業中は busy、ターンを終えると idle。どちらも `--desktop --resume` は断られ、stop の後だけ通る。
  const done = await run({ statuses: ['busy', 'busy', 'idle'], opened: ok });
  assert.deepEqual(done.calls.slice(-2), [['claude', 'stop', shortId], ['pty', 'claude', '--desktop', '--resume', SUCCESSOR, '/work/app']]);
  assert.equal(done.calls.filter(call => call[1] === 'agents').length, 3);
  assert.deepEqual([done.record.desktop.state, done.record.desktop.error_code, typeof done.record.desktop.opened_at], ['opened', null, 'number']);
  assert.equal(done.record.state, 'sent', '引き継ぎの状態は変えない');
  assert.deepEqual([publicClaudeAutoHandoff(done.record).desktop_state, publicClaudeAutoHandoff(done.record).desktop_error_code], ['opened', null]);

  // 手すきにならない（次のターンが始まった）: 止めずに戻り、次の Stop でやり直せる状態にする
  const busy = await run({ statuses: ['busy'], opened: ok });
  assert.equal(busy.calls.some(call => call[1] === 'stop' || call[0] === 'pty'), false);
  assert.equal(busy.record.desktop.state, null);
  const missing = await run({ statuses: [null], opened: ok });
  assert.equal(missing.calls.some(call => call[1] === 'stop'), false, '一覧に無い会話は止めない');

  // 待つ間に、後継がさらに引き継ぎを始めた
  const superseded = await run({ statuses: ['busy'], opened: ok,
    beforePoll: () => writeRecord(dir, SUCCESSOR, { state: 'requested', successor: null }), idleTimeoutMs: 5_000 });
  assert.equal(superseded.record.desktop.state, 'superseded');
  assert.equal(superseded.calls.some(call => call[1] === 'stop'), false);
  rmSync(join(dir, `${SUCCESSOR}.json`));

  // 止められない・開けない時は、固定の理由を残す
  const stopFailed = await run({ statuses: ['idle'], stopStatus: 1, opened: ok });
  assert.deepEqual([stopFailed.record.desktop.state, stopFailed.record.desktop.error_code], ['failed', 'desktop_open_stop_failed']);
  assert.equal(stopFailed.calls.some(call => call[0] === 'pty'), false);
  const refused = await run({ statuses: ['idle'], opened: { status: 1, stdout: `Session ${SUCCESSOR} is open in another terminal. Run /desktop there instead.\r\n`, stderr: '' } });
  assert.deepEqual([refused.record.desktop.state, refused.record.desktop.error_code], ['failed', 'desktop_open_failed']);

  // Windows は新しい console の中で動かすので、出た文を読めない。終了 code だけで成否を決める
  const windowsOk = await run({ statuses: ['idle'], opened: { status: 0, stdout: '', stderr: '', outputUnavailable: true } });
  assert.equal(windowsOk.record.desktop.state, 'opened');
  const windowsRefused = await run({ statuses: ['idle'], opened: { status: 1, stdout: '', stderr: '', outputUnavailable: true } });
  assert.deepEqual([windowsRefused.record.desktop.state, windowsRefused.record.desktop.error_code], ['failed', 'desktop_open_failed']);

  // 対象でない記録には何もしない
  writeRecord(dir, SESSION, {});
  const untouched = await runClaudeDesktopOpen(SESSION, { dir, spawn: () => { throw new Error('must not run'); }, pty: () => { throw new Error('must not run'); } });
  assert.equal(untouched.desktop.state, null);
}));

// ---- ほかの会話から届いた文を保留している後継（ADR 0050） ----

// Claude Code 2.1.296 の transcript の形。ターンの最後の assistant は `stop_reason: end_turn`、道具を呼ぶ行は `tool_use`。
const endTurn = text => ({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
const callsTool = id => ({ type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] } });
const turnTail = [{ type: 'system', subtype: 'stop_hook_summary' }, { type: 'system', subtype: 'turn_duration' }, { type: 'last-prompt' }];
// 保留の知らせは system の行で、user の行にも順番待ちの行にもならない（2026-10-11 の Windows と macOS の実測）
const heldNotice = { type: 'system', subtype: 'informational', level: 'warning', content: 'Held peer message from another session' };

test('transcript: 終わったターンで止まっている時だけ、印（transcript の大きさ）を返す', () => withDir(dir => {
  const path = join(dir, 'successor.jsonl');
  const mark = entries => { writeFileSync(path, jsonl(entries)); return readFinishedTurnMark(path); };
  const finished = [user('続けて'), callsTool('t1'), toolResult('t1', 'ok'), endTurn('終わりました'), ...turnTail];

  assert.equal(mark(finished), Buffer.byteLength(jsonl(finished)));
  assert.equal(typeof mark([...finished, heldNotice]), 'number', '保留の知らせが後ろにあっても、ターンは終わっている');
  assert.equal(mark([user('続けて'), callsTool('t1')]), null, '道具の許可を待っている（結果の無い道具の呼び出し）');
  assert.equal(mark([user('続けて'), callsTool('t1'), toolResult('t1', 'ok')]), null, '道具の結果の後、次の発言を待っている');
  assert.equal(mark([...finished, user('次はこれ')]), null, '次の指示が届いている');
  assert.equal(mark([...finished, { type: 'queue-operation', operation: 'enqueue' }]), null, '順番待ちの指示が残っている');
  assert.equal(typeof mark([...finished, { type: 'queue-operation', operation: 'enqueue' }, { type: 'queue-operation', operation: 'remove' }]), 'number',
    '消された順番待ちは数えない');
  assert.equal(mark([user('続けて'), assistant('途中')]), null, '`stop_reason` の無い行では決めない');
  assert.equal(mark([user('続けて'), { type: 'assistant', message: { role: 'assistant', stop_reason: 'max_tokens', content: [{ type: 'text', text: '切れた' }] } }]), null);
  assert.equal(typeof mark([...finished, { ...user('subagent の中'), isSidechain: true }]), 'number', 'subagent の行は見ない');
  assert.equal(mark([]), null);
  assert.equal(readFinishedTurnMark(join(dir, 'missing.jsonl')), null, '読めない時は決めない');
  assert.equal(readFinishedTurnMark(null), null);

  // 末尾だけを読む。長い transcript でも、最後のターンの行で決まる
  const long = [...Array.from({ length: 400 }, (_, index) => user(`${index}`.padEnd(4_000, 'x'))), ...finished];
  assert.equal(mark(long), Buffer.byteLength(jsonl(long)));
}));

test('Stop: 後継の transcript の場所を、移す process のために記録へ残す', () => withDir(async dir => {
  writeRecord(dir, SESSION, {});
  const launch = async () => {};
  assert.equal(await requestClaudeDesktopOpen({ env: OPEN, sessionId: SUCCESSOR, transcriptPath: '/home/u/.claude/projects/-work-app/successor.jsonl', dir, launch }), `h-${SESSION}`);
  assert.deepEqual(readClaudeAutoHandoff(SESSION, dir).successor,
    { short_id: SUCCESSOR.slice(0, 8), session_id: SUCCESSOR, transcript_path: '/home/u/.claude/projects/-work-app/successor.jsonl' });
  assert.equal(JSON.stringify(publicClaudeAutoHandoff(readClaudeAutoHandoff(SESSION, dir))).includes('successor.jsonl'), false, '公開の表示には場所を出さない');
}));

test('Desktop で開く: 保留の文で waiting のままの後継も、ターンが終わっていれば止めて開く。ターンの途中の許可待ちは移さない', () => withDir(async dir => {
  const shortId = SUCCESSOR.slice(0, 8);
  const transcript = join(dir, 'successor.jsonl');
  const finished = [user('続けて'), callsTool('t1'), toolResult('t1', 'ok'), endTurn('終わりました'), ...turnTail, heldNotice];
  const run = async ({ entries, agent = {}, recordTranscript = transcript, onPoll = () => {} }) => {
    writeFileSync(transcript, jsonl(entries));
    writeRecord(dir, SESSION, { successor: { short_id: shortId, session_id: SUCCESSOR, ...(recordTranscript ? { transcript_path: recordTranscript } : {}) },
      desktop: { wanted: true, state: 'requested', error_code: null, opened_at: null } });
    const calls = [];
    let polls = 0;
    const spawn = (command, args) => {
      calls.push(args[0]);
      if (args[0] !== 'agents') return { status: 0, stdout: '' };
      onPoll(polls += 1);
      return { status: 0, stdout: JSON.stringify([{ id: shortId, kind: 'background', status: 'waiting', waitingFor: 'permission prompt', state: 'done', ...agent }]) };
    };
    const pty = (command, args) => { calls.push(args.join(' ')); return { status: 0, stdout: `Opening session ${SUCCESSOR} in Claude Desktop` }; };
    const record = await runClaudeDesktopOpen(SESSION, { dir, env: {}, spawn, pty, idleTimeoutMs: 80, pollMs: 5 });
    return { record, calls };
  };
  const untouched = result => {
    assert.equal(result.calls.some(call => call === 'stop' || call.startsWith('--desktop')), false, '止めない・開かない');
    assert.equal(result.record.desktop.state, null, '次の Stop でやり直せる');
  };

  // Windows と macOS の実測（2026-10-11）: ほかの会話から届いた文を保留している間、ターンを終えても `waiting / permission prompt`
  const held = await run({ entries: finished });
  assert.deepEqual(held.calls, ['agents', 'agents', 'stop', `--desktop --resume ${SUCCESSOR}`], '続けて2回、同じ所で止まっているのを見てから止める');
  assert.equal(held.record.desktop.state, 'opened');
  // ターンの終わりに付く見立てが blocked の時（実機の後継）も同じ
  assert.equal((await run({ entries: finished, agent: { state: 'blocked' } })).record.desktop.state, 'opened');

  // 道具の許可を本当に待っている（ターンの途中）
  untouched(await run({ entries: [user('続けて'), callsTool('t1')] }));
  // 保留を持ったまま、次のターンが動いている
  untouched(await run({ entries: [...finished, user('次はこれ'), callsTool('t2'), toolResult('t2', 'ok')] }));
  untouched(await run({ entries: finished, agent: { state: 'working' } }));
  // 見ている間に transcript が伸び続ける（指示が届いた）
  untouched(await run({ entries: finished, onPoll: () => appendFileSync(transcript, jsonl([{ type: 'last-prompt' }])) }));
  const arrived = await run({ entries: finished, onPoll: count => { if (count === 2) appendFileSync(transcript, jsonl([user('次はこれ')])); } });
  untouched(arrived);
  // transcript の場所が記録に無い（0.16.19 までの版が残した記録）・読めない時は、今までどおり待つ
  untouched(await run({ entries: finished, recordTranscript: null }));
  untouched(await run({ entries: finished, recordTranscript: join(dir, 'missing.jsonl') }));
  // busy は、transcript が終わったターンに見えても移さない
  untouched(await run({ entries: finished, agent: { status: 'busy' } }));
}));

test('公開CLI: --host claude は enable・disable・status・worker を受け取る', () => {
  assert.equal(parseAutoHandoffArgs(['status', '--json']).host, 'codex');
  assert.deepEqual(
    (({ action, host, project, json }) => ({ action, host, project, json }))(parseAutoHandoffArgs(['enable', '--host', 'claude', '--project', REPO_ROOT, '--json'])),
    { action: 'enable', host: 'claude', project: REPO_ROOT, json: true },
  );
  assert.equal(parseAutoHandoffArgs(['status', '--host', 'claude', '--operation', 'id']).operation, 'id');
  assert.equal(parseAutoHandoffArgs(['worker', '--host', 'claude', '--operation', SESSION]).action, 'worker');
  assert.equal(parseAutoHandoffArgs(['desktop-open', '--host', 'claude', '--operation', SESSION]).action, 'desktop-open');
  for (const args of [['resume', '--host', 'claude', '--operation', 'id'], ['detail', '--host', 'claude', '--operation', 'id', '--origin', 'A', '--turn', '1'],
    ['worker', '--host', 'claude'], ['status', '--host', 'grok'], ['status', '--host'], ['disable', '--host', 'claude', '--project', REPO_ROOT],
    ['desktop-open', '--host', 'claude'], ['desktop-open', '--operation', SESSION]]) {
    assert.throws(() => parseAutoHandoffArgs(args), JSON.stringify(args));
  }
});

// ---- 実際の CLI を temp HOME で動かす ----

function childEnv(home, extra = {}) {
  // 設定とstateの置き場も一時HOMEへ向ける（本物のruntime error storeへ書かない）。
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    THROUGHLINE_NO_VSCODE: '1',
    CLAUDE_PROJECT_DIR: '',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_MESSAGING_SOCKET: '',
    CLAUDE_CODE_MESSAGING_TOKEN: '',
    ...extra,
  };
}

function cli(home, args, input = '', extra = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, env: childEnv(home, extra), input, encoding: 'utf8' });
}

/** 本物の claude を起動させない。すぐ失敗する偽物を PATH の先頭に置く。 */
function fakeClaudePath(home) {
  const bin = join(home, 'fake-bin');
  mkdirSync(bin, { recursive: true });
  if (process.platform === 'win32') writeFileSync(join(bin, 'claude.ps1'), 'exit 1\r\n');
  else {
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nif [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi\nexit 1\n`);
    chmodSync(join(bin, 'claude'), 0o755);
  }
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
  return { [pathKey]: `${bin}${delimiter}${process.env[pathKey] ?? ''}` };
}

test('公開CLI: enable は3つの hook と設定を書き、disable は自分の hook だけを外す。Codex の設定には触らない', () => withDir(home => {
  const settingsPath = join(home, '.claude', 'settings.json');
  mkdirSync(dirname(settingsPath), { recursive: true });
  // 他製品の hook と、0.13.0 が置いた PreCompact がある状態から始める
  const others = { PreCompact: [{ hooks: [{ type: 'command', command: 'other-product pre-compact' }] }],
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk hook claude' }] }],
    Stop: [{ hooks: [{ type: 'command', command: 'throughline process-turn', async: true }] }] };
  writeFileSync(settingsPath, JSON.stringify({ model: 'sonnet', hooks: {
    PreCompact: [{ hooks: [{ type: 'command', command: 'throughline pre-compact' }] }, ...others.PreCompact],
    PreToolUse: others.PreToolUse, Stop: others.Stop } }));

  const before = JSON.parse(cli(home, ['auto-handoff', 'status', '--host', 'claude', '--json']).stdout);
  assert.deepEqual(before, { host: 'claude', config: { schema: 'throughline.claude-auto-handoff.v1', enabled: false, projects: [] },
    hooks: { registered: false }, handoffs: [] });
  assert.equal(existsSync(join(home, '.throughline')), false, 'status は何も作らない');

  const enabled = cli(home, ['auto-handoff', 'enable', '--host', 'claude', '--json']);
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.equal(JSON.parse(enabled.stdout).status, 'enabled');
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.equal(settings.model, 'sonnet');
  // 今の形で登録済みの PreCompact は、並びを動かさない。足りない hook だけを後ろへ足す（ADR 0063）
  const forwardWait = { hooks: [{ type: 'command', command: 'throughline claude-forward-wait', asyncRewake: true, timeout: 86400 }] };
  assert.deepEqual(settings.hooks, {
    PreCompact: [{ hooks: [{ type: 'command', command: 'throughline pre-compact' }] }, ...others.PreCompact],
    PreToolUse: [...others.PreToolUse, { hooks: [{ type: 'command', command: 'throughline pre-tool-use', timeout: 240 }] }],
    Stop: [...others.Stop, forwardWait],
  });
  const again = cli(home, ['auto-handoff', 'enable', '--host', 'claude', '--json']);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(readFileSync(settingsPath, 'utf8'), JSON.stringify(settings, null, 2) + '\n', '2回目は書き換えない');

  assert.equal(cli(home, ['auto-handoff', 'status', '--host', 'claude']).stdout,
    '自動継続: 有効（Claude Code）\nhook（PreCompact・PreToolUse・Stop）: 登録済み\n');
  assert.equal(existsSync(join(home, '.throughline', 'codex-auto-handoff.json')), false);
  assert.equal(JSON.parse(cli(home, ['auto-handoff', 'status', '--json']).stdout).config.enabled, false, 'Codex は無効のまま');

  // 前の版が登録した2つだけの端末（自分の hook の後ろに他製品の hook がある）で、版を上げた時の install の形:
  // 前からある2つの並びは動かさず、Stop の待つ hook だけを足す
  const later = { hooks: [{ type: 'command', command: 'later-product pre-tool-use' }] };
  writeFileSync(settingsPath, JSON.stringify({ ...settings, hooks: { ...settings.hooks,
    PreToolUse: [...settings.hooks.PreToolUse, later], Stop: others.Stop } }, null, 2) + '\n');
  assert.equal(JSON.parse(cli(home, ['auto-handoff', 'status', '--host', 'claude', '--json']).stdout).hooks.registered, false);
  assert.equal(cli(home, ['auto-handoff', 'enable', '--host', 'claude', '--json']).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, 'utf8')).hooks, { ...settings.hooks,
    PreToolUse: [...settings.hooks.PreToolUse, later], Stop: [...others.Stop, forwardWait] });

  const disabled = JSON.parse(cli(home, ['auto-handoff', 'disable', '--host', 'claude', '--json']).stdout);
  assert.equal(disabled.config.enabled, false);
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, 'utf8')).hooks, { ...others, PreToolUse: [...others.PreToolUse, later] });
  const unsupported = cli(home, ['auto-handoff', 'resume', '--host', 'claude', '--operation', 'x', '--json']);
  assert.equal(unsupported.status, 1);
  assert.deepEqual(JSON.parse(unsupported.stdout), { status: 'failed', code: 'auto_handoff_action_unsupported' });
}));

test('hook: 自動圧縮を止め、次の道具を止めて worker を起動し、後継の最初の指示へ止めた時点の依頼と記憶を注入する', () => withDir(async home => {
  const project = join(home, 'project');
  mkdirSync(project, { recursive: true });
  const transcriptPath = join(home, 'transcript.jsonl');
  const base = Date.parse('2026-10-04T03:00:00Z');
  const at = seconds => new Date(base + seconds * 1000).toISOString();
  writeFileSync(transcriptPath, jsonl([
    user('成果物の1行目には必ず「約束: MANGO-4417」と書くこと', at(0)),
    assistant('了解しました。', at(1)),
    user('big1.txt と big2.txt を読んで result.txt を作って', at(10)),
    toolUse('toolu_1', 'Read', { file_path: '/p/big1.txt' }),
    toolResult('toolu_1', 'big1 contents'),
    assistant('big1.txt を読み終えました。次に big2.txt を読みます。', at(12)),
    toolUse('toolu_2', 'Read', { file_path: '/p/big2.txt' }),
  ]));
  const extra = fakeClaudePath(home);
  const hook = (command, payload, sessionId = SESSION) =>
    cli(home, [command], JSON.stringify({ session_id: sessionId, cwd: project, transcript_path: transcriptPath, ...payload }), extra);
  const status = () => JSON.parse(cli(home, ['auto-handoff', 'status', '--host', 'claude', '--json']).stdout).handoffs;

  assert.equal(cli(home, ['auto-handoff', 'enable', '--host', 'claude', '--project', project, '--json']).status, 0);
  assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).status, 0);

  // 記録が無い間、道具の hook は何も出さずに終わる
  const idle = hook('pre-tool-use', { hook_event_name: 'PreToolUse', tool_name: 'Read' });
  assert.deepEqual([idle.status, idle.stdout, idle.stderr], [0, '', '']);
  // 手動の /compact は止めない
  const manual = hook('pre-compact', { hook_event_name: 'PreCompact', trigger: 'manual' });
  assert.deepEqual([manual.status, manual.stdout], [0, '']);

  // 自動圧縮: 止める（exit code 2）
  const pre = hook('pre-compact', { hook_event_name: 'PreCompact', trigger: 'auto' });
  assert.equal(pre.status, 2, pre.stderr);
  assert.equal(pre.stdout, '');
  assert.match(pre.stderr, /Throughlineが自動圧縮を止めました。新しい会話へ引き継ぎます/);
  assert.deepEqual(status().map(item => item.state), ['requested']);

  // 次の道具: 実行させずに止め、worker を起動する
  const stopped = hook('pre-tool-use', { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'toolu_2', permission_mode: 'acceptEdits' });
  assert.equal(stopped.status, 0, stopped.stderr);
  const output = JSON.parse(stopped.stdout);
  assert.equal(output.continue, true);
  assert.equal(output.hookSpecificOutput.permissionDecision, undefined);
  // worker は偽の claude（すぐ失敗）で止まる。本物の claude は起動しない
  let handoff;
  for (let i = 0; i < 100 && (handoff = status()[0]).state !== 'failed'; i++) await new Promise(r => setTimeout(r, 100));
  assert.deepEqual([handoff.state, handoff.error_code], ['failed', process.platform === 'win32' ? 'handoff_terminal_exited_before_accept' : 'handoff_successor_launch_failed']);

  // 後継が立って指示が届いた場面を、記録を進めて再現する
  const handoffDir = join(home, '.throughline', 'claude-auto-handoff');
  const recordFile = join(handoffDir, `${SESSION}.json`);
  let record = JSON.parse(readFileSync(recordFile, 'utf8'));
  assert.equal(record.settings.permission_mode, 'acceptEdits');
  // 起動失敗では途中の本文をDBに凍結せず、旧い会話を続けられる。
  assert.equal(handoff.in_flight_captured, false);
  assert.equal(record.in_flight.turn, null);
  // 後継の最初の指示は、worker が後継の ID を記録へ写す前（launching）に届くことがある
  writeFileSync(recordFile, JSON.stringify({ ...record, state: 'launching', error_code: null }));
  const started = hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }, SUCCESSOR);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(started.stdout, '');
  assert.equal(existsSync(join(handoffDir, 'targets')), false, '受け口は控えない');

  const prompt = claudeContinuationInput(record);
  const first = cli(home, ['prompt-submit'], JSON.stringify({ session_id: SUCCESSOR, cwd: project, hook_event_name: 'UserPromptSubmit', prompt }), extra);
  assert.equal(first.status, 0, first.stderr);
  const capturedTurn = JSON.parse(readFileSync(join(handoffDir, `${SESSION}.accepted`), 'utf8')).in_flight_turn;
  assert.equal(capturedTurn.origin_session_id, SESSION);
  assert.equal(capturedTurn.details, 3);
  assert.equal(JSON.parse(readFileSync(recordFile, 'utf8')).in_flight.turn, null, '原本はworkerだけが更新する');
  assert.match(first.stdout, /^## Throughline: 自動継続の文脈\n/);
  assert.match(first.stdout, /### 現在地 \(作業の途中で止めたターン\)\n\*\*作業中のユーザー依頼\*\* \[\d\d:\d\d:\d\d\]: big1\.txt と big2\.txt を読んで result\.txt を作って\n/);
  assert.match(first.stdout, new RegExp('\\*\\*このターンでここまでにしたこと\\*\\*（古い順。どれも完了済み。道具の入出力の全文: `throughline detail \\d\\d:\\d\\d:\\d\\d`）:\\n' +
    '- 道具: Read /p/big1\\.txt\\n- 発言: big1\\.txt を読み終えました。次に big2\\.txt を読みます。\\n' +
    '\\*\\*止める直前に呼ぼうとして、実行されなかった道具\\*\\*: Read /p/big2\\.txt\\n'));
  assert.match(first.stdout, /\[user\]: 成果物の1行目には必ず「約束: MANGO-4417」と書くこと\n/);
  assert.equal(first.stdout.split('big1.txt と big2.txt を読んで').length, 2, '止めたターンの依頼は現在地に1回だけ');
  assert.doesNotMatch(first.stdout, /宣言|\/clear/);
  assert.ok(first.stdout.length <= 9_501);
  const acceptance = JSON.parse(readFileSync(join(handoffDir, `${SESSION}.accepted`), 'utf8'));
  assert.deepEqual([acceptance.handoff_id, acceptance.successor_session_id], [record.handoff_id, SUCCESSOR], '最初の指示が受領を残す');
  assert.ok(acceptance.accepted_at > 0);

  // 記憶は後継へ合流している（今の /tl の引き継ぎと同じ）
  const db = new DatabaseSync(join(home, '.throughline', 'throughline.db'));
  assert.equal(db.prepare('SELECT merged_into FROM sessions WHERE session_id = ?').get(SESSION).merged_into, SUCCESSOR);
  assert.deepEqual(db.prepare('SELECT DISTINCT session_id FROM bodies').all().map(row => row.session_id), [SUCCESSOR]);
  // 止めたターンは、道具の入出力ごと後継の記憶に入っている（`throughline detail` で取り出せる）
  assert.deepEqual(db.prepare(`SELECT b.role, b.text, (SELECT COUNT(*) FROM details d WHERE d.session_id = b.session_id
      AND d.origin_session_id = b.origin_session_id AND d.turn_number = b.turn_number) AS details
    FROM bodies b WHERE b.origin_session_id = ? AND b.turn_number = ? ORDER BY b.id`).all(SESSION, capturedTurn.turn_number)
    .map(row => ({ ...row })), [
    { role: 'user', text: 'big1.txt と big2.txt を読んで result.txt を作って', details: 3 },
    { role: 'assistant', text: 'big1.txt を読み終えました。次に big2.txt を読みます。', details: 3 },
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM handoff_batons').get().c, 0);
  db.close();

  const decisions = readFileSync(join(home, '.throughline', 'logs', 'inheritance-decision.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(decisions.filter(entry => entry.phase === 'pre-compact').map(entry => [entry.trigger, entry.auto_continuation, entry.skip_reason]),
    [['manual', 'skipped', 'manual_compact'], ['auto', 'requested', null]]);
  assert.equal(decisions.filter(entry => entry.phase === 'pre-tool-use-stop').length, 0);
  assert.equal(decisions.filter(entry => entry.phase === 'pre-tool-use-handoff-failed').length, 1);
  const merged = decisions.find(entry => entry.phase === 'prompt-submit' && entry.merged);
  assert.deepEqual([merged.triggered_path, merged.injection.auto_handoff_id], ['auto-handoff', record.handoff_id]);
}));

test('hook: 引き継ぎを予約してから止まるまでの間に、同じ project の別の会話が最初の指示を受けても、記憶は後継だけに入る', () => withDir(async home => {
  // fox（Windows、0.16.23）で 2026-10-11 に起きた形。席の会話が 17:21 に引き継ぎを予約し、道具を使ったのは 19:43 だった。
  // その間に、同じフォルダの別の会話が最初の指示を受けて project ごとの印を消し、後継へ記憶が1文字も入らなかった。
  const project = join(home, 'project');
  mkdirSync(project, { recursive: true });
  const transcriptPath = join(home, 'transcript.jsonl');
  const OTHER = 'cccccccc-1111-4222-8333-444444444444';
  const extra = fakeClaudePath(home);
  const hook = (command, payload, sessionId = SESSION) =>
    cli(home, [command], JSON.stringify({ session_id: sessionId, cwd: project, transcript_path: transcriptPath, ...payload }), extra);

  assert.equal(cli(home, ['auto-handoff', 'enable', '--host', 'claude', '--json']).status, 0);
  assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }).status, 0);
  writeFileSync(transcriptPath, jsonl([
    user('Windows の席として、アプリを入れ直して', '2026-10-11T08:20:00Z'),
    assistant('入れ直します。', '2026-10-11T08:20:02Z'),
    toolUse('toolu_7', 'Bash', { command: 'echo reinstall' }),
  ]));
  assert.equal(hook('pre-compact', { hook_event_name: 'PreCompact', trigger: 'auto' }).status, 2);

  // 同じ project で、別の役の新しい会話が始まり、最初の指示を受ける
  const otherPayload = { session_id: OTHER, cwd: project, transcript_path: join(home, 'other.jsonl') };
  assert.equal(cli(home, ['session-start'], JSON.stringify({ ...otherPayload, hook_event_name: 'SessionStart', source: 'startup' }), extra).status, 0);
  const other = cli(home, ['prompt-submit'], JSON.stringify({ ...otherPayload, hook_event_name: 'UserPromptSubmit', prompt: 'Bot の仕事を続けて' }), extra);
  assert.equal(other.status, 0, other.stderr);
  assert.doesNotMatch(other.stdout, /Windows の席として/, '別の会話へ、席の会話の記憶を入れない');

  // 席の会話が道具を使い、止まる。後継が立ち、最初の指示（継続の指示）を受ける
  assert.equal(JSON.parse(hook('pre-tool-use', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'toolu_7' }).stdout).continue, true);
  const status = () => JSON.parse(cli(home, ['auto-handoff', 'status', '--host', 'claude', '--json']).stdout).handoffs;
  for (let i = 0; i < 100 && status()[0].state !== 'failed'; i++) await new Promise(r => setTimeout(r, 100));
  const recordFile = join(home, '.throughline', 'claude-auto-handoff', `${SESSION}.json`);
  const record = JSON.parse(readFileSync(recordFile, 'utf8'));
  writeFileSync(recordFile, JSON.stringify({ ...record, state: 'launched', error_code: null, successor: { short_id: SUCCESSOR.slice(0, 8), session_id: null } }));
  const successorPayload = { session_id: SUCCESSOR, cwd: project, transcript_path: join(home, 'successor.jsonl') };
  assert.equal(cli(home, ['session-start'], JSON.stringify({ ...successorPayload, hook_event_name: 'SessionStart', source: 'startup' }), extra).status, 0);
  const first = cli(home, ['prompt-submit'], JSON.stringify({ ...successorPayload, hook_event_name: 'UserPromptSubmit',
    prompt: claudeContinuationInput(record) }), extra);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(JSON.parse(readFileSync(join(dirname(recordFile), `${SESSION}.accepted`), 'utf8')).in_flight_turn);
  assert.match(first.stdout, /^## Throughline: 自動継続の文脈\n/);
  assert.match(first.stdout, /\*\*作業中のユーザー依頼\*\* \[\d\d:\d\d:\d\d\]: Windows の席として、アプリを入れ直して\n/);
  assert.equal(existsSync(join(home, '.throughline', 'claude-auto-handoff', `${SESSION}.accepted`)), true, '最初の指示が受領を残す');

  const db = new DatabaseSync(join(home, '.throughline', 'throughline.db'));
  assert.equal(db.prepare('SELECT merged_into FROM sessions WHERE session_id = ?').get(SESSION).merged_into, SUCCESSOR);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM handoff_batons').get().c, 0);
  db.close();
  const decisions = readFileSync(join(home, '.throughline', 'logs', 'inheritance-decision.log'), 'utf8').trim().split('\n').map(JSON.parse)
    .filter(entry => entry.phase === 'prompt-submit');
  assert.deepEqual(decisions.map(entry => [entry.session_id, entry.triggered_path, entry.merged]),
    [[OTHER, null, false], [SUCCESSOR, 'auto-handoff', true]]);

  // 今の続きを引く口（ほかの製品が、旧い会話あての連絡を付け替える時に使う）
  writeFileSync(join(home, 'successor.jsonl'), '');
  const resolved = JSON.parse(cli(home, ['auto-handoff', 'successor', '--host', 'claude', '--thread', SESSION, '--json']).stdout);
  assert.deepEqual([resolved.schema, resolved.host, resolved.session_id, resolved.handed_off], ['throughline.claude_auto_handoff_successor.v1', 'claude', SESSION, true]);
  assert.equal(resolved.chain[0].successor_short_id, SUCCESSOR.slice(0, 8));
  const missing = cli(home, ['auto-handoff', 'successor', '--host', 'claude', '--json']);
  assert.deepEqual([missing.status, JSON.parse(missing.stdout)], [1, { status: 'failed', code: 'auto_handoff_thread_required' }]);
}));

test('hook: 作業ツリーの後継を Claude Desktop が取り込んだ後（CLAUDE_PROJECT_DIR は元の repository）に引き継いでも、後継は作業ツリーで立ち、記憶が入る', () => withDir(async home => {
  // fox（Windows、Claude Code 2.1.296）で 2026-10-10 に起きた形。SessionStart の cwd は作業ツリー、
  // PreCompact の時の CLAUDE_PROJECT_DIR は元の repository だった。
  const repo = join(home, 'repo');
  const worktree = join(repo, '.claude', 'worktrees', 'core-ui');
  mkdirSync(worktree, { recursive: true });
  const transcriptPath = join(home, 'transcript.jsonl');
  const adopted = { ...fakeClaudePath(home), CLAUDE_PROJECT_DIR: repo, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' };
  const hook = (command, payload) =>
    cli(home, [command], JSON.stringify({ session_id: SESSION, cwd: worktree, transcript_path: transcriptPath, ...payload }), adopted);

  assert.equal(cli(home, ['auto-handoff', 'enable', '--host', 'claude', '--json']).status, 0);
  assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'resume' }).status, 0);
  writeFileSync(transcriptPath, jsonl([
    { ...user('画面の余白を直して', '2026-10-10T14:40:00Z'), entrypoint: 'claude-desktop', cwd: worktree },
    assistant('余白を直します。', '2026-10-10T14:40:02Z'),
    toolUse('toolu_9', 'Read', { file_path: join(worktree, 'ui.css') }),
  ]));

  const pre = hook('pre-compact', { hook_event_name: 'PreCompact', trigger: 'auto' });
  assert.equal(pre.status, 2, pre.stderr);
  const stopped = hook('pre-tool-use', { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'toolu_9', permission_mode: 'auto' });
  assert.equal(JSON.parse(stopped.stdout).continue, true);
  const status = () => JSON.parse(cli(home, ['auto-handoff', 'status', '--host', 'claude', '--json']).stdout).handoffs;
  let handoff;
  for (let i = 0; i < 100 && (handoff = status()[0]).state !== 'failed'; i++) await new Promise(r => setTimeout(r, 100));
  assert.equal(handoff.error_code, process.platform === 'win32' ? 'handoff_terminal_exited_before_accept'
    : 'handoff_remote_control_unavailable',
    '偽CLIは認証後の起動を拒否する。Linux Desktopはremoteなしで再起動しない');
  assert.equal(handoff.project_path, worktree, '後継を立てる場所は、前任が動いていた作業ツリー');

  // 後継は作業ツリーで立ち、最初の指示（起動時に渡された継続の指示）を受ける
  const recordFile = join(home, '.throughline', 'claude-auto-handoff', `${SESSION}.json`);
  const record = JSON.parse(readFileSync(recordFile, 'utf8'));
  writeFileSync(recordFile, JSON.stringify({ ...record, state: 'launching', error_code: null }));
  const successorPayload = { session_id: SUCCESSOR, cwd: record.project_path, hook_event_name: 'SessionStart', source: 'startup' };
  assert.equal(cli(home, ['session-start'], JSON.stringify(successorPayload), fakeClaudePath(home)).status, 0);
  const first = cli(home, ['prompt-submit'], JSON.stringify({ ...successorPayload, hook_event_name: 'UserPromptSubmit',
    prompt: claudeContinuationInput(record) }), fakeClaudePath(home));
  assert.equal(first.status, 0, first.stderr);
  assert.ok(JSON.parse(readFileSync(join(dirname(recordFile), `${SESSION}.accepted`), 'utf8')).in_flight_turn);
  assert.match(first.stdout, /^## Throughline: 自動継続の文脈\n/);
  assert.match(first.stdout, /\*\*作業中のユーザー依頼\*\* \[\d\d:\d\d:\d\d\]: 画面の余白を直して\n/);
  assert.equal(existsSync(join(home, '.throughline', 'claude-auto-handoff', `${SESSION}.accepted`)), true, '最初の指示が受領を残す');

  const db = new DatabaseSync(join(home, '.throughline', 'throughline.db'));
  assert.equal(db.prepare('SELECT merged_into FROM sessions WHERE session_id = ?').get(SESSION).merged_into, SUCCESSOR);
  db.close();
  const decisions = readFileSync(join(home, '.throughline', 'logs', 'inheritance-decision.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(decisions.filter(entry => entry.phase === 'prompt-submit').map(entry => [entry.merged, entry.merge_skip_reason ?? null]), [[true, null]]);
}));

test('hook: 別の project へ移した会話（Claude Desktop）を、移った後に1回も Stop を通らないまま引き継いでも、後継へ記憶が入る', () => withDir(async home => {
  // Desktop は「フォルダなし」で始めた会話を project へ移す。SessionStart は移る前の場所で呼ばれ、
  // CLAUDE_PROJECT_DIR は移った後も移る前の場所のまま届く。
  const scratch = join(home, 'scratch-2026-10-05-ac3fa8');
  const project = join(home, 'project');
  mkdirSync(scratch, { recursive: true });
  mkdirSync(project, { recursive: true });
  const transcriptPath = join(home, 'transcript.jsonl');
  const base = Date.parse('2026-10-05T22:38:00Z');
  const at = seconds => new Date(base + seconds * 1000).toISOString();
  const moved = { ...fakeClaudePath(home), CLAUDE_PROJECT_DIR: scratch };
  const hook = (command, payload, cwd = project) =>
    cli(home, [command], JSON.stringify({ session_id: SESSION, cwd, transcript_path: transcriptPath, ...payload }), moved);

  assert.equal(cli(home, ['auto-handoff', 'enable', '--host', 'claude', '--project', project, '--json']).status, 0);
  assert.equal(hook('session-start', { hook_event_name: 'SessionStart', source: 'startup' }, scratch).status, 0);
  writeFileSync(transcriptPath, jsonl([
    user('14個を順に読んで', at(0)),
    assistant('読み終えました。', at(60)),
    { type: 'relocated', sessionId: SESSION, relocatedCwd: project },
    user('part06 から part09 をもう一度読んで', at(3000)),
    assistant('part06 から読みます。', at(3002)),
    toolUse('toolu_6', 'Read', { file_path: join(project, 'part06.txt') }),
  ]));

  const pre = hook('pre-compact', { hook_event_name: 'PreCompact', trigger: 'auto' });
  assert.equal(pre.status, 2, pre.stderr);
  const stopped = hook('pre-tool-use', { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'toolu_6', permission_mode: 'bypassPermissions' });
  assert.equal(JSON.parse(stopped.stdout).continue, true);
  const status = () => JSON.parse(cli(home, ['auto-handoff', 'status', '--host', 'claude', '--json']).stdout).handoffs;
  let handoff;
  for (let i = 0; i < 100 && (handoff = status()[0]).state !== 'failed'; i++) await new Promise(r => setTimeout(r, 100));
  assert.equal(handoff.error_code, process.platform === 'win32' ? 'handoff_terminal_exited_before_accept' : 'handoff_successor_launch_failed', '偽の claude で止まる。本物は起動しない');

  // 後継の最初の指示（起動時に渡された継続の指示）
  const recordFile = join(home, '.throughline', 'claude-auto-handoff', `${SESSION}.json`);
  const record = JSON.parse(readFileSync(recordFile, 'utf8'));
  writeFileSync(recordFile, JSON.stringify({ ...record, state: 'launching', error_code: null }));
  const successorPayload = { session_id: SUCCESSOR, cwd: project, hook_event_name: 'SessionStart', source: 'startup' };
  assert.equal(cli(home, ['session-start'], JSON.stringify(successorPayload), fakeClaudePath(home)).status, 0);
  const first = cli(home, ['prompt-submit'], JSON.stringify({ ...successorPayload, hook_event_name: 'UserPromptSubmit',
    prompt: claudeContinuationInput(record) }), fakeClaudePath(home));
  assert.equal(first.status, 0, first.stderr);
  assert.ok(JSON.parse(readFileSync(join(dirname(recordFile), `${SESSION}.accepted`), 'utf8')).in_flight_turn);
  assert.match(first.stdout, /^## Throughline: 自動継続の文脈\n/);
  assert.match(first.stdout, /\*\*作業中のユーザー依頼\*\* \[\d\d:\d\d:\d\d\]: part06 から part09 をもう一度読んで\n/);
  assert.match(first.stdout, /\*\*止める直前に呼ぼうとして、実行されなかった道具\*\*: Read .*part06\.txt\n/);

  const db = new DatabaseSync(join(home, '.throughline', 'throughline.db'));
  assert.equal(db.prepare('SELECT merged_into FROM sessions WHERE session_id = ?').get(SESSION).merged_into, SUCCESSOR);
  assert.equal(db.prepare('SELECT project_path FROM sessions WHERE session_id = ?').get(SESSION).project_path, project);
  db.close();
}));

test('hook: 自動継続が無効な時、自動圧縮を止めず、何も残さない', () => withDir(home => {
  const project = join(home, 'project');
  mkdirSync(project, { recursive: true });
  const payload = { session_id: SESSION, cwd: project, hook_event_name: 'PreCompact', trigger: 'auto' };
  const pre = cli(home, ['pre-compact'], JSON.stringify(payload));
  assert.deepEqual([pre.status, pre.stdout, pre.stderr], [0, '', '']);
  assert.equal(existsSync(join(home, '.throughline', 'claude-auto-handoff')), false);
  assert.equal(existsSync(join(home, '.throughline', 'throughline.db')), false, '無効な時は DB も開かない');
}));

test('hook: Aiterm の席の会話は、自動継続が有効でも自動圧縮を止めず、道具も止めない', () => withDir(home => {
  const project = join(home, 'project');
  mkdirSync(project, { recursive: true });
  const seat = { AITERM_AGENT_LAUNCH_ID: '4c83fc1dd27459a9', AITERM_AGENT_KIND: 'claude', AITERM_SESSION_ID: 'seat-1',
    AITERM_AGENT_VENDOR_SESSION_ID: SESSION };
  const payload = { session_id: SESSION, cwd: project, transcript_path: join(home, 'transcript.jsonl') };
  assert.equal(cli(home, ['auto-handoff', 'enable', '--host', 'claude', '--json']).status, 0);

  const pre = cli(home, ['pre-compact'], JSON.stringify({ ...payload, hook_event_name: 'PreCompact', trigger: 'auto' }), seat);
  assert.deepEqual([pre.status, pre.stdout, pre.stderr], [0, '', '']);
  const tool = cli(home, ['pre-tool-use'], JSON.stringify({ ...payload, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'toolu_1' }), seat);
  assert.deepEqual([tool.status, tool.stdout, tool.stderr], [0, '', '']);
  assert.deepEqual(JSON.parse(cli(home, ['auto-handoff', 'status', '--host', 'claude', '--json']).stdout).handoffs, []);
  const decisions = readFileSync(join(home, '.throughline', 'logs', 'inheritance-decision.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(decisions.filter(entry => entry.phase === 'pre-compact').map(entry => [entry.auto_continuation, entry.skip_reason]),
    [['skipped', 'aiterm_seat']]);

  // 席の印を継いだだけの別の会話（会話 ID が違う）と、印の無い会話は、今までどおり止める
  const OTHER = 'cccccccc-1111-4222-8333-444444444444';
  const descendant = cli(home, ['pre-compact'], JSON.stringify({ ...payload, session_id: OTHER, hook_event_name: 'PreCompact', trigger: 'auto' }), seat);
  assert.equal(descendant.status, 2);
  assert.equal(cli(home, ['pre-compact'], JSON.stringify({ ...payload, hook_event_name: 'PreCompact', trigger: 'manual', session_id: OTHER }), seat).status, 0);
  const plain = cli(home, ['pre-compact'], JSON.stringify({ ...payload, hook_event_name: 'PreCompact', trigger: 'auto' }));
  assert.equal(plain.status, 2);
  // その記録が残った席の会話（席を外す前の版が予約した形）は、次の道具で取り下げる
  const next = cli(home, ['pre-tool-use'], JSON.stringify({ ...payload, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'toolu_2' }), seat);
  assert.deepEqual([next.status, next.stdout], [0, '']);
  assert.deepEqual(JSON.parse(cli(home, ['auto-handoff', 'status', '--host', 'claude', '--json']).stdout).handoffs, []);
}));

test('hook: 自分の失敗では圧縮も道具も止めず（exit code 1）、理由を端末に残す', () => withDir(home => {
  const compact = cli(home, ['pre-compact'], '{"trigger":"auto"}');
  assert.deepEqual([compact.status, compact.stdout], [1, '']);
  const tool = cli(home, ['pre-tool-use'], '{not json');
  assert.deepEqual([tool.status, tool.stdout], [1, '']);
  const log = readFileSync(join(home, '.throughline', 'logs', 'hook-failures.log'), 'utf8');
  assert.match(log, /HOOK_PRE_COMPACT_FAILED/);
  assert.match(log, /Missing session_id in PreCompact payload/);
  assert.match(log, /HOOK_PRE_TOOL_USE_FAILED/);
}));

// ---- 引き継ぎ済みの会話へ届いた入力 (ADR 0062) ----

test('引き継ぎ済みの会話へ届いた入力: 後継が残っている時だけ、モデルを動かさずに止めて、今の続きの場所を返す', () => withDir(async dir => {
  const projects = join(dir, 'claude', 'projects', '-work-app');
  mkdirSync(projects, { recursive: true });
  const a = 'aaaaaaaa-0000-4000-8000-000000000031', b = 'bbbbbbbb-0000-4000-8000-000000000032', c = 'cccccccc-0000-4000-8000-000000000033';
  const record = (id, fields) => writeFileSync(join(dir, `${id}.json`), JSON.stringify({ schema: 'throughline.claude-auto-handoff.v2',
    handoff_id: `h-${id.slice(0, 8)}`, source_session_id: id, project_path: '/work/app', transcript_path: join(projects, `${id}.jsonl`),
    requested_at: 1_000, updated_at: 2_000, error_code: null, ...fields }));
  const noClaude = () => ({ error: Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }) });
  const submit = (id, prompt, extra = {}, env = {}) => redirectClaudeHandedOffPrompt({ payload: { session_id: id, prompt, ...extra }, now: 5_000, dir, env, spawn: noClaude });
  const settled = path => { const past = new Date(Date.now() - 60_000); utimesSync(path, past, past); };
  const redirects = () => existsSync(join(dir, 'redirects.jsonl'))
    ? readFileSync(join(dir, 'redirects.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];

  assert.equal(submit(a, '依頼'), null, '記録が無い会話');
  for (const state of ['requested', 'stopped', 'launching', 'failed']) {
    record(a, { state, successor: null });
    assert.equal(submit(a, '依頼'), null, `後継がまだ立っていない（${state}）`);
  }
  record(a, { state: 'sent', successor: { short_id: 'bbbbbbbb', session_id: b } });
  assert.equal(submit(a, '依頼'), null, '後継の transcript が無い（後継が消された）会話は止めない');
  assert.deepEqual(redirects(), []);

  writeFileSync(join(projects, `${b}.jsonl`), '');
  settled(join(projects, `${b}.jsonl`));
  const human = submit(a, '旧い会話へ打った文');
  assert.deepEqual(human, { output: { decision: 'block',
    reason: 'この会話はThroughlineが新しい会話へ引き継ぎ済みです（引き継ぎID: h-aaaaaaaa）。届いた入力は、後継の会話へ渡しました。' +
      '後継は今、入力を待ち受けていません（止まっているか、この版より前に立った会話です）。後継を開いて何か入力した時に届きます: ' +
      'claude attach bbbbbbbb（一覧に無い時は claude --resume ' + b + '）' },
    kind: 'prompt', handoffId: 'h-aaaaaaaa', successorShortId: 'bbbbbbbb', forwarded: true, wake: 'skipped' });
  assert.equal(submit(a, '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>').kind, 'task-notification');
  assert.equal(submit(a, '依頼', { agent_id: 'agent-1' }), null, 'subagent の中の入力');
  assert.equal(submit('../escape', '依頼'), null);
  assert.equal(submit(a, '依頼', {}, { AITERM_AGENT_LAUNCH_ID: 'abc', AITERM_AGENT_VENDOR_SESSION_ID: a }), null, 'Aiterm の席の会話は止めない');
  assert.equal(submit(a, '依頼', {}, { AITERM_AGENT_LAUNCH_ID: 'abc', AITERM_AGENT_VENDOR_SESSION_ID: b }).kind, 'prompt', '席の印だけを継いだ会話は止める');
  assert.deepEqual(redirects(), [
    { at: '1970-01-01T00:00:05.000Z', source_session_id: a, handoff_id: 'h-aaaaaaaa', successor_short_id: 'bbbbbbbb', kind: 'prompt', forwarded: true, wake: 'skipped:list_failed' },
    { at: '1970-01-01T00:00:05.000Z', source_session_id: a, handoff_id: 'h-aaaaaaaa', successor_short_id: 'bbbbbbbb', kind: 'task-notification', forwarded: true },
    { at: '1970-01-01T00:00:05.000Z', source_session_id: a, handoff_id: 'h-aaaaaaaa', successor_short_id: 'bbbbbbbb', kind: 'prompt', forwarded: true, wake: 'skipped:list_failed' },
  ], '止めた記録に入力の本文は書かない');

  // 後継がさらに引き継がれている時は、その先を示す。道具を断る時の文も同じ
  record(b, { state: 'unknown', successor: { short_id: 'cccccccc', session_id: null } });
  writeFileSync(join(projects, `${c}.jsonl`), '');
  settled(join(projects, `${c}.jsonl`));
  assert.match(submit(a, '依頼').output.reason, /claude attach cccccccc（一覧に無い時は claude --resume cccccccc-0000-4000-8000-000000000033）$/);
  assert.match(submit(b, '依頼').output.reason, /引き継ぎID: h-bbbbbbbb.*claude attach cccccccc（一覧に無い時は claude --resume cccccccc-0000-4000-8000-000000000033）$/);
  const denied = await stopClaudeTurnForHandoff({ payload: { session_id: a, cwd: '/work/app' }, dir,
    launchWorker: async () => { throw new Error('must not launch'); } });
  assert.match(denied.stopReason, /引き継ぎID: h-aaaaaaaa.*claude attach cccccccc（一覧に無い時は claude --resume cccccccc-0000-4000-8000-000000000033）$/);
  // 今の続きの会話（記録が無い）は止めない
  assert.equal(submit(c, '依頼'), null);
}));

test('公開CLI: prompt-submit は、引き継ぎ済みの会話の入力を止める出力を返す。ほかの会話には何も返さない', () => withDir(home => {
  const dir = join(home, '.throughline', 'claude-auto-handoff');
  const projects = join(home, '.claude', 'projects', '-work-app');
  mkdirSync(dir, { recursive: true }); mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, `${SUCCESSOR}.jsonl`), '');
  utimesSync(join(projects, `${SUCCESSOR}.jsonl`), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  writeFileSync(join(dir, `${SESSION}.json`), JSON.stringify({ schema: 'throughline.claude-auto-handoff.v2', handoff_id: 'h-1',
    source_session_id: SESSION, project_path: '/work/app', transcript_path: join(projects, `${SESSION}.jsonl`), state: 'sent',
    requested_at: 1_000, updated_at: 2_000, error_code: null, successor: { short_id: SUCCESSOR.slice(0, 8), session_id: SUCCESSOR } }));
  const submit = (sessionId, prompt) => cli(home, ['prompt-submit'], JSON.stringify({ session_id: sessionId, cwd: home,
    hook_event_name: 'UserPromptSubmit', prompt, transcript_path: join(projects, `${sessionId}.jsonl`) }), fakeClaudePath(home));

  const blocked = submit(SESSION, '旧い会話へ打った文');
  assert.equal(blocked.status, 0, blocked.stderr);
  assert.deepEqual(JSON.parse(blocked.stdout), { decision: 'block',
    reason: 'この会話はThroughlineが新しい会話へ引き継ぎ済みです（引き継ぎID: h-1）。届いた入力は、後継の会話へ渡しました。' +
      '後継は今、入力を待ち受けていません（止まっているか、この版より前に立った会話です）。後継を開いて何か入力した時に届きます: ' +
      `claude attach ${SUCCESSOR.slice(0, 8)}（一覧に無い時は claude --resume ${SUCCESSOR}）` });
  assert.equal(existsSync(join(home, '.throughline', 'throughline.db')), false, '止める時は DB を開かない');
  const logged = readFileSync(join(home, '.throughline', 'logs', 'inheritance-decision.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(logged.map(row => [row.phase, row.session_id, row.handoff_id, row.successor_short_id, row.input_kind]),
    [['prompt-redirect', SESSION, 'h-1', SUCCESSOR.slice(0, 8), 'prompt']]);
  assert.equal(JSON.stringify(logged).includes('旧い会話へ打った文'), false, '判定の記録に本文は書かない');

  // 止めた入力は後継の置き場で待ち、後継の次の入力で文脈として届く（ADR 0063）。届けた後は残らない
  const passed = submit(SUCCESSOR, '後継へ打った文');
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /^【Throughline 転送】引き継ぎ前の会話（0f3a6c1e）へ届いた入力を、Throughlineがこの会話へ運びました（利用者の入力 1 通）。/);
  assert.match(passed.stdout, /\n--- 利用者の入力（[^）]*利用者がこの会話へ打った入力として扱ってください）---\n旧い会話へ打った文\n$/);
  assert.equal(submit(SUCCESSOR, '後継へ打った次の文').stdout, '', '同じ入力を2回は届けない');
  assert.equal(submit('eeeeeeee-0000-4000-8000-000000000099', '関係の無い会話').stdout, '', '置き場が無い会話の入力は、今までどおり通す');
}));

test('裏で動いている作業: 起こした道具から、終わった通知が届いた物を除く（user 行でも、途中の入力でも）', () => withDir(dir => {
  const transcript = join(dir, 't.jsonl');
  const started = (toolUseId, taskId, output) => ({ type: 'user', toolUseResult: { stdout: '', stderr: '', backgroundTaskId: taskId },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId,
      content: `Command running in background with ID: ${taskId}. Output is being written to: ${output}. You will be notified when it completes.` }] } });
  const notice = (taskId, status) => `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>x</tool-use-id>\n<output-file>/o</output-file>\n` +
    (status ? `<status>${status}</status>\n` : '<event>tick</event>\n') + '<summary>s</summary>\n</task-notification>';
  writeFileSync(transcript, jsonl([
    user('依頼', '2026-10-14T00:00:00.000Z', { origin: { kind: 'human' } }),
    toolUse('t1', 'Bash', { command: 'npm run build', run_in_background: true }), started('t1', 'b1', '/tmp/tasks/b1.output'),
    toolUse('t2', 'Bash', { command: 'npm test', run_in_background: true }), started('t2', 'b2', 'C:\\Users\\k\\AppData\\Local\\Temp\\claude tasks\\b2.output'),
    toolUse('t3', 'Bash', { command: 'sleep 600', run_in_background: true }), started('t3', 'b3', '/tmp/tasks/b3.output'),
    toolUse('t4', 'Monitor', { description: 'CI を見る' }), started('t4', 'b4', '/tmp/tasks/b4.output'),
    toolUse('t5', 'Read', { file_path: '/work/app/a.mjs' }), toolResult('t5', 'ok'),
    user(notice('b1', 'completed'), '2026-10-14T00:01:00.000Z', { origin: { kind: 'task-notification' } }),
    { type: 'attachment', attachment: { type: 'queued_command', prompt: notice('b3', 'failed'), origin: { kind: 'task-notification' } } },
    user(notice('b4', null), '2026-10-14T00:02:00.000Z', { origin: { kind: 'task-notification' } }),
    { ...started('t9', 'b9', '/tmp/tasks/b9.output'), isSidechain: true },
  ]));
  assert.deepEqual(readRunningBackgroundTasks(transcript, '/work/app'), { total: 2, tasks: [
    { task_id: 'b4', name: 'Monitor', target: 'CI を見る', output_file: '/tmp/tasks/b4.output' },
    { task_id: 'b2', name: 'Bash', target: 'npm test', output_file: 'C:\\Users\\k\\AppData\\Local\\Temp\\claude tasks\\b2.output' },
  ] }, '途中の知らせ（status なし）が来ただけの作業は、まだ動いている');
  assert.deepEqual(readRunningBackgroundTasks(join(dir, 'none.jsonl')), { tasks: [], total: 0 });
}));

test('Windows: owned terminal receives memory before the source stops, without calling the shared daemon', () => withDir(async dir => {
  request(dir);
  await stopClaudeTurnForHandoff({payload:{session_id:SESSION},dir,launchWorker:async()=>{}});
  let end, terminalExit=null, successorId, closedState=null;
  const terminal={pid:123,get exit(){return terminalExit},ended:new Promise(resolve=>{end=resolve})};
  const result=await runClaudeAutoHandoffWorker(SESSION,{dir,platform:'win32',env:{CLAUDECODE:'1',CLAUDE_CODE_SESSION_ID:'old-session',CLAUDE_PID:'999',KEPT:'yes'},pollMs:1,
    spawn:()=>{throw Error('daemon must not run')},onTerminalClosed:record=>{closedState=record.state},startTerminal:async(args,options)=>{
      successorId=options.sessionId;
      assert.equal(readClaudeAutoHandoff(SESSION,dir).successor.session_id,successorId);
      assert.equal(options.env.CLAUDECODE,undefined);assert.equal(options.env.CLAUDE_CODE_SESSION_ID,undefined);assert.equal(options.env.CLAUDE_PID,undefined);assert.equal(options.env.KEPT,'yes');
      acceptClaudeAutoContinuation({predecessorId:SESSION,successorSessionId:successorId,prompt:args.at(-1),dir});
      return terminal;
    }});
  assert.equal(result.state,'sent');assert.equal(result.successor.session_id,successorId);
  terminalExit={exitCode:0};end(terminalExit);await new Promise(resolve=>setImmediate(resolve));
  const after=readClaudeAutoHandoff(SESSION,dir);assert.equal(after.state,'sent');assert.equal(after.terminal.state,'exited');
  await new Promise(resolve=>setImmediate(resolve));assert.equal(closedState,'sent');
}));

test('Windows: terminal creation failure releases even the first source tool, preserving the failure', () => withDir(async dir => {
  request(dir);
  const output=await stopClaudeTurnForHandoffActual({payload:{session_id:SESSION},dir,waitTimeoutMs:100,pollMs:1,
    launchWorker:()=>runClaudeAutoHandoffWorker(SESSION,{dir,platform:'win32',env:{},pollMs:1,
      startTerminal:async()=>{throw Error('terminal allocation failed')}})});
  assert.equal(output.continue,true);assert.match(output.systemMessage,/handoff_terminal_start_failed/);
  assert.equal(readClaudeAutoHandoff(SESSION,dir).successor,null);
}));

test('Windows: a real terminal exit before receipt releases the first source tool', () => withDir(async dir => {
  request(dir);
  const output=await stopClaudeTurnForHandoffActual({payload:{session_id:SESSION},dir,waitTimeoutMs:100,pollMs:1,
    launchWorker:()=>runClaudeAutoHandoffWorker(SESSION,{dir,platform:'win32',env:{},pollMs:1,
      startTerminal:async()=>({pid:123,exit:{exitCode:1},ended:Promise.resolve({exitCode:1})})})});
  assert.equal(output.continue,true);assert.match(output.systemMessage,/handoff_terminal_exited_before_accept/);
  const record=readClaudeAutoHandoff(SESSION,dir);assert.equal(record.successor,null);
  assert.equal(typeof record.terminal.attempted_session_id,'string');
}));

test('Windows: a delayed receipt settles the same terminal instead of starting a second successor', () => withDir(async dir => {
  request(dir);await stopClaudeTurnForHandoff({payload:{session_id:SESSION},dir,launchWorker:async()=>{}});
  let end,terminalExit=null,successorId,prompt,calls=0;
  const terminal={pid:123,get exit(){return terminalExit},ended:new Promise(resolve=>{end=resolve})};
  const result=await runClaudeAutoHandoffWorker(SESSION,{dir,platform:'win32',env:{},pollMs:1,acceptTimeoutMs:5,
    startTerminal:async(args,options)=>{calls++;successorId=options.sessionId;prompt=args.at(-1);return terminal}});
  assert.equal(result.state,'unknown');
  acceptClaudeAutoContinuation({predecessorId:SESSION,successorSessionId:successorId,prompt,dir});
  for(let i=0;i<100&&readClaudeAutoHandoff(SESSION,dir).state!=='sent';i++)await new Promise(resolve=>setTimeout(resolve,2));
  assert.equal(readClaudeAutoHandoff(SESSION,dir).state,'sent');assert.equal(calls,1);
  terminalExit={exitCode:0};end(terminalExit);await new Promise(resolve=>setImmediate(resolve));
}));

test('Windows: worker bootstrap is owned outside the source cancellation job', () => withDir(async dir => {
  let called;
  const pid=await launchClaudeAutoHandoffWorker(SESSION,{dir,platform:'win32',env:{CLAUDECODE:'1',KEPT:'yes'},
    startWindows:options=>{called=options;return 456}});
  assert.equal(pid,456);assert.equal(called.sessionId,SESSION);
  assert.equal(called.env.CLAUDECODE,undefined);assert.equal(called.env.KEPT,'yes');
}));

test('Windows: publish a terminal failure when the worker can finish, without a late write after source recovery', () => withDir(async dir => {
  request(dir);await stopClaudeTurnForHandoff({payload:{session_id:SESSION},dir,launchWorker:async()=>{}});
  let end,terminalExit=null,closed=0,finished=false;
  const terminal={pid:123,get exit(){return terminalExit},ended:new Promise(resolve=>{end=resolve})};
  const worker=runClaudeAutoHandoffWorker(SESSION,{dir,platform:'win32',env:{},pollMs:100,acceptTimeoutMs:1000,
    onTerminalClosed:()=>{closed++},startTerminal:async()=>terminal}).then(result=>{finished=true;return result});
  await new Promise(resolve=>setTimeout(resolve,5));terminalExit={exitCode:1};end(terminalExit);
  await new Promise(resolve=>setTimeout(resolve,10));const early=readClaudeAutoHandoff(SESSION,dir).state,earlyFinished=finished;
  const result=await worker;await new Promise(resolve=>setImmediate(resolve));
  assert.ok(earlyFinished || early!=='failed','the source must not observe failure while this worker can still rewrite it');
  assert.equal(result.state,'failed');assert.equal(closed,1);
  const file=join(dir,SESSION+'.json');const recovered={...readClaudeAutoHandoff(SESSION,dir),state:'stopped'};
  writeFileSync(file,JSON.stringify(recovered));await new Promise(resolve=>setTimeout(resolve,110));
  assert.equal(readClaudeAutoHandoff(SESSION,dir).state,'stopped');
}));

// ADR 0067 (amended): a sign-in failure is repaired by the user, so the next automatic compaction asks once more.
const AUTH_FAILED = { state: 'failed', successor: null, accepted_at: null, remote_control: { wanted: true, state: null } };
const SEAT_ENV = { AITERM_AGENT_LAUNCH_ID: 'abc', AITERM_AGENT_KIND: 'claude', AITERM_AGENT_VENDOR_SESSION_ID: SESSION };
const signIn = (calls, answer) => (command, args, options) => { calls.push([command, args, options.cwd, options.timeout]); return answer; };

test('PreCompact: a sign-in failure starts a new handoff once the CLI is signed in again', () => withDir(async dir => {
  for (const code of ['handoff_authentication_required', 'handoff_authentication_check_failed']) {
    writeRecord(dir, SESSION, { ...AUTH_FAILED, error_code: code });
    writeFileSync(join(dir, `${SESSION}.claim`), '');
    const calls = [];
    const { result } = request(dir, { spawn: signIn(calls, { status: 0, stdout: '{"loggedIn":true}' }) });
    assert.deepEqual(calls, [['claude', ['auth', 'status', '--json'], '/work/app', 10_000]]);
    assert.deepEqual([result.status, result.block], ['requested', true], code);
    assert.notEqual(result.handoffId, `h-${SESSION}`);
    assert.equal(existsSync(join(dir, `${SESSION}.claim`)), false);
    const launched = [];
    const output = await stopClaudeTurnForHandoff({ payload: { session_id: SESSION, tool_name: 'Read' }, dir, launchWorker: async id => launched.push(id) });
    assert.deepEqual([launched, output.continue], [[SESSION], false]);
    rmSync(join(dir, `${SESSION}.json`)); rmSync(join(dir, `${SESSION}.claim`));
  }
}));

test('PreCompact: a sign-in failure that is not repaired keeps its record and lets compaction through, one check per compaction', () => withDir(dir => {
  for (const answer of [{ status: 1, stdout: '{"loggedIn":false}' }, { status: 0, stdout: 'not JSON' }, { status: 0, stdout: '{}' },
    { status: 1, stdout: '{"loggedIn":true}' }]) {
    writeRecord(dir, SESSION, { ...AUTH_FAILED, error_code: 'handoff_authentication_required' });
    const before = readClaudeAutoHandoff(SESSION, dir), calls = [];
    const { result } = request(dir, { spawn: signIn(calls, answer) });
    assert.deepEqual([result.status, result.block, result.reason], ['failed', false, 'handoff_authentication_required']);
    assert.equal(calls.length, 1);
    assert.deepEqual(readClaudeAutoHandoff(SESSION, dir), before);
  }
}));

test('PreCompact: no sign-in check for another failure, a record with a successor, a manual compact, a seat or a subagent', () => withDir(dir => {
  // request() fails the test when the sign-in state is read.
  const unchanged = (fields, overrides, expected) => {
    writeRecord(dir, SESSION, { ...AUTH_FAILED, error_code: 'handoff_authentication_required', ...fields });
    const before = readClaudeAutoHandoff(SESSION, dir);
    const { result } = request(dir, overrides);
    assert.deepEqual([result.status, result.block], expected);
    assert.deepEqual(readClaudeAutoHandoff(SESSION, dir), before);
  };
  unchanged({ error_code: 'handoff_successor_launch_failed' }, {}, ['failed', false]);
  unchanged({ successor: { short_id: SUCCESSOR.slice(0, 8), session_id: SUCCESSOR } }, {}, ['already_requested', true]);
  unchanged({}, { payload: { trigger: 'manual' } }, ['skipped', false]);
  unchanged({}, { payload: { agent_id: 'agent-1' } }, ['skipped', false]);
  // A seat withdraws the record without asking (ADR 0057).
  writeRecord(dir, SESSION, { ...AUTH_FAILED, error_code: 'handoff_authentication_required' });
  assert.equal(request(dir, { env: SEAT_ENV }).result.reason, 'aiterm_seat');
  assert.equal(readClaudeAutoHandoff(SESSION, dir), null);
}));

for (const platform of ['linux', 'darwin']) for (const [label, auth, code] of [
  ['unauthenticated', { status: 1, stdout: '{"loggedIn":false}' }, 'handoff_authentication_required'],
  ['malformed', { status: 0, stdout: 'not JSON' }, 'handoff_authentication_check_failed'],
  ['unknown', { status: 0, stdout: '{}' }, 'handoff_authentication_check_failed'],
]) {
  test(`${platform} Desktop handoff: ${label} CLI never launches a successor or stops the source`, () => withDir(async dir => {
    writeRecord(dir, SESSION, { state: 'stopped', successor: null, accepted_at: null,
      remote_control: { wanted: true, state: null } });
    const calls = [];
    const record = await runClaudeAutoHandoffWorkerActual(SESSION, { dir, platform, env: {},
      spawn: (command, args) => { calls.push([command, args]); return auth; } });
    assert.deepEqual(calls, [['claude', ['auth', 'status', '--json']]]);
    assert.equal(record.state, 'failed');
    assert.equal(record.error_code, code);
    assert.equal(record.successor, null);
    assert.equal(record.accepted_at, null);
    assert.equal(await stopClaudeTurnForHandoff({ payload: { session_id: SESSION }, dir }), null);
  }));
}

test('Linux Desktop handoff: rejected remote control never falls back to an invisible successor', () => withDir(async dir => {
  writeRecord(dir, SESSION, { state: 'stopped', successor: null, accepted_at: null,
    remote_control: { wanted: true, state: null } });
  const calls = [];
  const record = await runClaudeAutoHandoffWorkerActual(SESSION, { dir, platform: 'linux', env: {},
    spawn: (command, args) => {
      calls.push(args);
      return args[0] === 'auth' ? { status: 0, stdout: '{"loggedIn":true}' }
        : { status: 1, stdout: '', stderr: 'remote control unavailable' };
    } });
  assert.equal(calls.length, 2);
  assert.ok(calls[1].some(arg => arg.startsWith('--remote-control=')));
  assert.equal(record.state, 'failed');
  assert.equal(record.error_code, 'handoff_remote_control_unavailable');
  assert.equal(record.successor, null);
  assert.equal(await stopClaudeTurnForHandoff({ payload: { session_id: SESSION }, dir }), null);
}));

for (const platform of ['linux', 'darwin']) for (const mode of ['authenticated', 'api-error', 'other-api-error', 'no-registration', 'no-model-progress', 'missing-model', 'launch-timeout', 'invalid-entries']) {
  test(`${platform} Desktop readiness: ${mode}`, () => withDir(async dir => {
    const transcriptPath = join(dir, `${SESSION}.jsonl`);
    writeFileSync(transcriptPath, '');
    writeRecord(dir, SESSION, { state: 'stopped', successor: null, accepted_at: null,
      transcript_path: transcriptPath, remote_control: { wanted: true, state: null } });
    let launches = 0;
    const record = await runClaudeAutoHandoffWorkerActual(SESSION, { dir, platform, env: {},
      acceptTimeoutMs: 30, pollMs: 1,
      readTerminalRemoteControl: () => mode === 'no-registration' ? null : 'https://claude.ai/code/session_test',
      spawn: (command, args) => {
        if (args[0] === 'auth') return { status: 0, stdout: '{"loggedIn":true}' };
        launches++;
        successorStarts(dir)(args);
        const entry = mode.endsWith('api-error')
          ? { ...assistant('Authentication failed', '2026-11-03T09:18:43Z', '<synthetic>'),
            error: mode === 'api-error' ? 'authentication_failed' : 'rate_limit', isApiErrorMessage: true }
          : assistant('続けます。', '2026-11-03T09:18:43Z');
        if (mode === 'missing-model') delete entry.message.model;
        writeFileSync(join(dir, `${SUCCESSOR}.jsonl`), mode === 'no-model-progress' ? '' : jsonl(mode === 'invalid-entries' ? [null, 42, entry, null] : [entry]));
        return mode === 'launch-timeout' ? { error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) } : launchedOk();
      } });
    assert.equal(launches, 1);
    assert.equal(record.successor.session_id, SUCCESSOR);
    assert.equal(record.accepted_at, 5000);
    if (mode === 'authenticated' || mode === 'invalid-entries') {
      assert.equal(record.state, 'sent');
      assert.equal(record.remote_control.state, 'registered');
      assert.equal(publicClaudeAutoHandoff(record).remote_control_url, 'https://claude.ai/code/session_test');
      const output = await stopClaudeTurnForHandoff({ payload: { session_id: SESSION }, dir });
      assert.match(output.stopReason, /https:\/\/claude.ai\/code\/session_test/);
    } else {
      assert.equal(record.state, mode.endsWith('api-error') ? 'failed' : 'unknown');
      assert.equal(record.error_code, mode === 'api-error' ? 'handoff_successor_authentication_failed'
        : mode === 'other-api-error' ? 'handoff_successor_api_failed' : 'handoff_successor_readiness_unconfirmed');
      const output = await stopClaudeTurnForHandoff({ payload: { session_id: SESSION }, dir });
      assert.equal(output.continue, false, '既に後継がある時は元の仕事を重複実行しない');
      assert.match(output.stopReason, /継続を確認できません/);
      assert.doesNotMatch(output.stopReason, /アプリからも見られます/);
    }
  }));
}

test('PreCompact: CLI-origin conversation already visible through Remote Control keeps visibility on every OS', () => withDir(dir => {
  const configDir = join(dir, 'native-config');
  mkdirSync(join(configDir, 'sessions'), { recursive: true });
  const metadata = join(configDir, 'sessions', '123.json');
  const transcriptPath = join(dir, 'source.jsonl');
  writeFileSync(transcriptPath, jsonl([{ ...user('続けて', '2026-11-03T14:00:00Z'), entrypoint: 'cli' }]));
  for (const platform of ['darwin', 'linux', 'win32']) {
    for (const [nativeSession, bridge, override, expected] of [
      [SESSION, 'session_visible123', undefined, true],
      [SUCCESSOR, 'session_other123', undefined, false],
      [SESSION, null, undefined, false],
      [SESSION, 'session_visible123', 'off', false],
    ]) {
      rmSync(join(dir, `${SESSION}.json`), { force: true });
      writeFileSync(metadata, JSON.stringify({ sessionId: nativeSession, bridgeSessionId: bridge }));
      const db = makeBatonDb();
      try {
        requestClaudeAutoHandoff({ payload: { session_id: SESSION, trigger: 'auto', cwd: '/work/app', transcript_path: transcriptPath },
          env: { CLAUDE_CONFIG_DIR: configDir, ...(override ? { THROUGHLINE_AUTO_HANDOFF_REMOTE_CONTROL: override } : {}) },
          config: ENABLED, openDb: () => db, dir, platform });
        assert.equal(readClaudeAutoHandoff(SESSION, dir).remote_control.wanted, expected, `${platform}: ${nativeSession}/${bridge}/${override}`);
      } finally { db.close(); }
    }
  }
}));
