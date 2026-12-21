import './test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { dataRoot } from './storage-roots.mjs';

test('dataRoot resolves the trimmed THROUGHLINE_HOME, not the padded value', () => {
  assert.equal(dataRoot({ env: { THROUGHLINE_HOME: '  /srv/tl-data  ' }, home: '/h' }), resolve('/srv/tl-data'));
  assert.equal(dataRoot({ env: { THROUGHLINE_HOME: '   ' }, home: '/h' }), join('/h', '.throughline'));
});
