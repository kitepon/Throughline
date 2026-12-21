import './test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { claudeConfigDir, codexHome } from './host-homes.mjs';

test('host homes: the host env var wins (trimmed, resolved), blank or unset falls back to the home default', () => {
  assert.equal(claudeConfigDir({ CLAUDE_CONFIG_DIR: ' /x/claude ' }), resolve('/x/claude'));
  assert.equal(codexHome({ CODEX_HOME: '/x/codex' }), resolve('/x/codex'));
  assert.equal(codexHome({ CODEX_HOME: 'rel/codex' }), resolve(homedir(), 'rel/codex'));
  assert.equal(claudeConfigDir({ CLAUDE_CONFIG_DIR: '  ' }), join(homedir(), '.claude'));
  assert.equal(codexHome({}), join(homedir(), '.codex'));
});
