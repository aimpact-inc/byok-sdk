import { deepStrictEqual, throws } from 'node:assert/strict';
import { test } from 'node:test';
import { buildLayers } from '../build-workspaces.mjs';

const pkg = (name, fields) => ({ name, scripts: { build: 'tsup' }, ...fields });

test('build prerequisites finish before consumers even when tests import consumers', () => {
  deepStrictEqual(buildLayers([
    pkg('device', { dependencies: { store: '*' }, optionalDependencies: { native: '*' } }),
    pkg('store', { dependencies: { kernel: '*' }, devDependencies: { device: '*' } }),
    pkg('kernel', { devDependencies: { device: '*' }, peerDependencies: { device: '*' }, peerDependenciesMeta: { device: { optional: true } } }),
    pkg('native', { peerDependencies: { kernel: '*' } }),
    { name: 'no-build', scripts: { test: 'vitest' } },
  ]), [['kernel'], ['native', 'store'], ['device']]);
});

test('rejects a runtime cycle before launching partial builds', () => {
  throws(() => buildLayers([pkg('a', { dependencies: { b: '*' } }), pkg('b', { dependencies: { a: '*' } })]));
});
