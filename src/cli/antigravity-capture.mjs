/**
 * `throughline antigravity-capture --session <conversation id> --json` — store the missing rows of a conversation
 * that is already in the database from its log. For conversations that never run a Stop again.
 */
import { recaptureAntigravity } from '../hosts/antigravity.mjs';
import { logHookFailure } from '../hook-failure-log.mjs';

const CONVERSATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function run(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const json = argv.filter((arg) => arg === '--json').length === 1;
  const rest = argv.filter((arg) => arg !== '--json');
  const session = rest[1];
  if (!json || rest.length !== 2 || rest[0] !== '--session' || !CONVERSATION_ID.test(session)) {
    stderr.write('E_ANTIGRAVITY_CAPTURE_ARGS\n');
    return 1;
  }
  try {
    stdout.write(`${JSON.stringify({ schema: 'throughline.antigravity_capture.v1', session, ...recaptureAntigravity(session) })}\n`);
    return 0;
  } catch (error) {
    logHookFailure('HOOK_ANTIGRAVITY_FAILED', error, { stderr });
    stderr.write(`${error.message === 'E_ANTIGRAVITY_TRANSCRIPT' ? error.message : 'E_ANTIGRAVITY_CAPTURE'}\n`);
    return 1;
  }
}
