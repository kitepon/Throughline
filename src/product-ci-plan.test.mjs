import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  ALL_ENVIRONMENTS,
  classifyPaths,
  selectTestFiles,
  verifyResults,
} from '../scripts/product-ci-plan.mjs';

const SCRIPT = resolve(import.meta.dirname, '..', 'scripts', 'product-ci-plan.mjs');

function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

async function repository(t) {
  const root = await mkdtemp(join(tmpdir(), 'throughline-ci-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, 'init');
  git(root, 'config', 'user.name', 'CI test');
  git(root, 'config', 'user.email', 'ci@example.invalid');
  await writeFile(join(root, 'README.md'), '# fixture\n', 'utf8');
  git(root, 'add', 'README.md');
  git(root, 'commit', '-m', 'initial');
  const base = git(root, 'rev-parse', 'HEAD');
  await mkdir(join(root, 'src', 'os'), { recursive: true });
  await writeFile(join(root, 'src', 'os', 'windows-acl.mjs'), '// fixture\n', 'utf8');
  git(root, 'add', 'src/os/windows-acl.mjs');
  git(root, 'commit', '-m', 'windows');
  return { root, base, head: git(root, 'rev-parse', 'HEAD') };
}

test('文書だけの変更はLinuxの文書検査へ分類する', () => {
  const plan = classifyPaths(['README.md', 'docs/04_public_release_plan.md']);
  assert.equal(plan.productChange, false);
  assert.deepEqual(plan.environments, ['linux-workstation']);
});

test('macOS固有変更はmacOSとLinuxへ分類する', () => {
  const plan = classifyPaths(['src/os/macos-terminal.mjs']);
  assert.equal(plan.productChange, true);
  assert.deepEqual(plan.environments, ['macos-native', 'linux-workstation']);
});

test('Windows固有変更はLinuxとWindowsへ分類する', () => {
  const plan = classifyPaths(['src/os/windows-acl.mjs']);
  assert.equal(plan.productChange, true);
  assert.deepEqual(plan.environments, ['linux-workstation', 'windows-native']);
});

test('共通変更と未分類変更は全環境へ広げる', () => {
  for (const paths of [['src/db.mjs'], ['new-product/file.txt'], ['.github/workflows/test.yml'], []]) {
    const plan = classifyPaths(paths);
    assert.equal(plan.productChange, true);
    assert.deepEqual(plan.environments, ALL_ENVIRONMENTS);
  }
});

test('実装変更は依存するテストだけを選ぶ', () => {
  const plan = selectTestFiles(['src/terminal-size.mjs'], resolve(import.meta.dirname, '..'));
  assert.equal(plan.testScope, 'selected');
  assert.ok(plan.testFiles.includes('src/terminal-size.test.mjs'));
  assert.ok(plan.testFiles.length < 82);
});

test('依存を確定できない変更は全テストへ広げる', () => {
  assert.deepEqual(selectTestFiles(['package.json'], resolve(import.meta.dirname, '..')), {
    testScope: 'all',
    testFiles: [],
  });
});

const results = (linux, windows, macos) => ({
  'linux-workstation': linux,
  'windows-native': windows,
  'macos-native': macos,
});

test('結果判定は計画環境の成功と計画外の明示skipだけを受け入れる', () => {
  assert.doesNotThrow(() => verifyResults({
    classifyResult: 'success',
    productChange: 'true',
    environments: '["linux-workstation","windows-native"]',
    resultsByEnv: results('success', 'success', 'skipped'),
  }));
  assert.doesNotThrow(() => verifyResults({
    classifyResult: 'success',
    productChange: 'false',
    environments: '["linux-workstation"]',
    resultsByEnv: results('skipped', 'skipped', 'skipped'),
  }));
});

test('結果判定は分類失敗、不正な環境一覧、計画と違う結果を拒否する', () => {
  const ok = {
    classifyResult: 'success',
    productChange: 'true',
    environments: '["linux-workstation","macos-native"]',
    resultsByEnv: results('success', 'skipped', 'success'),
  };
  assert.doesNotThrow(() => verifyResults(ok));
  assert.throws(() => verifyResults({ ...ok, classifyResult: 'failure' }), /変更分類jobが成功していません/u);
  assert.throws(() => verifyResults({ ...ok, productChange: '' }), /変更分類の出力が不正です/u);
  for (const environments of [undefined, '', '{', '[]', '{}', '["freebsd"]']) {
    assert.throws(() => verifyResults({ ...ok, environments }), /環境一覧が不正です/u);
  }
  for (const resultsByEnv of [
    results('success', 'skipped', 'skipped'),
    results('failure', 'skipped', 'skipped'),
    results('success', 'success', 'success'),
    results('success', 'skipped', 'cancelled'),
  ]) {
    assert.throws(() => verifyResults({ ...ok, resultsByEnv }), /選択計画と実行結果が一致しません/u);
  }
  assert.throws(() => verifyResults({ ...ok, productChange: 'false' }), /選択計画と実行結果が一致しません/u);
});

test('plan入口はGit履歴から変更を分類してGitHub outputへ書く', async (t) => {
  const repo = await repository(t);
  const output = join(repo.root, 'github-output.txt');
  const result = spawnSync(process.execPath, [SCRIPT, 'plan'], {
    cwd: repo.root,
    encoding: 'utf8',
    env: {
      ...process.env,
      EVENT_NAME: 'push',
      BEFORE_SHA: repo.base,
      BASE_SHA: '',
      DISPATCH_BASE: '',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: repo.head,
      GITHUB_OUTPUT: output,
      REQUESTED_ENVIRONMENT: 'all',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const outputs = Object.fromEntries((await readFile(output, 'utf8')).trim().split('\n')
    .map((line) => line.split(/=(.*)/su).slice(0, 2)));
  assert.equal(outputs.product_change, 'true');
  assert.deepEqual(JSON.parse(outputs.environments), ['linux-workstation', 'windows-native']);
  assert.equal(outputs.test_scope, 'all');
  assert.equal(outputs.comparison_base, repo.base);
});

test('plan入口はzero SHAを明示失敗にする', async (t) => {
  const repo = await repository(t);
  const result = spawnSync(process.execPath, [SCRIPT, 'plan'], {
    cwd: repo.root,
    encoding: 'utf8',
    env: {
      ...process.env,
      EVENT_NAME: 'push',
      BEFORE_SHA: '0'.repeat(40),
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: repo.head,
      GITHUB_OUTPUT: join(repo.root, 'github-output.txt'),
      REQUESTED_ENVIRONMENT: 'all',
    },
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /CI comparison baseが必要です/u);
});
