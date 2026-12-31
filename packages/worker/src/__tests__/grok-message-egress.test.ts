import { testScratchOwner } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { AgentHomeManager } from '../../../device/src/agent-home.js';
import { driverAdapterFromRuntime } from '@byok-sdk/device/internal';
import { GrokAdapter } from '../adapters/grok/grok-adapter';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../../../device/src/daemon/agent-egress-policy.js';
import {
  AgentSessionHandoffStore,
} from '../../../device/src/daemon/agent-session-handoff-store.js';
import { ApprovalRegistry } from '../../../device/src/daemon/approvals.js';
import { TaskRunner } from '../../../device/src/daemon/task-runner.js';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from '../../../device/src/__tests__/fixtures/activity-ingress';
import { advertiseEveryDeviceFlag } from '../../../device/src/__tests__/support/advertised-capabilities';

const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  // The agent logs its session/close after the Attempt's terminal, which can land in the directory being removed.
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })));
});
async function temporary(prefix: string): Promise<string> {
  const value = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(value);
  return value;
}

async function grokRunner(sent: Envelope[]) {
  const storeDir = await temporary('byok-grok-egress-store-');
  return new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); }, getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, advertisedCapabilities: advertiseEveryDeviceFlag, scratchRoot: testScratchOwner(),
    adapters: [driverAdapterFromRuntime(new GrokAdapter({ resolveBin: () => ({ command: fixture, source: 'path' }) }))!],
    agentHome: new AgentHomeManager({ hostStorageRoot: await temporary('byok-grok-egress-home-') }),
    agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    agentSessionHandoffs: new AgentSessionHandoffStore(), deviceId: 'device-grok-egress',
    send: (envelope) => sent.push(envelope),
    blobClient: { resolveInstruction: async () => '', uploadArtifact: async () => { throw new Error('unused'); } },
    approvalRegistry: new ApprovalRegistry(), runWithoutAsking: true,
    storeDir, productId: 'grok-egress-test', tenantId: 'tenant-grok-egress',
    agentMessageMcpBin: { command: process.execPath, args: ['/sdk/byok-agent-message-mcp.js'] },
  });
}
const taskId = 'grok-egress-task';
const agentRef = { agentId: 'agent-grok', profileRevision: 'profile-r1' } as const;

it('publishes the closing Grok reply on the message lane when Grok never called the message tool', async () => {
  const log = path.join(await temporary('byok-grok-egress-log-'), 'agent.log');
  vi.stubEnv('FAKE_ACP_LOG', log);
  const sent: Envelope[] = [];
  const runner = await grokRunner(sent);
  await runner.handleEnvelope(createEnvelope('task.offer', {
    session: { mode: 'fresh' }, instruction: 'tool', target: { lane: 'harness', harnessId: 'grok', selection: { mode: 'device-default' } }, agentRef,
    egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    messageEgress: { mode: 'required', contract: 'example.chat.v1', contentType: 'text/markdown', maxBytes: 100_000 },
  }, { taskId, seq: 1 }));

  await vi.waitFor(() => expect(sent.some((envelope) => envelope.type === 'agent.message.publish')).toBe(true), { timeout: 8000 });
  const message = sent.find((envelope) => envelope.type === 'agent.message.publish');
  if (message?.type !== 'agent.message.publish' || message.payload.sealed !== undefined) throw new Error('missing message publish');
  // The text before the tool call is narration; the closing reply is the run after it.
  expect(message.payload.body).toBe('Found a.txt.');
  expect(message.payload.contract).toBe('example.chat.v1');
  // The SDK message toolset was attached to the Grok session.
  const opened = (await fs.readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).find(fact => fact.kind === 'open');
  expect(opened.params.mcpServers.map((server: { name: string }) => server.name)).toContain('byokagentmessage');

  await runner.handleEnvelope(createEnvelope('agent.message.disposition', {
    agentRef, sessionRef: message.payload.sessionRef, contract: message.payload.contract,
    messageId: message.payload.messageId, cursor: message.payload.cursor, contentHash: message.payload.contentHash,
    outcome: 'accepted', receiptId: '20000000-0000-4000-8000-000000000001',
  }, { taskId, seq: 2 }));
  await vi.waitFor(() => expect(sent.some((envelope) => envelope.type === 'task.complete')).toBe(true));
  const complete = sent.find((envelope) => envelope.type === 'task.complete');
  if (complete?.type !== 'task.complete' || complete.payload.sealed !== undefined) throw new Error('missing plaintext task.complete');
  expect(complete.payload.finalMessage).toBe('Found a.txt.');
});

// The frames are real Grok 1.0.52 under a user `ask` rule, answered `cancelled` by the SDK's ACP client.
it('fails the task when Grok stops on a permission request, and sends no task.complete', async () => {
  const log = path.join(await temporary('byok-grok-egress-log-'), 'agent.log');
  vi.stubEnv('FAKE_ACP_LOG', log);
  const sent: Envelope[] = [];
  const runner = await grokRunner(sent);
  await runner.handleEnvelope(createEnvelope('task.offer', {
    session: { mode: 'fresh' }, instruction: 'recorded-permission-stop', target: { lane: 'harness', harnessId: 'grok', selection: { mode: 'device-default' } }, agentRef, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
  }, { taskId, seq: 1 }));

  await vi.waitFor(() => expect(sent.some((envelope) => envelope.type === 'task.fail')).toBe(true), { timeout: 8000 });
  const failed = sent.find((envelope) => envelope.type === 'task.fail');
  if (failed?.type !== 'task.fail' || failed.payload.sealed !== undefined) throw new Error('missing plaintext task.fail');
  expect(failed.payload.reason).toMatch(/ended the turn as cancelled without an SDK cancel/);
  expect(failed.payload.retryable).toBe(false);
  expect(sent.some((envelope) => envelope.type === 'task.complete')).toBe(false);
  expect((await fs.readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).find(fact => fact.kind === 'permission').reply).toEqual({ outcome: { outcome: 'cancelled' } });
});
