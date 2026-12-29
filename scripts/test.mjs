#!/usr/bin/env node
// Local `npm test`: diff-scoped via testgate by default; full suite with TESTGATE_FULL=1 or --full.
// Falls back to the full runner when testgate is absent (standalone-safe on third-party machines).
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const NODE_TEST = [process.execPath, '--import', './src/test-env.mjs', '--test'];
const FULL = [
  ...NODE_TEST, '--test-concurrency=4',
  'scripts/verify-release-commit.test.mjs', 'scripts/run-product-ci-tests.test.mjs', 'src/*.test.mjs', 'src/cli/*.test.mjs', 'src/hosts/*.test.mjs', 'src/os/*.test.mjs',
];
const TESTGATE = process.env.TESTGATE_BIN || '/srv/bellteam/shared/tools/testgate/current/bin/testgate.mjs';
const BASE = process.env.TESTGATE_BASE || 'origin/main';

function run(cmd) {
  const r = spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit' });
  if (r.error) throw r.error;
  return r.status ?? 1;
}

const full = process.env.TESTGATE_FULL === '1' || process.argv.includes('--full') || !existsSync(TESTGATE);
if (full) process.exit(run(FULL));

// A named file makes testgate pass through to a full run, so the named files run apart from the glob target (quoted: no shell expansion; Node 24 does not recurse a directory argument).
const first = run([...NODE_TEST, 'scripts/verify-release-commit.test.mjs', 'scripts/run-product-ci-tests.test.mjs']);
if (first !== 0) process.exit(first);
process.exit(run([process.execPath, TESTGATE, 'run', '--base', BASE, '--', ...NODE_TEST, 'src/**/*.test.mjs']));
