import './test-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = join(dirname(dirname(fileURLToPath(import.meta.url))), 'bin/throughline.mjs');

test('every hook ends at the dispatcher inside an L1 summarizer child, before it touches any data (SEC-285)', () => {
  for (const guard of ['THROUGHLINE_IN_HAIKU_SUBPROCESS', 'THROUGHLINE_IN_CODEX_SUMMARIZER']) {
    for (const cmd of ['session-start', 'prompt-submit', 'pre-compact', 'process-turn']) {
      const home = mkdtempSync(join(tmpdir(), 'tl-guard-'));
      try {
        const r = spawnSync(process.execPath, [BIN, cmd], { input: '{"session_id":"s","cwd":"/x"}', encoding: 'utf8',
          env: { ...process.env, HOME: home, USERPROFILE: home, THROUGHLINE_HOME: join(home, 'data'), [guard]: '1' } });
        assert.equal(r.status, 0, `${guard} ${cmd}: ${r.stderr}`);
        assert.equal(r.stdout, '');
        assert.equal(existsSync(join(home, 'data')), false, `${guard} ${cmd} must not create the data folder`);
      } finally { rmSync(home, { recursive: true, force: true }); }
    }
  }
});
