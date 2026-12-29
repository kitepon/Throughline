import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// The one rule for where Claude Code and Codex keep their files: the host's own env var when set (trimmed, non-empty,
// resolved like THROUGHLINE_HOME), else ~/.claude and ~/.codex. install, uninstall, doctor, harness-entries,
// auto-handoff and the transcript readers all resolve here.
const fromEnv = (value) => (typeof value === 'string' && value.trim() ? resolve(homedir(), value.trim()) : null);

export function claudeConfigDir(env = process.env) {
  return fromEnv(env.CLAUDE_CONFIG_DIR) ?? join(homedir(), '.claude');
}

export function antigravityHome() {
  return join(homedir(), '.gemini', 'antigravity-cli');
}

export function codexHome(env = process.env) {
  return fromEnv(env.CODEX_HOME) ?? join(homedir(), '.codex');
}
