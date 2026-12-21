import { logHookFailure } from './hook-failure-log.mjs';

// One reader for the documented env switches. Values are trimmed and lowercased; blank means unset. A value outside
// `accepted` is ignored as before, but now says so in hook-failures.log and on stderr (like THROUGHLINE_L1_RATIO, ADR 0015).
// It never throws and never writes stdout: a hook must not block the host over a mistyped switch. The value is echoed only
// when it is a short plain word, so a mis-expanded secret or a control-character value cannot reach the log or terminal.
const reported = new Set();

const echo = (raw) => (/^[A-Za-z0-9_-]{1,16}$/.test(raw) ? raw : `<redacted len=${raw.length}>`);

export function readEnvSwitch(env, name, accepted) {
  const raw = env[name];
  if (raw === undefined) return null;
  const value = String(raw).trim().toLowerCase();
  if (value === '') return null;
  if (accepted.includes(value)) return value;
  const message = `${name}=${echo(String(raw))} is ignored; accepted values: ${accepted.join(', ')}`;
  if (!reported.has(message)) { // once per process: a long-lived process asks again at every turn
    reported.add(message);
    logHookFailure('ENV_SWITCH_INVALID', new Error(message));
    process.stderr.write(`[throughline] ENV_SWITCH_INVALID: ${message}\n`);
  }
  return null;
}
