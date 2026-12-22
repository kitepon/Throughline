import './test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// SEC-281: every helper program is started through src/os/portable-spawn-sync.mjs, which resolves it with
// src/os/resolve-program.mjs. A file may import node:child_process directly only when it starts nothing by name.
const SRC = fileURLToPath(new URL('.', import.meta.url));
const ALLOWED_DIRECT = new Map([
  ['os/portable-spawn-sync.mjs', 'the funnel: resolves, then starts'],
  ['os/windows-acl.mjs', 'starts the absolute path resolveProgram returned'],
  ['os/windows-acl-test-helper.mjs', 'test helper, absolute path from resolveProgram'],
  ['runtime-error-store.mjs', 'starts process.execPath'],
  ['runtime-error-report-trigger.mjs', 'starts process.execPath'],
  ['runtime-error-report.mjs', "the user's own sign_command from the ACL-checked credential file"],
  ['test-env.mjs', 'test-only adapter'],
]);

function sources(dir = SRC) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(path);
    return entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs') ? [path] : [];
  });
}

test('only the allowlisted files import node:child_process', () => {
  const importing = sources().filter((path) => /from 'node:child_process'|import\('node:child_process'\)|require\('node:child_process'\)/.test(readFileSync(path, 'utf8')))
    .map((path) => relative(SRC, path).replaceAll('\\', '/')).sort();
  assert.deepEqual(importing, [...ALLOWED_DIRECT.keys()].sort());
});

test('injected starters default to the resolving funnel, and nothing uses a shell', () => {
  for (const path of sources()) {
    const text = readFileSync(path, 'utf8'), name = relative(SRC, path).replaceAll('\\', '/');
    if (name === 'os/portable-spawn-sync.mjs' || name === 'test-env.mjs') continue;
    // the injected starters (`spawn = ...`, `spawnImpl = ...`) must default to the funnel, which resolves the program
    if (ALLOWED_DIRECT.has(name)) continue; // these start only an absolute path (see the list above)
    for (const match of text.matchAll(/\bspawn(?:Impl)?\s*=\s*([A-Za-z.]+)/g)) {
      assert.match(match[1], /^spawnPortable(?:Sync)?$/, name + ': default starter ' + match[1]);
    }
    assert.doesNotMatch(text, /shell:\s*true/, name + ': shell start');
  }
});
