#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// macos-native は単一slotの共有端末なので、darwin/OS面を持つ試験だけを流す。全件は linux-workstation が担う。
// 対象の正本は .testgate-mac.json（CI の受付 testgate check-mac-scope と共有する）。
const MANIFEST = new URL('../.testgate-mac.json', import.meta.url);

export function loadMacosTests({ scopeJson, manifestPath = MANIFEST } = {}) {
  // classify の受付結果があればそれを使い、手元や単独実行では manifest を読む。
  const scope = JSON.parse(scopeJson || readFileSync(manifestPath, 'utf8'));
  if (scope?.mode === 'override-full') return { full: true, tests: [] };
  if (scope?.mode !== 'narrowed' || !Array.isArray(scope.tests) || scope.tests.length === 0
    || scope.tests.some((file) => typeof file !== 'string')) {
    throw new Error('macOS の試験範囲（.testgate-mac.json / PRODUCT_CI_MAC_SCOPE_JSON）が不正です');
  }
  return { full: false, tests: scope.tests };
}

export const MACOS_TESTS = Object.freeze(loadMacosTests().tests);

export function resolveCiTestFiles({ scope, selectedFiles, platform, macosFull, allFiles, macosTests = MACOS_TESTS }) {
  if (scope !== 'all' && scope !== 'selected') {
    throw new Error(`PRODUCT_CI_TEST_SCOPE が不正です: ${scope || '未指定'}`);
  }
  // 絞り込みより先に生の入力を検証する。壊れた選択結果を「macOS対象なし」で通さない。
  if (scope === 'selected' && (!Array.isArray(selectedFiles) || selectedFiles.length === 0
    || selectedFiles.some((file) => typeof file !== 'string'))) {
    throw new Error('PRODUCT_CI_TEST_FILES が不正です');
  }
  const narrow = platform === 'darwin' && !macosFull;
  if (scope === 'all') return narrow ? [...macosTests] : [...allFiles];
  return narrow ? selectedFiles.filter((file) => macosTests.includes(file)) : [...selectedFiles];
}

function listAllTestFiles() {
  return [
    'scripts/verify-release-commit.test.mjs',
    'scripts/run-product-ci-tests.test.mjs',
    ...['src', 'src/cli', 'src/hosts', 'src/os'].flatMap((dir) =>
      readdirSync(dir).filter((file) => file.endsWith('.test.mjs')).map((file) => `${dir}/${file}`)),
  ];
}

function main() {
  const scope = process.env.PRODUCT_CI_TEST_SCOPE;
  const macos = loadMacosTests({ scopeJson: process.env.PRODUCT_CI_MAC_SCOPE_JSON });
  const files = resolveCiTestFiles({
    scope,
    selectedFiles: scope === 'selected' ? JSON.parse(process.env.PRODUCT_CI_TEST_FILES ?? '[]') : undefined,
    platform: process.platform,
    macosFull: process.env.PRODUCT_CI_MACOS_FULL === '1' || macos.full,
    macosTests: macos.tests,
    allFiles: scope === 'all' ? listAllTestFiles() : [],
  });
  // 引数なしの node --test は全件探索になるので呼ばない。
  if (files.length === 0) {
    console.log('選択された試験に macOS 対象がないため省略します');
    return;
  }
  const result = spawnSync(process.execPath, ['--import', './src/test-env.mjs', '--test', ...files], {
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
