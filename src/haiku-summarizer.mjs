/**
 * haiku-summarizer.mjs — L1 要約生成（名前は歴史的経緯。全 host の backend を持つ）
 *
 * 方針 (ADR 0084):
 *   - 要約は、会話した host 自身の CLI の最下位モデルを effort low で呼ぶ。
 *     失敗したら L2 全文をそのまま L1 にする（情報欠損ゼロ）。理由は結果に記録する。
 *   - strict（明示の `codex-summarize` と Codex 自動継続）は、raw L2 へ落とさず explicit error にする。
 *   - 要約の目標量は削減割合で決める（既定 1/5 = 0.2）。
 *
 * 設定 (env。`<HOST>` は CLAUDE / CODEX / GROK / CURSOR / ANTIGRAVITY / GEMINI_WEB / OPENCODE):
 *   - THROUGHLINE_L1_MODEL_<HOST> → THROUGHLINE_L1_MODEL → host の既定
 *   - THROUGHLINE_L1_EFFORT_<HOST> → THROUGHLINE_L1_EFFORT → host の既定
 *   - THROUGHLINE_L1_RATIO: 削減割合 (0 < r <= 1、既定 0.2)。不正値は explicit error。
 *   - THROUGHLINE_{CLAUDE,CODEX,GROK,CURSOR,AGY,OPENCODE}_CLI_BIN: CLI の実行ファイル
 *
 * 子 process は隔離した空の cwd（~/.throughline/l1-workdir/）で起動し、再帰ガードの env を渡す。
 * 本文は外から来たものなので、道具・MCP を使えない形で起動する (SEC-285)。
 */

import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { antigravityHome } from './host-homes.mjs';
import { logHookFailure } from './hook-failure-log.mjs';
import { join } from 'node:path';
import { spawnPortableSync } from './os/portable-spawn-sync.mjs';
import { dataRoot } from './storage-roots.mjs';
import { ensurePrivateDir } from './private-fs.mjs';
import { inL1Summarizer, l1SummarizerEnv } from './l1-recursion-guard.mjs';

export const L1_HOST_DEFAULTS = Object.freeze({
  claude: { model: 'haiku', effort: 'low' },
  codex: { model: 'gpt-6-luna', effort: 'low' },
  grok: { model: 'grok-4.7', effort: 'low' },
  // composer には effort の指定口が無い。
  cursor: { model: 'composer-2.5', effort: null },
  antigravity: { model: 'gemini-helium-low', effort: 'low' },
  'gemini-web': { model: 'gemini-helium-low', effort: 'low' },
  // provider は席の燃料で決まる（resolveL1Backend）。
  opencode: { model: 'gemini-flash-lite-latest', effort: null },
});
const HOST_MODES = { 'claude-primary': 'claude', 'codex-primary': 'codex' };
const L1_DEFAULT_RATIO = 0.2; // 元テキストの 1/5
// claude だけは一時的な失敗をやり直す。実行ファイルが無い失敗（ENOENT）はやり直さない。
const CLAUDE_MAX_RETRIES = 2;
const CLAUDE_TIMEOUT_MS = 30_000;
const CLI_TIMEOUT_MS = 60_000;

// 隔離 cwd: Throughline project-local 設定が見つからない空ディレクトリ
const L1_WORKDIR = join(dataRoot(), 'l1-workdir');

function ensureWorkdir() {
  try {
    ensurePrivateDir(L1_WORKDIR);
  } catch {
    // 作れない時は CLI の起動が失敗し、理由つきの raw L2 になる。
  }
}

export function resolveL1Backend(host, env = process.env) {
  const defaults = L1_HOST_DEFAULTS[host];
  const suffix = host.toUpperCase().replaceAll('-', '_');
  // opencode の既定は席の燃料のモデル。もう一方の燃料へは移らない（ADR 0090）。
  const fuel = host === 'opencode' ? (env.GEMINI_API_KEY ? 'google/' : 'google-ai-plan/') : '';
  return {
    model: env[`THROUGHLINE_L1_MODEL_${suffix}`] || env.THROUGHLINE_L1_MODEL || `${fuel}${defaults.model}`,
    effort: defaults.effort && (env[`THROUGHLINE_L1_EFFORT_${suffix}`] || env.THROUGHLINE_L1_EFFORT || defaults.effort),
  };
}

/**
 * 削減割合を env から解決する。不正値は黙って既定へ落とさず explicit error
 * （フォールバック禁止原則。設定ミスは沈黙劣化ではなく即座に見えるべき）。
 */
export function resolveL1Ratio(env = process.env) {
  const raw = env.THROUGHLINE_L1_RATIO;
  if (raw === undefined || raw === '') return L1_DEFAULT_RATIO;
  const ratio = Number(raw);
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
    throw new Error(
      `invalid THROUGHLINE_L1_RATIO: ${JSON.stringify(raw)} ` +
        '(expected a fraction in (0, 1], e.g. 0.2 = compress to 1/5)',
    );
  }
  return ratio;
}

function buildPrompt(l2Text, ratio) {
  const targetChars = Math.max(20, Math.round(l2Text.length * ratio));
  return (
    `次の日本語テキストを約${targetChars}文字に要約してください。` +
    `固有名詞・数値・因果関係を優先して残し、枝葉は落としてください。` +
    `要約文だけを出力し、前置きや説明は不要です。`
  );
}

function buildCodexPrompt(l2Text, ratio) {
  return (
    `${buildPrompt(l2Text, ratio)}\n\n` +
    'Output contract:\n' +
    '- Return only the summary text.\n' +
    '- Do not include Markdown fences, JSON, labels, or commentary.\n\n' +
    'Text to summarize is provided on stdin.'
  );
}

function compactSubprocessStderr(stderr) {
  if (!stderr) return '';
  const compacted = String(stderr)
    .split('\n')
    .map((line) => (line.length > 600 ? `${line.slice(0, 600)} ...[line truncated]` : line))
    .join('\n');
  if (compacted.length <= 6_000) return compacted;
  return `${compacted.slice(0, 1_500)}\n...[stderr truncated]...\n${compacted.slice(-3_500)}`;
}

function summarizeWithCodexCli(l2Text, { projectPath, env, ratio }) {
  if (!projectPath) {
    const err = new Error('Codex CLI summarizer requires projectPath');
    err.source = 'codex-cli';
    err.reason = 'missing_project_path';
    throw err;
  }

  if (inL1Summarizer(env)) {
    const err = new Error('Codex CLI summarizer recursion guard');
    err.source = 'codex-cli';
    err.reason = 'recursion_guard';
    throw err;
  }

  const command = env.THROUGHLINE_CODEX_CLI_BIN?.trim() || 'codex';
  const prompt = buildCodexPrompt(l2Text, ratio);
  const childEnv = l1SummarizerEnv(env);
  const { model, effort } = resolveL1Backend('codex', env);
  // モデル・effort は明示指定する。--ignore-user-config は isolation のために
  // 必要だが、これにより ~/.codex/config.toml のモデル選択も読まれないため、
  // 明示しないと CLI 内蔵デフォルトで走ってしまう (ADR 0015 で実測確認)。
  const result = spawnPortableSync(
    command,
    [
      'exec',
      '--ephemeral',
      '--ignore-user-config',
      '--ignore-rules',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '-m',
      model,
      '-c',
      `model_reasoning_effort=${effort}`,
      '-C',
      projectPath,
      prompt,
    ],
    {
      input: l2Text,
      encoding: 'utf8',
      timeout: CLI_TIMEOUT_MS,
      env: childEnv,
      cwd: projectPath,
    },
  );

  if (result.status !== 0) {
    const err = new Error(`Codex CLI summarizer failed: exit ${result.status ?? 'unknown'}`);
    err.source = 'codex-cli';
    err.reason = 'codex_cli_failed';
    err.exitCode = result.status;
    err.spawnCode = result.error?.code;
    err.stderr = compactSubprocessStderr(result.stderr);
    throw err;
  }

  const summary = result.stdout?.trim();
  if (!summary) {
    const err = new Error('Codex CLI summarizer returned empty output');
    err.source = 'codex-cli';
    err.reason = 'empty_output';
    err.stderr = compactSubprocessStderr(result.stderr);
    throw err;
  }

  return { summary, fromFallback: false, source: 'codex-cli' };
}

/** codex 以外の host の起動。prompt と本文の渡し方は host ごと（ADR 0084）。 */
function hostInvocation(host, l2Text, { env, ratio }) {
  const { model, effort } = resolveL1Backend(host, env);
  const prompt = buildPrompt(l2Text, ratio);
  const combined = `${prompt}\n\n${l2Text}`;
  const bin = (name, fallback) => env[name]?.trim() || fallback;
  if (host === 'claude') {
    // --tools は可変長なので、後ろに flag を置く。
    return { source: 'haiku', commands: [bin('THROUGHLINE_CLAUDE_CLI_BIN', 'claude')], input: l2Text,
      args: ['-p', '--model', model, '--effort', effort, '--tools', '', '--strict-mcp-config', prompt],
      timeout: CLAUDE_TIMEOUT_MS, retries: CLAUDE_MAX_RETRIES };
  }
  if (host === 'grok') {
    const promptFile = join(L1_WORKDIR, `prompt-${randomUUID()}.txt`);
    writeFileSync(promptFile, combined, { mode: 0o600, flag: 'wx' });
    return { source: 'grok-cli', commands: [bin('THROUGHLINE_GROK_CLI_BIN', 'grok')],
      args: ['--prompt-file', promptFile, '--model', model, '--effort', effort, '--no-memory', '--no-subagents',
        '--disable-web-search', '--tools', '', '--output-format', 'plain'],
      cleanup: () => rmSync(promptFile, { force: true }) };
  }
  if (host === 'cursor') {
    const explicit = env.THROUGHLINE_CURSOR_CLI_BIN?.trim();
    return { source: 'cursor-cli',
      commands: explicit ? [explicit] : ['cursor-agent', ...(process.platform === 'win32' ? [] : ['agent'])],
      args: ['-p', '--trust', '--model', model, '--mode', 'ask', '--output-format', 'text', combined] };
  }
  if (host === 'opencode') {
    const configDir = join(L1_WORKDIR, 'opencode-config'); // 空のまま: 利用者の規則・MCP を読ませない
    ensurePrivateDir(configDir);
    const provider = model.split('/')[0];
    const childEnv = {
      ...l1SummarizerEnv(env),
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ enabled_providers: [provider], permission: { '*': 'deny' } }),
      OPENCODE_CONFIG_DIR: configDir,
      BELLTEAM_OPENCODE_HOOKS: 'off',
      OPENCODE_CONFIG_PROJECT_DISABLE: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_FREE_MODELS: '1',
      OPENCODE_DISABLE_FILEWATCHER: '1',
    };
    if (provider === 'google-ai-plan') {
      for (const name of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY']) delete childEnv[name];
    }
    return { source: 'opencode-cli', commands: [bin('THROUGHLINE_OPENCODE_CLI_BIN', 'opencode')], input: combined, env: childEnv,
      args: ['run', '--standalone', '--format', 'json', '--archived', '--title', 'throughline-l1', '--model', model] };
  }
  // antigravity / gemini-web。モデル名が effort を含む時は --effort を付けない。
  return { source: 'agy-cli', commands: [bin('THROUGHLINE_AGY_CLI_BIN', 'agy')],
    args: ['--model', model, ...(/-(low|medium|high|xhigh|max)$/.test(model) ? [] : ['--effort', effort]),
      '--disable-slash-commands', '--output-format', 'json',
      '--settings', JSON.stringify({ trustedWorkspaces: [L1_WORKDIR] }), '-p', combined] };
}

const AGY_CONVERSATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function parseAgyOutput(stdout) {
  try {
    const value = JSON.parse(stdout);
    return typeof value?.response === 'string' || typeof value?.conversation_id === 'string' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Every `agy -p` run leaves a saved conversation; remove the one this run just created. The brain folder goes first:
 * the list entry is what still identifies an interrupted cleanup as ours. A failure never changes the summary.
 */
function removeAgyConversation(id, command, env) {
  if (!AGY_CONVERSATION_ID.test(id ?? '')) return;
  try {
    rmSync(join(antigravityHome(), 'brain', id), { recursive: true, force: true }); // a symlink is unlinked, not followed
    // flags must precede the id
    const result = spawnPortableSync(command, ['conversations', 'clean', '--yes', id], {
      input: '', encoding: 'utf8', timeout: 10_000, env: l1SummarizerEnv(env), cwd: L1_WORKDIR,
    });
    if (result.status !== 0) throw new Error(`agy conversations clean: ${result.error?.code ?? `exit_${result.status}`}`);
  } catch (error) {
    logHookFailure('L1_AGY_CLEANUP_FAILED', error);
  }
}

const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9]+$/;

/** `opencode run --format json` は失敗でも exit 0 のことがある。stop まで届き、error も道具もない時だけ要約とする。 */
function parseOpencodeOutput(stdout) {
  let sessionId = null;
  let stopped = false;
  let rejected = false;
  const texts = [];
  for (const line of String(stdout ?? '').split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (OPENCODE_SESSION_ID.test(event?.sessionID ?? '')) sessionId = event.sessionID;
    if (event?.type === 'error' || event?.type === 'tool_use') rejected = true;
    else if (event?.type === 'text') texts.push(event.part?.text ?? '');
    else if (event?.type === 'step_finish' && event.part?.reason === 'stop') stopped = true;
  }
  return { sessionId, text: stopped && !rejected ? texts.join('') : '', invalid: rejected || !stopped };
}

/** `opencode run` は会話を残すので消す。時間切れでも、出力が会話を名指していれば消す。失敗は要約を変えない。 */
function removeOpencodeSession(id, command, env) {
  if (!id) return;
  try {
    const result = spawnPortableSync(command, ['session', 'delete', '--standalone', id], {
      input: '', encoding: 'utf8', timeout: 30_000, env, cwd: L1_WORKDIR,
    });
    if (result.status !== 0) throw new Error(`opencode session delete: ${result.error?.code ?? `exit_${result.status}`}`);
  } catch (error) {
    logHookFailure('L1_OPENCODE_CLEANUP_FAILED', error);
  }
}

function runHostCli(host, l2Text, options) {
  const { source, commands, args, input, env = l1SummarizerEnv(options.env), timeout = CLI_TIMEOUT_MS, retries = 0, cleanup } =
    hostInvocation(host, l2Text, options);
  let reason = 'spawn_error'; // bounded token, never prompt or L2 text
  try {
    for (let attempt = 0; attempt <= retries; attempt++) {
      let result;
      let used;
      for (const command of commands) {
        used = command;
        result = spawnPortableSync(command, args, {
          input: input ?? '', encoding: 'utf8', timeout, env, cwd: L1_WORKDIR,
        });
        if (result.error?.code !== 'ENOENT') break;
      }
      let output = result.stdout;
      let invalid = false;
      if (source === 'agy-cli') {
        const parsed = parseAgyOutput(result.stdout);
        output = parsed?.response;
        invalid = !parsed;
        removeAgyConversation(parsed?.conversation_id, used, options.env);
      } else if (source === 'opencode-cli') {
        const parsed = parseOpencodeOutput(result.stdout);
        output = parsed.text;
        invalid = parsed.invalid;
        removeOpencodeSession(parsed.sessionId, used, env);
      }
      const summary = result.status === 0 ? output?.trim() : '';
      if (summary) return { summary, fromFallback: false, source };
      reason = result.error?.code === 'ETIMEDOUT' || result.signal ? 'timeout'
        : result.error?.code === 'ENOENT' ? 'not_found' : result.error ? 'spawn_error'
          : result.status !== 0 ? `exit_${result.status}` : invalid ? 'invalid_output' : 'empty_output';
      if (reason === 'not_found') break;
    }
  } finally {
    cleanup?.();
  }
  return rawL2(host, l2Text, reason);
}

const rawL2 = (host, l2Text, reason, stderr) => ({
  summary: l2Text, fromFallback: true, source: 'raw_l2', host, reason, ...(stderr ? { stderr } : {}),
});

/**
 * L2 本文を削減割合 (既定 1/5、THROUGHLINE_L1_RATIO で変更可) で要約する。
 * @param {string} l2Text ターンの会話本文（user+assistant を適当な形式で結合した文字列）
 * @param {{ projectPath?: string, env?: NodeJS.ProcessEnv, host?: string, strict?: boolean,
 *   hostMode?: 'claude-primary' | 'codex-primary' }} [options] strict は codex だけで、失敗を throw する
 * @returns {{ summary: string, fromFallback: boolean, source: string, host?: string, reason?: string }}
 */
export function summarizeToL1(
  l2Text,
  { projectPath = null, env = process.env, host, strict, hostMode } = {},
) {
  if (!l2Text || !l2Text.trim()) {
    return { summary: '(no content)', fromFallback: true, source: 'empty' };
  }

  const ratio = resolveL1Ratio(env);
  const target = host ?? HOST_MODES[hostMode];

  if (!Object.hasOwn(L1_HOST_DEFAULTS, target ?? '')) {
    const err = new Error('summarizeToL1 requires a known host or hostMode claude-primary / codex-primary');
    err.source = 'unknown';
    err.reason = 'unknown_host_mode';
    throw err;
  }

  if (target === 'codex' && (strict ?? hostMode === 'codex-primary')) {
    return summarizeWithCodexCli(l2Text, { projectPath, env, ratio });
  }

  // 自分自身が要約の子の中で呼ばれていたら、再帰せず L2 のまま返す。
  if (inL1Summarizer(env)) {
    return { summary: l2Text, fromFallback: true, source: 'recursion_guard' };
  }

  ensureWorkdir();
  if (target !== 'codex') return runHostCli(target, l2Text, { env, ratio });
  try {
    return summarizeWithCodexCli(l2Text, { projectPath, env, ratio });
  } catch (err) {
    return rawL2(target, l2Text, err.spawnCode === 'ENOENT' ? 'not_found' : err.reason ?? 'codex_cli_failed', err.stderr);
  }
}
