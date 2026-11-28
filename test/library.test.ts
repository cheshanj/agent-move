import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as lib from '../src/index.js';

test('library exposes the engine for the CLI and a GUI', () => {
  for (const fn of ['exportBundle', 'importBundle', 'planImport', 'unpack', 'resolveLocations', 'parseMapping'] as const) {
    assert.equal(typeof lib[fn], 'function', fn);
  }
  assert.match(lib.VERSION, /^\d+\.\d+\.\d+/);
});
