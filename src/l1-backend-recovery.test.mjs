import './test-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { testTempDir } from './test-temp-dir.mjs';
import { L1_BACKEND_UNRECOVERED_MS as LIMIT, l1BackendRecoveryPath, noteL1BackendFailure, noteL1BackendSuccess }
  from './l1-backend-recovery.mjs';

function box() {
  const home = testTempDir('throughline-l1-recovery-');
  const path = l1BackendRecoveryPath({ home });
  const calls = [];
  const success = (status) => noteL1BackendSuccess({ home, resolve: () => {
    calls.push(status);
    if (status instanceof Error) throw status;
    return status && { status };
  } });
  const fail = (now) => noteL1BackendFailure({ home, now });
  const state = () => JSON.parse(readFileSync(path, 'utf8'));
  const unresolved = () => { fail(1); fail(1 + LIMIT); };
  return { home, path, calls, success, fail, state, unresolved };
}

test('a resolution that was not saved stays pending until a later success saves it', () => {
  const b = box();
  b.unresolved();
  for (const status of ['store_unavailable', undefined, 'other', new Error('boom')]) {
    assert.equal(b.success(status).resolved, 'store_unavailable');
    assert.deepEqual([b.state().first_failure_at, b.state().last_failure_at, b.state().reported], [null, 1 + LIMIT, true]);
  }
  assert.deepEqual(b.success('recorded'), { recovered: true, reported: true, resolved: 'recorded' });
  assert.equal(existsSync(b.path), false);
});

test('a failure while pending starts a new 24 hour streak and keeps the pending resolution', () => {
  const b = box();
  b.unresolved();
  b.success('store_unavailable');
  const now = 10 * LIMIT;
  assert.deepEqual(b.fail(now), { unrecovered: false, firstFailureAt: now });
  assert.equal(b.state().reported, true);
  assert.equal(b.success('disabled').resolved, 'disabled');
  assert.equal(existsSync(b.path), false);
});

test('unreported or invalid records are dropped without a resolver call, and a resolver is required', () => {
  const b = box();
  assert.throws(() => noteL1BackendSuccess({ home: b.home }), TypeError);
  b.fail(1);
  assert.equal(b.success('recorded').reported, false);
  mkdirSync(dirname(b.path), { recursive: true });
  const schema = 'throughline.l1_backend_recovery.v1';
  for (const bad of ['{broken', JSON.stringify({ schema, first_failure_at: 1, last_failure_at: 1, reported: 'yes' }),
    JSON.stringify({ schema, first_failure_at: 1, last_failure_at: 'x', reported: true }),
    JSON.stringify({ schema, first_failure_at: null, last_failure_at: null, reported: false })]) {
    writeFileSync(b.path, bad);
    assert.equal(b.success('recorded').reported, false);
    assert.equal(existsSync(b.path), false);
    writeFileSync(b.path, bad);
    assert.equal(b.fail(5).firstFailureAt, 5);
  }
  assert.deepEqual(b.calls, []);
});
