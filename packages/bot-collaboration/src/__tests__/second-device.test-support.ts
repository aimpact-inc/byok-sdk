import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createDaemonWithAdapters } from '@byok-sdk/device';
import type { AgentEgressPolicy } from '@byok-sdk/wire';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { BotStubAdapter, TEST_LOOPBACK_LONG_POLL, waitForReady } from '../../../../examples/basic/goal-btw.test-support.js';
import { createBotPersonaProjection } from '@byok-sdk/device';

/** Device B has SDK runtime and persona handling only. It owns no Host or ledger. */
export async function enrollSecondDevice(serverUrl: string, code: string, root: string, policy: AgentEgressPolicy) {
  const adapter = new BotStubAdapter();
  const config = { productId: 'k8b-test', productName: 'K8b second device', localAgentRelease: { version: '0.0.0-test' },
    machineId: async () => createHash('sha256').update(root).digest('hex'), serverUrl, storeDir: join(root, 'sdk'),
    agentHome: { hostStorageRoot: join(root, 'homes'), projection: createBotPersonaProjection() },
    agentEgress: { policy } };
  const overrides = { deviceCredentials: new InMemoryDeviceCredentialBackend(), longPoll: TEST_LOOPBACK_LONG_POLL };
  let daemon = createDaemonWithAdapters(config, [adapter], overrides);
  const { deviceId } = await daemon.pair(code);
  await daemon.start(); await waitForReady(daemon);
  return { root, deviceId, adapter, get daemon() { return daemon; },
    async offline() { await daemon.stop(); },
    async online() {
      daemon = createDaemonWithAdapters(config, [adapter], overrides);
      await daemon.start(); await waitForReady(daemon);
    },
    async close() { await daemon.stop(); },
  };
}
