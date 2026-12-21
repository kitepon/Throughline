import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

/**
 * The only way a helper program (claude, codex, pwsh.exe, cmd.exe, ...) is found (SEC-281, ADR 0081).
 * Returns an absolute path, or null when the program is not available. It never returns a bare name and never
 * looks in the working folder: Windows searches that folder before PATH for a name-only start, and a hook runs in
 * the folder the user opened.
 */
const WINDOWS_SUFFIXES = ['.exe', '.ps1', '.cmd', '.bat', ''];

function isFile(candidate, platform) {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (platform !== 'win32') accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// On a real Windows host a rooted path without a drive (\\dir) means "the current drive": only X:\ and \\server forms are absolute.
const WINDOWS_EXPLICIT = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/u;
function isExplicitlyAbsolute(candidate) {
  return path.isAbsolute(candidate) && (process.platform !== 'win32' || WINDOWS_EXPLICIT.test(candidate));
}

function envValue(env, name) {
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? '' : String(env[key] ?? '');
}

/** Windows system locations for the two programs the product starts that ship with the OS or PowerShell 7. */
function windowsSystemCandidates(name, env) {
  const lower = name.toLowerCase();
  if (lower === 'cmd.exe' || lower === 'cmd') {
    const root = envValue(env, 'SystemRoot') || envValue(env, 'windir');
    return root ? [path.join(root, 'System32', 'cmd.exe')] : [];
  }
  if (lower === 'pwsh.exe' || lower === 'pwsh') {
    const programFiles = envValue(env, 'ProgramFiles');
    return programFiles ? [path.join(programFiles, 'PowerShell', '7', 'pwsh.exe')] : [];
  }
  return [];
}

export function resolveProgram(name, { env = process.env, platform = process.platform, exists = isFile } = {}) {
  if (typeof name !== 'string' || name === '') return null;
  // Native path rules: `platform` only selects the Windows suffix and system-location rules (tests emulate it).
  if (isExplicitlyAbsolute(name)) return name;
  if (name.includes('/') || name.includes('\\')) return null;
  const suffixes = platform === 'win32' ? WINDOWS_SUFFIXES : [''];
  for (const entry of envValue(env, 'PATH').split(path.delimiter)) {
    const directory = entry.trim().replace(/^"(.*)"$/u, '$1');
    // empty, ".", relative and drive-relative entries mean "the working folder"
    if (!directory || !isExplicitlyAbsolute(directory)) continue;
    for (const suffix of suffixes) {
      const candidate = path.join(directory, name + suffix);
      if (exists(candidate, platform)) return candidate;
    }
  }
  if (platform === 'win32') {
    for (const candidate of windowsSystemCandidates(name, env)) {
      if (isExplicitlyAbsolute(candidate) && exists(candidate, platform)) return candidate;
    }
  }
  return null;
}
