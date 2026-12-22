import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EMPTY_INSTALLED_PLUGINS, installedPluginsFile, installedPluginsStore, InstalledPluginsDamagedError, type InstalledPluginsFile,
} from './store.ts';

const DIGEST = 'a'.repeat(64);
const KEY = 'b'.repeat(64);

const RECORD: InstalledPluginsFile = {
  schemaVersion: 1,
  plugins: {
    'local.creator.renewals': {
      source: { kind: 'folder', path: '/plugins/renewals' },
      trustDomain: 'local-creator',
      priority: 0,
      snapshot: { name: 'Renewals', contentDigest: DIGEST, capabilityDigest: DIGEST, version: '0.1.0' },
      approval: {
        revision: 'revision-1', approvedAt: 1, networkHosts: ['127.0.0.1'],
        secretRefsByToolset: { renewals: [] }, slotIds: [],
      },
      bots: { renewals: ['bot-1'] },
      keyEntries: [KEY],
      writeConfirmations: { [KEY]: { operationId: 'create-note', confirmedAt: 1 } },
    },
  },
  writes: [{
    id: '9b2f6f5e-6c1d-4f43-9d6e-1f1f3b9f6a11',
    pluginId: 'local.creator.renewals',
    title: 'Create a renewal note',
    write: {
      action: 'local.creator.renewals/create-note', pluginId: 'local.creator.renewals', connectionId: DIGEST,
      toolsetId: 'p-8f918242-renewals', tool: 'create_note', recovery: 'read-back',
      idempotencyKeyField: 'key', readback: { operationId: 'note-status', tool: 'note_status' },
    },
    key: { key: 'renewal-42' },
    startedAt: 2,
    state: 'unknown',
  }],
  creatorInstalls: { '5f1c2e7a-3b4d-4c8e-9a6f-2d7b1e0c9f38': { installedAt: 3, checked: false } },
};

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'installed-plugins-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('installed plugins record', () => {
  it('lives beside the snapshot store and reads an unsaved record as empty', async () => {
    expect(installedPluginsFile(root)).toBe(path.join(root, 'host', 'plugins', 'installed.json'));
    expect(await installedPluginsStore(installedPluginsFile(root)).read()).toEqual(EMPTY_INSTALLED_PLUGINS);
  });

  it('keeps the approval, the Bot selection, the write confirmations, unknown writes and counted Creator installs across a save', async () => {
    const store = installedPluginsStore(installedPluginsFile(root));
    await store.write(RECORD);
    expect(await store.read()).toEqual(RECORD);
    const revoked = structuredClone(RECORD);
    delete revoked.plugins['local.creator.renewals']!.approval;
    await store.write(revoked);
    expect((await store.read()).plugins['local.creator.renewals']).not.toHaveProperty('approval');
  });

  it('refuses a damaged file and leaves it exactly as it was', async () => {
    const file = installedPluginsFile(root);
    await mkdir(path.dirname(file), { recursive: true });
    const store = installedPluginsStore(file);
    for (const text of ['{"schemaVersion":1,', JSON.stringify({ ...RECORD, extra: true }), JSON.stringify({ ...RECORD, schemaVersion: 2 })]) {
      await writeFile(file, text);
      await expect(store.read()).rejects.toBeInstanceOf(InstalledPluginsDamagedError);
      expect(await readFile(file, 'utf8')).toBe(text);
    }
  });

  it('never saves a record that does not match the schema', async () => {
    const store = installedPluginsStore(installedPluginsFile(root));
    await store.write(RECORD);
    const before = await readFile(store.file, 'utf8');
    const broken = structuredClone(RECORD);
    broken.plugins['local.creator.renewals']!.snapshot.contentDigest = 'not a digest';
    await expect(store.write(broken)).rejects.toThrow();
    expect(await readFile(store.file, 'utf8')).toBe(before);
  });
});
