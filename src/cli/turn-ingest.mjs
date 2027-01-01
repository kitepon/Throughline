import { ingestTurns, TURN_INGEST_SCHEMA } from '../turn-ingest.mjs';

export async function run(argv, { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, ingest = ingestTurns } = {}) {
  try {
    // Any other argument (for example --fork) is refused before the body is read.
    if (argv.length !== 1 || argv[0] !== '--json') throw Object.assign(new Error(), { code: 'E_TURN_INPUT' });
    let body = '';
    stdin.setEncoding('utf8');
    for await (const chunk of stdin) body += chunk;
    let input;
    try { input = JSON.parse(body); }
    catch { throw Object.assign(new Error(), { code: 'E_TURN_INPUT' }); }
    stdout.write(`${JSON.stringify({ schema: TURN_INGEST_SCHEMA, status: 'ready', ...ingest(input) })}\n`);
    return 0;
  } catch (error) {
    const code = ['E_TURN_INPUT', 'E_TURN_CONFLICT', 'E_TURN_PROJECT', 'E_CLONE_ENV_INVALID', 'E_CLONE_SESSION_CONFLICT'].includes(error.code) ? error.code : 'E_TURN_STORE';
    stderr.write(`${JSON.stringify({ schema: TURN_INGEST_SCHEMA, status: 'error', code,
      ...(code === 'E_TURN_CONFLICT' ? { turnNumber: error.turnNumber } : {}) })}\n`);
    return 1;
  }
}
