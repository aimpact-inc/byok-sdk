import { freshTestAgentRef, testAgentHomeDeps } from './fixtures/test-agent';
import { testScratchOwner } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { ClaudeAdapter } from '@byok-sdk/worker/claude';
import { ApprovalRegistry } from '../daemon/approvals';
import { toDriverAdapter } from './fixtures/test-device';
import type { BlobResolver } from '../daemon/blob-client';
import { TaskRunner } from '../daemon/task-runner';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { FRESH_OFFER, freshOfferEgressDeps } from './fixtures/fresh-offer';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';

const CLAUDE_FIXTURE = fileURLToPath(new URL('../../../worker/src/__tests__/fixtures/fake-claude.mjs', import.meta.url));
const HOST_MCP_FIXTURE = fileURLToPath(new URL('./fixtures/fake-host-mcp.mjs', import.meta.url));

const unusedBlobClient: BlobResolver = {
  resolveInstruction: async () => {
    throw new Error('not used');
  },
  uploadArtifact: async () => {
    throw new Error('not used');
  },
};

describe('Acme fake connector MCP end to end', () => {
  it('offer id -> local registry -> strict Claude config -> stdio MCP tool call -> terminal result', async () => {
    const sent: Envelope[] = [];
    const mcpToolsetToolsProbe = vi.fn(async () => { throw new Error('Claude admission must not probe tools/list'); });
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: CLAUDE_FIXTURE, source: 'path' }),
    });
    const deps: TaskRunnerDeps = { advertisedHarnesses() { return testHarnesses(this.adapters); }, advertisedCapabilities: advertiseEveryDeviceFlag, ...freshOfferEgressDeps(), getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, scratchRoot: testScratchOwner(),
      adapters: [toDriverAdapter(adapter)],
      runtimeAllowlist: ['claude'],
      ...testAgentHomeDeps(),
      deviceId: 'device-acme',
      send: (envelope) => sent.push(envelope),
      blobClient: unusedBlobClient,
      approvalRegistry: new ApprovalRegistry(),
      storeDir: 'unused-store-dir',
      productId: 'acme',
      mcpToolsetToolsProbe,
      getMcpToolsetSnapshot: () => ({ definitionRevisions: new Map(), toolsets: new Map([
        [
          'acme',
          {
            mcpServers: {
              acme: { command: process.execPath, args: [HOST_MCP_FIXTURE] },
            },
          },
        ],
      ]) }),
    };
    const runner = new TaskRunner(deps);

    await runner.handleEnvelope(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER,
          instruction: 'acme:find-leads',
          target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } },
          requiredToolsets: ['acme'],
        },
        { taskId: 'task-acme-e2e', seq: 1 },
      ),
    );

    await vi.waitFor(
      () => expect(sent.some((envelope) => envelope.type === 'task.complete')).toBe(true),
      { timeout: 5000 },
    );

    expect(sent.some((envelope) => envelope.type === 'task.claim')).toBe(true);
    expect(sent.some((envelope) => envelope.type === 'task.started')).toBe(true);
    expect(JSON.stringify(sent)).toContain('mcp__acme__find_leads');
    expect(JSON.stringify(sent)).toContain('host-fake');
    // #633: the identity comes from Claude's own mcp_status answer, not an admission probe.
    expect(mcpToolsetToolsProbe).not.toHaveBeenCalled();
    const tools = sent
      .filter((envelope) => envelope.type === 'task.progress')
      .flatMap((envelope) => (envelope.payload as { events: Array<{ type: string }> }).events)
      .filter((event) => event.type === 'tool_use' || event.type === 'tool_result');
    expect(tools.map((event) => event.type)).toEqual(['tool_use', 'tool_result']);
    for (const event of tools) {
      expect(event).toMatchObject({ tool: 'mcp__acme__find_leads', mcp: { server: 'acme', tool: 'find_leads' } });
    }
    const terminal = sent.find((envelope) => envelope.type === 'task.complete');
    expect(terminal?.payload).toMatchObject({ sessionRef: 'fake-claude-session-1' });
    expect(JSON.stringify(terminal)).toContain('Ada Lead');

    // Local executable authority is never echoed to the SaaS-side envelope stream.
    expect(JSON.stringify(sent)).not.toContain(HOST_MCP_FIXTURE);
  });
});
