import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('npm package files include Claude and Codex agent surfaces', () => {
  assert.deepEqual(packageJson.files, [
    'bin/',
    'src/',
    '!src/**/*.test.mjs',
    '!src/test-env.mjs',
    '!src/test-temp-dir.mjs',
    '!src/**/*-test-helper.mjs',
    '!src/**/*-test-fixture.mjs',
    'codex/skills/',
    'antigravity/skills/',
    '.claude/commands/',
    'docs/',
    'rag/',
    'CHANGELOG.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'README.md',
    'LICENSE',
  ]);
});
