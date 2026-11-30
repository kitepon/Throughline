/** cli/harness-entries.mjs — `throughline harness-entries --json [--home <dir>] [--antigravity]` (ADR 0074). */
import { isAbsolute } from 'node:path';
import { harnessEntries } from './install.mjs';

export function parseArgs(argv = []) {
  let json = false;
  let home;
  let antigravity = false;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--json' && !json) json = true;
    else if (argv[index] === '--antigravity' && !antigravity) antigravity = true;
    else if (argv[index] === '--home' && home === undefined && isAbsolute(argv[index + 1] ?? '')) home = argv[++index];
    else throw new TypeError('usage error');
  }
  if (!json) throw new TypeError('usage error');
  return { home, antigravity };
}

export function run(argv = [], { stdout = process.stdout } = {}) {
  let options;
  try {
    options = parseArgs(argv);
  } catch {
    stdout.write(`${JSON.stringify({ schema: 'bellteam.harness-entries.v1', status: 'invalid_request',
      message: 'usage: throughline harness-entries --json [--home <absolute-dir>] [--antigravity]' })}\n`);
    return 2;
  }
  stdout.write(`${JSON.stringify(harnessEntries(options))}\n`);
  return 0;
}
