import { freshTestAgentRef, testAgentHomeConfig } from './fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { type ProviderProfileBinding, createEnvelope } from '@byok-sdk/wire';

import { PiAdapter } from '@byok-sdk/worker/pi';
import { createTestDaemonWithAdapters } from './fixtures/test-device';
import type { RuntimeAdapterPrepareInput } from '@byok-sdk/runtime';
import { TestServer } from './fixtures/test-server';
import { exactProviderProfileBinding } from '@byok-sdk/runtime';
import { parseModelProviderProfile } from '@byok-sdk/runtime';
import { SqliteProviderProfileStore } from '../sqlite-profile-store';
import { PI_MODEL_FIXTURE } from '../../../runtime/src/fixtures/pi-model-config';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';

// A sessionless v3 Agent offer is a fresh one in v4, and a fresh offer carries the egress policy.
const FRESH_OFFER = { session: { mode: 'fresh' as const }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY };

const PI_FIXTURE_PATH = fileURLToPath(new URL('../../../worker/src/__tests__/fixtures/fake-pi.mjs', import.meta.url));

const binding: ProviderProfileBinding = {
  profileRef: 'openrouter-primary',
  profileRevision: '1787702400000',
  profileHash: `sha256:${'a'.repeat(64)}`,
  requiredCapabilities: ['image-input'],
};

function prepareInput(): RuntimeAdapterPrepareInput {
  return {
    offer: {
      instruction: 'inspect image',
      target: {
        lane: 'harness',
        harnessId: 'pi',
        selection: { mode: 'byok-profile', providerProfile: binding },
      },
    },
    descriptor: new PiAdapter().driverDescriptor,
    requiredToolsetIds: [],
  };
}

describe('Agent provider profile binding admission', () => {
  it('validates the exact non-secret binding before returning a prepared operation', async () => {
    const validateProviderProfileBinding = vi.fn(async () => undefined);
    const adapter = new PiAdapter({
      resolveBin: () => ({ command: '/tmp/pi', source: 'env' }),
      byokLauncher: {
        command: '/tmp/byok-pi-provider-launcher',
        profileDbPath: '/tmp/providers.sqlite',
        sessionDir: '/tmp/pi-sessions',
      },
      validateProviderProfileBinding,
    } as never);

    await expect(adapter.prepare(prepareInput())).resolves.toMatchObject({ kind: 'prepared' });
    expect(validateProviderProfileBinding).toHaveBeenCalledWith(
      expect.objectContaining(binding),
      expect.objectContaining({ profileDbPath: '/tmp/providers.sqlite' }),
    );
  });

  it('uses the real launcher to reject an override without verified required capabilities', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-profile-capabilities-'));
    const profileDbPath = path.join(root, 'profiles.sqlite');
    const store = new SqliteProviderProfileStore({ path: profileDbPath });
    try {
      const profile = parseModelProviderProfile({
        kind: 'model', profile_ref: 'openrouter-primary', provider_kind: 'openrouter',
        display_name: 'Nova Lite', adapter: 'openai_compatible', auth_mode: 'bearer',
        base_url: 'https://openrouter.ai/api/v1', model: 'amazon/nova-lite-v1', capabilities: ['image-input'],
        enabled: true, created_at: '2026-08-26T00:00:00Z', updated_at: '2026-08-26T00:00:00Z', pi_model: PI_MODEL_FIXTURE,
      });
      await store.save(profile);
      const launchBin = fileURLToPath(new URL('../../../cli/dist/bin/pi-provider-launcher.js', import.meta.url));
      const adapter = new PiAdapter({ byokLauncher: {
        command: process.execPath, args: [launchBin], profileDbPath, sessionDir: path.join(root, 'sessions'),
      } });
      const actual = exactProviderProfileBinding(profile);
      const prepare = (modelId: string, requiredCapabilities = [...actual.requiredCapabilities]) => adapter.prepare({
        ...prepareInput(),
        offer: { instruction: 'inspect image', target: { lane: 'harness', harnessId: 'pi', selection: {
          mode: 'byok-profile', modelId, providerProfile: { ...actual, requiredCapabilities },
        } } },
      });
      const refusal = { kind: 'reject', code: 'model_unavailable', retryable: false };
      await expect(prepare('amazon/nova-micro-v1')).resolves.toMatchObject(refusal);
      await expect(prepare('unlisted/model')).resolves.toMatchObject(refusal);
      await expect(prepare('amazon/nova-pro-v1')).resolves.toMatchObject({ kind: 'prepared' });
      await expect(prepare('unlisted/model', [])).resolves.toMatchObject({ kind: 'prepared' });
    } finally {
      await store.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('declines stale local profile authority before preparation completes', async () => {
    const adapter = new PiAdapter({
      resolveBin: () => ({ command: '/tmp/pi', source: 'env' }),
      byokLauncher: {
        command: '/tmp/byok-pi-provider-launcher',
        profileDbPath: '/tmp/providers.sqlite',
        sessionDir: '/tmp/pi-sessions',
      },
      validateProviderProfileBinding: async () => {
        throw new Error('provider profile revision mismatch');
      },
    } as never);

    await expect(adapter.prepare(prepareInput())).resolves.toEqual({
      kind: 'reject',
      reason: 'provider profile admission failed: provider profile revision mismatch',
      retryable: false,
    });
  });

  it('declines a stale binding before claim, runtime spawn, or workspace creation', async () => {
    const server = await TestServer.start();
    const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-profile-binding-store-'));
    const spawnFn = vi.fn(() => {
      throw new Error('runtime spawn is forbidden before provider admission');
    });
    const adapter = new PiAdapter({
      resolveBin: () => ({ command: PI_FIXTURE_PATH, source: 'env' }),
      spawnFn: spawnFn as never,
      byokLauncher: {
        command: '/tmp/byok-pi-provider-launcher',
        profileDbPath: '/tmp/providers.sqlite',
        sessionDir: '/tmp/pi-sessions',
      },
      validateProviderProfileBinding: async () => {
        throw new Error('provider profile hash mismatch');
      },
    });
    const daemon = createTestDaemonWithAdapters({ storage: { scratchRoot: testScratchRoot() },
      localAgentRelease: { version: '0.0.0-test' },
      productName: 'Provider binding test',
      productId: 'provider-binding-test',
      serverUrl: server.url,
      agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
      storeDir,
    }, [adapter]);
    try {
      await daemon.pair('pairing-code');
      await daemon.start();
      const taskId = 'task-stale-provider-profile';
      server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER,
        instruction: 'inspect image',
        target: {
          lane: 'harness',
          harnessId: 'pi',
          selection: { mode: 'byok-profile', providerProfile: binding },
        },
      }, { taskId, seq: server.nextSeq() }));

      const decline = await server.waitFor((envelope) => envelope.type === 'task.decline' && envelope.task_id === taskId);
      expect(decline.type === 'task.decline' && decline.payload.sealed === undefined && decline.payload.reason).toMatch(/hash mismatch/);
      expect(server.received.some((envelope) => envelope.type === 'task.claim' && envelope.task_id === taskId)).toBe(false);
      expect(spawnFn).not.toHaveBeenCalled();
    } finally {
      await daemon.stop();
      await server.close();
    }
  });
});
