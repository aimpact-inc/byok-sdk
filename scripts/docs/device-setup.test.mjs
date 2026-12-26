import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { declaredCodes, generateGuide, validateCatalog } from './device-setup.mjs';
const catalog = JSON.parse(readFileSync(new URL('../../packages/device/src/daemon/setup-error-catalog.json', import.meta.url), 'utf8'));
const guide = readFileSync(new URL('../../docs/device-setup.md', import.meta.url), 'utf8');

test('new public code without a catalog entry fails admission', () => {
  assert.throws(() => validateCatalog(catalog, [...declaredCodes(), 'new_startup_error'].sort()), /coverage mismatch/);
});
test('deleted code or missing remedy does not leave stale catalog authority', () => {
  assert.throws(() => validateCatalog({ ...catalog, old_code: catalog.unpaired }), /coverage mismatch/);
  assert.throws(() => validateCatalog({ ...catalog, unpaired: { ...catalog.unpaired, nextStep: '' } }), /Invalid setup catalog entry/);
});
test('generation is deterministic and repairs stale tables', () => {
  assert.equal(generateGuide(guide), guide);
  assert.equal(generateGuide(guide.replace('| `productName` | required | string |', '| stale field | required | string |')), guide);
});
test('broken guide links and removed generation markers fail', () => {
  assert.throws(() => generateGuide(guide.replace('## Reset\n', '## Missing\n')), /Missing guide anchor/);
  assert.throws(() => generateGuide(guide.replace('<!-- generated:fields:start -->', '')), /Missing\/duplicate/);
});

test('declared layout input errors require a catalog remedy', () => {
  const { host_layout_input_invalid, ...withoutLayoutError } = catalog;
  assert.ok(declaredCodes().includes('host_layout_input_invalid'));
  assert.equal(host_layout_input_invalid.retryable, false);
  assert.throws(() => validateCatalog(withoutLayoutError), /coverage mismatch/);
});
// A release rebaseline empties the live manifest, so the filter tests use a fixed manifest.
const manifest = {
  from: { version: '0.31.0' },
  to: { version: '0.32.0' },
  entries: [
    { id: 'host-layout-helper', impact: 'additive', summary: 'resolveHostLayout returns the recommended storeDir.', migration: 'docs/spec.md#recommended-host-layout', items: [] },
    { id: 'capability-ports-two-way', impact: 'breaking', summary: 'createByokCloud refuses a port passed without its capability declared.', migration: 'docs/architecture/process-namespace-topology.md#capability-ports-migration', items: [] },
  ],
};

test('layout migrations follow the manifest into the guide', () => {
  const entries = manifest.entries.filter((entry) => entry.migration === 'docs/spec.md#recommended-host-layout');
  assert.ok(entries.length > 0);
  const generated = generateGuide(guide, manifest);
  for (const entry of entries) {
    assert.ok(generated.includes(`| ${entry.id} | ${entry.impact} |`));
    assert.ok(generated.includes(entry.summary));
  }
});

test('the guide includes the breaking capability-port migration', () => {
  const entry = manifest.entries.find((entry) => entry.id === 'capability-ports-two-way');
  assert.ok(entry);
  assert.ok(generateGuide(guide, manifest).includes(`| ${entry.id} | breaking | ${entry.summary}`));
});
