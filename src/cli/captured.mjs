/**
 * `throughline captured --host <antigravity|codex> --session <id> --json` — read-only capture check.
 * Every answer exits 0, including `unknown`; only invalid arguments exit 1. Output holds counts only.
 */
import { checkCaptured, CAPTURED_HOSTS } from '../captured.mjs';

const SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i];
    if (name === '--json' && !options.json) options.json = true;
    else if ((name === '--host' || name === '--session') && !options[name.slice(2)]) options[name.slice(2)] = argv[++i];
    else return null;
  }
  const { host, session, json } = options;
  // The id is used in a path, so it must be the host's UUID form.
  return json && Object.hasOwn(CAPTURED_HOSTS, host ?? '') && SESSION_ID.test(session ?? '') ? { host, session } : null;
}

export function run(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const options = parseArgs(argv);
  if (!options) {
    stderr.write(`${JSON.stringify({ schema: 'throughline.captured.v1', status: 'error', code: 'E_CAPTURED_ARGS' })}\n`);
    return 1;
  }
  stdout.write(`${JSON.stringify(checkCaptured(options))}\n`);
  return 0;
}
