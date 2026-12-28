import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import type { FileScopeAudit } from '../file-scope-guard';
import { fileScopeGateBinding } from '../file-scope-gate-binding';
import { AgentHomeManager } from '../../../device/src/agent-home.js';
import { AgentEgressController } from '../../../device/src/daemon/agent-egress-controller.js';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../../../device/src/daemon/agent-egress-policy.js';
import {
  AgentSessionHandoffStore,
} from '../../../device/src/daemon/agent-session-handoff-store.js';
import { ApprovalRegistry } from '../../../device/src/daemon/approvals.js';
import type { BlobResolver } from '../../../device/src/daemon/blob-client.js';
import { TaskRunner } from '../../../device/src/daemon/task-runner.js';
import type { TaskRunnerDeps } from '../../../device/src/daemon/task-runner/deps.js';
import type {
  RuntimeAdapterPrepareInput,
  RuntimeAdapterPrepareResult,
  RuntimeCapabilities,
  RuntimeOperationStartInput,
} from '@byok-sdk/runtime';
import { StubRuntimeAdapter } from './fixtures/stub-adapter';
import { freshTestAgentRef, testAgentHomeConfig } from '../../../device/src/__tests__/fixtures/test-agent';
import { testScratchOwner } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from '../../../device/src/__tests__/fixtures/activity-ingress';
import { FRESH_OFFER } from '../../../device/src/__tests__/fixtures/fresh-offer';
import { advertiseEveryDeviceFlag } from '../../../device/src/__tests__/support/advertised-capabilities';

const unusedBlobClient: BlobResolver = {
  resolveInstruction: async () => { throw new Error('not used in this test'); },
  uploadArtifact: async () => { throw new Error('not used in this test'); },
};

const AUTO_CAPABLE: RuntimeCapabilities = {
  steer: true, resume: true, approvalInteractive: false, mcpToolsets: true, toolAuthorizationAuto: true,
};

/** Records the daemon-built start input so a claim/start can be distinguished from a decline. */
class GateCapturingAdapter extends StubRuntimeAdapter {
  readonly inputs: RuntimeOperationStartInput[] = [];
  constructor() {
    super('pi', { kind: 'available', version: '0.0.0' }, AUTO_CAPABLE);
  }
  override async prepare(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> {
    const result = await super.prepare(input);
    if (result.kind !== 'prepared') return result;
    const start = result.operation.start;
    return {
      ...result,
      operation: { ...result.operation, start: (startInput) => { this.inputs.push(startInput); return start(startInput); } },
    };
  }
}

function makeRunner(
  adapter: StubRuntimeAdapter,
  sent: Envelope[],
  extra: Partial<Pick<TaskRunnerDeps, 'onFileScopeAudit' | 'toolAuthorization'>> = {},
): TaskRunner {
  return new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); },
    advertisedCapabilities: advertiseEveryDeviceFlag,
    agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    agentEgress: new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY }),
    getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement,
    scratchRoot: testScratchOwner(), adapters: [adapter],
    agentHome: new AgentHomeManager(testAgentHomeConfig()),
    agentSessionHandoffs: new AgentSessionHandoffStore(),
    deviceId: 'device-1', send: (envelope) => { sent.push(envelope); },
    blobClient: unusedBlobClient, approvalRegistry: new ApprovalRegistry(),
    storeDir: 'unused-store-dir', productId: 'unused-product-id',
    ...extra,
  });
}

const declineReason = (sent: Envelope[]): string | undefined => {
  const decline = sent.find((envelope) => envelope.type === 'task.decline');
  return decline?.type === 'task.decline' && decline.payload.sealed === undefined ? decline.payload.reason : undefined;
};

describe('fileScope for memory-reader attempts (#1422)', () => {
  it('refuses an unapproved shell call and honors an explicit MCP allow for a non-interactive reader', async () => {
    const adapter = new GateCapturingAdapter();
    const sent: Envelope[] = [];
    const runner = makeRunner(adapter, sent, { toolAuthorization: () => ({
      default: 'auto', onAsk: 'refuse',
      rules: { allowWithoutAsking: [
        { id: 'read-feed', match: { mcpServer: 'feed', mcpTool: 'read' } },
      ] },
    }) });
    await runner.handleEnvelope(createEnvelope('task.offer', {
      target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER,
      instruction: 'read memory', homeAccess: 'memory-reader',
    }, { taskId: 'non-interactive-reader', seq: 1 }));

    const started = adapter.inputs[0]!;
    const gate = started.toolAuthorization!;
    const cwd = started.manifest.workspace.workspaceDir;
    expect(fileScopeGateBinding(gate)?.grant.home.access).toBe('read');
    await expect(gate.authorize({ toolCallId: 'shell', toolName: 'bash', input: { command: 'pwd' }, cwd }))
      .resolves.toMatchObject({ decision: 'deny', code: 'tool_authorization_denied' });
    await expect(gate.authorize({ toolCallId: 'mcp', toolName: 'mcp__feed__read', input: {}, cwd }, async () => ({ server: 'feed', tool: 'read' })))
      .resolves.toMatchObject({ decision: 'allow', authorization: { source: 'rule', ruleIds: ['read-feed'] } });
    expect(sent.some(event => event.type === 'task.await_approval')).toBe(false);
  });

  it('binds a read-only home and the lease run directory, which is the handoff run directory on resume', async () => {
    const adapter = new GateCapturingAdapter();
    const sent: Envelope[] = [];
    const audits: FileScopeAudit[] = [];
    const runner = makeRunner(adapter, sent, { onFileScopeAudit: (event) => audits.push(event) });
    const agentRef = freshTestAgentRef();
    const readerOffer = (taskId: string, session: typeof FRESH_OFFER | { session: { mode: 'resume'; sessionRef: string } }) => runner.handleEnvelope(createEnvelope(
      'task.offer', { target: { lane: 'auto' }, agentRef, ...session, instruction: 'read memory', homeAccess: 'memory-reader' }, { taskId, seq: 1 }));
    await readerOffer('reader-fresh', FRESH_OFFER);
    const fresh = fileScopeGateBinding(adapter.inputs[0]!.toolAuthorization!)!.grant;
    expect(fresh).toMatchObject({ home: { access: 'read' }, run: { id: 'run', access: 'write', path: adapter.inputs[0]!.manifest.cwd } });
    expect(fresh.run!.path).toBe(path.join(fresh.home.path, '.byok', 'runs', 'reader-fresh'));
    expect(audits).toEqual([expect.objectContaining({ decision: 'policy-adoption', homeAccess: 'memory-reader', rootIds: ['home', 'run'] })]);
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(runner.activeTaskCount).toBe(0));
    await readerOffer('reader-resume', { session: { mode: 'resume' as const, sessionRef: adapter.sessions[0]!.sessionRef } });
    expect(declineReason(sent)).toBeUndefined();
    expect(fileScopeGateBinding(adapter.inputs[1]!.toolAuthorization!)!.grant.run!.path).toBe(fresh.run!.path);
  });
});
