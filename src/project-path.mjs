import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';

import { foldPathCaseForPlatform } from './os/paths.mjs';

export function normalizeProjectPathForCompare(value) {
  if (!value) return '';
  let resolved = resolve(String(value));
  try {
    if (existsSync(resolved)) resolved = realpathSync.native(resolved);
  } catch {
    // Fall back to the lexical path when the filesystem cannot resolve it.
  }
  const normalized = resolved.split(sep).join('/').replace(/\/+$/, '');
  return foldPathCaseForPlatform(normalized);
}

export function sameProjectPath(a, b) {
  return normalizeProjectPathForCompare(a) === normalizeProjectPathForCompare(b);
}

export function canonicalProjectPath(value) {
  const raw = String(value ?? '');
  if (/^[A-Za-z]:[\\/]/.test(raw)) {
    // Windows の 8.3 短縮名 (例: RUNNER~1) を実体の長い名前へ解決してから比較形へ
    // 正規化する。GitHub Actions は TEMP が短縮名で来るため、realpath を挟まないと
    // 同一ディレクトリの短縮形/長形が別 project と判定される (codex-thread-index の
    // normalizePath と同型)。存在しないパスは lexical のまま (fixture の仮パスを壊さない)。
    let resolved = raw;
    try {
      if (existsSync(raw)) resolved = realpathSync.native(raw);
    } catch {
      // Keep the lexical Windows path when it cannot be resolved.
    }
    return resolved.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }
  let normalized = isAbsolute(raw) ? raw : resolve(raw);
  try {
    if (existsSync(normalized)) normalized = realpathSync.native(normalized);
  } catch {
    // Keep the lexical path when the filesystem cannot resolve it.
  }
  return normalized.split(sep).join('/').replace(/\/+$/, '');
}

export function isSameProjectOrDescendant(candidate, root) {
  const normalizedCandidate = canonicalProjectPath(candidate);
  const normalizedRoot = canonicalProjectPath(root);
  const left = /^[A-Za-z]:\//.test(normalizedCandidate) ? normalizedCandidate.toLowerCase() : normalizedCandidate;
  const right = /^[A-Za-z]:\//.test(normalizedRoot) ? normalizedRoot.toLowerCase() : normalizedRoot;
  return left === right || left.startsWith(`${right}/`);
}
