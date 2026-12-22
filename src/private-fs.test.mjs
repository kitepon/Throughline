import './test-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensurePrivateDir, ensurePrivateFile } from './private-fs.mjs';

const posix = process.platform !== 'win32';

test('a folder or file that refuses chmod does not make ensurePrivate* throw (SEC-284 audit note)', { skip: process.platform !== 'linux' }, () => {
  ensurePrivateDir('/proc/self'); // exists, chmod is refused
  ensurePrivateFile('/proc/self/status');
});

test('ensurePrivateDir creates 0700 and narrows an existing folder; ensurePrivateFile narrows a file (SEC-284)', { skip: !posix }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tl-private-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fresh = join(root, 'a', 'b');
  ensurePrivateDir(fresh);
  assert.equal(statSync(fresh).mode & 0o777, 0o700);
  const old = join(root, 'old'); mkdirSync(old); chmodSync(old, 0o755);
  ensurePrivateDir(old);
  assert.equal(statSync(old).mode & 0o777, 0o700);
  const file = join(old, 'db'); writeFileSync(file, 'x'); chmodSync(file, 0o644);
  ensurePrivateFile(file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  ensurePrivateFile(join(old, 'missing')); // not there yet: left to its creator
});
