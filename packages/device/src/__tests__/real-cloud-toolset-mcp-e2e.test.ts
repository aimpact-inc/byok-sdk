import { testAgentHomeConfig } from './fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeEnvelope } from '@byok-sdk/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeAdapter } from '@byok-sdk/worker/claude';
import { type Daemon } from '../daemon/create-daemon';
import { submitAgentRun, terminalBytes, waitForConclusion } from './fixtures/agent-run';
import { startRealCloud, type RealCloudHandle } from './fixtures/real-cloud';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

const CLAUDE_FIXTURE = fileURLToPath(new URL('../../../worker/src/__tests__/fixtures/fake-claude.mjs', import.meta.url));
const HOST_MCP_FIXTURE = fileURLToPath(new URL('./fixtures/fake-host-mcp.mjs', import.meta.url));

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe('hosted Acme MCP toolset over the real cloud transport', () => {
  let cloud: RealCloudHandle;
  let daemon: Daemon | undefined;

  afterEach(async () => {
    await daemon?.stop();
    await cloud.close();
  });

  it('logical offer -> long-poll -> strict Claude MCP -> local connector -> terminal receipt', async () => {
    cloud = await startRealCloud({
      productId: 'acme',
      longPollHoldMs: 200,
      rereadMs: 20,
    });

    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: CLAUDE_FIXTURE, source: 'path' }),
    });
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' }, productName: 'Acme Personal Agent',
        productId: 'acme',
        serverUrl: cloud.url,
        agentHome: testAgentHomeConfig(),
        agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
        storeDir: await tmpDir('byok-hosted-acme-mcp-store-'),
        runtimeAllowlist: ['claude'],
        runtimePreference: ['claude'],
        mcpToolsets: {
          'crm.connectors': {
            mcpServers: {
              acme: { command: process.execPath, args: [HOST_MCP_FIXTURE] },
            },
          },
        },
      },
      [adapter],
      {
        longPoll: {
          retryDelayMs: 20,
          idleDelayMs: 20,
        },
      },
    );

    const pairing = await cloud.createPairingCode();
    const device = await daemon.pair(pairing.code);
    await daemon.start();

    await vi.waitFor(async () => {
      const presence = await cloud.listPresence();
      expect(presence).toHaveLength(1);
      expect(presence[0]).toMatchObject({
        deviceId: device.deviceId,
        configuredToolsets: ['crm.connectors'],
      });
      expect(JSON.stringify(presence)).not.toContain(HOST_MCP_FIXTURE);
    });

    const { run, attempt } = await submitAgentRun(cloud, {
      deviceId: device.deviceId,
      instruction: 'acme:find-leads',
      harness: 'claude',
      offer: { requiredToolsets: ['crm.connectors'] },
    });
    const offer = await cloud.runs.offer(cloud.tenant, attempt);
    expect(offer).toMatchObject({
      session: { mode: 'fresh' }, target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } }, requiredToolsets: ['crm.connectors'],
    });
    // The host sends logical ids only. Local commands remain device authority.
    expect(JSON.stringify(offer)).not.toContain(HOST_MCP_FIXTURE);

    expect(await waitForConclusion(cloud, run, 10_000)).toMatchObject({ kind: 'completed' });

    const terminalBody = await terminalBytes(cloud, attempt);
    expect(terminalBody).toBeDefined();
    expect(terminalBody).not.toContain(HOST_MCP_FIXTURE);
    const terminal = decodeEnvelope(terminalBody ?? '');
    expect(terminal).toMatchObject({ type: 'task.complete', task_id: attempt });
    // Fake Claude returns this result only from the configured `acme` server's `find_leads` tool. Agent
    // egress coalesces activity to its latest value, so the tool call itself is not kept in the activity tail.
    expect(JSON.stringify(terminal)).toContain('Ada Lead');
    expect(JSON.stringify(terminal)).toContain('host-fake');
  }, 15_000);
});
