import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { PLUGINS_SCHEMA_VERSION, PluginsDamagedError, pluginsFile, pluginsStore, type PluginsFile } from './store.ts';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'plugins-store-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = pluginsFile(root);
  return { root, file, store: pluginsStore(file) };
}

describe('pluginsStore', () => {
  it('returns an empty v1 record when missing and round-trips installed plugins', async () => {
    const { root, store } = await fixture();
    expect(await store.read()).toEqual({ schemaVersion: PLUGINS_SCHEMA_VERSION, plugins: {} });

    const saved: PluginsFile = {
      schemaVersion: PLUGINS_SCHEMA_VERSION,
      plugins: {
        demo: {
          name: 'demo',
          displayName: 'Demo',
          version: '1.0.0',
          directory: path.join(root, 'host', 'plugins', 'demo', 'copy-1'),
          enabled: true,
          skillIds: ['greet'],
          servers: [{ name: 'docs', toolsetId: null, auth: 'oauth' }],
          problems: [{ component: 'mcp', id: 'legacy', code: 'mcp_unsupported_headers', message: 'headers unsupported' }],
        },
      },
    };
    await store.write(saved);
    expect(await store.read()).toEqual(saved);
  });

  it.each([
    ['invalid JSON', '{'],
    ['wrong schemaVersion', JSON.stringify({ schemaVersion: 2, plugins: {} })],
    ['mismatched plugin name', JSON.stringify({
      schemaVersion: 1,
      plugins: { a: { name: 'b', directory: '/tmp/a', enabled: true, skillIds: [], servers: [], problems: [] } },
    })],
    ['relative directory', JSON.stringify({
      schemaVersion: 1,
      plugins: { a: { name: 'a', directory: 'rel/a', enabled: true, skillIds: [], servers: [], problems: [] } },
    })],
    ['unknown record field', JSON.stringify({
      schemaVersion: 1,
      plugins: { a: { name: 'a', directory: '/tmp/a', enabled: true, skillIds: [], servers: [], problems: [], url: 'https://x.example' } },
    })],
  ] as const)('throws PluginsDamagedError on %s', async (_label, text) => {
    const { file, store } = await fixture();
    await store.write({ schemaVersion: 1, plugins: {} });
    await writeFile(file, text, 'utf8');
    await expect(store.read()).rejects.toBeInstanceOf(PluginsDamagedError);
  });
});
