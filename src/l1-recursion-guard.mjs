/**
 * L1 要約の子 process の中では、どの hook も何もしない（自分の要約を自分で取り込む無限の起動を防ぐ）。
 */
const GUARD_ENVS = ['THROUGHLINE_IN_L1_SUMMARIZER', 'THROUGHLINE_IN_HAIKU_SUBPROCESS', 'THROUGHLINE_IN_CODEX_SUMMARIZER'];

export function inL1Summarizer(env = process.env) {
  return GUARD_ENVS.some((name) => env[name] === '1');
}

/** 要約の子へ渡す env。 */
export function l1SummarizerEnv(env) {
  return { ...env, ...Object.fromEntries(GUARD_ENVS.map((name) => [name, '1'])) };
}

/** JSON を待つ hook（Antigravity と Cursor の envelope）には空の object を返し、ほかは無出力で終わる。 */
export async function exitInsideL1Summarizer({ json = false, stdin = process.stdin } = {}) {
  let reply = json;
  if (!reply && !stdin.isTTY) {
    let raw = '';
    for await (const chunk of stdin) raw += chunk;
    try {
      const { isCursorEnvelope } = await import('./hosts/cursor.mjs');
      reply = isCursorEnvelope(JSON.parse(raw.replace(/^\uFEFF/, '')));
    } catch {
      reply = false;
    }
  }
  if (reply) process.stdout.write('{}\n');
  process.exit(0);
}
