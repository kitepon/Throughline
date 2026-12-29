#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// macos-native は単一slotの共有端末なので、darwin/OS面を持つ試験だけを流す。全件は linux-workstation が担う。
export const MACOS_TESTS = Object.freeze([
  'src/os/claude-terminal.test.mjs',
  'src/os/codex-runtime.test.mjs',
  'src/os/open-url.test.mjs',
  'src/os/portable-spawn-sync.test.mjs',
  'src/os/pty-run.test.mjs',
  'src/os/resolve-program.test.mjs',
  'src/hosts/claude.test.mjs',
  'src/hosts/hook-commands.test.mjs',
  'src/cli/install.test.mjs',
  'src/cli/doctor.test.mjs',
  'src/cli/self-update.test.mjs',
  'src/cli/storage.test.mjs',
  'src/cli/grok-continue.test.mjs',
]);

export function resolveCiTestFiles({ scope, selectedFiles, platform, macosFull, allFiles }) {
  if (scope !== 'all' && scope !== 'selected') {
    throw new Error(`PRODUCT_CI_TEST_SCOPE が不正です: ${scope || '未指定'}`);
  }
  // 絞り込みより先に生の入力を検証する。壊れた選択結果を「macOS対象なし」で通さない。
  if (scope === 'selected' && (!Array.isArray(selectedFiles) || selectedFiles.length === 0
    || selectedFiles.some((file) => typeof file !== 'string'))) {
    throw new Error('PRODUCT_CI_TEST_FILES が不正です');
  }
  const narrow = platform === 'darwin' && !macosFull;
  if (scope === 'all') return narrow ? [...MACOS_TESTS] : [...allFiles];
  return narrow ? selectedFiles.filter((file) => MACOS_TESTS.includes(file)) : [...selectedFiles];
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
  const files = resolveCiTestFiles({
    scope,
    selectedFiles: scope === 'selected' ? JSON.parse(process.env.PRODUCT_CI_TEST_FILES ?? '[]') : undefined,
    platform: process.platform,
    macosFull: process.env.PRODUCT_CI_MACOS_FULL === '1',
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
