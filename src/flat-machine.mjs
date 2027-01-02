import { readFileSync } from 'node:fs';

/** Load and return a flat *.machine.json definition from a literal module-relative URL. */
export function loadFlatMachine(fileUrl) {
  return Object.freeze(JSON.parse(readFileSync(fileUrl, 'utf8')));
}

/** Return the next state name for (state, event), or null if no transition is defined. */
export function nextState(machine, state, event) {
  if (!Object.hasOwn(machine.states, state)) {
    throw new RangeError(`unknown state "${state}" in machine "${machine.id}"`);
  }
  return machine.states[state].on?.[event]?.target ?? null;
}
