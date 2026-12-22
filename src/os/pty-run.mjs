/**
 * os/pty-run.mjs — 端末を要求するコマンドを、端末の無い process から呼ぶ
 *
 * darwin: `script -q /dev/null <command> <args…>` が擬似端末を作る。出力を読める。
 * win32 : PowerShell の `Start-Process -Wait -PassThru` で、新しい console（最小化）の中の pwsh にコマンドを実行させ、
 *         その終了 code を受け取る。出力はその console に出るので読めない（`outputUnavailable: true`）。
 *         `cmd /c start /wait` は、中のコマンドが失敗しても 0 を返した（Windows で実測）ので使わない。
 * 他の OS は未対応で、null を返す（呼び出し元が見送る）。
 */
import { psQuote } from './powershell-quote.mjs';
import { resolveProgram } from './resolve-program.mjs';
import { spawnPortableSync } from './portable-spawn-sync.mjs';

const psEncoded = script => Buffer.from(script, 'utf16le').toString('base64');

// A name that does not resolve is the failed start every caller already handles (SEC-281).
const notFound = (name) => ({ pid: 0, output: null, stdout: null, stderr: null, status: null, signal: null,
  error: Object.assign(new Error(`spawn ${name} ENOENT`), { code: 'ENOENT', errno: -2, syscall: `spawn ${name}`, path: name }) });

export function runWithPty(command, args, { platform = process.platform, spawnImpl = spawnPortableSync, ...options } = {}) {
  const env = options.env ?? process.env;
  if (platform === 'darwin') {
    const program = resolveProgram(command, { env, platform });
    if (program === null) return notFound(command);
    return spawnImpl('/usr/bin/script', ['-q', '/dev/null', program, ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
  }
  if (platform === 'win32') {
    const program = resolveProgram(command, { env, platform });
    const pwsh = resolveProgram('pwsh.exe', { env, platform });
    if (program === null || pwsh === null) return { ...notFound(program === null ? command : 'pwsh.exe'), outputUnavailable: true };
    const inner = `& ${[program, ...args].map(psQuote).join(' ')}; exit $LASTEXITCODE`;
    const outer = `$p = Start-Process -FilePath ${psQuote(pwsh)} -ArgumentList @('-NoProfile','-EncodedCommand',${psQuote(psEncoded(inner))}) ` +
      '-WindowStyle Minimized -Wait -PassThru; exit $p.ExitCode';
    const result = spawnImpl(pwsh, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', psEncoded(outer)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...options });
    return { ...result, outputUnavailable: true };
  }
  return null;
}
