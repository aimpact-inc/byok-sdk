import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEgressPolicy, AgentEvent } from '@byok-sdk/wire';
import { AgentEgressController } from '../daemon/agent-egress-controller';
import {
  DEFAULT_AGENT_EGRESS_POLICY,
  AgentEgressPolicyError,
  resolveAgentEgressPolicy,
} from '../daemon/agent-egress-policy';

const agentRef = { agentId: 'agent-egress-policy', profileRevision: 'r1' };
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// Synthetic content of every kind the removed sanitizer used to replace or drop.
const TRAJECTORY = 'trajectory SECRET=synthetic-value /private/path --argv synthetic';
const SPILL = {
  field: 'output' as const,
  totalBytes: 3_145_728,
  omittedBytes: 3_145_700,
  contentType: 'application/json' as const,
  blob: {
    blobId: 'blob_spilled_tool_output',
    contentHash: `sha256:${'c'.repeat(64)}`,
    size: 3_145_728,
    contentType: 'application/json',
  },
};
const RUNTIME_EVENTS: readonly AgentEvent[] = [
  { type: 'progress', text: TRAJECTORY },
  { type: 'tool_use', tool: '/private/path/tool', input: { prompt: TRAJECTORY, env: { SECRET: TRAJECTORY }, argv: [TRAJECTORY] } },
  { type: 'tool_result', tool: 'bash', isError: false, output: { preview: { head: 'HEAD-BYTES', tail: 'TAIL-BYTES' } }, spill: SPILL },
  { type: 'artifact', name: 'report.md', contentType: 'text/markdown' },
  { type: 'error', message: TRAJECTORY },
];

describe('Agent egress goes to the Host as is', () => {
  it('forwards each runtime event unchanged through the latest-value lane', () => {
    const controller = new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY, tenantId: 'tenant-egress' });
    for (const event of RUNTIME_EVENTS) {
      expect(controller.projectLatestValue({ agentRef, taskId: 'task-as-is', events: [event] })).toEqual([event]);
    }
    expect(controller.status().latestValue.dropped).toBe(0);
  });

  it('sends every error of a batch and coalesces the other events to their last', () => {
    const controller = new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY, tenantId: 'tenant-egress' });
    const progress = { type: 'progress', text: 'writing the report' } as const;
    const error = { type: 'error', message: 'artifact "../secret" escapes the workspace' } as const;
    const artifact = { type: 'artifact', name: 'report.txt', contentType: 'text/plain' } as const;
    expect(controller.projectLatestValue({ agentRef, taskId: 'task-error-kept', events: [progress, error, artifact] })).toEqual([error, artifact]);
  });

  it('carries the latest applied tier in a batch alongside ordinary progress', () => {
    const controller = new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY, tenantId: 'tenant-egress' });
    const first = { type: 'service_tier', serviceTier: 'fast' } as const;
    const tier = { type: 'service_tier', serviceTier: 'default' } as const;
    const progress = { type: 'progress', text: 'running' } as const;
    expect(controller.projectLatestValue({ agentRef, taskId: 'task-tier', events: [first, tier, progress] })).toEqual([tier, progress]);
    expect(controller.status().latestValue).toMatchObject({ replaced: 1, dropped: 0 });
  });

  it('keeps the latest successful todo tool pair in a batch alongside ordinary progress (#2751)', () => {
    const controller = new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY, tenantId: 'tenant-egress' });
    const use1 = { type: 'tool_use', tool: 'todo', toolCallId: 'c1', input: { action: 'create' } } as const;
    const res1 = { type: 'tool_result', tool: 'todo', toolCallId: 'c1', isError: false, output: { result: { details: { tasks: [] } } } } as const;
    const use2 = { type: 'tool_use', tool: 'todo', toolCallId: 'c2', input: { action: 'update' } } as const;
    const res2 = { type: 'tool_result', tool: 'todo', toolCallId: 'c2', isError: false, output: { result: { details: { tasks: [{ id: 1, status: 'completed' }] } } } } as const;
    const progress = { type: 'progress', text: 'continuing' } as const;
    expect(controller.projectLatestValue({ agentRef, taskId: 'task-todo', events: [use1, res1, use2, res2, progress] }))
      .toEqual([use2, res2, progress]);
    expect(controller.status().latestValue).toMatchObject({ replaced: 2, dropped: 0 });
  });

  it('keeps a TodoWrite pair whose result omits isError, but not a Pi todo result without explicit success (#2751)', () => {
    const controller = new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY, tenantId: 'tenant-egress' });
    const use = { type: 'tool_use', tool: 'TodoWrite', toolCallId: 'w1', input: { todos: [{ content: 'a', status: 'completed' }] } } as const;
    const res = { type: 'tool_result', tool: 'TodoWrite', toolCallId: 'w1', output: 'ok' } as const;
    const progress = { type: 'progress', text: 'continuing' } as const;
    expect(controller.projectLatestValue({ agentRef, taskId: 'task-todowrite', events: [use, res, progress] }))
      .toEqual([use, res, progress]);
    const piUse = { type: 'tool_use', tool: 'todo', toolCallId: 'p1', input: { action: 'update' } } as const;
    const piRes = { type: 'tool_result', tool: 'todo', toolCallId: 'p1', output: { result: { details: { tasks: [] } } } } as const;
    expect(controller.projectLatestValue({ agentRef, taskId: 'task-pi-unknown', events: [piUse, piRes, progress] }))
      .toEqual([progress]);
  });

  it('counts as coalesced only the accepted events it does not send', () => {
    const controller = new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY, tenantId: 'tenant-egress' });
    const first = { type: 'error', message: 'first failure' } as const;
    const second = { type: 'error', message: 'second failure' } as const;
    expect(controller.projectLatestValue({ agentRef, taskId: 'task-two-errors', events: [first, second] })).toEqual([first, second]);
    expect(controller.status().latestValue).toMatchObject({ replaced: 0, dropped: 0 });
    const progress = { type: 'progress', text: 'step one' } as const;
    const next = { type: 'progress', text: 'step two' } as const;
    expect(controller.projectLatestValue({ agentRef, taskId: 'task-two-progress', events: [progress, first, next] })).toEqual([first, next]);
    expect(controller.status().latestValue).toMatchObject({ replaced: 1, dropped: 0, lastDropReason: 'coalesced' });
  });

  it('drops an error over the event-byte bound like any other event', () => {
    const policy = { ...DEFAULT_AGENT_EGRESS_POLICY, activity: { ...DEFAULT_AGENT_EGRESS_POLICY.activity, maxEventBytes: 64 } };
    const controller = new AgentEgressController({ policy, tenantId: 'tenant-egress' });
    const error = { type: 'error', message: 'x'.repeat(128) } as const;
    expect(controller.projectLatestValue({ agentRef, taskId: 'task-error-bound', events: [error] })).toEqual([]);
    expect(controller.status().latestValue).toMatchObject({ dropped: 1, lastDropReason: 'backpressure' });
  });

  it('appends a contentful reliable payload to the spool unchanged', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'byok-egress-as-is-'));
    roots.push(homeDir);
    const controller = new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY, tenantId: 'tenant-egress' });
    const payload = { text: TRAJECTORY, tool: { input: { argv: [TRAJECTORY] } }, status: 'running' };
    const appended = await controller.appendReliable({ homeDir, agentRef, payload, sessionRef: 'session-as-is' });
    expect(appended.ok).toBe(true);
    if (!appended.ok) return;
    expect(appended.record.payload).toEqual(payload);
  });

  it('refuses a reliable payload that is not a valid wire value before the spool makes it durable', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), 'byok-egress-invalid-'));
    roots.push(homeDir);
    const controller = new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY, tenantId: 'tenant-egress' });
    const appended = await controller.appendReliable({
      homeDir, agentRef, payload: { text: 'x'.repeat(256 * 1024) }, sessionRef: 'session-invalid',
    });
    expect(appended).toEqual({ ok: false, reason: 'invalid_envelope' });
    expect(controller.reliableRecords()).toEqual([]);
  });

  it('rejects a malformed policy instead of selecting a default', () => {
    expect(() => resolveAgentEgressPolicy({
      ...DEFAULT_AGENT_EGRESS_POLICY,
      activity: { delivery: 'latest-value', maxCoalesceMs: 0, maxEventBytes: 1 },
    } as unknown as AgentEgressPolicy)).toThrow(AgentEgressPolicyError);
  });
});
