import { chmodSync, mkdirSync } from 'node:fs';

// Windows has no POSIX modes; its folders and files are protected by the ACL helpers in src/os/windows-acl.mjs.
const posix = () => process.platform !== 'win32';

/** Create a folder 0700 and narrow one that already exists (SEC-284). Only for folders Throughline owns. */
export function ensurePrivateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  narrow(path, 0o700);
}

/** Narrow an existing file to 0600; a file that is not there yet is left to its creator. */
export function ensurePrivateFile(path) {
  narrow(path, 0o600);
}

// Narrowing is best effort: a mount that refuses chmod (EPERM, ENOTSUP, EINVAL) must not stop the store from opening.
function narrow(path, mode) {
  if (!posix()) return;
  try { chmodSync(path, mode); } catch (error) {
    if (!['ENOENT', 'EPERM', 'ENOTSUP', 'EINVAL', 'EROFS'].includes(error.code)) throw error;
  }
}
