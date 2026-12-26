import { freshTestAgentRef, testAgentHomeDeps } from './fixtures/test-agent';
import { testScratchOwner } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { ApprovalRegistry } from '../daemon/approvals';
import { TaskRunner } from '../daemon/task-runner';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';
import { AgentEgressController } from '../daemon/agent-egress-controller';

// A sessionless v3 Agent offer is a fresh one in v4, and a fresh offer carries the egress policy.
const FRESH_OFFER = { session: { mode: 'fresh' as const }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY };

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe('TaskRunner metering at the cancellation boundary', () => {
  it.each((['claude', 'codex', 'pi'] as const).flatMap(runtime =>
    (['idle', 'spill'] as const).map(stage => ({ runtime, stage }))))('$runtime retains interrupt usage at $stage without trailing output or errors', async ({ runtime, stage }) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-cancel-usage-'));
    dirs.push(dir);
    const adapter = new StubRuntimeAdapter(runtime);
    const diagnostic = vi.spyOn(console, 'error');
    const sent: Envelope[] = [];
    let enteredUpload!: () => void;
    const uploading = new Promise<void>(resolve => { enteredUpload = resolve; });
    const runner = new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); },...testAgentHomeDeps(),  getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, advertisedCapabilities: advertiseEveryDeviceFlag, agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY, agentEgress: new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY }), scratchRoot: testScratchOwner(),
      adapters: [adapter],
      // An enrolled daemon always passes its tenant; without it a closing Agent task logs a skipped memory snapshot on Linux.
      tenantId: 'cancel-usage-tenant', deviceId: 'cancel-usage-device', send: event => { sent.push(event); },
      blobClient: {
        resolveInstruction: async () => { throw new Error('unexpected blob resolution'); },
        uploadArtifact: async (_content, _type, options) => {
          if (stage !== 'spill' || options?.signal === undefined) throw new Error('unexpected upload');
          enteredUpload();
          return new Promise<never>((_, reject) => options.signal!.addEventListener('abort', () => reject(new Error('cancelled spill upload')), { once: true }));
        },
      },
      approvalRegistry: new ApprovalRegistry(), storeDir: dir, productId: 'cancel-usage',
      localAgentRelease: Object.freeze({ version: '0.24.0-rc.1' }),
      shutdownInterruptTimeoutMs: 20,
      maxInlineEventBytes: 4096,
    });
    await runner.handleEnvelope(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER,
      instruction: 'cancel while metering settles', target: { lane: 'harness', harnessId: runtime, selection: { mode: 'device-default' } },
    }, { taskId: 'metered-task', seq: 1 }));
    const session = adapter.sessions[0]!;
    // Trace recorded inside the real interrupt boundary, before its receipt:
    // a tool closes first; the provider usage arrives afterward.
    const trace: string[] = [];
    session.interrupt = async () => {
      trace.push('interrupt');
      session.emit({ type: 'tool_result', tool: 'bash', toolCallId: 'pending-tool', output: 'interrupted' });
      session.emit({ type: 'usage', inputTokens: 123, outputTokens: 17 });
      session.emit({ type: 'usage', contextSource: 'estimate', contextTokens: 999 });
      session.emit({ type: 'error', message: 'late cancellation diagnostic' });
      session.emit({ type: 'turn_end' });
    };
    const close = session.close.bind(session);
    session.close = async () => { trace.push('close'); await close(); };
    try {
      if (stage === 'spill') {
        session.emit({ type: 'tool_result', tool: 'bash', toolCallId: 'large-output', output: 'x'.repeat(16000) });
        await uploading;
      }
      await Promise.all([1, 2].map(seq => runner.handleEnvelope(createEnvelope('task.cancel', {
        reason: 'operator',
      }, { taskId: 'metered-task', seq }))));
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'metered-task', seq: 3 }));
      const terminal = sent.filter(event => ['task.complete', 'task.fail', 'task.cancelled'].includes(event.type));
      expect(terminal).toHaveLength(1);
      expect(terminal[0]).toMatchObject({ type: 'task.cancelled', payload: {
        usage: { runtime, promptTokens: 123, completionTokens: 17 },
      } });
      expect(sent.filter(event => event.type === 'task.progress')).toHaveLength(0);
      expect(trace).toEqual(['interrupt', 'close']);
      expect(diagnostic).not.toHaveBeenCalled();
      expect(runner.activeTaskCount).toBe(0);
    } finally { await runner.shutdownActiveTasks('test cleanup'); diagnostic.mockRestore(); }
  });
});
