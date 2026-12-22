import '../test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import { portableInvocation, spawnPortable, spawnPortableSync } from './portable-spawn-sync.mjs';
import { psQuote } from './powershell-quote.mjs';
import { resolveProgram } from './resolve-program.mjs';

function scratch() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tl-resolve-')));
  const bin = join(root, 'bin'), work = join(root, 'work');
  mkdirSync(bin); mkdirSync(work);
  return { root, bin, work, program(dir, name) { const path = join(dir, name); writeFileSync(path, '#!/bin/sh\nexit 0\n'); chmodSync(path, 0o755); return path; } };
}

test('resolveProgram: normal case returns the absolute path found in an absolute PATH entry', () => {
  const s = scratch();
  try {
    const claude = s.program(s.bin, 'claude'); s.program(s.bin, 'codex.exe');
    assert.equal(resolveProgram('claude', { env: { PATH: s.bin } }), claude);
    assert.equal(resolveProgram('codex', { env: { Path: s.bin }, platform: 'win32' }), join(s.bin, 'codex.exe'));
    const absolute = join(s.root, 'tool'); // an absolute path of this OS (X:\\... on Windows) is returned as it is
    assert.equal(resolveProgram(absolute, { env: { PATH: '' } }), absolute);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('resolveProgram: a same-named file in the working folder, and relative, empty and "." PATH entries never resolve (SEC-281)', () => {
  const s = scratch(), previous = process.cwd();
  try {
    s.program(s.work, 'claude'); s.program(s.work, 'pwsh.exe');
    process.chdir(s.work);
    const relativeEntry = relative(process.cwd(), s.work) || '.';
    for (const PATH of ['', '.', relativeEntry, [ '', '.', 'work' ].join(delimiter), `${delimiter}${delimiter}`]) {
      for (const platform of ['linux', 'win32']) {
        assert.equal(resolveProgram('claude', { env: { PATH }, platform }), null, `${platform} PATH=${JSON.stringify(PATH)}`);
        assert.equal(resolveProgram('pwsh.exe', { env: { PATH }, platform }), null);
      }
    }
    assert.equal(resolveProgram('./claude', { env: { PATH: s.bin } }), null, 'a relative path is not a program name');
    assert.equal(resolveProgram('', { env: {} }), null);
  } finally { process.chdir(previous); rmSync(s.root, { recursive: true, force: true }); }
});

test('resolveProgram: Windows system locations back up pwsh.exe and cmd.exe only', () => {
  const s = scratch();
  try {
    const pwsh = join(s.root, 'PowerShell', '7', 'pwsh.exe'); mkdirSync(join(s.root, 'PowerShell', '7'), { recursive: true }); writeFileSync(pwsh, '');
    const cmd = join(s.root, 'System32', 'cmd.exe'); mkdirSync(join(s.root, 'System32')); writeFileSync(cmd, '');
    const env = { PATH: '', ProgramFiles: s.root, SystemRoot: s.root };
    assert.equal(resolveProgram('pwsh.exe', { env, platform: 'win32' }), pwsh);
    assert.equal(resolveProgram('cmd.exe', { env, platform: 'win32' }), cmd);
    assert.equal(resolveProgram('claude', { env, platform: 'win32' }), null);
    assert.equal(resolveProgram('pwsh.exe', { env, platform: 'linux' }), null);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('portable spawn: an unresolved program is the normal not-available failure and nothing is started (SEC-281)', async () => {
  const s = scratch(), previous = process.cwd();
  try {
    const marker = join(s.work, 'ran'); const planted = join(s.work, 'claude');
    writeFileSync(planted, `#!/bin/sh\ntouch ${marker}\n`); chmodSync(planted, 0o755);
    process.chdir(s.work);
    const options = { env: { PATH: '' }, encoding: 'utf8', cwd: s.work };
    assert.throws(() => portableInvocation('claude', [], options), { code: 'ENOENT' });
    const sync = spawnPortableSync('claude', ['-p'], options);
    assert.equal(sync.error.code, 'ENOENT'); assert.equal(sync.status, null);
    const child = spawnPortable('claude', ['-p'], options);
    const closed = new Promise((resolve) => child.on('close', (...args) => resolve(args)));
    const error = await new Promise((resolve) => child.on('error', resolve));
    assert.equal(error.code, 'ENOENT');
    // callers attach stream listeners before the failure arrives (codex-app-server) and wait for 'close'
    assert.equal(typeof child.stdout.on, 'function'); assert.equal(typeof child.stderr.on, 'function'); assert.equal(child.kill(), false);
    assert.deepEqual(await closed, [-2, null]);
    assert.equal(spawnPortableSync('claude', [], { ...options, platform: 'win32' }).error.code, 'ENOENT');
    assert.equal(spawnPortableSync(process.execPath, ['-e', 'console.log("ok")'], { ...options, env: process.env }).stdout.trim(), 'ok');
    assert.equal(await import('node:fs').then((fs) => fs.existsSync(marker)), false, 'the planted program was not run');
  } finally { process.chdir(previous); rmSync(s.root, { recursive: true, force: true }); }
});

test('psQuote doubles every PowerShell single-quote character so text stays one argument (SEC-282)', () => {
  assert.equal(psQuote("it's"), "'it''s'");
  assert.equal(psQuote('C:\\Program Files\\x'), "'C:\\Program Files\\x'");
  for (const quote of ["'", '\u2018', '\u2019', '\u201A', '\u201B']) {
    const quoted = psQuote(`a${quote}; Write-Host pwned`);
    assert.equal(quoted, `'a${quote}${quote}; Write-Host pwned'`);
    // reading the string the way PowerShell does: every quote character inside is one half of a doubled pair
    assert.equal(quoted.slice(1, -1).replace(/(['\u2018\u2019\u201A\u201B])\1/g, ''), 'a; Write-Host pwned');
  }
});

test('the .ps1 shim command line keeps typographic quotes inside one argument (SEC-282)', () => {
  const s = scratch();
  try {
    writeFileSync(join(s.bin, 'claude.ps1'), ''); writeFileSync(join(s.bin, 'pwsh.exe'), '');
    const text = 'it\u2019s; Write-Host pwned \u2018x';
    const [, args] = portableInvocation('claude', ['-p', text], { platform: 'win32', env: { PATH: s.bin } });
    const script = args.at(-1);
    assert.ok(script.includes(`'it\u2019\u2019s; Write-Host pwned \u2018\u2018x'`), script);
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});

test('a .ps1 shim receives typographic-quote text as one unchanged argument and runs nothing else (SEC-282, live on Windows)', {
  skip: process.platform !== 'win32' ? 'needs pwsh.exe on Windows' : undefined,
}, () => {
  const s = scratch();
  try {
    writeFileSync(join(s.bin, 'echoargs.ps1'), 'foreach ($a in $args) { Write-Output ("[" + $a + "]") }\n');
    const texts = ["it's fine", 'it\u2019s; Write-Output PWNED', '\u2018a\u2019; Write-Output PWNED \u201Ab\u201B'];
    const result = spawnPortableSync('echoargs', texts, { env: { ...process.env, PATH: s.bin + delimiter + (process.env.PATH ?? process.env.Path) }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), texts.map((text) => `[${text}]`));
  } finally { rmSync(s.root, { recursive: true, force: true }); }
});
