#!/usr/bin/env node
/**
 * throughline install / uninstall
 *
 * デフォルト: ~/.claude/settings.json（グローバル、全プロジェクトに適用）
 * --project : .claude/settings.json（プロジェクトローカル）
 * --uninstall: hook を削除
 *
 * Claude-facing hook は従来通り PATH 解決型 (throughline <subcommand>) を使う。
 * Codex-facing hook は VSCode App Server の PATH 差分を避けるため、絶対 node + CLI
 * script path で登録する。
 * Grok-facing hook も Desktop の GUI PATH に throughline が無いため、同じ絶対
 * node + CLI script path で ~/.grok/hooks/throughline.json に書く。
 * Cursor-facing hook は ~/.cursor/hooks.json へ upsert する（工場 hook は残す）。
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, readdirSync, copyFileSync, unlinkSync, rmSync, lstatSync, rmdirSync } from 'node:fs';
import { join, dirname, resolve, delimiter, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { claudeConfigDir, codexHome } from '../host-homes.mjs';
import { ensureMonitorTaskFile, shouldRecommendGitignore } from '../vscode-task.mjs';
import { readClaudeAutoHandoffConfig } from '../claude-auto-handoff-config.mjs';
import {
  resolveCodexHookNodePath,
  buildCodexStopHookCommand,
  buildCodexUserPromptSubmitHookCommand,
  buildCodexPostToolUseHookCommand,
  buildCodexPreCompactHookCommand,
  isThroughlineCodexHookCommand,
  isThroughlineCodexStopCommand,
  isThroughlineCodexPostToolUseCommand,
  parseCodexHookCommand,
  isEquivalentCodexHookCommand,
  buildGrokHookCommand,
  buildCursorHookCommand,
  buildNodeHookCommand,
  isThroughlineCursorHookCommand,
} from '../hosts/hook-commands.mjs';
export {
  resolveCodexHookNodePath,
  buildCodexStopHookCommand,
  buildCodexUserPromptSubmitHookCommand,
  buildCodexPostToolUseHookCommand,
  buildCodexPreCompactHookCommand,
  isThroughlineCodexHookCommand,
  isThroughlineCodexStopCommand,
  isThroughlineCodexPostToolUseCommand,
  parseCodexHookCommand,
  isEquivalentCodexHookCommand,
  buildGrokHookCommand,
  buildCursorHookCommand,
  buildNodeHookCommand,
  isThroughlineCursorHookCommand,
} from '../hosts/hook-commands.mjs';


const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SLASH_COMMANDS_SRC = join(PACKAGE_ROOT, '.claude', 'commands');
const SC_SLASH_COMMAND_FILES = ['tl.md', 'sc-detail.md'];
const CODEX_SKILLS_SRC = join(PACKAGE_ROOT, 'codex', 'skills');
const CODEX_SKILL_NAMES = ['throughline'];
const CODEX_HOOKS_RELATIVE_PATH = ['.codex', 'hooks.json'];
const GROK_HOOKS_RELATIVE_PATH = ['.grok', 'hooks', 'throughline.json'];
const CURSOR_HOOKS_RELATIVE_PATH = ['.cursor', 'hooks.json'];

// Throughline が管理する hook コマンド一覧
// schema v4 以降: PostToolUse (capture-tool) は廃止。Stop 内で L2/L3 を一括処理する。
// 旧コマンド。install と uninstall が除去する（設定に残っていると、消えたコマンドを毎ターン呼ぶ）。
const SC_RETIRED_COMMANDS = [
  'throughline inject-context',
  'throughline capture-tool',
  'node src/detail-capture.mjs',
  'node src/classifier.mjs',
  'node src/turn-processor.mjs',
  'node src/context-injector.mjs',
];

const SC_COMMANDS = [
  'throughline process-turn',
  'throughline session-start',
  'throughline prompt-submit',
  'throughline pre-compact',
  'throughline pre-tool-use',
  'throughline claude-forward-wait',
  ...SC_RETIRED_COMMANDS,
];

const SC_HOOKS = {
  SessionStart: {
    hooks: [{ type: 'command', command: 'throughline session-start' }],
  },
  Stop: {
    hooks: [{ type: 'command', command: 'throughline process-turn', async: true }],
  },
  UserPromptSubmit: {
    hooks: [{ type: 'command', command: 'throughline prompt-submit' }],
  },
};

// Claude の自動継続 (ADR 0033) の hook。install は登録しない。`auto-handoff enable --host claude` が登録し、
// `disable` が外す。PreToolUse は道具の呼び出しのたびに走るので、使わない端末には置かない。
// PreCompact に matcher は付けない: 手動の /compact でも呼ばれ、止める前の記録を取り下げる。
// Stop の待つ hook (ADR 0063) は、引き継ぎ前の会話へ届いた入力を、手すきの後継へ届ける。`asyncRewake` なので番の終わりを
// 待たせない。timeout は待てる長さで、src/claude-forward-wait.mjs の値と合わせる。
const CLAUDE_AUTO_HANDOFF_HOOKS = {
  PreCompact: {
    hooks: [{ type: 'command', command: 'throughline pre-compact' }],
  },
  PreToolUse: {
    hooks: [{ type: 'command', command: 'throughline pre-tool-use', timeout: 240 }],
  },
  Stop: {
    hooks: [{ type: 'command', command: 'throughline claude-forward-wait', asyncRewake: true, timeout: 86400 }],
  },
};
const CLAUDE_AUTO_HANDOFF_COMMANDS = new Set(
  Object.values(CLAUDE_AUTO_HANDOFF_HOOKS).map(entry => entry.hooks[0].command),
);

const CODEX_COMMANDS = [
  'throughline codex-hook stop',
  'throughline codex-hook user-prompt-submit',
  'throughline codex-hook post-tool-use',
  'throughline codex-hook pre-compact',
];

// 登録済みの命令が今の node と script の実体を指している時は、その文字列のまま返す（ADR 0052）。
// node の表記は入れる側の PATH で変わる。Codex は hook の信用を命令の文字列で決めるので、表記だけを書き換えると
// 信用済みの hook が「変わった hook」になり、新しい会話が確認の画面で止まる。
function registeredCodexHookCommand(expected, groups) {
  const registered = (Array.isArray(groups) ? groups : []).flatMap(group => group?.hooks ?? []).map(hook => hook?.command)
    .find(command => isEquivalentCodexHookCommand(command, expected));
  return registered ?? expected;
}

function createCodexHooks(registered = {}) {
  const command = (event, expected) => registeredCodexHookCommand(expected, registered?.[event]);
  return {
    PreCompact: { matcher: 'auto', hooks: [{ type: 'command', command: command('PreCompact', buildCodexPreCompactHookCommand()),
      timeout: 30, async: false, statusMessage: 'Throughline: 自動継続を準備' }] },
    UserPromptSubmit: {
      hooks: [
        {
          type: 'command',
          command: command('UserPromptSubmit', buildCodexUserPromptSubmitHookCommand()),
          timeout: 30,
          async: false,
          statusMessage: null,
        },
      ],
    },
    PostToolUse: {
      hooks: [
        {
          type: 'command',
          command: command('PostToolUse', buildCodexPostToolUseHookCommand()),
          timeout: 30,
          async: false,
          statusMessage: null,
        },
      ],
    },
    Stop: {
      hooks: [
        {
          type: 'command',
          command: command('Stop', buildCodexStopHookCommand()),
          timeout: 300,
          async: false,
          statusMessage: null,
        },
      ],
    },
  };
}

function resolveSettingsPath(args) {
  if (args.includes('--project')) {
    return join(process.cwd(), '.claude', 'settings.json');
  }
  return join(claudeConfigDir(), 'settings.json');
}

function resolveCommandsDir(args) {
  if (args.includes('--project')) {
    return join(process.cwd(), '.claude', 'commands');
  }
  return join(claudeConfigDir(), 'commands');
}

function resolveCodexHooksPath() {
  return join(codexHome(), 'hooks.json');
}

function resolveCodexConfigPath() {
  return join(codexHome(), 'config.toml');
}

function resolveCodexSkillsDir() {
  return join(codexHome(), 'skills');
}

function resolveGrokHooksPath() {
  return join(homedir(), ...GROK_HOOKS_RELATIVE_PATH);
}

export function createGrokHooksFile(options = {}) {
  return {
    hooks: {
      SessionStart: [
        { hooks: [{ type: 'command', command: buildGrokHookCommand('session-start', options), timeout: 10 }] },
      ],
      UserPromptSubmit: [
        { hooks: [{ type: 'command', command: buildGrokHookCommand('prompt-submit', options), timeout: 30 }] },
      ],
      Stop: [
        {
          hooks: [{
            type: 'command',
            command: buildGrokHookCommand('process-turn', options),
            timeout: 300,
            async: true,
          }],
        },
      ],
    },
  };
}

function installGrokHooks() {
  const hooksPath = resolveGrokHooksPath();
  mkdirSync(dirname(hooksPath), { recursive: true });
  writeFileSync(hooksPath, `${JSON.stringify(createGrokHooksFile(), null, 2)}\n`);
  return { hooksPath };
}

function uninstallGrokHooks() {
  const hooksPath = resolveGrokHooksPath();
  if (!existsSync(hooksPath)) return { hooksPath, removed: 0 };
  unlinkSync(hooksPath);
  return { hooksPath, removed: 1 };
}

function resolveCursorHooksPath() {
  return join(homedir(), ...CURSOR_HOOKS_RELATIVE_PATH);
}

export function createCursorHookEntries(options = {}) {
  return {
    sessionStart: [
      { command: buildCursorHookCommand('session-start', options), timeout: 10 },
    ],
    beforeSubmitPrompt: [
      { command: buildCursorHookCommand('prompt-submit', options), timeout: 30 },
    ],
    stop: [
      { command: buildCursorHookCommand('process-turn', options), timeout: 300 },
    ],
  };
}

function readCursorHooksFile(hooksPath) {
  if (!existsSync(hooksPath)) return { version: 1, hooks: {} };
  const parsed = JSON.parse(readFileSync(hooksPath, 'utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${hooksPath} は object である必要があります`);
  }
  if (parsed.hooks == null) parsed.hooks = {};
  if (typeof parsed.hooks !== 'object' || Array.isArray(parsed.hooks)) {
    throw new Error(`${hooksPath} の hooks は object である必要があります`);
  }
  return parsed;
}

function installCursorHooks() {
  const hooksPath = resolveCursorHooksPath();
  mkdirSync(dirname(hooksPath), { recursive: true });
  const current = readCursorHooksFile(hooksPath);
  current.version = 1;
  const wanted = createCursorHookEntries();
  for (const [event, entries] of Object.entries(wanted)) {
    const existing = Array.isArray(current.hooks[event]) ? current.hooks[event] : [];
    const kept = existing.filter((entry) => !isThroughlineCursorHookCommand(entry?.command));
    current.hooks[event] = [...kept, ...entries];
  }
  writeFileSync(hooksPath, `${JSON.stringify(current, null, 2)}\n`);
  return { hooksPath };
}

function uninstallCursorHooks() {
  const hooksPath = resolveCursorHooksPath();
  if (!existsSync(hooksPath)) return { hooksPath, removed: 0 };
  const current = readCursorHooksFile(hooksPath);
  let removed = 0;
  for (const [event, list] of Object.entries(current.hooks ?? {})) {
    if (!Array.isArray(list)) continue;
    const kept = list.filter((entry) => {
      if (isThroughlineCursorHookCommand(entry?.command)) {
        removed += 1;
        return false;
      }
      return true;
    });
    if (kept.length > 0) current.hooks[event] = kept;
    else delete current.hooks[event];
  }
  if (removed === 0) return { hooksPath, removed: 0 };
  writeFileSync(hooksPath, `${JSON.stringify(current, null, 2)}\n`);
  return { hooksPath, removed };
}

function createAntigravityHooks() {
  return { throughline: {
    SessionStart: [{ type: 'command', command: buildNodeHookCommand('antigravity-hook session-start'), timeout: 30 }],
    Stop: [{ type: 'command', command: buildNodeHookCommand('antigravity-hook stop'), timeout: 300 }],
  } };
}

const ANTIGRAVITY_SKILL_SRC = join(PACKAGE_ROOT, 'antigravity', 'skills', 'tl', 'SKILL.md');
const ANTIGRAVITY_SKILL_MARKER = '<!-- throughline-managed-skill -->';

/** Adds or removes the `/tl` skill. A symlink or a file without the marker is the user's: left alone. */
function updateAntigravitySkill(uninstall) {
  const directory = join(homedir(), '.gemini', 'config', 'skills', 'tl');
  const file = join(directory, 'SKILL.md');
  const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
  const linked = stat(directory)?.isSymbolicLink();
  const fileStat = linked ? undefined : stat(file);
  if (linked || (fileStat && (fileStat.isSymbolicLink() ||
      !readFileSync(file, 'utf8').includes(ANTIGRAVITY_SKILL_MARKER)))) {
    console.warn(`  Warning: ${file} is not managed by Throughline; left untouched`);
    return null;
  }
  if (uninstall) {
    if (!fileStat) return null;
    rmSync(file);
    if (readdirSync(directory).length === 0) rmdirSync(directory);
    return file;
  }
  mkdirSync(directory, { recursive: true });
  copyFileSync(ANTIGRAVITY_SKILL_SRC, file);
  return file;
}

function updateAntigravityHooks(uninstall) {
  const directory = join(homedir(), '.gemini', 'config');
  const hooksPath = join(directory, 'hooks.json');
  const current = readSettings(hooksPath);
  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    throw new Error('Antigravity hooks.json must contain an object');
  }
  if (uninstall && !Object.hasOwn(current, 'throughline')) return null;
  if (uninstall) delete current.throughline;
  else Object.assign(current, createAntigravityHooks());

  mkdirSync(directory, { recursive: true });
  const tempDirectory = mkdtempSync(join(directory, '.throughline-'));
  try {
    const tempPath = join(tempDirectory, 'hooks.json');
    writeFileSync(tempPath, JSON.stringify(current, null, 2) + '\n', { mode: 0o600 });
    renameSync(tempPath, hooksPath);
  } finally {
    rmSync(tempDirectory, { recursive: true, force: true });
  }
  return hooksPath;
}

function installSlashCommands(commandsDir) {
  if (!existsSync(SLASH_COMMANDS_SRC)) {
    return { installed: [], skipped: 'source-missing' };
  }
  if (!existsSync(commandsDir)) mkdirSync(commandsDir, { recursive: true });
  const installed = [];
  for (const name of SC_SLASH_COMMAND_FILES) {
    const src = join(SLASH_COMMANDS_SRC, name);
    if (!existsSync(src)) continue;
    const dest = join(commandsDir, name);
    copyFileSync(src, dest);
    installed.push(name);
  }
  return { installed, skipped: null };
}

function uninstallSlashCommands(commandsDir) {
  const removed = [];
  if (!existsSync(commandsDir)) return removed;
  for (const name of SC_SLASH_COMMAND_FILES) {
    const dest = join(commandsDir, name);
    if (existsSync(dest)) {
      unlinkSync(dest);
      removed.push(name);
    }
  }
  return removed;
}

function copyDirectory(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const src = join(srcDir, entry.name);
    const dest = join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirectory(src, dest);
    } else if (entry.isFile()) {
      copyFileSync(src, dest);
    }
  }
}

function installCodexSkills(skillsDir) {
  if (!existsSync(CODEX_SKILLS_SRC)) {
    return { installed: [], skipped: 'source-missing' };
  }
  mkdirSync(skillsDir, { recursive: true });
  const installed = [];
  for (const name of CODEX_SKILL_NAMES) {
    const src = join(CODEX_SKILLS_SRC, name);
    if (!existsSync(src)) continue;
    const dest = join(skillsDir, name);
    rmSync(dest, { recursive: true, force: true });
    copyDirectory(src, dest);
    installed.push(name);
  }
  return { installed, skipped: null };
}

function uninstallCodexSkills(skillsDir) {
  const removed = [];
  for (const name of CODEX_SKILL_NAMES) {
    const dest = join(skillsDir, name);
    if (existsSync(dest)) {
      rmSync(dest, { recursive: true, force: true });
      removed.push(name);
    }
  }
  return removed;
}

/**
 * PATH 上で 'throughline' (Windows なら .cmd / .ps1 / .exe) が解決できるかを確認する。
 *
 * 解決できない場合 hook (`throughline session-start` 等) は command not found で
 * silent fail する。npm の global prefix bin が PATH に通っていない (Linux/WSL2 の
 * `~/.npm-global` 設定派が `.profile` だけに PATH を書いて `.bashrc` に書き忘れる
 * パターンなど) と、ユーザーは「入れたのに何も起きない」状態に陥る。
 *
 * 戻り値: 解決できた絶対パス、見つからなければ null。
 */
export function resolveThroughlineOnPath(env = process.env) {
  const pathEnv = env.PATH || env.Path || '';
  const dirs = pathEnv.split(delimiter).filter((dir) => dir && isAbsolute(dir)); // a relative entry is the working folder
  const exts = process.platform === 'win32'
    ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `throughline${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function emitPathWarning() {
  const lines = [
    '',
    '警告: PATH 上で `throughline` コマンドが解決できません。',
    '      hooks は PATH 経由で `throughline` を呼び出すため、このままでは静かに失敗します。',
    '',
    '対処:',
    '  1) npm の global prefix を確認:  npm prefix -g',
    '  2) その bin ディレクトリを PATH に追加',
    '',
  ];
  if (process.platform === 'win32') {
    lines.push('     Windows: 環境変数 PATH に %APPDATA%\\npm を追加');
  } else {
    lines.push('     bash:   ~/.bashrc に  export PATH="$(npm prefix -g)/bin:$PATH"  を追記');
    lines.push('     zsh:    ~/.zshrc に同じ行を追記');
  }
  lines.push('');
  lines.push('  3) シェルを開き直して `throughline doctor` で確認');
  lines.push('');
  process.stderr.write(lines.join('\n'));
}

function readSettings(settingsPath) {
  if (!existsSync(settingsPath)) return {};
  return JSON.parse(readFileSync(settingsPath, 'utf8'));
}

function writeSettings(settingsPath, obj) {
  const dir = dirname(settingsPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(obj, null, 2) + '\n');
}

function ensureCodexHooksFeature(configPath) {
  const existing = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  const lines = existing.split(/\r?\n/);
  const sectionStart = lines.findIndex((line) => line.trim() === '[features]');
  const ensureFeatureLine = (featureLines, name) => {
    const idx = featureLines.findIndex((line) => new RegExp(`^\\s*${name}\\s*=`).test(line));
    if (idx === -1) {
      // 次の section との間の空行より前へ足す。
      let insertAt = featureLines.length;
      while (insertAt > 0 && featureLines[insertAt - 1].trim() === '') insertAt--;
      featureLines.splice(insertAt, 0, `${name} = true`);
    } else {
      featureLines[idx] = `${name} = true`;
    }
  };
  let updated;

  if (sectionStart === -1) {
    const prefix = existing.trimEnd();
    updated = `${prefix}${prefix ? '\n\n' : ''}[features]\nhooks = true\n`;
  } else {
    let sectionEnd = lines.length;
    for (let i = sectionStart + 1; i < lines.length; i++) {
      if (/^\s*\[[^\]]+\]\s*$/.test(lines[i])) {
        sectionEnd = i;
        break;
      }
    }

    // codex_hooks は hooks の旧名で、Codex が deprecated 警告を出す。
    // 旧名は false でも hooks を無効にするので、値によらず行ごと外して hooks へ寄せる。
    const featureLines = lines
      .slice(sectionStart + 1, sectionEnd)
      .filter((line) => !/^\s*codex_hooks\s*=/.test(line));
    ensureFeatureLine(featureLines, 'hooks');
    lines.splice(sectionStart + 1, sectionEnd - sectionStart - 1, ...featureLines);
    updated = lines.join('\n').replace(/\n*$/, '\n');
  }

  const dir = dirname(configPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(configPath, updated);
}

function installCodexHooks() {
  const hooksPath = resolveCodexHooksPath();
  const configPath = resolveCodexConfigPath();
  const current = readSettings(hooksPath);
  const existingHooks = current.hooks ?? {};
  const codexHooks = createCodexHooks(existingHooks);

  for (const [key, entry] of Object.entries(codexHooks)) {
    const list = existingHooks[key] ?? [];
    const preserved = [];
    for (const group of list) {
      const hooks = (group.hooks ?? []).filter(h => !isThroughlineCodexHookCommand(h.command));
      if (hooks.length > 0) preserved.push({ ...group, hooks });
    }
    existingHooks[key] = key === 'PreCompact' ? [...preserved, entry] : [entry, ...preserved];
  }

  current.hooks = existingHooks;
  writeSettings(hooksPath, current);
  ensureCodexHooksFeature(configPath);

  return { hooksPath, configPath };
}

const defaultClaudeSettingsPath = () => join(claudeConfigDir(), 'settings.json');

function isClaudeAutoHandoffEntry(group, event) {
  const entry = CLAUDE_AUTO_HANDOFF_HOOKS[event];
  return !group.matcher && (group.hooks ?? []).length === 1 &&
    group.hooks[0].command === entry.hooks[0].command && group.hooks[0].timeout === entry.hooks[0].timeout &&
    (group.hooks[0].asyncRewake ?? false) === (entry.hooks[0].asyncRewake ?? false);
}

/** その event に、自動継続の hook が今の形で1つだけ登録されているか。 */
function claudeAutoHandoffEventRegistered(hooks, event) {
  return (hooks[event] ?? []).filter(group => isClaudeAutoHandoffEntry(group, event)).length === 1 &&
    (hooks[event] ?? []).flatMap(group => group.hooks ?? [])
      .filter(hook => hook.command === CLAUDE_AUTO_HANDOFF_HOOKS[event].hooks[0].command).length === 1;
}

/** 自動継続の hook が、今の形で全部登録されているか。 */
export function claudeAutoHandoffHooksRegistered(settingsPath = defaultClaudeSettingsPath()) {
  const hooks = readSettings(settingsPath).hooks ?? {};
  return Object.keys(CLAUDE_AUTO_HANDOFF_HOOKS).every(event => claudeAutoHandoffEventRegistered(hooks, event));
}

function withoutClaudeAutoHandoffHooks(hooks, commands = CLAUDE_AUTO_HANDOFF_COMMANDS) {
  const next = {};
  for (const [event, groups] of Object.entries(hooks)) {
    const kept = groups.map(group => ({ ...group,
      hooks: (group.hooks ?? []).filter(hook => !commands.has(hook.command)) }))
      .filter(group => group.hooks.length);
    if (kept.length) next[event] = kept;
  }
  return next;
}

/**
 * `auto-handoff enable --host claude` 用。他製品の hook とその並びは保ち、自分の hook を今の形で置く。
 * 今の形で登録済みの event には触らない（版を上げて hook が増えた時に、前からある hook の並びを動かさない）。
 */
export function installClaudeAutoHandoffHooks(settingsPath = defaultClaudeSettingsPath()) {
  const current = readSettings(settingsPath);
  let hooks = current.hooks ?? {};
  let changed = false;
  for (const [event, entry] of Object.entries(CLAUDE_AUTO_HANDOFF_HOOKS)) {
    if (claudeAutoHandoffEventRegistered(hooks, event)) continue;
    hooks = withoutClaudeAutoHandoffHooks(hooks, new Set([entry.hooks[0].command]));
    hooks[event] = [...(hooks[event] ?? []), entry];
    changed = true;
  }
  if (changed) writeSettings(settingsPath, { ...current, hooks });
  return { settingsPath, commands: [...CLAUDE_AUTO_HANDOFF_COMMANDS] };
}

/** `auto-handoff disable --host claude` と、無効な端末の install 用。自分の hook だけを外す。 */
export function removeClaudeAutoHandoffHooks(settingsPath = defaultClaudeSettingsPath()) {
  if (!existsSync(settingsPath)) return { settingsPath, removed: false };
  const current = readSettings(settingsPath);
  const before = current.hooks ?? {};
  const hooks = withoutClaudeAutoHandoffHooks(before);
  if (JSON.stringify(hooks) === JSON.stringify(before)) return { settingsPath, removed: false };
  const next = { ...current };
  if (Object.keys(hooks).length) next.hooks = hooks;
  else delete next.hooks;
  writeSettings(settingsPath, next);
  return { settingsPath, removed: true };
}

export function installCodexAutoHandoffHook(home = codexHome()) {
  const hooksPath = join(home, 'hooks.json');
  const configPath = join(home, 'config.toml');
  const current = readSettings(hooksPath);
  current.hooks ??= {};
  const entry = createCodexHooks(current.hooks).PreCompact;
  const groups = current.hooks.PreCompact ?? [];
  const existing = groups.flatMap(group => group.hooks ?? []).filter(hook => isThroughlineCodexHookCommand(hook.command));
  if (existing.length !== 1 || existing[0].command !== entry.hooks[0].command || existing[0].timeout !== 30) {
    const preserved = groups.map(group => ({ ...group,
      hooks: (group.hooks ?? []).filter(hook => !isThroughlineCodexHookCommand(hook.command)) })).filter(group => group.hooks.length);
    current.hooks.PreCompact = [...preserved, entry];
    writeSettings(hooksPath, current);
  }
  ensureCodexHooksFeature(configPath);
  return { hooksPath, configPath, command: entry.hooks[0].command };
}

function uninstallCodexHooks() {
  const hooksPath = resolveCodexHooksPath();
  if (!existsSync(hooksPath)) {
    return { hooksPath, removed: 0 };
  }

  const current = readSettings(hooksPath);
  const existingHooks = current.hooks ?? {};
  let removed = 0;

  for (const [key, groups] of Object.entries(existingHooks)) {
    existingHooks[key] = groups
      .map((group) => {
        const hooks = (group.hooks ?? []).filter((hook) => {
          const shouldRemove =
            CODEX_COMMANDS.includes(hook.command) ||
            isThroughlineCodexHookCommand(hook.command);
          if (shouldRemove) removed++;
          return !shouldRemove;
        });
        return { ...group, hooks };
      })
      .filter((group) => group.hooks.length > 0);
    if (existingHooks[key].length === 0) delete existingHooks[key];
  }

  if (Object.keys(existingHooks).length === 0) {
    delete current.hooks;
  } else {
    current.hooks = existingHooks;
  }

  writeSettings(hooksPath, current);
  return { hooksPath, removed };
}

export async function run(args = []) {
  const uninstall = args.includes('--uninstall');
  const settingsPath = resolveSettingsPath(args);
  const commandsDir = resolveCommandsDir(args);
  const codexSkillsDir = resolveCodexSkillsDir();
  const current = readSettings(settingsPath);
  const existingHooks = current.hooks ?? {};
  const scSet = new Set(SC_COMMANDS);

  if (uninstall) {
    for (const [key, groups] of Object.entries(existingHooks)) {
      existingHooks[key] = groups
        .map(group => ({ ...group, hooks: (group.hooks ?? []).filter(h => !scSet.has(h.command)) }))
        .filter(group => group.hooks.length > 0);
      if (existingHooks[key].length === 0) delete existingHooks[key];
    }

    if (Object.keys(existingHooks).length === 0) {
      delete current.hooks;
    } else {
      current.hooks = existingHooks;
    }

    writeSettings(settingsPath, current);
    const removedCommands = uninstallSlashCommands(commandsDir);
    const codex = args.includes('--project') ? null : uninstallCodexHooks();
    const grok = args.includes('--project') ? null : uninstallGrokHooks();
    const cursor = args.includes('--project') ? null : uninstallCursorHooks();
    const antigravity = args.includes('--project') ? null : updateAntigravityHooks(true);
    const removedCodexSkills = args.includes('--project') ? [] : uninstallCodexSkills(codexSkillsDir);
    const removedAntigravitySkill = args.includes('--project') ? null : updateAntigravitySkill(true);
    console.log('Throughline hooks を削除しました。');
    console.log(`  ${settingsPath}`);
    if (removedCommands.length > 0) {
      console.log(`  slash commands 削除: ${removedCommands.join(', ')} (${commandsDir})`);
    }
    if (codex?.removed > 0) {
      console.log(`  Codex hooks 削除: ${codex.removed} (${codex.hooksPath})`);
    }
    if (grok?.removed > 0) {
      console.log(`  Grok hooks 削除: ${grok.removed} (${grok.hooksPath})`);
    }
    if (cursor?.removed > 0) {
      console.log(`  Cursor hooks 削除: ${cursor.removed} (${cursor.hooksPath})`);
    }
    if (antigravity) console.log(`  Antigravity hooks removed (${antigravity})`);
    if (removedAntigravitySkill) console.log(`  Antigravity /tl skill removed (${removedAntigravitySkill})`);
    if (removedCodexSkills.length > 0) {
      console.log(`  Codex skills 削除: ${removedCodexSkills.join(', ')} (${codexSkillsDir})`);
    }
    return;
  }

  // ADR 0074 step 3: a one-writer host (BellTeam) writes the shared hook/config files from E1;
  // Throughline places only its own files here.
  if (args.includes('--own-files')) {
    const { installed } = installSlashCommands(commandsDir);
    const skills = args.includes('--project') ? { installed: [] } : installCodexSkills(codexSkillsDir);
    const antigravitySkill = args.includes('--project') ? null : updateAntigravitySkill(false);
    console.log('Throughline の自分のファイルだけを配置しました（共有の設定ファイルには書いていません）');
    if (installed.length > 0) console.log(`  ${commandsDir}: ${installed.join(', ')}`);
    if (skills.installed.length > 0) console.log(`  ${codexSkillsDir}: ${skills.installed.join(', ')}`);
    if (antigravitySkill) console.log(`  ${antigravitySkill}`);
    return;
  }

  // インストール
  // A managed hook is found by its command and replaced in place with the current definition (async, timeout), so an
  // install from before a shape change is brought up to date. Other tools' hooks, and groups, stay as they are.
  const retired = new Set(SC_RETIRED_COMMANDS);
  for (const [key, entry] of Object.entries(SC_HOOKS)) {
    const current = entry.hooks[0];
    let found = false;
    const list = (existingHooks[key] ?? []).map(group => ({ ...group, hooks: (group.hooks ?? []).flatMap(h => {
      if (h.command !== current.command) return [h];
      if (found) return []; // a second copy of the managed command would run it twice
      found = true;
      return [{ ...current }];
    }) })).filter((group, index) => group.hooks.length > 0 || (existingHooks[key][index].hooks ?? []).length === 0);
    existingHooks[key] = found ? list : [entry, ...list];
  }
  for (const [key, groups] of Object.entries(existingHooks)) {
    existingHooks[key] = groups.flatMap(group => {
      const hooks = group.hooks ?? [];
      const kept = hooks.filter(h => !retired.has(h.command));
      return kept.length === hooks.length ? [group] : kept.length ? [{ ...group, hooks: kept }] : [];
    });
    if (existingHooks[key].length === 0) delete existingHooks[key];
  }

  current.hooks = existingHooks;
  writeSettings(settingsPath, current);
  // Claude の自動継続の hook は、有効にした端末にだけ置く (ADR 0033)。0.13.0 の install が置いた
  // PreCompact も、無効な端末からは外す。project の install では触らない。
  if (!args.includes('--project')) {
    if (readClaudeAutoHandoffConfig().enabled) installClaudeAutoHandoffHooks(settingsPath);
    else removeClaudeAutoHandoffHooks(settingsPath);
  }
  const { installed: installedCommands, skipped } = installSlashCommands(commandsDir);
  const codex = args.includes('--project') ? null : installCodexHooks();
  const grok = args.includes('--project') ? null : installGrokHooks();
  const cursor = args.includes('--project') ? null : installCursorHooks();
  const antigravity = args.includes('--project') ? null : updateAntigravityHooks(false);
  const antigravitySkill = args.includes('--project') ? null : updateAntigravitySkill(false);
  const codexSkills = args.includes('--project') ? { installed: [], skipped: null } : installCodexSkills(codexSkillsDir);
  const monitorTask = ensureMonitorTaskFile({
    cwd: process.cwd(),
    env: { ...process.env, THROUGHLINE_SUPPRESS_VSCODE_NOTICES: '1' },
  });

  const scope = args.includes('--project') ? 'プロジェクトローカル' : 'グローバル（全プロジェクト）';
  console.log(`Throughline hooks をインストールしました [${scope}]`);
  console.log(`  ${settingsPath}`);
  if (codex) {
    console.log(`  ${codex.hooksPath}`);
    console.log(`  ${codex.configPath}`);
    if (codexSkills.installed.length > 0) {
      console.log(`  ${codexSkillsDir}`);
    }
  }
  if (grok) {
    console.log(`  ${grok.hooksPath}`);
  }
  if (cursor) {
    console.log(`  ${cursor.hooksPath}`);
  }
  if (antigravity) console.log(`  ${antigravity}`);
  console.log('');
  console.log('有効な hooks:');
  console.log('  SessionStart     → throughline session-start  (セッション記録・バトン消費・引き継ぎ注入)');
  console.log('  Stop             → throughline process-turn   (L1 要約 + L2 本文保存 + L3 詳細保存)');
  console.log('  UserPromptSubmit → throughline prompt-submit  (/tl & /clear バトン書き込み)');
  if (codex) {
    console.log(`  Codex UserPromptSubmit → ${buildCodexUserPromptSubmitHookCommand()} (capture / monitor state only; auto refresh disabled)`);
    console.log(`  Codex PostToolUse      → ${buildCodexPostToolUseHookCommand()} (capture / monitor state only; auto refresh disabled)`);
    console.log(`  Codex Stop             → ${buildCodexStopHookCommand()} (Codex rollout capture + L1 要約)`);
  }
  if (grok) {
    console.log('  Grok SessionStart / UserPromptSubmit / Stop → ~/.grok/hooks/throughline.json');
  }
  if (cursor) {
    console.log('  Cursor sessionStart / beforeSubmitPrompt / stop → ~/.cursor/hooks.json（他ツールの既存hookは保持）');
  }
  if (antigravity) {
    console.log('  Antigravity SessionStart / Stop → ~/.gemini/config/hooks.json');
    if (antigravitySkill) console.log(`  Antigravity /tl skill → ${antigravitySkill}`);
  }
  console.log('');
  if (installedCommands.length > 0) {
    console.log(`slash commands を配置しました: ${installedCommands.map(n => '/' + n.replace(/\.md$/, '')).join(', ')}`);
    console.log(`  ${commandsDir}`);
    console.log('');
  } else if (skipped === 'source-missing') {
    console.log('注意: パッケージ内に slash commands のソースが見つからないためスキップしました。');
    console.log('');
  }
  if (codexSkills.installed.length > 0) {
    console.log(`Codex skills を配置しました: ${codexSkills.installed.map(n => '$' + n).join(', ')}`);
    console.log(`  ${codexSkillsDir}`);
    console.log('');
  } else if (codexSkills.skipped === 'source-missing') {
    console.log('注意: パッケージ内に Codex skills のソースが見つからないためスキップしました。');
    console.log('');
  }
  if (monitorTask.action === 'created' || monitorTask.action === 'merged' || monitorTask.action === 'repaired') {
    console.log(`VSCode monitor task を${monitorTask.action === 'repaired' ? '修復' : '配置'}しました:`);
    console.log(`  ${monitorTask.path}`);
    console.log('  既に VSCode でこのフォルダを開いている場合は Developer: Reload Window を 1 回実行してください。');
    if (shouldRecommendGitignore(process.cwd())) {
      console.log('  共有リポジトリでは .vscode/tasks.json を .gitignore に追加することを推奨します。');
    }
    console.log('');
  }
  console.log('  アンインストール: throughline uninstall');

  if (!resolveThroughlineOnPath()) {
    emitPathWarning();
  }
}

/**
 * ADR 0074: E1 of BellTeam's "One writer per CLI file" contract (bellteam.harness-entries.v1, v1.1).
 * Native entries exactly as `install` writes them, from the same builders as `run`, so the two cannot drift.
 * Reads only <home>/.codex/hooks.json (to keep registered Codex command strings) and the Claude
 * auto-handoff setting; writes nothing.
 */
export function harnessEntries({ home = null, antigravity = false } = {}) {
  const claude = {};
  const add = (target, event, group) => { (target[event] ??= []).push(group); };
  for (const [event, group] of Object.entries(SC_HOOKS)) add(claude, event, group);
  if (readClaudeAutoHandoffConfig().enabled) {
    for (const [event, group] of Object.entries(CLAUDE_AUTO_HANDOFF_HOOKS)) add(claude, event, group);
  }
  const codex = {};
  const codexHooks = createCodexHooks(readSettings(home ? join(home, ...CODEX_HOOKS_RELATIVE_PATH) : resolveCodexHooksPath()).hooks ?? {});
  for (const [event, group] of Object.entries(codexHooks)) add(codex, event, group);
  return {
    schema: 'bellteam.harness-entries.v1',
    product: 'throughline',
    version: JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')).version,
    mcpServers: {},
    hooks: {
      claude, codex, cursor: createCursorHookEntries(), grok: createGrokHooksFile(),
      ...(antigravity && { antigravity: createAntigravityHooks() }),
    },
    permissions: {},
    settings: { codex: { 'features.hooks': true } },
    // Every command Throughline writes or wrote: the CLI script path, plus the PATH-form commands.
    owns: { commandIncludes: [...new Set(['throughline.mjs', ...SC_COMMANDS, ...CODEX_COMMANDS])] },
  };
}
