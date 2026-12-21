import './test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readEnvSwitch } from './env-switch.mjs';

test('readEnvSwitch: accepted values (any case, trimmed) return, blank and unset are silent, anything else is reported', () => {
  const home = mkdtempSync(join(tmpdir(), 'tl-envswitch-'));
  const saved = process.env.THROUGHLINE_HOME;
  process.env.THROUGHLINE_HOME = home;
  const stderr = process.stderr.write.bind(process.stderr);
  let said = '';
  process.stderr.write = (chunk) => { said += chunk; return true; };
  try {
    assert.equal(readEnvSwitch({ X: ' ORIGIN ' }, 'X', ['origin', 'desktop']), 'origin');
    assert.equal(readEnvSwitch({}, 'X', ['1']), null);
    assert.equal(readEnvSwitch({ X: '  ' }, 'X', ['1']), null);
    assert.equal(said, '');
    assert.equal(readEnvSwitch({ X: 'true' }, 'X', ['0', '1']), null);
    assert.match(said, /ENV_SWITCH_INVALID/);
    assert.equal(readEnvSwitch({ X: 'true' }, 'X', ['0', '1']), null);
    assert.equal(said.match(/ENV_SWITCH_INVALID/g).length, 1, 'reported once per process');
    readEnvSwitch({ Y: 'secret value with spaces' }, 'Y', ['1']);
    assert.match(said, /Y=<redacted len=24>/);
    assert.doesNotMatch(said, /secret/);
    assert.match(readFileSync(join(home, 'logs', 'hook-failures.log'), 'utf8'), /X=true is ignored; accepted values: 0, 1/);
  } finally {
    process.stderr.write = stderr;
    if (saved === undefined) delete process.env.THROUGHLINE_HOME; else process.env.THROUGHLINE_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
});
