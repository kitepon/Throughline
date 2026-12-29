import './test-env.mjs'; // keeps a direct `node --test` off the seat's live data roots (ADR 0078 follow-up)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { testTempDir } from './test-temp-dir.mjs';

// haiku-summarizer は import の時に homedir() から隔離 cwd の道を決める。
// 試験が動かす利用者の本物の home へ ~/.throughline を作らないよう、先に home を差し替える。
const TEST_HOME = testTempDir('tl-l1-home-');
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
const { summarizeToL1, resolveL1Ratio } = await import('./haiku-summarizer.mjs');

function makeBin(dir, name, body) {
  const script = join(dir, `${name}.mjs`);
  writeFileSync(script, body);
  if (process.platform === 'win32') {
    const command = join(dir, `${name}.cmd`);
    writeFileSync(command, `@echo off\r\n${JSON.stringify(process.execPath)} ${JSON.stringify(script)} %*\r\n`);
    writeFileSync(join(dir, `${name}.ps1`), `& ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} @args\nexit $LASTEXITCODE\n`);
    return command;
  }
  const command = join(dir, name);
  writeFileSync(command, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(command, 0o755);
  return command;
}

function envWithPrependedPath(dir) {
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = `${dir}${delimiter}${env[pathKey] ?? ''}`;
  return env;
}

test('summarizeToL1: returns empty fallback for blank input', () => {
  const result = summarizeToL1('', {
    projectPath: '/repo',
    env: { ...process.env },
  });

  assert.equal(result.summary, '(no content)');
  assert.equal(result.fromFallback, true);
  assert.equal(result.source, 'empty');
});

test('summarizeToL1: recursion guard returns raw L2 without spawning sidecar or haiku', () => {
  const result = summarizeToL1('raw turn text', {
    hostMode: 'claude-primary',
    projectPath: '/repo',
    env: {
      ...process.env,
      THROUGHLINE_IN_HAIKU_SUBPROCESS: '1',
    },
  });

  assert.equal(result.summary, 'raw turn text');
  assert.equal(result.fromFallback, true);
  assert.equal(result.source, 'recursion_guard');
});

test('summarizeToL1: claude host uses its own CLI (haiku, effort low) and never calls codex', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tl-l1-haiku-'));
  try {
    makeBin(
      dir,
      'claude',
      `for await (const _chunk of process.stdin) {}
const args = process.argv.slice(2);
if (args[args.indexOf('--model') + 1] !== 'haiku' || args[args.indexOf('--effort') + 1] !== 'low') process.exit(3);
process.stdout.write('haiku summary\\n');
`,
    );
    const codex = makeBin(
      dir,
      'codex',
      `process.stderr.write('codex unavailable\\n');
process.exit(9);
`,
    );

    const result = summarizeToL1('long enough turn text', {
      hostMode: 'claude-primary',
      projectPath: '/repo',
      env: {
        ...envWithPrependedPath(dir),
        THROUGHLINE_CODEX_CLI_BIN: codex,
      },
    });

    assert.equal(result.summary, 'haiku summary');
    assert.equal(result.fromFallback, false);
    assert.equal(result.source, 'haiku');
    assert.equal(result.reason, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('summarizeToL1: THROUGHLINE_L1_MODEL / THROUGHLINE_L1_EFFORT override codex defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tl-l1-model-override-'));
  try {
    const argsFile = join(dir, 'codex-args.txt');
    const codex = makeBin(
      dir,
      'codex',
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(argsFile)}, process.argv.slice(2).join('\\n') + '\\n');
for await (const _chunk of process.stdin) {}
process.stdout.write('override summary\\n');
`,
    );

    const result = summarizeToL1('long enough turn text', {
      hostMode: 'codex-primary',
      projectPath: dir,
      env: {
        ...process.env,
        THROUGHLINE_CODEX_CLI_BIN: codex,
        THROUGHLINE_L1_MODEL: 'gpt-5.6-terra',
        THROUGHLINE_L1_EFFORT: 'medium',
      },
    });

    assert.equal(result.summary, 'override summary');
    const argv = readFileSync(argsFile, 'utf8').trim().split('\n');
    assert.equal(argv[argv.indexOf('-m') + 1], 'gpt-5.6-terra');
    assert.ok(argv.includes('model_reasoning_effort=medium'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('summarizeToL1: THROUGHLINE_L1_RATIO changes the target chars in the prompt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tl-l1-ratio-'));
  try {
    const argsFile = join(dir, 'codex-args.txt');
    const codex = makeBin(
      dir,
      'codex',
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(argsFile)}, process.argv.slice(2).join('\\n') + '\\n');
for await (const _chunk of process.stdin) {}
process.stdout.write('ratio summary\\n');
`,
    );

    const text = 'a'.repeat(1000);
    summarizeToL1(text, {
      hostMode: 'codex-primary',
      projectPath: dir,
      env: {
        ...process.env,
        THROUGHLINE_CODEX_CLI_BIN: codex,
        THROUGHLINE_L1_RATIO: '0.1',
      },
    });

    const argsText = readFileSync(argsFile, 'utf8');
    assert.match(argsText, /約100文字に要約/, 'ratio 0.1 of 1000 chars = 100 target chars');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveL1Ratio: default 0.2, and invalid values are explicit errors (no silent default)', () => {
  assert.equal(resolveL1Ratio({}), 0.2);
  assert.equal(resolveL1Ratio({ THROUGHLINE_L1_RATIO: '0.1' }), 0.1);
  for (const bad of ['abc', '0', '-0.2', '1.5', 'NaN']) {
    assert.throws(
      () => resolveL1Ratio({ THROUGHLINE_L1_RATIO: bad }),
      /invalid THROUGHLINE_L1_RATIO/,
      `must reject ${bad}`,
    );
  }
});

test('summarizeToL1: unknown host mode is an explicit error', () => {
  assert.throws(
    () =>
      summarizeToL1('long enough turn text', {
        projectPath: '/repo',
        env: { ...process.env },
      }),
    /requires a known host/,
  );
});

test('summarizeToL1: an agy run removes the conversation it created, brain folder first; failures keep the result', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tl-l1-agy-'));
  const calls = join(dir, 'calls');
  const id = 'ec33ebf9-0cba-4100-8142-c61503f6c587';
  const brain = join(TEST_HOME, '.gemini', 'antigravity-cli', 'brain', id);
  const outside = join(dir, 'outside');
  try {
    const agy = makeBin(dir, 'agy', `import { appendFileSync, existsSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'conversations') {
  appendFileSync(${JSON.stringify(calls)}, args.join(' ') + ' brain=' + existsSync(${JSON.stringify(brain)}) + '\\n');
  process.exit(process.env.FAKE_CLEAN_EXIT ? 1 : 0);
}
if (args[args.indexOf('--output-format') + 1] !== 'json') process.exit(3);
process.stdout.write(process.env.FAKE_OUTPUT);
process.exit(Number(process.env.FAKE_EXIT ?? 0));
`);
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), 'x');
    const run = (output, env = {}, link = false) => {
      rmSync(calls, { force: true });
      rmSync(brain, { recursive: true, force: true });
      mkdirSync(dirname(brain), { recursive: true });
      if (link) symlinkSync(outside, brain, 'junction');
      else mkdirSync(brain);
      const value = summarizeToL1('raw turn', { host: 'antigravity',
        env: { ...process.env, THROUGHLINE_AGY_CLI_BIN: agy, FAKE_OUTPUT: output, ...env } });
      return { value, cleaned: existsSync(calls) ? readFileSync(calls, 'utf8') : null };
    };
    const ok = JSON.stringify({ response: 'agy summary', conversation_id: id });
    const expected = `conversations clean --yes ${id} brain=false\n`;

    const success = run(ok);
    assert.equal(success.value.summary, 'agy summary');
    assert.equal(success.cleaned, expected);
    const failed = run(ok, { FAKE_EXIT: '2' });
    assert.equal(failed.value.reason, 'exit_2');
    assert.equal(failed.cleaned, expected);
    assert.equal(run(ok, { FAKE_CLEAN_EXIT: '1' }).value.summary, 'agy summary');
    const linked = run(ok, {}, true);
    assert.equal(linked.value.summary, 'agy summary');
    assert.ok(existsSync(join(outside, 'keep')), 'a symlinked brain folder is not followed');
    for (const [output, reason] of [['plain text', 'invalid_output'], [JSON.stringify({ response: '' }), 'empty_output']]) {
      const other = run(output);
      assert.equal(other.value.reason, reason);
      assert.equal(other.value.summary, 'raw turn');
      assert.equal(other.cleaned, null);
      assert.ok(existsSync(brain));
    }
    assert.equal(run(JSON.stringify({ response: 'kept', conversation_id: '../x' })).cleaned, null);
    assert.equal(run(JSON.stringify({ response: 'no id' })).value.summary, 'no id');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('summarizeToL1: codex-primary uses Codex CLI backend', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tl-l1-codex-'));
  try {
    const argsFile = join(dir, 'args.txt');
    const stdinFile = join(dir, 'stdin.txt');
    const codex = makeBin(
      dir,
      'codex',
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(argsFile)}, process.argv.slice(2).join('\\n') + '\\n');
let input = '';
for await (const chunk of process.stdin) input += chunk;
writeFileSync(${JSON.stringify(stdinFile)}, input);
process.stdout.write('codex summary\\n');
`,
    );

    const result = summarizeToL1('long enough turn text', {
      hostMode: 'codex-primary',
      projectPath: dir,
      env: {
        ...process.env,
        THROUGHLINE_CODEX_CLI_BIN: codex,
      },
    });

    assert.equal(result.summary, 'codex summary');
    assert.equal(result.fromFallback, false);
    assert.equal(result.source, 'codex-cli');
    const argsText = readFileSync(argsFile, 'utf8').trim();
    const argv = argsText.split('\n');
    assert.deepEqual(argv.slice(0, 12), [
      'exec',
      '--ephemeral',
      '--ignore-user-config',
      '--ignore-rules',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '-m',
      'gpt-6-luna',
      '-c',
      'model_reasoning_effort=low',
      '-C',
    ]);
    assert.equal(argv[12], dir);
    assert.match(argsText, /Output contract/);
    assert.equal(readFileSync(stdinFile, 'utf8'), 'long enough turn text');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('summarizeToL1: codex-primary failure is not hidden by fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tl-l1-codex-fail-'));
  try {
    const codex = makeBin(
      dir,
      'codex',
      `process.stderr.write('codex failed\\n');
process.exit(42);
`,
    );
    makeBin(
      dir,
      'claude',
      `process.stdout.write('should not run\\n');
`,
    );

    assert.throws(
      () =>
        summarizeToL1('long enough turn text', {
          hostMode: 'codex-primary',
          projectPath: dir,
          env: {
            ...envWithPrependedPath(dir),
            THROUGHLINE_CODEX_CLI_BIN: codex,
          },
        }),
      (err) => {
        assert.equal(err.source, 'codex-cli');
        assert.equal(err.reason, 'codex_cli_failed');
        assert.equal(err.exitCode, 42);
        assert.match(err.stderr, /codex failed/);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('summarizeToL1: the claude child starts with no tools and no MCP servers (SEC-285)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tl-l1-args-'));
  try {
    const out = join(dir, 'argv.json');
    makeBin(dir, 'claude', `import { writeFileSync } from 'node:fs';
for await (const _chunk of process.stdin) {}
writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write('ok summary\\n');
`);
    const result = summarizeToL1('long enough turn text', { hostMode: 'claude-primary', projectPath: '/repo', env: envWithPrependedPath(dir) });
    assert.equal(result.source, 'haiku');
    const argv = JSON.parse(readFileSync(out, 'utf8'));
    const tools = argv.indexOf('--tools');
    assert.ok(tools >= 0 && argv[tools + 1] === '', 'an empty --tools list means no built-in tools');
    assert.equal(argv[tools + 2], '--strict-mcp-config', 'a flag follows the variadic --tools so the prompt is not read as a tool');
    assert.equal(argv.at(-1).length > 0, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
