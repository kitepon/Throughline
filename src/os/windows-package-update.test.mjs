import '../test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync, symlinkSync } from 'node:fs';
import { join, win32, posix } from 'node:path';
import { tmpdir } from 'node:os';
import { packageFiles, packagePathsOverlap, promoteWindowsPackage, updateWindowsPackage } from './windows-package-update.mjs';

function fixture() {
  const work = mkdtempSync(join(tmpdir(), 'tl-promotion-test-'));
  const source = join(work, 'stage'), target = join(work, 'live'), journal = join(work, 'recovery');
  const write = (root, rel, bytes) => { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), bytes); };
  for (const [root, version] of [[source, '1.2.4'], [target, '1.2.3']]) {
    write(root, 'package.json', JSON.stringify({ name: 'throughline', version, bin: { throughline: 'bin/throughline.mjs' } }));
    write(root, 'bin/throughline.mjs', version);
    write(root, 'node_modules/node-pty/conpty.node', 'unchanged mapped native addon');
  }
  return { work, source, target, journal, write };
}

test('promotion leaves identical mapped files untouched, updates dependencies and removes obsolete files', () => {
  const f = fixture();
  try {
    f.write(f.target, 'obsolete.mjs', 'old');
    f.write(f.source, 'node_modules/new/index.js', 'new dependency');
    const calls = [];
    const result = promoteWindowsPackage(f.source, f.target, f.journal, { replace(path, bytes) {
      calls.push(path); assert.equal(path.endsWith('conpty.node'), false, 'locked native file must never be written');
      mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, bytes);
    } });
    assert.equal(result.changed, 4);
    assert.equal(calls.at(-1), join(f.target, 'package.json'));
    assert.equal(existsSync(join(f.target, 'obsolete.mjs')), false);
    assert.equal(JSON.parse(readFileSync(join(f.journal, 'journal.json'))).phase, 'promoted');
    for (const rel of packageFiles(f.source)) assert.deepEqual(readFileSync(join(f.source, rel)), readFileSync(join(f.target, rel)));
  } finally { rmSync(f.work, { recursive: true, force: true }); }
});

test('a changed locked native addon fails explicitly and restores previous files/version', () => {
  const f = fixture();
  try {
    f.write(f.source, 'node_modules/node-pty/conpty.node', 'new incompatible addon');
    const before = packageFiles(f.target).map(rel => [rel, readFileSync(join(f.target, rel))]);
    assert.throws(() => promoteWindowsPackage(f.source, f.target, f.journal, { replace(path, bytes) {
      if (path.endsWith('.node')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, bytes);
    } }), /EBUSY/);
    for (const [rel, bytes] of before) assert.deepEqual(readFileSync(join(f.target, rel)), bytes);
    assert.equal(JSON.parse(readFileSync(join(f.journal, 'journal.json'))).phase, 'rolled_back');
  } finally { rmSync(f.work, { recursive: true, force: true }); }
});

test('reject entrypoint drift and symlinks before any live file mutation', () => {
  const f = fixture();
  try {
    const pkg = JSON.parse(readFileSync(join(f.source, 'package.json'))); pkg.bin.throughline = 'elsewhere.mjs';
    f.write(f.source, 'package.json', JSON.stringify(pkg));
    assert.throws(() => promoteWindowsPackage(f.source, f.target, f.journal), /entrypoint_changed/);
    assert.equal(existsSync(f.journal), false);
    if (process.platform !== 'win32') {
      pkg.bin.throughline = 'bin/throughline.mjs'; f.write(f.source, 'package.json', JSON.stringify(pkg));
      symlinkSync(join(f.target, 'package.json'), join(f.source, 'escape'));
      assert.throws(() => promoteWindowsPackage(f.source, f.target, f.journal), /symlink_rejected/);
    }
  } finally { rmSync(f.work, { recursive: true, force: true }); }
});

test('a failed npm stage never modifies the live package and releases only its own lock', () => {
  const f = fixture();
  try {
    let argv; const messages = [];
    assert.throws(() => updateWindowsPackage({ target: f.target, version: '1.2.4', recoveryRoot: f.journal,
      stderr: { write: s => messages.push(s) }, npm: args => { argv = args; return { status: 1, stderr: 'registry unavailable' }; } }), /staged_package_install_failed/);
    assert.equal(argv.includes('throughline@1.2.4'), true);
    assert.equal(argv.includes('--prefix'), true);
    assert.equal(messages.join('').includes('staged_package_install_failed'), true);
    assert.equal(JSON.parse(readFileSync(join(f.target, 'package.json'))).version, '1.2.3');
    const lock = join(f.work, '.throughline-update-lock');
    assert.equal(existsSync(lock), false); mkdirSync(lock);
    assert.throws(() => updateWindowsPackage({ target: f.target }), /EEXIST/);
    assert.equal(existsSync(lock), true, 'another updater lock is never removed');
  } finally { rmSync(f.work, { recursive: true, force: true }); }
});


test('staged npm promotion verifies the pinned package, preserves live files and cleans its private prefix', () => {
  for (const invalid of [false, true]) {
    const f = fixture(); let prefix;
    try {
      const operation = () => updateWindowsPackage({ target: f.target, beforeVersion: '1.2.3', version: '1.2.4',
        recoveryRoot: f.journal, stderr: { write() {} }, npm(args) {
          prefix = args[args.indexOf('--prefix') + 1];
          assert.notEqual(prefix, f.target);
          cpSync(f.source, join(prefix, 'node_modules', 'throughline'), { recursive: true });
          if (invalid) f.write(join(prefix, 'node_modules', 'throughline'), 'package.json', JSON.stringify({ name: 'throughline', version: '99.0.0' }));
          return { status: 0 };
        } });
      if (invalid) assert.throws(operation, /staged_package_version_mismatch/);
      else assert.equal(operation().verified, 3);
      assert.equal(existsSync(prefix), false);
      assert.deepEqual(existsSync(f.journal) ? readdirSync(f.journal) : [], [], 'completed update keeps no before copies');
      assert.equal(JSON.parse(readFileSync(join(f.target, 'package.json'))).version, invalid ? '1.2.3' : '1.2.4');
    } finally { rmSync(f.work, { recursive: true, force: true }); }
  }
});


test('update path guard allows separate volumes and rejects either direction of real nesting', () => {
  for (const [source, target, overlap] of [
    ['D:\\Temp\\stage', 'C:\\npm\\throughline', false],
    ['C:\\stage', 'C:\\stage\\live', true],
    ['C:\\live\\stage', 'C:\\live', true],
    ['C:\\same', 'C:\\same', true],
    ['C:\\live\\..nested', 'C:\\live', true],
    ['C:\\stage', 'C:\\live', false],
  ]) assert.equal(packagePathsOverlap(source, target, win32), overlap);
  assert.equal(packagePathsOverlap('/tmp/stage', '/product/live', posix), false);
  assert.equal(packagePathsOverlap('/product/live/..nested', '/product/live', posix), true);
});


test('ordinary update reclaims only completed journals for this target', () => {
  const f = fixture();
  try {
    const cases = [
      ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'promoted', f.target, false],
      ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'rolled_back', f.target, false],
      ['cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'promoting', f.target, true],
      ['dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'promoted', f.source, true],
      ['eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'unknown', f.target, true],
    ];
    for (const [id, phase, target] of cases) f.write(f.journal, `${id}/journal.json`, JSON.stringify({
      schema: 'throughline.package_update_journal.v1', target, phase,
    }));
    assert.throws(() => updateWindowsPackage({ target: f.target, recoveryRoot: f.journal,
      stderr: { write() {} }, npm: () => ({ status: 1 }) }), /staged_package_install_failed/);
    for (const [id, , , keep] of cases) assert.equal(existsSync(join(f.journal, id)), keep);
  } finally { rmSync(f.work, { recursive: true, force: true }); }
});


test('a lock whose owner is gone is taken over; a live or young one is not (SEC-283)', async () => {
  const { utimesSync } = await import('node:fs');
  const make = (f, owner, ageMs) => {
    const lock = join(f.work, '.throughline-update-lock'); mkdirSync(lock);
    if (owner) writeFileSync(join(lock, 'owner.json'), JSON.stringify(owner));
    const when = new Date(Date.now() - ageMs); utimesSync(lock, when, when);
    return lock;
  };
  const run = (f) => updateWindowsPackage({ target: f.target, beforeVersion: '1.2.3', version: '1.2.4', recoveryRoot: f.journal,
    stderr: { write() {} }, npm: () => ({ status: 1 }) });
  const dead = 2 ** 22 + 12345; // above the pid range of every supported OS
  for (const [name, owner, age, takenOver] of [
    ['live owner', { pid: process.pid }, 0, false], ['dead owner', { pid: dead }, 0, true],
    ['no owner, young', null, 1000, false], ['no owner, old', null, 2 * 3600000, true],
    ['live owner, past the longest update (recycled pid)', { pid: process.pid, startedAt: Date.now() - 31 * 60_000 }, 0, true],
    ['live owner, started a minute ago', { pid: process.pid, startedAt: Date.now() - 60_000 }, 0, false]]) {
    const f = fixture();
    try {
      const lock = make(f, owner, age);
      if (takenOver) assert.throws(() => run(f), /staged_package_install_failed/, name);
      else assert.throws(() => run(f), /EEXIST/, name);
      assert.equal(existsSync(lock), !takenOver, name + ': the taker releases its own lock, a refused one is left alone');
    } finally { rmSync(f.work, { recursive: true, force: true }); }
  }
});

test('taking over a dead updater rolls back a journal left in promoting (SEC-283)', () => {
  const f = fixture();
  try {
    const lock = join(f.work, '.throughline-update-lock'); mkdirSync(lock);
    // the dead updater replaced bin/throughline.mjs and added new.js, then stopped
    const id = '11111111-2222-3333-4444-555555555555', journal = join(f.journal, id);
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 2 ** 22 + 12345, journal }));
    f.write(journal, 'before/bin/throughline.mjs', '1.2.3');
    writeFileSync(join(journal, 'journal.json'), JSON.stringify({ schema: 'throughline.package_update_journal.v1', target: f.target,
      phase: 'promoting', entries: [{ rel: 'bin/throughline.mjs', existed: true, incoming: true }, { rel: 'new.js', existed: false, incoming: true }] }));
    f.write(f.target, 'bin/throughline.mjs', 'half-written'); f.write(f.target, 'new.js', 'added');
    assert.throws(() => updateWindowsPackage({ target: f.target, beforeVersion: '1.2.3', version: '1.2.4', recoveryRoot: f.journal,
      stderr: { write() {} }, npm: () => ({ status: 1 }) }), /staged_package_install_failed/);
    assert.equal(readFileSync(join(f.target, 'bin/throughline.mjs'), 'utf8'), '1.2.3');
    assert.equal(existsSync(join(f.target, 'new.js')), false);
  } finally { rmSync(f.work, { recursive: true, force: true }); }
});

test('a takeover rolls back only the journal the dead owner named; other promoting journals stay inert (SEC-287)', () => {
  const dead = 2 ** 22 + 12345, mine = '11111111-2222-3333-4444-555555555555', older = '99999999-8888-7777-6666-555555555555';
  const setup = (f, owner) => {
    const lock = join(f.work, '.throughline-update-lock'); mkdirSync(lock);
    for (const [id, text] of [[mine, 'mine'], [older, 'older']]) {
      const journal = join(f.journal, id);
      f.write(journal, 'before/bin/throughline.mjs', text);
      writeFileSync(join(journal, 'journal.json'), JSON.stringify({ schema: 'throughline.package_update_journal.v1', target: f.target,
        phase: 'promoting', entries: [{ rel: 'bin/throughline.mjs', existed: true, incoming: true }] }));
    }
    f.write(f.target, 'bin/throughline.mjs', 'installed');
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: dead, ...owner(join(f.journal, mine)) }));
    return lock;
  };
  const run = (f) => updateWindowsPackage({ target: f.target, version: '1.2.4', recoveryRoot: f.journal,
    stderr: { write() {} }, npm: () => ({ status: 1 }) });
  for (const [name, owner, expected, mineSurvives] of [
    ['named journal is put back, the older one is not applied', (journal) => ({ journal }), 'mine', false],
    ['no journal named (crashed before promoting): nothing is applied', () => ({}), 'installed', true],
    ['a journal outside the recovery root is ignored', () => ({ journal: join(tmpdir(), mine) }), 'installed', true],
    ['a non-uuid name is ignored', (journal) => ({ journal: join(journal, '..', 'not-a-journal') }), 'installed', true]]) {
    const f = fixture();
    try {
      setup(f, owner);
      assert.throws(() => run(f), /staged_package_install_failed/, name);
      assert.equal(readFileSync(join(f.target, 'bin/throughline.mjs'), 'utf8'), expected, name);
      assert.equal(JSON.parse(readFileSync(join(f.journal, older, 'journal.json'))).phase, 'promoting', name + ': older stays inert');
      // a rolled-back journal is reclaimed in the same run; an unnamed one is not
      assert.equal(existsSync(join(f.journal, mine)), mineSurvives, name);
    } finally { rmSync(f.work, { recursive: true, force: true }); }
  }
});

test('a failed rollback of the displaced journal keeps the lock naming it, so the next update finishes it (SEC-287)', () => {
  const f = fixture();
  try {
    const lock = join(f.work, '.throughline-update-lock'); mkdirSync(lock);
    const id = '11111111-2222-3333-4444-555555555555', journal = join(f.journal, id);
    // the saved copy is missing, so restoring throws
    mkdirSync(journal, { recursive: true });
    writeFileSync(join(journal, 'journal.json'), JSON.stringify({ schema: 'throughline.package_update_journal.v1', target: f.target,
      phase: 'promoting', entries: [{ rel: 'bin/throughline.mjs', existed: true, incoming: true }] }));
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 2 ** 22 + 12345, journal }));
    assert.throws(() => updateWindowsPackage({ target: f.target, version: '1.2.4', recoveryRoot: f.journal,
      stderr: { write() {} }, npm: () => ({ status: 1 }) }), /ENOENT/);
    const owner = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8'));
    assert.equal(owner.journal, journal, 'the lock still names the unfinished journal');
    assert.equal(JSON.parse(readFileSync(join(journal, 'journal.json'))).phase, 'promoting');
  } finally { rmSync(f.work, { recursive: true, force: true }); }
});
