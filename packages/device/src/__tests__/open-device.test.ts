import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attemptId } from '@byok-sdk/kernel';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import type {
  Descriptor,
  Runtime,
} from '@byok-sdk/runtime';
import { TaskAdmission } from '../admission.js';
import { Blobs, blobDigest } from '../blobs.js';
import { Connection, createIntroduction, haltFromReason } from '../connection.js';
import { Executions } from '../executions.js';
import { DeviceRoot } from '../homes.js';
import { AgentMemory } from '../memory.js';
import { openDevice, openDeviceWithEngine } from '../open-device.js';
import { Providers } from '../providers.js';
import { InMemoryProviderProfileStore } from '../profile-store.js';
import { Runtimes } from '../runtimes.js';
import { CAPABILITIES, TaskOutbox, Tasks, capabilitiesWithPrepared } from '../tasks.js';
import { InMemoryProfileStore, Profiles } from '../profiles.js';
import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { InMemoryDeviceCredentialBackend } from './fixtures/device-credentials.js';

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-open-device-'));
});

afterEach(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

function makeDescriptor(id = 'scripted'): Descriptor {
  return {
    id,
    steer: true,
    resume: true,
    mcpServers: true,
    toolGate: true,
    providerKey: false,
    effort: false,
    instructions: true,
    fileScope: false,
    readOnly: false,
    provider: false,
    usagePerRequest: false,
    subscription: false,
    images: false,
    skills: true,
    search: false,
    prepareInput: false,
    onlyWithoutAsking: false,
  };
}

function makeRuntime(id = 'scripted'): Runtime {
  const descriptor = makeDescriptor(id);
  return {
    descriptor: () => descriptor,
    probe: async () => ({ executable: `/bin/${id}`, version: '1.0.0' }),
    start: async () => {
      throw new Error('not started in unit test');
    },
  };
}

describe('PR 6 Phase A device modules', () => {
  it('verifies blob size and contentHash in Blobs.fetch', async () => {
    const payload = new TextEncoder().encode('hello blob');
    const validRef = {
      blobId: 'blob-1',
      contentHash: blobDigest(payload),
      size: payload.byteLength,
      contentType: 'text/plain',
    };
    const blobs = new Blobs({
      downloadBlob: vi.fn().mockResolvedValue(payload),
      uploadArtifact: vi.fn().mockResolvedValue(validRef),
    } as never);
    expect(await blobs.fetch(validRef, 64)).toEqual(payload);
    await expect(blobs.fetch(validRef, 4)).rejects.toMatchObject({ code: 'too_long' });
    await expect(blobs.fetch({ ...validRef, contentHash: `sha256:${'0'.repeat(64)}` }, 64)).rejects.toMatchObject({
      code: 'mismatch',
    });
  });

  it('scans runtimes, enforces device-wide consent, and builds wire Introduction', async () => {
    const root = await DeviceRoot.open(path.join(tempRoot, 'rt-root'));
    try {
      const providers = Providers.open(root, {
        profileStore: new InMemoryProviderProfileStore(),
        secretStore: new InMemoryKeyStore(),
      });
      const rt = makeRuntime('demo');
      const runtimes = Runtimes.new([{ runtime: rt }], providers);
      const scan = await runtimes.scan();
      expect(scan.entries).toHaveLength(1);
      expect(scan.entries[0]?.found).toBeDefined();

      const intro = createIntroduction('0.57.1', scan, { capabilities: capabilitiesWithPrepared() });
      expect(intro.harnesses[0]?.id).toBe('demo');
      expect(intro.harnesses[0]?.capabilities.approvalInteractive).toBe(true);
      expect(intro.capabilities).toContain(CAPABILITIES[0]);

      const refused = runtimes.choose('demo', {
        cwd: '',
        scratch: '',
        state: '',
        env: {},
        subscription: false,
        mcpServers: [],
        readOnly: false,
        withoutAsking: true,
        images: false,
        skills: [],
      });
      expect('reason' in refused && refused.retryable).toBe(false);

      const allowed = runtimes.withConsent('everybody').choose('demo', {
        cwd: '',
        scratch: '',
        state: '',
        env: {},
        subscription: false,
        mcpServers: [],
        readOnly: false,
        withoutAsking: true,
        images: false,
        skills: [],
      });
      expect('runtime' in allowed).toBe(true);
      await providers.close();
    } finally {
      await root.close();
    }
  });

  it('opens device parts in safe order, uses typed AttemptId/InstallationId, rejects busy second owner, and unwinds cleanly on close', async () => {
    const rootPath = path.join(tempRoot, 'device');
    const rt = makeRuntime('demo');
    const listeners = new Set<(event: unknown) => void>();
    const fakeEngine = {
      accounts: {} as never,
      pair: vi.fn().mockResolvedValue({ deviceId: 'dev-1' }),
      pairEmbedded: vi.fn().mockResolvedValue({ deviceId: 'dev-1' }),
      unpair: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
      whenOpen: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      status: vi.fn().mockReturnValue({ lifecycle: { phase: 'running', status: 'open' }, deviceId: 'dev-1' }),
      tasks: vi.fn().mockReturnValue([]),
      subscribe: vi.fn((fn: (event: unknown) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      }),
      approve: vi.fn().mockResolvedValue(undefined),
      reject: vi.fn().mockResolvedValue(undefined),
      requestToolAuthorization: vi.fn().mockResolvedValue({ approved: true }),
      whenTaskSettled: vi.fn().mockResolvedValue({ taskId: 'att-1' }),
      readTaskMcpObservations: vi.fn().mockReturnValue({ status: 'unavailable' }),
      waitForTaskMcpObservations: vi.fn().mockResolvedValue(undefined),
      pinReaderSessions: vi.fn(),
    };

    const device = await openDeviceWithEngine(
      {
        rootPath,
        settings: { serverUrl: 'http://127.0.0.1:4000', productId: 'prod-1', deviceName: 'box' },
        runtimes: [{ runtime: rt }],
        providerSecrets: new InMemoryKeyStore(),
        credentials: new InMemoryDeviceCredentialBackend(),
        engine: {
          productId: 'prod-1',
          productName: 'Prod 1',
          localAgentRelease: { version: '0.57.1' },
          serverUrl: 'http://127.0.0.1:4000',
          storeDir: rootPath,
        },
      },
      () => fakeEngine as never,
    );

    await expect(DeviceRoot.open(rootPath)).rejects.toMatchObject({ code: 'busy' });
    expect(device.installation).toBe('dev-1');
    expect((await device.pair('CODE')).installation).toBe('dev-1');
    const att = attemptId('att-1');
    expect(await device.requestToolAuthorization(att, 'run ls', new AbortController().signal)).toEqual({ approved: true });
    expect(device.readTaskMcpObservations(att)).toEqual({ status: 'unavailable' });

    const outbox = new TaskOutbox(new Profiles(new InMemoryProfileStore(), { complete: async () => {} }));
    const admission = new TaskAdmission({
      runtimes: device.runtimes,
      env: {},
      hostApproves: true,
      blobs: { fetch: async () => new Uint8Array() },
      outbox,
    });
    expect(admission.hostApproves).toBe(true);
    expect(new Tasks(outbox, { tasks: () => [], subscribe: () => () => {} }).list()).toEqual([]);
    expect(new Executions({
      approve: fakeEngine.approve,
      reject: fakeEngine.reject,
      requestMcpApproval: fakeEngine.requestToolAuthorization,
      whenTaskSettled: fakeEngine.whenTaskSettled,
      readTaskMcpObservations: fakeEngine.readTaskMcpObservations,
      waitForTaskMcpObservations: fakeEngine.waitForTaskMcpObservations,
    }).readTaskMcpObservations(att)).toEqual({ status: 'unavailable' });
    expect(haltFromReason('device_revoked')).toEqual({ kind: 'revoked' });
    expect(haltFromReason('replay_cursor_too_old')).toEqual({ kind: 'cursor_too_old' });
    expect(AgentMemory.RECALL).toBe('memory_recall');
    expect(AgentMemory.SAVE).toBe('memory_save');

    const conn = Connection.open({
      lifecycle: () => ({ phase: 'running', status: 'open' }) as never,
      start: async () => {},
      whenOpen: async () => {},
      stop: async () => {},
      onTrouble: () => () => {},
    });
    expect(conn.trouble()).toBe('');

    await device.close();
    expect(fakeEngine.stop).toHaveBeenCalledTimes(1);

    const reopened = await DeviceRoot.open(rootPath);
    await reopened.close();
  });

  it('starts and closes a real engine against the same rootPath without owner-lease contention', async () => {
    const rootPath = path.join(tempRoot, 'real-device');
    const device = await openDevice({
      rootPath,
      settings: { serverUrl: 'http://127.0.0.1:4000', productId: 'prod-1', deviceName: 'box' },
      runtimes: [],
      providerSecrets: new InMemoryKeyStore(),
      credentials: new InMemoryDeviceCredentialBackend(),
      engine: {
        productId: 'prod-1',
        productName: 'Prod 1',
        localAgentRelease: { version: '0.57.1' },
        serverUrl: 'http://127.0.0.1:4000',
        storeDir: rootPath,
        storage: { scratchRoot: testScratchRoot() },
      },
      engineOverrides: {
        deviceCredentials: new InMemoryDeviceCredentialBackend(),
      },
    });
    await expect(DeviceRoot.open(rootPath)).rejects.toMatchObject({ code: 'busy' });
    await expect(device.start()).rejects.toThrow(/unpaired/);
    await device.close();
    const reopened = await DeviceRoot.open(rootPath);
    await reopened.close();
  });
});
