import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { openPluginsStore, PLUGINS_SCHEMA_VERSION, PluginsDamagedError, pluginsFile, type PluginsFile } from './store.ts';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'plugins-store-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return { root, file: pluginsFile(root) };
}

describe('openPluginsStore', () => {
  it('opens empty when missing, round-trips records, and tracks isDisabled from the single enabled flag', async () => {
    const { root, file } = await fixture();
    const store = await openPluginsStore(file);
    expect(store.current).toEqual({ schemaVersion: PLUGINS_SCHEMA_VERSION, plugins: {} });
    expect(store.isDisabled('demo')).toBe(true);
    expect(store.hasPluginServer('docs')).toBe(false);

    const saved: PluginsFile = {
      schemaVersion: PLUGINS_SCHEMA_VERSION,
      plugins: {
        demo: {
          displayName: 'Demo',
          version: '1.0.0',
          directory: path.join(root, 'host', 'plugins', 'demo', 'v1'),
          enabled: false,
          digest: 'sha256:demo',
          servers: [{ name: 'docs', url: 'https://docs.example/mcp', auth: 'oauth' }],
          problems: [{ component: 'mcp', id: 'legacy', code: 'mcp_unsupported_headers', message: 'headers unsupported' }],
        },
      },
    };
    await store.save(saved);
    expect(store.isDisabled('demo')).toBe(true);
    expect(store.hasPluginServer('docs')).toBe(true);
    expect(store.hasPluginServer('other')).toBe(false);
    expect(store.serverUrl('demo', 'docs')).toBe('https://docs.example/mcp');
    expect(store.serverUrl('demo', 'other')).toBeUndefined();

    const reopened = await openPluginsStore(file);
    expect(reopened.current).toEqual(saved);
    expect(reopened.isDisabled('demo')).toBe(true);
    await reopened.save({ ...saved, plugins: { demo: { ...saved.plugins.demo!, enabled: true } } });
    expect(reopened.isDisabled('demo')).toBe(false);
  });

  it.each([
    ['invalid JSON', '{'],
    ['wrong schemaVersion', JSON.stringify({ schemaVersion: 2, plugins: {} })],
    ['relative directory', JSON.stringify({
      schemaVersion: 1,
      plugins: { a: { directory: 'rel/a', enabled: true, servers: [], problems: [] } },
    })],
    ['unknown record field', JSON.stringify({
      schemaVersion: 1,
      plugins: { a: { directory: '/tmp/a', enabled: true, skillIds: ['s1'], servers: [], problems: [] } },
    })],
  ] as const)('throws PluginsDamagedError on %s', async (_label, text) => {
    const { file } = await fixture();
    const store = await openPluginsStore(file);
    await store.save({ schemaVersion: 1, plugins: {} });
    await writeFile(file, text, 'utf8');
    await expect(openPluginsStore(file)).rejects.toBeInstanceOf(PluginsDamagedError);
  });
});
