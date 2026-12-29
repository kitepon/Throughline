import '../src/test-env.mjs';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadMacosTests, MACOS_TESTS, resolveCiTestFiles } from './run-product-ci-tests.mjs';

const allFiles = ['src/os/open-url.test.mjs', 'src/db.test.mjs'];
const resolve = (overrides) => resolveCiTestFiles({ platform: 'darwin', macosFull: false, allFiles, ...overrides });

test('MACOS_TESTS は実在する重複なしの13ファイル', () => {
  assert.equal(MACOS_TESTS.length, 13);
  assert.equal(new Set(MACOS_TESTS).size, MACOS_TESTS.length);
  for (const file of MACOS_TESTS) {
    assert.ok(existsSync(fileURLToPath(new URL(`../${file}`, import.meta.url))), file);
  }
});

test('試験範囲は受付結果を優先し、無ければ .testgate-mac.json を読む', () => {
  const manifest = JSON.parse(readFileSync(new URL('../.testgate-mac.json', import.meta.url), 'utf8'));
  assert.deepEqual(loadMacosTests(), { full: false, tests: manifest.tests });
  assert.deepEqual(loadMacosTests({ scopeJson: '' }).tests, manifest.tests);
  assert.deepEqual(loadMacosTests({ scopeJson: '{"mode":"narrowed","tests":["a.test.mjs"]}' }).tests, ['a.test.mjs']);
  assert.equal(loadMacosTests({ scopeJson: '{"mode":"override-full","tests":[]}' }).full, true);
  for (const scopeJson of ['{', '{"mode":"narrowed","tests":[]}', '{"mode":"none"}', 'null']) {
    assert.throws(() => loadMacosTests({ scopeJson }));
  }
});

test('darwin は all と selected を MACOS_TESTS に絞る', () => {
  assert.deepEqual(resolve({ scope: 'all' }), [...MACOS_TESTS]);
  assert.deepEqual(resolve({ scope: 'selected', selectedFiles: allFiles }), ['src/os/open-url.test.mjs']);
  assert.deepEqual(resolve({ scope: 'selected', selectedFiles: ['src/db.test.mjs'] }), []);
});

test('macosFull と linux/win32 は絞らない', () => {
  for (const overrides of [{ macosFull: true }, { platform: 'linux' }, { platform: 'win32' }]) {
    assert.deepEqual(resolve({ scope: 'all', ...overrides }), allFiles);
    assert.deepEqual(resolve({ scope: 'selected', selectedFiles: allFiles, ...overrides }), allFiles);
  }
});

test('不正な scope と selectedFiles は darwin でも拒否する', () => {
  assert.throws(() => resolve({ scope: 'docs' }), /PRODUCT_CI_TEST_SCOPE/);
  assert.throws(() => resolve({ scope: undefined }), /PRODUCT_CI_TEST_SCOPE/);
  for (const selectedFiles of [undefined, [], 'src/db.test.mjs', [1]]) {
    assert.throws(() => resolve({ scope: 'selected', selectedFiles }), /PRODUCT_CI_TEST_FILES/);
  }
});
