import '../test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unknownOption } from './arg-guard.mjs';
import { renderAutoHandoffFailure } from '../codex-auto-handoff.mjs';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const BIN = join(ROOT, 'bin/throughline.mjs');

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'tl-usage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_STATE_HOME: join(root, 'state'),
    XDG_CONFIG_HOME: join(root, 'config'), THROUGHLINE_HOME: join(root, 'th'), LOCALAPPDATA: join(root, 'local') };
  const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8', input: '', timeout: 20000 });
  return { root, home, run };
}

test('unknownOption returns the first option a command does not know, skipping option values', () => {
  const spec = { flags: ['--all'], valued: ['--session'] };
  assert.equal(unknownOption(['--all', '--session', 'abc'], spec), null);
  assert.equal(unknownOption(['--session', '--all'], spec), null);
  assert.equal(unknownOption(['--all', '--bogus'], spec), '--bogus');
  assert.equal(unknownOption(['stray'], spec), 'stray');
});

test('every public command answers --help with its own usage and touches nothing', (t) => {
  const { root, home, run } = sandbox(t);
  const commands = [...readFileSync(BIN, 'utf8').matchAll(/^ {2}case '([a-z][a-z-]*)'/gm)].map(m => m[1]).filter(c => c !== 'help');
  assert.ok(commands.length > 30);
  for (const command of commands) {
    const result = run(command, '--help');
    assert.equal(result.status, 0, command + ': ' + result.stderr);
    assert.match(result.stdout, new RegExp('^  throughline ' + command + '\\b', 'm'), command);
    assert.ok(result.stdout.split('\n').filter(l => /^  throughline \S/.test(l)).every(l => l.startsWith('  throughline ' + command)), command + ' prints only its own entry');
  }
  assert.deepEqual(readdirSync(home), []);
  assert.deepEqual(readdirSync(root), ['home']);
});

test('install and uninstall reject unknown options before writing anything', (t) => {
  const { home, run } = sandbox(t);
  for (const args of [['install', '--bogus-flag'], ['install', '--projcet'], ['uninstall', '--own-files'], ['install', '--uninstall', '--own-files'], ['uninstall', 'stray']]) {
    const result = run(...args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /unknown option/, args.join(' '));
    assert.equal(result.stdout, '');
  }
  assert.deepEqual(readdirSync(home), []);
});

test('status, doctor and monitor reject unknown options without opening the database', (t) => {
  const { root, home, run } = sandbox(t);
  for (const args of [['status', '--bogus'], ['doctor', '--bogus'], ['monitor', '--bogus']]) {
    const result = run(...args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /unknown option/);
  }
  assert.deepEqual(readdirSync(home), []);
  assert.deepEqual(readdirSync(root), ['home']);
});

test('an unknown command names itself on stderr, prints no help on stdout and exits 1 (a hook exit 2 would block the host)', (t) => {
  const { run } = sandbox(t);
  const result = run('bogus-command');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /unknown command 'bogus-command'/);
  const nested = run('help', 'bogus-command');
  assert.equal(nested.status, 1);
  for (const args of [[], ['--help'], ['-h'], ['help']]) {
    const top = run(...args);
    assert.equal(top.status, 0, args.join(' '));
    assert.match(top.stdout, /^Usage:/m);
  }
  assert.match(run('help', 'install').stdout, /^  throughline install/m);
});

test('help text keeps each description under its own command and is English', (t) => {
  const { run } = sandbox(t);
  const room = run('room-context', '--help').stdout;
  assert.ok(!room.includes('--transcript'));
  assert.match(run('caveat-context', '--help').stdout, /--host claude\|codex --transcript/);
  assert.ok(!/[\u3040-\u30ff\u4e00-\u9fff]/.test(run('--help').stdout), 'top-level help is English only');
});

test('auto-handoff status --operation says so when the id is unknown (text mode)', (t) => {
  const { run } = sandbox(t);
  assert.match(run('auto-handoff', 'status', '--operation', 'nope').stdout, /この引き継ぎIDは見つかりません/);
});

test('failure page reflows on narrow screens and uses no BellTeam seat words', () => {
  const base = { state: 'failed', source_thread_id: 'src', handoff_id: 'h1', error_code: 'handoff_worker_failed', resume_state: 'summaries_ready' };
  for (const operation of [base, { ...base, state: 'unknown', mutation_stage: 'create', target_thread_id: 'tgt' }]) {
    const html = renderAutoHandoffFailure(operation);
    assert.match(html, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
    assert.match(html, /overflow-wrap:anywhere/);
    assert.match(html, /@media\(max-width:480px\)/);
    assert.match(html, /<code>summaries_ready<\/code>/);
    assert.match(html, /status --operation h1 --json/);
    assert.ok(!/担当|窓口|worker|子やworker/.test(html.replace(/handoff_worker_failed/g, '')));
  }
  assert.match(renderAutoHandoffFailure(base), /作業プロセスが失敗しました/);
});
