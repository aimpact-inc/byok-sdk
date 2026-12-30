import { freshTestAgentRef, testAgentHomeConfig, testAgentHomeDeps } from './fixtures/test-agent';
import { testScratchOwner, testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { TERMINAL_INFERENCE_USAGE_MAX_STEPS } from '@byok-sdk/wire/internal';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import { ApprovalRegistry } from '../daemon/approvals';
import type { BlobResolver } from '../daemon/blob-client';
import { type Daemon } from '../daemon/create-daemon';
import { TaskRunner } from '../daemon/task-runner';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from './fixtures/test-server';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { FRESH_DAEMON_EGRESS, FRESH_OFFER, freshOfferEgressDeps } from './fixtures/fresh-offer';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

const unusedBlobClient: BlobResolver = {
  resolveInstruction: async () => {
    throw new Error('not used in this test');
  },
  uploadArtifact: async () => {
    throw new Error('not used in this test');
  },
};

async function makeRunner(
  adapter: StubRuntimeAdapter,
  sent: Envelope[],
  withRelease = true,
): Promise<TaskRunner> {
  const release = Object.freeze({ version: '0.6.0' });
  const deps: TaskRunnerDeps = { advertisedHarnesses() { return testHarnesses(this.adapters); }, advertisedCapabilities: advertiseEveryDeviceFlag, ...freshOfferEgressDeps(), getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, scratchRoot: testScratchOwner(),
    adapters: [adapter],
    ...testAgentHomeDeps(),
    deviceId: 'device-terminal-usage',
    send: (envelope) => sent.push(envelope),
    blobClient: unusedBlobClient,
    approvalRegistry: new ApprovalRegistry(),
    storeDir: 'unused-store-dir',
    productId: 'unused-product-id',
    ...(withRelease ? { localAgentRelease: release } : {}),
  };
  return new TaskRunner(deps);
}

async function startTask(runner: TaskRunner, taskId: string, runtime: 'pi' | 'claude' | 'codex'): Promise<void> {
  await runner.handleEnvelope(
    createEnvelope(
      'task.offer',
      { agentRef: freshTestAgentRef(), ...FRESH_OFFER,
        instruction: 'observe terminal usage',
        // This requested model must NOT become provider/model terminal
        // telemetry. The adapter did not observe either fact.
        target: runtime === 'codex'
          ? { lane: 'harness', harnessId: 'codex', selection: { mode: 'subscription', modelId: 'gpt-5' } }
          : { lane: 'harness', harnessId: runtime, selection: { mode: 'device-default' } },
      },
      { taskId, seq: 1 },
    ),
  );
}

function terminal(sent: Envelope[], taskId: string, type: 'task.complete' | 'task.fail' | 'task.cancelled') {
  const envelope = sent.find((candidate) => candidate.task_id === taskId && candidate.type === type);
  if (!envelope || envelope.type !== type) throw new Error(`missing ${type} terminal for ${taskId}`);
  return envelope;
}

describe('TaskRunner terminal inference usage projection', () => {
  it('projects the last Codex usage observation into task.complete without echoing requested provider/model', async () => {
    const adapter = new StubRuntimeAdapter('codex');
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent);
    const taskId = 'terminal-complete-last-observed';
    await startTask(runner, taskId, 'codex');
    const session = adapter.sessions[0]!;

    session.emit({ type: 'usage', inputTokens: 100, outputTokens: 20 });
    session.emit({ type: 'usage', inputTokens: 0, cachedInputTokens: 0, outputTokens: 5, reasoningTokens: 2 });
    session.emit({ type: 'usage', inputTokens: 99, outputTokens: 9, agentPath: ['child'] });
    session.emit({ type: 'usage', contextSource: 'estimate', contextTokens: 5000, contextWindow: 1000000 });
    session.emit({ type: 'turn_end' });

    await vi.waitFor(() => expect(sent.some((item) => item.type === 'task.complete' && item.task_id === taskId)).toBe(true));
    const completed = terminal(sent, taskId, 'task.complete');
    expect(completed.payload.usage).toMatchObject({
      runtime: 'codex',
      promptTokens: 0,
      completionTokens: 5,
      cachedInputTokens: 0,
      reasoningTokens: 2,
      stepGranularity: 'turn_aggregate',
      steps: [
        { scope: 'root', inputTokens: 100, outputTokens: 20 },
        { scope: 'root', inputTokens: 0, cachedInputTokens: 0, outputTokens: 5, reasoningTokens: 2 },
        { scope: 'subagent', inputTokens: 99, outputTokens: 9 },
      ],
      clientVersion: '0.6.0',
    });
    expect(completed.payload.usage).not.toHaveProperty('stepsTruncated');
    expect(completed.payload.usage?.reportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*\.\d{3}Z$/);
    expect(completed.payload.usage?.durationMs).toEqual(expect.any(Number));
    expect(completed.payload.usage && Object.hasOwn(completed.payload.usage, 'provider')).toBe(false);
    expect(completed.payload.usage && Object.hasOwn(completed.payload.usage, 'model')).toBe(false);
  });

  it('carries the model the last observation reports as served, never the requested dispatch model (#1014)', async () => {
    const adapter = new StubRuntimeAdapter('codex');
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent);
    const taskId = 'terminal-served-model';
    await startTask(runner, taskId, 'codex');
    const session = adapter.sessions[0]!;

    session.emit({ type: 'usage', inputTokens: 100, outputTokens: 20, model: 'gpt-5-served-2026-10-01' });
    session.emit({ type: 'turn_end' });

    await vi.waitFor(() => expect(sent.some((item) => item.type === 'task.complete' && item.task_id === taskId)).toBe(true));
    expect(terminal(sent, taskId, 'task.complete').payload.usage).toMatchObject({
      runtime: 'codex', promptTokens: 100, completionTokens: 20, model: 'gpt-5-served-2026-10-01',
    });
  });

  it.each([
    { label: 'a model-only observation', event: { type: 'usage', model: 'claude-sonnet-5-5' } },
    { label: 'a provider context observation with a model', event: { type: 'usage', contextSource: 'provider', contextWindow: 200000, model: 'claude-sonnet-5-5' } },
  ] as const)('projects $label as terminal usage with the model and no token counts (#1014)', async ({ event }) => {
    const adapter = new StubRuntimeAdapter('claude');
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent);
    const taskId = `terminal-model-only-${event.contextSource ?? 'none'}`;
    await startTask(runner, taskId, 'claude');
    const session = adapter.sessions[0]!;

    session.emit({ type: 'usage', inputTokens: 42 });
    session.emit(event);
    session.emit({ type: 'turn_end' });

    await vi.waitFor(() => expect(sent.some((item) => item.type === 'task.complete' && item.task_id === taskId)).toBe(true));
    const usage = terminal(sent, taskId, 'task.complete').payload.usage;
    expect(usage).toMatchObject({ runtime: 'claude', model: 'claude-sonnet-5-5', clientVersion: '0.6.0' });
    expect(usage && (Object.hasOwn(usage, 'promptTokens') || Object.hasOwn(usage, 'completionTokens'))).toBe(false);
  });

  it('preserves a final Claude observation on task.fail', async () => {
    const adapter = new StubRuntimeAdapter('claude');
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent);
    const taskId = 'terminal-fail-observed';
    await startTask(runner, taskId, 'claude');
    const session = adapter.sessions[0]!;

    session.emit({ type: 'usage', inputTokens: 42 });
    session.fail(new RuntimeExecutionFailure({
      phase: 'run', retry: 'non-retryable', reason: 'runtime ended with failure',
    }));

    await vi.waitFor(() => expect(sent.some((item) => item.type === 'task.fail' && item.task_id === taskId)).toBe(true));
    const failed = terminal(sent, taskId, 'task.fail');
    expect(failed.payload.usage).toMatchObject({ runtime: 'claude', promptTokens: 42, clientVersion: '0.6.0' });
    expect(failed.payload.usage && Object.hasOwn(failed.payload.usage, 'completionTokens')).toBe(false);
  });

  it('keeps a total-only Pi observation without inventing the prompt or completion counts', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent);
    const taskId = 'terminal-pi-unreadable-usage';
    await startTask(runner, taskId, 'pi');
    const session = adapter.sessions[0]!;

    // What `adapters/pi/events.ts` emits for an assistant message_end whose
    // usage block could not be read: the call is counted, with no tokens.
    session.emit({ type: 'usage', totalTokens: 9 });
    session.emit({ type: 'turn_end' });

    await vi.waitFor(() => expect(sent.some((item) => item.type === 'task.complete' && item.task_id === taskId)).toBe(true));
    const completed = terminal(sent, taskId, 'task.complete');
    expect(completed.payload.usage).toMatchObject({ stepGranularity: 'step', steps: [{ scope: 'root', totalTokens: 9 }] });
    expect(completed.payload.usage).not.toHaveProperty('promptTokens');
    expect(completed.payload.usage).not.toHaveProperty('completionTokens');
  });

  it('retains the first 256 Pi steps in order and marks truncation without freezing the last root summary', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent);
    const taskId = 'terminal-pi-truncated-steps';
    await startTask(runner, taskId, 'pi');
    const session = adapter.sessions[0]!;
    const steps = Array.from({ length: TERMINAL_INFERENCE_USAGE_MAX_STEPS }, (_, inputTokens) =>
      ({ scope: 'root' as const, inputTokens, cacheWriteInputTokens: 1 }));
    for (const { inputTokens, cacheWriteInputTokens } of steps) {
      session.emit({ type: 'usage', inputTokens, cacheWriteInputTokens });
    }
    session.emit({ type: 'usage', inputTokens: 999 });
    session.emit({ type: 'turn_end' });

    await vi.waitFor(() => expect(sent.some((item) => item.type === 'task.complete' && item.task_id === taskId)).toBe(true));
    expect(terminal(sent, taskId, 'task.complete').payload.usage).toMatchObject({
      promptTokens: 999, stepGranularity: 'step', steps, stepsTruncated: true,
    });
  });

  it('omits usage for a cancelled Pi task without a native usage observation', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent);
    const taskId = 'terminal-cancelled-pi';
    await startTask(runner, taskId, 'pi');

    await runner.handleEnvelope(createEnvelope('task.cancel', { reason: 'operator requested' }, { taskId, seq: 2 }));
    const cancelled = terminal(sent, taskId, 'task.cancelled');
    expect(cancelled.payload.usage).toBeUndefined();
  });

  it('keeps terminal usage omitted when no immutable release identity was composed', async () => {
    const adapter = new StubRuntimeAdapter('codex');
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent, false);
    const taskId = 'terminal-legacy-omission';
    await startTask(runner, taskId, 'codex');
    adapter.sessions[0]!.emit({ type: 'turn_end' });

    await vi.waitFor(() => expect(sent.some((item) => item.type === 'task.complete' && item.task_id === taskId)).toBe(true));
    const completed = terminal(sent, taskId, 'task.complete');
    expect(Object.hasOwn(completed.payload, 'usage')).toBe(false);
  });

  it('uses create-daemon’s U4a-frozen localAgentRelease.version, not a second identity source', async () => {
    const server = await TestServer.start();
    let daemon: Daemon | undefined;
    try {
      const adapter = new StubRuntimeAdapter('codex');
      daemon = createTestDaemonWithAdapters(
        { storage: { scratchRoot: testScratchRoot() },
          localAgentRelease: { version: '0.6.0' },
          productName: 'Terminal usage composition test',
          productId: 'terminal-usage-composition-test',
          serverUrl: server.url,
          agentHome: testAgentHomeConfig(),
          agentEgress: FRESH_DAEMON_EGRESS,
          storeDir: await tmpDir('byok-terminal-usage-daemon-store-'),
        },
        [adapter],
      );
      await daemon.pair('pairing-code');
      await daemon.start();
      const taskId = 'terminal-composition-release-identity';
      server.send(createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER,  instruction: 'finish', target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } } },
        { taskId, seq: server.nextSeq() },
      ));
      await server.waitFor((event) => event.type === 'task.started' && event.task_id === taskId);
      adapter.sessions[0]!.emit({ type: 'usage', inputTokens: 7, outputTokens: 3 });
      adapter.sessions[0]!.emit({ type: 'turn_end' });
      const completed = await server.waitFor((event) => event.type === 'task.complete' && event.task_id === taskId);
      expect(completed.type).toBe('task.complete');
      if (completed.type !== 'task.complete') throw new Error('expected task.complete');
      expect(completed.payload.usage).toMatchObject({ runtime: 'codex', clientVersion: '0.6.0' });
    } finally {
      await daemon?.stop();
      await server.close();
    }
  });
});
