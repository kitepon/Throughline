import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DATA_ROOT_ENV } from './test-env.mjs';
import { dataRoot } from './storage-roots.mjs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

test('test runs never inherit a live data root from the seat', () => {
  for (const key of DATA_ROOT_ENV) assert.equal(process.env[key], undefined, key);
  assert.equal(dataRoot(), join(homedir(), '.throughline'));
});

// A test file run directly (node --test file) skips the npm-test preload, so each file must import test-env itself.
test('every test file imports test-env so a direct run cannot touch live data roots', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const missing = [];
  for (const dir of ['scripts', 'src', 'src/cli', 'src/hosts', 'src/os']) {
    for (const name of readdirSync(join(root, dir))) {
      if (name.endsWith('.test.mjs') && !/test-env\.mjs/.test(readFileSync(join(root, dir, name), 'utf8'))) missing.push(`${dir}/${name}`);
    }
  }
  assert.deepEqual(missing, []);
});
