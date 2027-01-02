import './test-env.mjs';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadFlatMachine, nextState } from './flat-machine.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const files = readdirSync(root, { recursive: true }).filter((file) => file.endsWith('.machine.json'));
const machines = new Map(files.map((file) => {
  const machine = loadFlatMachine(new URL(file.replaceAll('\\', '/'), import.meta.url));
  return [machine.id, machine];
}));

test('every machine is flat, reachable and has a way out of each state', () => {
  assert.equal(machines.size, 13);
  for (const [id, { initial, states }] of machines) {
    const seen = new Set([initial]);
    for (const name of seen) {
      for (const { target } of Object.values(states[name].on ?? {})) {
        assert.ok(Object.hasOwn(states, target), `${id}: ${name} -> ${target}`);
        seen.add(target);
      }
    }
    assert.deepEqual([...seen].sort(), Object.keys(states).sort(), id);
    for (const [name, state] of Object.entries(states)) {
      if (state.type !== 'final') assert.ok(state.tags?.includes('open-ended') && state.description, `${id}: ${name}`);
    }
  }
});

test('nextState returns null for unhandled events and throws for unknown states', () => {
  const machine = machines.get('baton');
  assert.equal(nextState(machine, 'absent', 'CONSUME'), null);
  assert.throws(() => nextState(machine, 'nope', 'WRITE'), RangeError);
});

test('representative transitions match the code', () => {
  for (const [id, from, event, to] of [
    ['windows-package-update', 'promoted', 'ROLLBACK', 'rolled_back'],
    ['windows-update-lock', 'locked', 'RELEASE', 'unlocked'],
    ['storage-prune', 'next_db', 'DONE', 'complete'],
    ['storage-prune-watermark', 'active', 'ADVANCE', 'active'],
    ['baton', 'active', 'EXPIRE', 'expired'],
    ['session-kind', 'unlabelled', 'MARK_CLONE', 'clone'],
    ['grok-event-claim', 'claimed', 'EXPIRE_CLEANUP', 'absent'],
    ['l1-backend-recovery', 'failing', 'FAILURE_OVER_24H', 'reported'],
    ['l1-worker-lock', 'locked', 'RELEASE', 'unlocked'],
    ['claude-auto-handoff', 'unknown', 'ACCEPTED', 'sent'],
    ['codex-auto-handoff', 'failed', 'RESUME_SUBMITTED', 'submitted'],
    ['observer-wait', 'waiting', 'TIMEOUT', 'timeout'],
    ['runtime-error-record', 'open', 'COMPACT', null],
  ]) assert.equal(nextState(machines.get(id), from, event), to, `${id} ${from} ${event}`);
});
