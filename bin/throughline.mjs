#!/usr/bin/env node
/**
 * throughline CLI ディスパッチャ
 * サブコマンドに応じて既存の hook スクリプトへ委譲する。
 *
 * 使い方:
 *   throughline install       # ~/.claude/settings.json に hook を登録
 *   throughline uninstall     # hook を削除
 *   throughline process-turn  # Stop hook (Claude Code から呼ばれる)
 *   throughline session-start # SessionStart hook (Claude Code から呼ばれる)
 *   throughline pre-compact   # PreCompact hook (Claude Code から呼ばれる。自動継続: 自動圧縮を止める)
 *   throughline pre-tool-use  # PreToolUse hook (Claude Code から呼ばれる。自動継続: 旧い会話を止める)
 *   throughline claude-forward-wait # Stop hook (Claude Code から呼ばれる。自動継続: 引き継ぎ前の会話へ届いた入力を後継へ届ける)
 *   throughline detail [<日付>T]<時刻> # L2+L3 詳細取得 (Claude が Bash 経由で呼ぶ想定)
 *   throughline detail --clone <id> [<時刻>] [--project <path> | --bot <botId>] # 分身席の記録
 *   throughline recall --l2|--l1 # 注入案内から辿る pull 用 read-only 記憶取得
 *   throughline handoff-preview # Codex-facing throughline_handoff JSON preview
 *   throughline handoff-context (--session <id> | --project <path>) --json # Read-only inheritance context JSON
 *   throughline latest-session --project <path> --json # Latest session strictly scoped to one project
 *   throughline grok-continue --session <id> # Spawn a Grok seat whose first user text is handoff-context
 *   throughline auditor-context --json # Read-only bounded auditor context JSON
 *   throughline factory-diagnostics --json # Native factory read-only readiness JSON
 *   throughline migrate --json # Migrate the existing Throughline database only
 *   throughline self-update # Update package, integrations, database, and verify the result
 *   throughline runtime-errors enable --json # Enable product-owned runtime error collection
 *   throughline runtime-errors snapshot --json # Read product-owned runtime error aggregates
 *   throughline runtime-errors report-enable --credential-file <path> --json # Opt in to sending aggregates
 *   throughline runtime-errors report --json # Send unacknowledged aggregates once
 *   throughline codex-capture # Capture active Codex rollout turns into Throughline DB
 *   throughline codex-hook user-prompt-submit # Codex rollout capture + monitor state hook
 *   throughline codex-hook post-tool-use # Codex tool-loop capture + monitor state hook
 *   throughline codex-hook stop # Codex native Stop hook (capture + L1 summarize)
 *   throughline codex-summarize # Summarize captured Codex L2 turns into L1 via Codex CLI
 *   throughline codex-resume # Render Codex active-work context from DB
 *   throughline codex-handoff-smoke # Validate fresh-thread Codex handoff prompt
 *   throughline codex-handoff-model-smoke # Experimental ephemeral Codex exec handoff smoke
 *   throughline codex-handoff-start # Guided fresh-thread Codex handoff start
 *   throughline codex-visibility-smoke # Experimental model-visible Codex memory smoke
 *   throughline codex-rollback-model-visible-smoke # Controlled rollback visibility smoke
 *   throughline codex-restore-smoke # Experimental read-only app-server restart restore smoke
 *   throughline codex-restore-source-audit # Read-only local restore source inventory
 *   throughline codex-host-primitive-audit # Read-only Codex app-server primitive audit
 *   throughline codex-vscode-restore-smoke # Manual VS Code reload/reconnect restore smoke
 *   throughline codex-vscode-rollback-smoke # Manual rollback non-resurrection smoke
 *   throughline codex-threads # List read-only Codex thread id candidates
 *   throughline trim --execute --host codex # Codex same-thread guarded trim
 *   throughline doctor        # 環境チェック
 *   throughline status        # DB 統計表示
 *   throughline --version     # バージョン表示
 *
 * 注意: schema v4 で capture-tool (PostToolUse) は廃止。L2/L3 は Stop 内で一括処理。
 *        inject-context (UserPromptSubmit) も廃止。L1/L2 注入は SessionStart で 1 回のみ。
 */

import { unknownOption } from '../src/cli/arg-guard.mjs';
import { exitInsideL1Summarizer, inL1Summarizer } from '../src/l1-recursion-guard.mjs';

const [, , cmd, ...rest] = process.argv;

// `<command> --help` prints that command's usage and returns before any handler, hook trigger, file or DB access.
if (cmd !== undefined && !cmd.startsWith('-') && cmd !== 'help' && rest.some(a => a === '--help' || a === '-h')) {
  const text = await commandHelp(cmd);
  if (text) { console.log(text); process.exit(0); }
  unknownCommand(cmd);
  process.exit(1);
}

// The L1 summarizer children set these; every hook of an install ends at once inside them (SEC-285).
if (inL1Summarizer() &&
    ['process-turn', 'session-start', 'prompt-submit', 'pre-compact', 'pre-tool-use', 'claude-forward-wait', 'codex-hook', 'antigravity-hook'].includes(cmd)) {
  await exitInsideL1Summarizer({ json: cmd === 'antigravity-hook' });
}

// hook入口では、送信を明示して有効にした端末だけ、未受領のruntime errorを裏で送るprocessを起こす。
// 既定（送信設定なし）では小さなファイル1つを見るだけで、通信もprocess起動もしない。
if (['process-turn', 'session-start', 'prompt-submit', 'pre-compact', 'codex-hook', 'antigravity-hook'].includes(cmd)) {
  try {
    (await import('../src/runtime-error-report-trigger.mjs')).triggerRuntimeErrorReportBestEffort();
  } catch {
    // 送信の準備の失敗でhookを止めない。
  }
}

try {
switch (cmd) {
  case 'install':
    if (rejectOptions('install', rest, { flags: ['--project', '--own-files', '--uninstall'] })) break;
    if (rest.includes('--uninstall') && rest.includes('--own-files')) { rejectOptions('uninstall', ['--own-files'], { flags: [] }); break; }
    await (await import('../src/cli/install.mjs')).run(rest);
    break;
  case 'auto-handoff':
    process.exitCode = await (await import('../src/cli/auto-handoff.mjs')).run(rest);
    break;
  case 'uninstall':
    if (rejectOptions('uninstall', rest, { flags: ['--project'] })) break;
    await (await import('../src/cli/install.mjs')).run(['--uninstall', ...rest]);
    break;
  case 'antigravity-hook':
    process.exitCode = await (await import('../src/hosts/antigravity.mjs')).runAntigravityHook(rest);
    break;
  case 'process-turn':
    await (await import('../src/turn-processor.mjs')).run();
    break;
  case 'session-start':
    await (await import('../src/session-start.mjs')).run();
    break;
  case 'prompt-submit':
    await (await import('../src/prompt-submit.mjs')).run();
    break;
  case 'pre-compact':
    await (await import('../src/claude-pre-compact.mjs')).run();
    break;
  case 'pre-tool-use':
    await (await import('../src/claude-pre-tool-use.mjs')).run();
    break;
  case 'claude-forward-wait':
    await (await import('../src/claude-forward-wait.mjs')).run();
    break;
  case 'monitor':
    if (rejectOptions('monitor', rest, { flags: ['--all', '--diag'], valued: ['--session'] })) break;
    (await import('../src/token-monitor.mjs')).main();
    break;
  case 'detail':
    (await import('../src/sc-detail.mjs')).run(rest);
    break;
  case 'recall': {
    const exitCode = (await import('../src/cli/recall.mjs')).run(rest);
    process.exitCode = exitCode;
    break;
  }
  case 'antigravity-capture':
    process.exitCode = (await import('../src/cli/antigravity-capture.mjs')).run(rest);
    break;
  case 'handoff-preview':
    await (await import('../src/cli/handoff-preview.mjs')).run(rest);
    break;
  case 'handoff-context': {
    const exitCode = (await import('../src/cli/handoff-context.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'remote-ingest':
  case 'remote-handoff-context': {
    process.exitCode = await (await import('../src/cli/remote-context.mjs')).run(cmd, rest);
    break;
  }
  case 'l1-worker':
    process.exitCode = await (await import('../src/cli/l1-worker.mjs')).run(rest);
    break;
  case 'turn-ingest':
    process.exitCode = await (await import('../src/cli/turn-ingest.mjs')).run(rest);
    break;
  case 'latest-session': {
    const exitCode = (await import('../src/cli/latest-session.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'grok-continue': {
    const exitCode = (await import('../src/cli/grok-continue.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'auditor-context': {
    const exitCode = (await import('../src/cli/auditor-context.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'caveat-context': {
    const exitCode = (await import('../src/cli/caveat-context.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'room-context': {
    const exitCode = await (await import('../src/cli/room-context.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'observer-check': {
    const exitCode = await (await import('../src/cli/observer-check.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'observer-read': {
    const exitCode = (await import('../src/cli/observer-read.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'observer-wait': {
    const exitCode = await (await import('../src/cli/observer-wait.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'factory-diagnostics': {
    const exitCode = (await import('../src/cli/factory-diagnostics.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'harness-entries': {
    const exitCode = (await import('../src/cli/harness-entries.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'storage': {
    const exitCode = await (await import('../src/cli/storage.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'migrate': {
    const exitCode = (await import('../src/cli/migrate.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'self-update': {
    const exitCode = (await import('../src/cli/self-update.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'runtime-errors': {
    const exitCode = await (await import('../src/cli/runtime-errors.mjs')).run(rest);
    if (exitCode !== 0) process.exitCode = exitCode;
    break;
  }
  case 'codex-capture':
    await (await import('../src/cli/codex-capture.mjs')).run(rest);
    break;
  case 'codex-hook':
    await (await import('../src/cli/codex-hook.mjs')).run(rest);
    break;
  case 'codex-summarize':
    await (await import('../src/cli/codex-summarize.mjs')).run(rest);
    break;
  case 'codex-resume':
    await (await import('../src/cli/codex-resume.mjs')).run(rest);
    break;
  case 'codex-handoff-smoke':
    await (await import('../src/cli/codex-handoff-smoke.mjs')).run(rest);
    break;
  case 'codex-handoff-model-smoke':
    await (await import('../src/cli/codex-handoff-model-smoke.mjs')).run(rest);
    break;
  case 'codex-handoff-start':
    await (await import('../src/cli/codex-handoff-start.mjs')).run(rest);
    break;
  case 'codex-visibility-smoke':
    await (await import('../src/cli/codex-visibility-smoke.mjs')).run(rest);
    break;
  case 'codex-rollback-model-visible-smoke':
    await (await import('../src/cli/codex-rollback-model-visible-smoke.mjs')).run(rest);
    break;
  case 'codex-restore-smoke':
    await (await import('../src/cli/codex-restore-smoke.mjs')).run(rest);
    break;
  case 'codex-restore-source-audit':
    await (await import('../src/cli/codex-restore-source-audit.mjs')).run(rest);
    break;
  case 'codex-host-primitive-audit':
    await (await import('../src/cli/codex-host-primitive-audit.mjs')).run(rest);
    break;
  case 'codex-vscode-restore-smoke':
    await (await import('../src/cli/codex-vscode-restore-smoke.mjs')).run(rest);
    break;
  case 'codex-vscode-rollback-smoke':
    await (await import('../src/cli/codex-vscode-rollback-smoke.mjs')).run(rest);
    break;
  case 'codex-threads':
    await (await import('../src/cli/codex-threads.mjs')).run(rest);
    break;
  case 'trim':
    await (await import('../src/cli/trim.mjs')).run(rest);
    break;
  case 'doctor':
    if (rejectOptions('doctor', rest, { flags: ['--trim', '--codex'], valued: ['--session', '--host'] })) break;
    await (await import('../src/cli/doctor.mjs')).run(rest);
    break;
  case 'status':
    if (rejectOptions('status', rest, { flags: [] })) break;
    await (await import('../src/cli/status.mjs')).run();
    break;
  case '--version':
  case '-v': {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const pkg = require('../package.json');
    console.log(pkg.version);
    break;
  }
  case '--self-update-identity': {
    if (rest.length > 0) {
      process.exitCode = 2;
      break;
    }
    const { buildSelfUpdateIdentity } = await import('../src/cli/self-update.mjs');
    console.log(JSON.stringify(buildSelfUpdateIdentity()));
    break;
  }
  case undefined:
  case '--help':
  case '-h':
    await showHelp();
    break;
  case 'help': {
    const text = rest[0] ? await commandHelp(rest[0]) : null;
    if (!rest[0]) await showHelp();
    else if (text) console.log(text);
    else { unknownCommand(rest[0]); process.exitCode = 1; }
    break;
  }
  default:
    // Exit 1, not 2: hosts run stale hook names, and a hook exit of 2 blocks the host.
    unknownCommand(cmd);
    process.exitCode = 1;
}
} catch (error) {
  const code = {
    'session-start': 'HOOK_SESSION_START_FAILED',
    'prompt-submit': 'HOOK_PROMPT_SUBMIT_FAILED',
    'process-turn': 'HOOK_PROCESS_TURN_FAILED',
    'pre-compact': 'HOOK_PRE_COMPACT_FAILED',
    'pre-tool-use': 'HOOK_PRE_TOOL_USE_FAILED',
    'claude-forward-wait': 'HOOK_CLAUDE_FORWARD_WAIT_FAILED',
  }[cmd];
  if (code) {
    const { recordRuntimeErrorBestEffort } = await import('../src/runtime-error-store.mjs');
    recordRuntimeErrorBestEffort(code);
    const { logHookFailure } = await import('../src/hook-failure-log.mjs');
    logHookFailure(code, error);
  }
  throw error;
}

function unknownCommand(name) {
  process.stderr.write(`throughline: unknown command '${name}' (see 'throughline --help')\n`);
}

function rejectOptions(name, args, spec) {
  const bad = unknownOption(args, spec);
  if (bad === null) return false;
  process.stderr.write(`throughline ${name}: unknown option '${bad}' (see 'throughline ${name} --help')\n`);
  process.exitCode = 2;
  return true;
}

async function showHelp() {
  console.log(await helpText());
}

// One entry of the top-level help is "  throughline <cmd> ..." plus the more deeply indented lines under it.
async function commandHelp(name) {
  const lines = (await helpText()).split('\n');
  const picked = [];
  let on = false;
  for (const line of lines.slice(3)) {
    const m = /^  throughline (\S+)/.exec(line);
    if (m) on = m[1] === name;
    else if (!/^ {3,}\S/.test(line)) on = false;
    if (on) picked.push(line);
  }
  return picked.length ? `${lines.slice(0, 3).join('\n')}\n${picked.join('\n')}\n` : null;
}

async function helpText() {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const version = require('../package.json').version;
  return `throughline v${version}

Usage:
  throughline install [--project]
                              Register Claude, Codex, Grok, Cursor, and Antigravity hooks
                              (--project: this project's Claude Code settings only)
  throughline install --own-files
                              Place only Throughline's own files (slash commands, Codex skill);
                              for a host that writes the shared hook files from harness-entries
  throughline uninstall [--project]
                              Remove the hooks that install registered
  throughline monitor           Multi-session token monitor (use --all, --session <id>)
  throughline recall (--l2 --last <N> | --l1 [--skip <N>] [--last <N>]) --session <id> --before <ISO8601> [--db <path>]
                              Read-only memory pull that the injected guidance points to
  throughline detail <time>     Retrieve L2+L3 detail for a turn (e.g. 14:23:05, 14:23-14:30,
                                or 2026-10-04T14:23:05 for a turn on another day);
                                --full prints long Antigravity tool outputs whole
  throughline detail --clone <id> [<time>] [--project <path> | --bot <botId>]
                              The same for one seat clone (all its turns without <time>);
                              --bot reads a remote terminal clone from that Bot's store
  throughline antigravity-capture --session <conversation id> --json
                              Store the missing turns and tool rows of a
                              recorded Antigravity conversation from its log
  throughline handoff-preview   Print Codex-facing throughline_handoff JSON
  throughline handoff-context (--session <id> | --project <path>) --json
                              Print the exact inheritance context without
                              changing database ownership. Project mode selects
                              the newest session with dialogue and may use
                              --disclosure silent. Project mode with
                              --sessions recent also appends earlier sessions
                              of that project within the same budget. Session
                              mode may use a project-bound --supplement-file
  throughline latest-session --project <absolute-path> --json
                              Read the latest session id for exactly one project
  throughline remote-ingest [--fork | --clone] --json
                              Read original completed remote Claude JSONL lines
                              and a byte cursor, or completed turns of another AI,
                              from stdin; durably ACK the cursor
                              (--fork: read-only fork seat, --clone: seat clone;
                              both kept out of handoff)
  throughline turn-ingest --json
                              Store completed turns of a host without hooks
                              (gemini-web, opencode) from stdin
  throughline remote-handoff-context --bot <botId> --json
                              Read this remote Bot's recent short-term memory
                              with silent disclosure and the existing context budget
  throughline grok-continue --session <id>
                              Spawn a person-facing Grok seat whose first
                              user text is the handoff-context body. Does not
                              spawn when context is unavailable. Does not pass
                              --rules. macOS Terminal only
  throughline auditor-context --session <id> --project <root>
                              Read only bounded completed user/assistant context
                              for an auditor; requires either --host plus --transcript,
                              or explicit pair identity/hashes; always requires --json
  throughline caveat-context --session <id> --project <root> --json
                              Read three completed dialogue turns and available thinking;
                              --host claude|codex --transcript <path> verifies freshness
  throughline room-context --json
                              Read one JSON room turn from stdin, record it,
                              and return the latest three turns in that room
  throughline observer-check --json
                              Check completed sources for 1..256 projects from JSON stdin;
                              one complete response, no bodies or consumer cursor changes
  throughline observer-read --project <absolute-directory> [--wire v2] --json
                              Read one JSON-only completed-turn Observer page;
                              --wire v2 adds full bodies, harness, and turn start
  throughline observer-wait --project <absolute-directory> --after-cursor <opaque> --json
                              Wait for a completed-turn Observer cursor change
  throughline factory-diagnostics --json
                              Read-only native factory readiness JSON. Never emits
                              session/prompt bodies, secrets, absolute paths, or raw state
  throughline harness-entries --json [--home <absolute-dir>] [--antigravity]
                              Print the native hooks and settings install writes into each harness
                              (bellteam.harness-entries.v1) for a host that is the one writer (ADR 0074)
  throughline storage locate --json
                              Print where Throughline stores data (THROUGHLINE_HOME or defaults)
  throughline storage export --to <empty-directory> --json
                              Write a consistent copy of all storage, laid out as a THROUGHLINE_HOME
  throughline storage prune --days <N> [--dry-run] --json
                              Delete finished sessions unused for N days and compact the stores
  throughline migrate --json  Migrate the existing Throughline database only.
                              Does not create a missing database and emits a versioned JSON result
  throughline self-update [--json]
                              Update the official npm package, reapply product-owned
                              integrations, migrate an existing database, and verify
                              the installed version and public diagnostics in one call
  throughline runtime-errors enable --json
                              Enable product-owned local runtime error collection.
                              Also supports disable, snapshot, diagnostics, ack <cursor>,
                              resolve <fingerprint>, reopen <fingerprint>, and compact
  throughline runtime-errors report-enable --credential-file <path> --json
                              Opt in to sending aggregates to the receiver named in
                              that credential file (disabled by default). Also supports
                              report-disable, report, and report-status
  throughline codex-capture     Capture active Codex rollout turns into DB
                              (requires --codex-thread-id or env thread id)
  throughline codex-hook user-prompt-submit
                              Codex UserPromptSubmit hook: capture rollout and
                              write monitor state; automatic refresh is disabled
  throughline codex-hook post-tool-use
                              Codex PostToolUse hook: during tool loops, capture
                              rollout and write monitor state; no instruction injection
  throughline codex-hook stop   Codex native Stop hook: capture rollout,
                              summarize old L2 turns into L1, and write monitor state;
                              automatic current-thread refresh is disabled
  throughline codex-summarize   Summarize captured Codex L2 into L1 via Codex CLI
  throughline l1-worker         Internal: detached L1 summary after turn-ingest / remote-ingest
                              (requires a codex:<thread-id> session)
  throughline codex-resume      Render Codex active-work context from DB
                              (use --format handoff for a fresh-thread handoff)
                              (handoff accepts --max-recent-bodies,
                               --max-body-chars, and --max-detail-refs)
                              (use --format item-json for a developer message item)
                              (use --memo-stdin to prepend a current-work memo)
  throughline codex-handoff-smoke
                              Read-only validation that --format handoff is
                              pasteable as a fresh Codex thread start prompt
                              (use --print-prompt to include the prompt)
  throughline codex-handoff-model-smoke
                              Experimental: run the fresh-thread handoff prompt
                              through codex exec --ephemeral --sandbox read-only.
                              Use --dry-run to inspect readiness without model exec.
                              Use --print-prompt with --dry-run to include the prompt.
                              Use --memo-stdin to prepend current-work memo.
                              Live smoke requires THROUGHLINE_EXPERIMENTAL_CODEX_HANDOFF_MODEL_SMOKE=1
  throughline codex-handoff-start
                              Fresh-thread Codex handoff start plan:
                              structural smoke, model-smoke dry-run boundary,
                              render command, optional --print-prompt, and
                              --memo-stdin replay guidance. Use --execute to
                              create a new app-server thread, inject handoff
                              memory, and open it with --open-host auto|desktop|vscode|cli|none
  throughline codex-visibility-smoke
                              Experimental: inject Codex active-work memory and
                              start a marker-check model turn. Requires
                              THROUGHLINE_EXPERIMENTAL_CODEX_MODEL_VISIBLE_SMOKE=1
                              (use --memo-stdin and --request-timeout-ms as needed)
                              (use --resume-after-inject to re-resume before turn/start)
  throughline codex-rollback-model-visible-smoke
                              Experimental controlled two-phase smoke for whether
                              a rolled-back user marker is still model-visible.
                              --prepare starts a marker turn and rolls it back.
                              --verify asks for only the marker prefix after
                              reload/reconnect. Requires
                              THROUGHLINE_EXPERIMENTAL_CODEX_ROLLBACK_MODEL_VISIBLE_SMOKE=1
                              (use --marker-file to avoid leaking the full marker)
  throughline codex-restore-smoke
                              Experimental read-only smoke: start fresh app-server
                              processes and compare thread/read + thread/resume
                              + thread/turns/list counts with the rollout source. Requires
                              THROUGHLINE_EXPERIMENTAL_CODEX_RESTORE_SMOKE=1
                              (use --inspect-risky-rollout only for read-only
                               risk-evidence inspection; it still exits nonzero)
  throughline codex-restore-source-audit
                              Read-only local inventory of Codex rollout,
                              session index, state sqlite, VS Code storage,
                              settings, logs, and extension restore-path signals.
                              Does not prove restart safety
  throughline codex-host-primitive-audit
                              Read-only Codex app-server schema audit for a
                              current-thread compacted-history remediation
                              primitive. Does not mutate threads
  throughline codex-vscode-restore-smoke
                              Manual two-phase VS Code reload/reconnect smoke.
                              --prepare injects a hidden marker developer memory
                              and requires
                              THROUGHLINE_EXPERIMENTAL_CODEX_VSCODE_RESTORE_SMOKE=1.
                              --verify searches the rollout for the marker answer
  throughline codex-vscode-rollback-smoke
                              Manual rollback non-resurrection smoke.
                              --verify requires a rollback event, rolled-back
                              user text, a later user turn, restore safety ok,
                              and --after-vscode-restart for restart-safe proof
  throughline codex-threads     List read-only Codex thread id candidates
                              for --codex-thread-id
  throughline trim --dry-run --host codex
                              Preview Codex same-thread context trim plan
                              (accepts --codex-thread-id <id> or
                              THROUGHLINE_CODEX_THREAD_ID / CODEX_THREAD_ID)
                              (text preview accepts --preview-max-chars <n>)
  throughline trim --preflight --host codex
                              Codex app-server read/resume guard; does not rollback
  throughline trim --execute --host codex
                              Codex rollback/inject guard; requires a Codex
                              thread id, injectable DB memory, and matching
                              rollout/app-server turns
  throughline auto-handoff enable [--project <path>]
                              Enable Codex Desktop automatic continuation in a new task
  throughline auto-handoff disable
                              Disable automatic continuation
  throughline auto-handoff status [--operation <id>] --json
                              Show handoff state and fixed reason codes
  throughline auto-handoff resume --operation <id> --json
                              Resume the same handoff (an unknown delivery result is never resent)
  throughline auto-handoff successor --thread <codex-thread-id> --json
                              Return the current continuation of a Codex task (read-only)
  throughline auto-handoff mark-sources [--dry-run] [--json]
                              Re-name earlier handoffs (mark old tasks, name unnamed successors)
  throughline auto-handoff detail --operation <id> --origin <session> --turn <n>
                              Fetch the frozen L2/L3
  throughline auto-handoff enable|disable|status --host claude [--project <path>] [--json]
                              Claude Code automatic continuation (stops auto-compaction and
                              continues in a new conversation with memory): enable, disable, or show status
  throughline doctor            Check environment
  throughline doctor --session <id-prefix>
                              Diagnose one session (state/transcript drift, idle vs. stuck)
  throughline doctor --trim     Show trim host boundary diagnostics
  throughline doctor --codex    Show Codex primary diagnostics
  throughline status            Show DB statistics
  throughline --version         Show version

Hook subcommands (called by Claude Code / Codex):
  throughline session-start   SessionStart hook
  throughline process-turn    Stop hook
  throughline prompt-submit   UserPromptSubmit hook (/tl & /clear baton writer)
  throughline pre-compact     PreCompact hook (Claude auto-handoff: stop auto-compaction and leave a mark)
  throughline pre-tool-use    PreToolUse hook (Claude auto-handoff: stop the old conversation and start the successor)
  throughline codex-hook user-prompt-submit Codex UserPromptSubmit hook (capture and monitor state)
  throughline codex-hook post-tool-use Codex PostToolUse hook (capture and monitor state)
  throughline codex-hook stop Codex Stop hook
  throughline codex-hook pre-compact Codex auto-compaction hook (stop and continue)
  throughline claude-forward-wait Stop hook (Claude auto-handoff: forward input sent to a handed-off conversation)
  throughline antigravity-hook <session-start|stop>  Antigravity CLI hooks
`;
}
