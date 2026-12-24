import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';

import { psQuote } from './powershell-quote.mjs';
import { resolveProgram } from './resolve-program.mjs';

function pairedPowerShellShim(command) {
  const extension = extname(command).toLowerCase();
  if (extension !== '.cmd' && extension !== '.bat') return null;
  const sibling = join(dirname(command), `${basename(command, extension)}.ps1`);
  return existsSync(sibling) ? sibling : null;
}

function notFound(command) {
  return Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT', errno: -2, syscall: `spawn ${command}`, path: command });
}

// A program that is not found is a failed start, never a name-only start that the OS may resolve in the working folder (SEC-281).
function resolveCommand(command, env, platform) {
  const resolved = resolveProgram(command, { env, platform });
  if (resolved === null) throw notFound(command);
  return platform === 'win32' ? pairedPowerShellShim(resolved) ?? resolved : resolved;
}

export function portableInvocation(command, args, options = {}) {
  const platform = options.platform ?? process.platform;
  const spawnOptions = { ...options };
  delete spawnOptions.platform;
  spawnOptions.shell = false;
  // Windows では、console を持たない process（切り離した worker など）が console の子を起こすと、新しい console が作られ、
  // 既定のターミナル（Windows Terminal）の窓が一瞬出る。出力は pipe で受けるので、窓は要らない。
  // 窓が要る呼び出し（端末が要る命令）は os/pty-run.mjs が別に持つ。ほかの OS では無視される。
  spawnOptions.windowsHide ??= true;

  const env = spawnOptions.env ?? process.env;
  const resolved = resolveCommand(command, env, platform);
  if (platform !== 'win32') return [resolved, args, spawnOptions];
  const extension = extname(resolved).toLowerCase();
  if (['.js', '.cjs', '.mjs'].includes(extension)) {
    return [process.execPath, [resolved, ...args], spawnOptions];
  }
  if (extension === '.ps1') {
    const invocation = [resolved, ...args].map(psQuote).join(' ');
    return [resolveCommand('pwsh.exe', env, platform), [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      '[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = ' +
        '[System.Text.UTF8Encoding]::new($false); ' +
        `& ${invocation}; exit $LASTEXITCODE`,
    ], spawnOptions];
  }
  return [resolved, args, spawnOptions];
}

// The invocation the two starters run. startClaudeTerminal uses portableInvocation itself and refuses batch shims.
function startInvocation(command, args, options) {
  const invocation = portableInvocation(command, args, options);
  const [file, argv, spawnOptions] = invocation;
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32' || !['.cmd', '.bat'].includes(extname(file).toLowerCase())) return invocation;
  return batchInvocation(file, argv, spawnOptions.env ?? process.env, platform, spawnOptions);
}

// Node refuses to start a batch file without a shell (EINVAL). It goes through cmd.exe, each value in quotes.
// Quotes, % and line breaks cannot be carried safely through cmd.exe, so such a call is refused, never rewritten.
function batchInvocation(file, args, env, platform, spawnOptions) {
  const values = [file, ...args.map(String)];
  if (values.some((value) => /["%\r\n]/u.test(value))) {
    throw Object.assign(new Error(`spawn ${file}: an argument cannot be passed safely to a batch file`),
      { code: 'E_UNSAFE_BATCH_ARGUMENT', syscall: `spawn ${file}`, path: file });
  }
  // a trailing backslash would escape the closing quote for the program behind the batch file
  const line = values.map((value) => `"${value.replace(/(\\+)$/u, '$1$1')}"`).join(' ');
  return [resolveCommand('cmd.exe', env, platform), ['/d', '/s', '/c', `"${line}"`],
    { ...spawnOptions, windowsVerbatimArguments: true }];
}

const START_FAILURES = new Set(['ENOENT', 'E_UNSAFE_BATCH_ARGUMENT']);

// The "not available" result is the one a failed start already has, so every caller keeps its own handling.
export function spawnPortableSync(command, args, options = {}) {
  let invocation;
  try { invocation = startInvocation(command, args, options); }
  catch (error) {
    if (!START_FAILURES.has(error.code)) throw error;
    return { pid: 0, output: null, stdout: null, stderr: null, status: null, signal: null, error };
  }
  return spawnSync(...invocation);
}

export function spawnPortable(command, args, options = {}) {
  let invocation;
  try { invocation = startInvocation(command, args, options); }
  catch (error) {
    if (!START_FAILURES.has(error.code)) throw error;
    // shaped like a ChildProcess whose start failed: callers attach stream listeners first, then see 'error' and 'close'
    const child = new EventEmitter();
    Object.assign(child, { pid: undefined, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill: () => false, unref: () => child, ref: () => child });
    process.nextTick(() => {
      child.emit('error', error);
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
      child.emit('close', -2, null);
    });
    return child;
  }
  return spawn(...invocation);
}
