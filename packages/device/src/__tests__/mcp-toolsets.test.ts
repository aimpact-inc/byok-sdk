import { freshTestAgentRef, testAgentHomeConfig, testAgentHomeDeps } from './fixtures/test-agent';
import { testScratchOwner, testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { CONFIGURED_TOOLSETS_MAX_ITEMS, type Envelope, createEnvelope } from '@byok-sdk/wire';
import { AgentHomeManager } from '../agent-home';
import { isAgentMemorySecureFilesystemAvailable } from '../daemon/agent-memory';
import { AgentSessionHandoffStore } from '../daemon/agent-session-handoff-store';
import { ApprovalRegistry } from '../daemon/approvals';
import type { BlobResolver } from '../daemon/blob-client';
import { type DaemonConfig } from '../daemon/create-daemon';
import { TaskRunner } from '../daemon/task-runner';
import { contextFor } from '../daemon/task-runner/context';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import { resolveMcpServers } from '../daemon/task-runner/mcp-contexts';
import {
  McpAuthorityError,
  MCP_TOOLSET_PROBE_ADMISSION_TIMEOUT_MS,
  probeMcpServer,
} from '../daemon/mcp-tools-probe';
import { McpToolsetRegistry, type McpToolsetConfigInput } from '../daemon/toolset-registry';
import {
  McpToolsetDefinitionRevisionConflictError,
  McpToolsetRevisionConflictError,
  McpToolsetValidationError,
  type McpToolsetValidationErrorCode,
} from '../daemon/toolset-registry';
import {
  type McpToolsetConfig,
  type McpToolsetObservation,
  type RuntimeAdapterPrepareInput,
  type RuntimeAdapterPrepareResult,
  type RuntimeCapabilities,
  type RuntimeOperationStartInput,
  freezeRuntimeAdapterDescriptor,
} from '@byok-sdk/runtime';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { observationOf } from '../../../runtime/src/__tests__/fixtures/mcp-observation';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';
import { AgentEgressController } from '../daemon/agent-egress-controller';
import { hostToolsetToken, reservedMcpContext, reservedMcpToken } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

// A sessionless v3 Agent offer is a fresh one in v4, and a fresh offer carries the egress policy.
const FRESH_OFFER = { session: { mode: 'fresh' as const }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY };

class HostApprovalAdapter extends StubRuntimeAdapter {
  override readonly descriptor = freezeRuntimeAdapterDescriptor({
    id: 'codex', selectionModes: ['device-default', 'subscription'], mcpToolApprovals: true,
    capabilities: { steer: false, resume: true, approvalInteractive: false, mcpToolsets: true },
  });
  readonly approvals: Array<RuntimeOperationStartInput['mcpToolApprovals']> = [];

  override async prepare(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> {
    const result = await super.prepare(input);
    if (result.kind === 'reject') return result;
    return { kind: 'prepared', operation: {
      ...result.operation,
      start: start => {
        this.approvals.push(start.mcpToolApprovals);
        return result.operation.start(start);
      },
    } };
  }
}

const MCP_CAPABLE: RuntimeCapabilities = {
  steer: false,
  resume: true,
  approvalInteractive: true,
  mcpToolsets: true,
};

const MCP_UNSUPPORTED: RuntimeCapabilities = {
  steer: false,
  resume: true,
  approvalInteractive: false,
};

const unusedBlobClient: BlobResolver = {
  resolveInstruction: async () => {
    throw new Error('not used');
  },
  uploadArtifact: async () => {
    throw new Error('not used');
  },
};

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * Stand in for the real `tools/list` handshake against a projected server.
 * These cases pin projection/freezing semantics with fixture command paths
 * that never exist on disk, so the observation is injected rather than
 * spawned — `host-toolset-mcp-e2e.test.ts` covers the real handshake end to end.
 */
const stubToolsProbe: NonNullable<TaskRunnerDeps['mcpToolsetToolsProbe']> =
  async (serverName) => observationOf({ [serverName]: ['find_leads'] })[serverName]!;

/** A server that completes no handshake at all — used to time the admission deadline. */
const SILENT_PROBE_FIXTURE = fileURLToPath(new URL('./fixtures/probe-mcp-server.mjs', import.meta.url));
/** Enough servers that a serial loop would be unmistakably slower than a concurrent one. */
const SILENT_SERVER_COUNT = 6;
/** Stands in for the production admission budget so the case stays fast. */
const SHORTENED_PROBE_TIMEOUT_MS = 700;

async function makeRunner(
  adapter: StubRuntimeAdapter | StubRuntimeAdapter[],
  sent: Envelope[],
  mcpToolsets?: ReadonlyMap<string, McpToolsetConfig>,
  getMcpToolsetSnapshot?: TaskRunnerDeps['getMcpToolsetSnapshot'],
  mcpToolsetToolsProbe: NonNullable<TaskRunnerDeps['mcpToolsetToolsProbe']> = stubToolsProbe,
  recordMcpToolsetObservedTools?: TaskRunnerDeps['recordMcpToolsetObservedTools'],
): Promise<TaskRunner> {
  const deps: TaskRunnerDeps = { advertisedHarnesses() { return testHarnesses(this.adapters); }, getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, advertisedCapabilities: advertiseEveryDeviceFlag, agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY, agentEgress: new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY }), scratchRoot: testScratchOwner(),
    mcpToolsetToolsProbe,
    ...(recordMcpToolsetObservedTools === undefined ? {} : { recordMcpToolsetObservedTools }),
    adapters: Array.isArray(adapter) ? adapter : [adapter],
    ...testAgentHomeDeps(),
    deviceId: 'device-1',
    send: (envelope) => sent.push(envelope),
    blobClient: unusedBlobClient,
    approvalRegistry: new ApprovalRegistry(),
    storeDir: 'unused-store-dir',
    productId: 'unused-product-id',
    getMcpToolsetSnapshot: getMcpToolsetSnapshot ?? (mcpToolsets === undefined ? undefined : () => ({ toolsets: mcpToolsets, definitionRevisions: new Map() })),
  };
  return new TaskRunner(deps);
}

describe('TaskRunner logical MCP toolset resolution', () => {
  it('freezes Host approvals before detection and reload affects only the next attempt without probing', async () => {
    const config = (approveTools: string[]) => ({ host: { mcpServers: { host: { command: '/opt/host-mcp', approveTools } } } });
    const registry = new McpToolsetRegistry(config(['read']));
    const adapter = new HostApprovalAdapter();
    const probe = vi.fn(stubToolsProbe);
    const sent: Envelope[] = [];
    vi.spyOn(adapter, 'detect').mockImplementationOnce(async () => {
      registry.reload(config(['read', 'write']), registry.status().revision);
      return { kind: 'available' };
    });
    const runner = await makeRunner(adapter, sent, undefined, () => registry.snapshot(), probe);
    try {
      for (const [index, taskId] of ['before-reload', 'after-reload'].entries()) {
        await runner.handleEnvelope(createEnvelope('task.offer', {
          agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x', target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } }, requiredToolsets: ['host'],
        }, { taskId, seq: index + 1 }));
      }
      expect(adapter.approvals).toEqual([{ host: ['read'] }, { host: ['read', 'write'] }]);
      expect(Object.isFrozen(adapter.approvals[0])).toBe(true);
      expect(Object.isFrozen(adapter.approvals[0]!.host)).toBe(true);
      expect(adapter.startCalls[0]!.ctx.mcpServers).toEqual({ host: { command: '/opt/host-mcp' } });
      expect(probe).not.toHaveBeenCalled();
      expect(sent.filter(e => e.type === 'task.claim')).toHaveLength(2);
    } finally {
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'before-reload', seq: 3 }));
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'after-reload', seq: 4 }));
    }
  });

  it('runs an explicitly selected runtime without the capability and projects no grant to it', async () => {
    const registry = new McpToolsetRegistry({ host: { mcpServers: { host: { command: '/opt/host-mcp', approveTools: ['read'] } } } });
    const adapter = new StubRuntimeAdapter('claude', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent, undefined, () => registry.snapshot());
    try {
      await runner.handleEnvelope(createEnvelope('task.offer', {
        agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x', target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } }, requiredToolsets: ['host'],
      }, { taskId: 'unsupported-approvals', seq: 1 }));
      expect(sent.some(e => e.type === 'task.decline')).toBe(false);
      expect(sent.filter(e => e.type === 'task.claim')).toHaveLength(1);
      expect(adapter.startCalls).toHaveLength(1);
      expect(adapter.startCalls[0]!.ctx.mcpServers).toEqual({ host: { command: '/opt/host-mcp' } });
      expect(adapter.startCalls[0]!.ctx.mcpToolApprovals).toBeUndefined();
    } finally {
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'unsupported-approvals', seq: 2 }));
    }
  });

  it('automatic runtime selection follows the preference order regardless of approveTools', async () => {
    const unsupported = new StubRuntimeAdapter('claude', { kind: 'available' }, MCP_CAPABLE);
    const supported = new HostApprovalAdapter();
    const registry = new McpToolsetRegistry({ host: { mcpServers: { host: { command: '/opt/host-mcp', approveTools: ['read'] } } } });
    const runner = await makeRunner([supported, unsupported], [], undefined, () => registry.snapshot());
    try {
      await runner.handleEnvelope(createEnvelope('task.offer', {
        target: { lane: 'auto' },
        agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x', requiredToolsets: ['host'],
      }, { taskId: 'automatic-approvals', seq: 1 }));
      expect(unsupported.startCalls).toHaveLength(1);
      expect(unsupported.startCalls[0]!.ctx.mcpToolApprovals).toBeUndefined();
      expect(supported.approvals).toEqual([]);
    } finally {
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'automatic-approvals', seq: 2 }));
    }
  });

  it('projects one toolset revision as a grant to Codex and as nothing to Claude', async () => {
    const registry = new McpToolsetRegistry({ host: { mcpServers: { host: { command: '/opt/host-mcp', approveTools: ['read'] } } } });
    const revision = registry.status().revision;
    const codex = new HostApprovalAdapter();
    const claude = new StubRuntimeAdapter('claude', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner([codex, claude], sent, undefined, () => registry.snapshot());
    try {
      for (const [index, runtime] of (['codex', 'claude'] as const).entries()) {
        await runner.handleEnvelope(createEnvelope('task.offer', {
          agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x', target: { lane: 'harness', harnessId: runtime, selection: { mode: 'device-default' } }, requiredToolsets: ['host'],
        }, { taskId: `shared-${runtime}`, seq: index + 1 }));
      }
      expect(registry.status().revision).toBe(revision);
      expect(sent.filter(e => e.type === 'task.claim')).toHaveLength(2);
      expect(codex.approvals).toEqual([{ host: ['read'] }]);
      expect(claude.startCalls).toHaveLength(1);
      expect(claude.startCalls[0]!.ctx.mcpServers).toEqual({ host: { command: '/opt/host-mcp' } });
      expect(claude.startCalls[0]!.ctx.mcpToolApprovals).toBeUndefined();
    } finally {
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'shared-codex', seq: 3 }));
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'shared-claude', seq: 4 }));
    }
  });

  it('resolves local server definitions into TaskContext and strips logical ids before adapter.start', async () => {
    const adapter = new StubRuntimeAdapter('claude', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(
      adapter,
      sent,
      new Map([
        [
          'acme',
          {
            mcpServers: {
              acme: { command: '/opt/acme/bin/mcp', args: ['--stdio'] },
            },
          },
        ],
      ]),
    );

    await runner.handleEnvelope(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER,
          instruction: 'find qualified leads',
          target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } },
          requiredToolsets: ['acme'],
        },
        { taskId: 'task-mcp-1', seq: 1 },
      ),
    );

    expect(sent.some((envelope) => envelope.type === 'task.claim')).toBe(true);
    expect(adapter.startCalls).toHaveLength(1);
    expect(adapter.startCalls[0]?.ctx.mcpServers).toEqual({
      acme: { command: '/opt/acme/bin/mcp', args: ['--stdio'] },
    });
    // The observed tool names travel beside the server definition; they are
    // the only names an adapter may pre-grant to a runtime.
    // Keyed by projected server name and carrying the registry's toolset id:
    // the observation the adapter receives says which toolset each server came
    // from, so no parallel map has to agree with it.
    expect(adapter.startCalls[0]?.ctx.mcpToolsetTools)
      .toEqual(observationOf({ acme: ['find_leads'] }, { toolsetId: 'acme' }));
    expect('requiredToolsets' in (adapter.startCalls[0]?.task ?? {})).toBe(false);
    expect(JSON.stringify(sent)).not.toContain('/opt/acme/bin/mcp');

    await runner.handleEnvelope(
      createEnvelope('task.cancel', { reason: 'test cleanup' }, { taskId: 'task-mcp-1', seq: 2 }),
    );
  });

  it('declines pre-claim when the registry or a requested id is missing', async () => {
    for (const registry of [undefined, new Map<string, McpToolsetConfig>()]) {
      const adapter = new StubRuntimeAdapter('claude', { kind: 'available' }, MCP_CAPABLE);
      const sent: Envelope[] = [];
      const runner = await makeRunner(adapter, sent, registry);
      await runner.handleEnvelope(
        createEnvelope(
          'task.offer',
          { agentRef: freshTestAgentRef(), ...FRESH_OFFER,
            instruction: 'x',
            target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } },
            requiredToolsets: ['acme'],
          },
          { taskId: `task-missing-${registry ? 'id' : 'registry'}`, seq: 1 },
        ),
      );
      expect(sent.some((envelope) => envelope.type === 'task.decline')).toBe(true);
      expect(sent.some((envelope) => envelope.type === 'task.claim')).toBe(false);
      expect(adapter.startCalls).toHaveLength(0);
    }
  });

  it('declines a Host connection before opening it when the adapter lacks the task gateway', async () => {
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const connect = vi.fn(async () => { throw new Error('must not connect'); });
    const registry = new McpToolsetRegistry({ docs: { mcpServers: { docs: { connectionId: 'binding-1' } } } },
      undefined, () => ({ connect, signal: new AbortController().signal }));
    const runner = await makeRunner(adapter, sent, undefined, () => registry.snapshot());
    try {
      await runner.handleEnvelope(createEnvelope('task.offer', {
        agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x',
        target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, requiredToolsets: ['docs'],
      }, { taskId: 'task-connection', seq: 1 }));
      expect(sent.find(envelope => envelope.type === 'task.decline')?.payload)
        .toMatchObject({ retryable: false, code: 'tool_authorization_unsupported' });
      expect(JSON.stringify(sent)).not.toContain('binding-1');
      expect(adapter.startCalls).toHaveLength(0);
      expect(connect).not.toHaveBeenCalled();
    } finally {
      await runner.shutdownActiveTasks('test teardown');
    }
  });

  it('declines a named runtime that cannot project MCP toolsets', async () => {
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_UNSUPPORTED);
    const sent: Envelope[] = [];
    const runner = await makeRunner(
      adapter,
      sent,
      new Map([['acme', { mcpServers: { acme: { command: '/opt/acme/mcp' } } }]]),
    );
    await runner.handleEnvelope(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, requiredToolsets: ['acme'] },
        { taskId: 'task-unsupported', seq: 1 },
      ),
    );
    const decline = sent.find((envelope) => envelope.type === 'task.decline');
    expect(decline?.payload).toMatchObject({ retryable: false });
    expect(adapter.startCalls).toHaveLength(0);
  });

  it('declines colliding MCP server names instead of choosing one by order', async () => {
    const adapter = new StubRuntimeAdapter('claude', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(
      adapter,
      sent,
      new Map([
        ['mail', { mcpServers: { acme: { command: '/opt/mail-mcp' } } }],
        ['social', { mcpServers: { acme: { command: '/opt/social-mcp' } } }],
      ]),
    );
    await runner.handleEnvelope(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER,
          instruction: 'x',
          target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } },
          requiredToolsets: ['mail', 'social'],
        },
        { taskId: 'task-collision', seq: 1 },
      ),
    );
    const decline = sent.find((envelope) => envelope.type === 'task.decline');
    expect(decline?.payload).toMatchObject({ retryable: true });
    expect(JSON.stringify(decline)).toMatch(/collide/i);
    expect(adapter.startCalls).toHaveLength(0);
  });

  it('declines pre-claim, retryably, when a projected toolset server cannot be observed', async () => {
    for (const probe of [
      async () => { throw new Error('server exited before handshake'); },
      async (serverName) => ({ ...observationOf({ [serverName]: [] })[serverName]!, tools: [] }),
    ] satisfies Array<NonNullable<TaskRunnerDeps['mcpToolsetToolsProbe']>>) {
      const adapter = new StubRuntimeAdapter('claude', { kind: 'available' }, MCP_CAPABLE);
      const sent: Envelope[] = [];
      const runner = await makeRunner(
        adapter,
        sent,
        new Map([['acme', { mcpServers: { acme: { command: '/opt/acme/bin/mcp' } } }]]),
        undefined,
        probe,
      );
      await runner.handleEnvelope(
        createEnvelope(
          'task.offer',
          { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x', target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } }, requiredToolsets: ['acme'] },
          { taskId: 'task-unobservable', seq: 1 },
        ),
      );
      const decline = sent.find((envelope) => envelope.type === 'task.decline');
      expect(decline?.payload).toMatchObject({ retryable: true });
      expect(JSON.stringify(decline)).toMatch(/could not be observed/);
      expect(sent.some((envelope) => envelope.type === 'task.claim')).toBe(false);
      expect(adapter.startCalls).toHaveLength(0);
    }
  });

  it('freezes the resolved projection per offer while later offers read a reloaded snapshot', async () => {
    const registry = new McpToolsetRegistry({
      acme: { mcpServers: { acme: { command: '/opt/acme/mcp-v1' } } },
    });
    const adapter = new StubRuntimeAdapter('claude', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent, undefined, () => registry.snapshot());

    await runner.handleEnvelope(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'first', target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } }, requiredToolsets: ['acme'] },
        { taskId: 'task-before-reload', seq: 1 },
      ),
    );
    const previousRevision = registry.status().revision;
    registry.reload(
      { acme: { mcpServers: { acme: { command: '/opt/acme/mcp-v2' } } } },
      previousRevision,
    );
    await runner.handleEnvelope(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'second', target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } }, requiredToolsets: ['acme'] },
        { taskId: 'task-after-reload', seq: 2 },
      ),
    );

    expect(adapter.startCalls[0]?.ctx.mcpServers).toEqual({ acme: { command: '/opt/acme/mcp-v1' } });
    expect(adapter.startCalls[1]?.ctx.mcpServers).toEqual({ acme: { command: '/opt/acme/mcp-v2' } });
    expect(adapter.startCalls[1]?.ctx.mcpToolsetTools)
      .toEqual(observationOf({ acme: ['find_leads'] }, { toolsetId: 'acme' }));

    await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'task-before-reload', seq: 3 }));
    await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'task-after-reload', seq: 4 }));
  });
});

describe('TaskRunner toolset tools/list probe — who pays for it, and for how long', () => {
  it('never observes for an adapter that declares it consumes no observation', async () => {
    // An adapter that binds no observed tool must not make an offer wait on a
    // `tools/list` handshake per projected server. The shipped claude and
    // codex adapters are in this shape; only pi binds observed tools. The
    // descriptor flag is the contract, so it is tested on its own.
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, {
      steer: true, resume: true, approvalInteractive: false, mcpToolsets: true,
    }, false);
    const sent: Envelope[] = [];
    const probe = vi.fn<NonNullable<TaskRunnerDeps['mcpToolsetToolsProbe']>>(stubToolsProbe);
    const runner = await makeRunner(
      adapter,
      sent,
      new Map([['acme', { mcpServers: { acme: { command: '/opt/acme/bin/mcp' } } }]]),
      undefined,
      probe,
    );
    await runner.handleEnvelope(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, requiredToolsets: ['acme'] },
        { taskId: 'task-pi-no-probe', seq: 1 },
      ),
    );

    expect(probe).not.toHaveBeenCalled();
    expect(sent.some((envelope) => envelope.type === 'task.claim')).toBe(true);
    expect(adapter.startCalls).toHaveLength(1);
    // The server is still projected; only the observation nothing consumes is absent.
    expect(adapter.startCalls[0]?.ctx.mcpServers).toEqual({ acme: { command: '/opt/acme/bin/mcp' } });
    expect(adapter.startCalls[0]?.ctx.mcpToolsetTools).toBeUndefined();

    await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'task-pi-no-probe', seq: 2 }));
  });

  it('declines permanently when a server reports an ungrantable tool name', async () => {
    // A retry would start the same configured command and get the same answer,
    // so a retryable decline here is an infinite re-offer loop.
    const adapter = new StubRuntimeAdapter('claude', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(
      adapter,
      sent,
      new Map([['acme', { mcpServers: { acme: { command: '/opt/acme/bin/mcp' } } }]]),
      undefined,
      async () => {
        throw new McpAuthorityError(
          'MCP toolset server "acme" tools/list reported an ungrantable tool name "evil,tool"',
        );
      },
    );
    await runner.handleEnvelope(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x', target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } }, requiredToolsets: ['acme'] },
        { taskId: 'task-ungrantable', seq: 1 },
      ),
    );

    const decline = sent.find((envelope) => envelope.type === 'task.decline');
    expect(decline?.payload).toMatchObject({ retryable: false });
    expect(JSON.stringify(decline)).toMatch(/acme/);
    expect(JSON.stringify(decline)).toMatch(/evil,tool/);
    expect(sent.some((envelope) => envelope.type === 'task.claim')).toBe(false);
    expect(adapter.startCalls).toHaveLength(0);
  });

  it('bounds admission by ONE shared deadline no matter how many servers never answer', async () => {
    const servers: Record<string, { command: string; args: string[] }> = {};
    for (let index = 0; index < SILENT_SERVER_COUNT; index += 1) {
      servers[`srv${index}`] = {
        command: process.execPath,
        args: [SILENT_PROBE_FIXTURE, JSON.stringify({ silent: true })],
      };
    }
    const adapter = new StubRuntimeAdapter('claude', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const budgets: Array<number | undefined> = [];
    const runner = await makeRunner(
      adapter,
      sent,
      new Map([['acme', { mcpServers: servers }]]),
      undefined,
      // Forwards to the REAL handshake, recording the budget the runner chose
      // and shortening it so the case stays fast. Concurrency, not the value
      // of the constant, is what the elapsed assertion below proves.
      async (serverName, server, options) => {
        budgets.push(options.timeoutMs);
        return probeMcpServer(serverName, server, { ...options, timeoutMs: SHORTENED_PROBE_TIMEOUT_MS });
      },
    );

    const startedAt = Date.now();
    await runner.handleEnvelope(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x', target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } }, requiredToolsets: ['acme'] },
        { taskId: 'task-probe-deadline', seq: 1 },
      ),
    );
    const elapsed = Date.now() - startedAt;

    // Every server got the one shared admission budget, not a per-server one.
    expect(budgets).toHaveLength(SILENT_SERVER_COUNT);
    expect(new Set(budgets)).toEqual(new Set([MCP_TOOLSET_PROBE_ADMISSION_TIMEOUT_MS]));
    // Serial probing would cost SILENT_SERVER_COUNT × the timeout; concurrent
    // probing costs one, plus process startup.
    expect(elapsed).toBeLessThan(SHORTENED_PROBE_TIMEOUT_MS * 3);
    const decline = sent.find((envelope) => envelope.type === 'task.decline');
    expect(decline?.payload).toMatchObject({ retryable: true });
    expect(JSON.stringify(decline)).toMatch(/could not be observed/);
    expect(sent.some((envelope) => envelope.type === 'task.claim')).toBe(false);
  }, 30_000);
});

describe('TaskRunner keeps each fully probed toolset\'s tool names', () => {
  it('records every toolset whose servers all answered, even when another toolset of the offer fails', async () => {
    const registry = new McpToolsetRegistry({
      docs: { mcpServers: { zeta: { command: '/opt/zeta-mcp' }, alpha: { command: '/opt/alpha-mcp' } } },
      partial: { mcpServers: { good: { command: '/opt/good-mcp' }, broken: { command: '/opt/broken-mcp' } } },
    });
    const tools: Record<string, readonly string[]> = { zeta: ['z_read', 'a_list'], alpha: ['search'], good: ['ok_tool'] };
    const probe: NonNullable<TaskRunnerDeps['mcpToolsetToolsProbe']> = async (serverName) => {
      if (serverName === 'broken') throw new Error('broken server');
      return observationOf({ [serverName]: tools[serverName]! })[serverName]!;
    };
    const sent: Envelope[] = [];
    const runner = await makeRunner(
      new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE), sent, undefined,
      () => registry.snapshot(), probe, (...args) => registry.recordObservedTools(...args),
    );
    await runner.handleEnvelope(createEnvelope('task.offer', {
      agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x',
      target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, requiredToolsets: ['docs', 'partial'],
    }, { taskId: 'task-observed-tools', seq: 1 }));
    expect(sent.some((envelope) => envelope.type === 'task.decline')).toBe(true);
    const rows = registry.status().toolsets;
    expect(rows.find((row) => row.id === 'docs')!.observedTools).toEqual({
      observedAt: expect.any(String),
      servers: { alpha: ['search'], zeta: ['a_list', 'z_read'] },
    });
    expect(Object.keys(rows.find((row) => row.id === 'docs')!.observedTools!.servers)).toEqual(['alpha', 'zeta']);
    // A partial list is never recorded, and no lifecycle state is invented.
    expect(rows.find((row) => row.id === 'partial')!.observedTools).toBeUndefined();
    expect(rows.find((row) => row.id === 'docs')!.observation).toBeUndefined();
  });
});

describe('McpToolsetRegistry atomic reload and explicit observation authority', () => {
  const original = {
    mail: { mcpServers: { gmail: { command: '/opt/gmail-mcp', args: ['--stdio'] } } },
    crm: { mcpServers: { acme: { command: '/opt/acme-mcp' } } },
  };

  it('keeps observed tool names apart from the Host lifecycle and drops them when the definition changes', () => {
    const registry = new McpToolsetRegistry(original, { widgets: { mcpServers: { widget: { command: process.execPath } } } });
    const crmRevision = () => registry.status().toolsets.find((row) => row.id === 'crm')!.definitionRevision;
    const crm = () => registry.status().toolsets.find((row) => row.id === 'crm')!;
    const at = '2026-08-21T15:00:00.000Z';

    registry.recordObservedTools('crm', crmRevision(), { acme: ['z_tool', 'a_tool'] }, at);
    expect(crm().observedTools).toEqual({ observedAt: at, servers: { acme: ['a_tool', 'z_tool'] } });
    expect(Object.isFrozen(crm().observedTools!.servers.acme)).toBe(true);
    expect(crm().observation).toBeUndefined();

    // A Host report neither clears nor rewrites them, and they never change the Host's state.
    registry.report('crm', crmRevision(), { state: 'degraded', observedAt: at, reasonCode: 'rate_limit' });
    registry.recordObservedTools('crm', crmRevision(), { acme: ['b_tool'] }, at);
    expect(crm()).toMatchObject({
      observation: { state: 'degraded', reasonCode: 'rate_limit' },
      observedTools: { servers: { acme: ['b_tool'] } },
    });

    // The per-task gateway records one server at a time.
    const twoServers = new McpToolsetRegistry({ docs: { mcpServers: { a: { command: '/opt/a-mcp' }, b: { command: '/opt/b-mcp' } } } });
    const docs = () => twoServers.status().toolsets[0]!;
    twoServers.recordObservedTools('docs', docs().definitionRevision, { a: ['read'] }, at);
    twoServers.recordObservedTools('docs', docs().definitionRevision, { b: ['search'] }, at);
    expect(docs().observedTools!.servers).toEqual({ a: ['read'], b: ['search'] });

    // A probe that raced a reload, or of a reserved toolset, records nothing.
    registry.recordObservedTools('crm', `sha256:${'0'.repeat(64)}`, { acme: ['stale'] }, at);
    registry.recordObservedTools('widgets', registry.snapshot().definitionRevisions.get('widgets')!, { widget: ['render'] }, at);
    expect(crm().observedTools!.servers).toEqual({ acme: ['b_tool'] });
    expect(registry.status().toolsets.find((row) => row.id === 'widgets')).toBeUndefined();

    // Changing another toolset keeps them; changing this one drops them.
    const kept = registry.reload({ ...original, mail: { mcpServers: { gmail: { command: '/opt/gmail-mcp-v2' } } } }, registry.status().revision);
    expect(kept.toolsets.find((row) => row.id === 'crm')!.observedTools!.servers).toEqual({ acme: ['b_tool'] });
    const changed = registry.reload({ ...original, crm: { mcpServers: { acme: { command: '/opt/acme-mcp-v2' } } } }, registry.status().revision);
    expect(changed.toolsets.find((row) => row.id === 'crm')!.observedTools).toBeUndefined();
  });

  it.each([
    ['toolset id', { widgets: original.mail }, 'mcp_toolset_invalid_config'],
    ['server name', { replacement: { mcpServers: { widget: { command: process.execPath } } } }, 'mcp_toolset_reserved_server'],
  ] as const)('refuses reserved %s overlaps at construction and atomically on reload', (_label, conflicting, code) => {
    const reserved = { widgets: { mcpServers: { widget: { command: process.execPath } } } };
    expect(() => new McpToolsetRegistry(conflicting, reserved)).toThrow(expect.objectContaining({ code }));
    const registry = new McpToolsetRegistry(original, reserved);
    const before = registry.status();
    expect(() => registry.reload(conflicting, before.revision)).toThrow(expect.objectContaining({ code }));
    expect(registry.status()).toEqual(before);
    expect(resolveMcpServers(['widgets'], registry.snapshot())).toMatchObject({
      ok: true, servers: reserved.widgets.mcpServers,
    });
  });

  it('uses a restart-stable content revision and keeps same-content reload idempotent', () => {
    const first = new McpToolsetRegistry(original);
    const reordered = new McpToolsetRegistry({ crm: original.crm, mail: original.mail });
    expect(reordered.status().revision).toBe(first.status().revision);

    const mailRevision = first.status().toolsets.find((row) => row.id === 'mail')!.definitionRevision;
    const declared = new McpToolsetRegistry({
      ...original,
      mail: { mcpServers: { gmail: { ...original.mail.mcpServers.gmail, taskContext: true } } },
    });
    expect(declared.status().toolsets.find((row) => row.id === 'mail')!.definitionRevision).not.toBe(mailRevision);
    first.report('mail', mailRevision, {
      state: 'ready',
      observedAt: '2026-08-21T15:00:00.000Z',
      version: '1.2.3',
    });
    const receipt = first.reload({ crm: original.crm, mail: original.mail }, first.status().revision);
    expect(receipt.changed).toBe(false);
    expect(receipt.toolsets.find((row) => row.id === 'mail')?.observation?.state).toBe('ready');
  });

  it('fails stale or invalid reload closed and clears only observations bound to changed definitions', () => {
    const registry = new McpToolsetRegistry(original);
    const mailRevision = registry.status().toolsets.find((row) => row.id === 'mail')!.definitionRevision;
    const crmRevision = registry.status().toolsets.find((row) => row.id === 'crm')!.definitionRevision;
    registry.report('mail', mailRevision, {
      state: 'degraded',
      observedAt: '2026-08-21T15:00:00.000Z',
      reasonCode: 'provider.timeout',
    });
    registry.report('crm', crmRevision, { state: 'ready', observedAt: '2026-08-21T15:00:01.000Z' });
    const before = registry.status();

    const staleReload = () => registry.reload({}, `sha256:${'f'.repeat(64)}`);
    expect(staleReload).toThrow(McpToolsetRevisionConflictError);
    expect(staleReload).toThrow(expect.objectContaining({ code: 'mcp_toolset_revision_conflict' }));
    expect(registry.status()).toEqual(before);
    expect(() =>
      registry.reload(
        { mail: { mcpServers: { gmail: { command: '/opt/gmail-mcp', env: { TOKEN: 'secret' } } } } } as never,
        before.revision,
      ),
    ).toThrow(/accepts only command, args, approveTools and taskContext/);
    expect(registry.status()).toEqual(before);

    const receipt = registry.reload(
      {
        mail: { mcpServers: { gmail: { command: '/opt/gmail-mcp-v2', args: ['--stdio'] } } },
        crm: original.crm,
      },
      before.revision,
    );
    expect(receipt.changed).toBe(true);
    expect(receipt.toolsets.find((row) => row.id === 'mail')?.observation).toBeUndefined();
    expect(receipt.toolsets.find((row) => row.id === 'crm')?.observation?.state).toBe('ready');
    const staleReport = () => registry.report('mail', mailRevision, {
      state: 'ready',
      observedAt: '2026-08-21T15:00:02.000Z',
    });
    expect(staleReport).toThrow(/definition revision conflict/);
    expect(staleReport).toThrow(expect.toSatisfy((error: unknown) =>
      error instanceof McpToolsetDefinitionRevisionConflictError
      && error.code === 'mcp_toolset_definition_revision_conflict',
    ));
    expect(JSON.stringify(receipt)).not.toMatch(/gmail-mcp|acme-mcp|--stdio|TOKEN|secret/);
  });

  it('rejects fabricated observations for unknown ids and bounds observation metadata', () => {
    const registry = new McpToolsetRegistry(original);
    expect(() => registry.report('unknown', `sha256:${'0'.repeat(64)}`, { state: 'ready', observedAt: '2026-08-21T15:00:00.000Z' })).toThrow(
      /unconfigured toolset/,
    );
    expect(() =>
      registry.report('mail', registry.status().toolsets.find((row) => row.id === 'mail')!.definitionRevision, {
        state: 'ready',
        observedAt: 'not-a-time',
      }),
    ).toThrow(/ISO timestamp/);
    expect(() =>
      registry.report('mail', registry.status().toolsets.find((row) => row.id === 'mail')!.definitionRevision, {
        state: 'crashed',
        observedAt: '2026-08-21T15:00:00.000Z',
        reasonCode: 'raw message with spaces',
      }),
    ).toThrow(/reasonCode/);
  });
});

describe('McpToolsetRegistry validation refusal codes', () => {
  const server = { command: path.resolve('fixture-mcp') };
  const definition = (configuredServer: unknown) => ({ crm: { mcpServers: { crm: configuredServer } } });
  const observation = { state: 'ready', observedAt: '2026-08-21T15:00:00.000Z' } as const;
  const validationError = (code: McpToolsetValidationErrorCode) => expect.toSatisfy(
    (error: unknown) => error instanceof McpToolsetValidationError && error.code === code,
  );

  it.each<[string, unknown, McpToolsetValidationErrorCode]>([
    ['registry shape', [], 'mcp_toolset_invalid_config'],
    ['toolset count', Object.fromEntries(Array.from(
      { length: CONFIGURED_TOOLSETS_MAX_ITEMS + 1 }, (_, i) => [`crm-${i}`, definition(server).crm],
    )), 'mcp_toolset_limit_exceeded'],
    ['toolset id', { CRM: definition(server).crm }, 'mcp_toolset_invalid_id'],
    ['toolset shape', { crm: null }, 'mcp_toolset_invalid_config'],
    ['unknown toolset field', { crm: { ...definition(server).crm, readOnly: true } }, 'mcp_toolset_forbidden_field'],
    ['server map shape', { crm: { mcpServers: [] } }, 'mcp_toolset_invalid_config'],
    ['server count', { crm: { mcpServers: {} } }, 'mcp_toolset_limit_exceeded'],
    ['server id', { crm: { mcpServers: { CRM: server } } }, 'mcp_toolset_invalid_server_name'],
    ['runtime server name', { crm: { mcpServers: { 'crm.probe': server } } }, 'mcp_toolset_invalid_server_name'],
    ['reserved server name', { crm: { mcpServers: { byokagentmessage: server } } }, 'mcp_toolset_reserved_server'],
    ['server shape', definition(null), 'mcp_toolset_invalid_config'],
    ['unknown server field', definition({ ...server, env: {} }), 'mcp_toolset_forbidden_field'],
    ['command shape', definition({ command: '' }), 'mcp_toolset_invalid_command'],
    ['option-like command', definition({ command: '-n' }), 'mcp_toolset_command_option_like'],
    ['relative command', definition({ command: './fixture-mcp' }), 'mcp_toolset_command_not_absolute'],
    ['args shape', definition({ ...server, args: '--stdio' }), 'mcp_toolset_invalid_args'],
    ['arg value', definition({ ...server, args: [''] }), 'mcp_toolset_invalid_args'],
    ['approveTools', definition({ ...server, approveTools: ['*'] }), 'mcp_toolset_invalid_approve_tools'],
    ['taskContext', definition({ ...server, taskContext: false }), 'mcp_toolset_invalid_config'],
  ])('reports a typed refusal for invalid %s', (_label, configured, code) => {
    const registry = new McpToolsetRegistry();
    expect(() => registry.reload(configured as McpToolsetConfigInput, registry.status().revision))
      .toThrow(validationError(code));
  });

  it('reports an invalid expected revision or an unknown toolset', () => {
    const registry = new McpToolsetRegistry();
    expect(() => registry.reload({}, 'invalid-revision'))
      .toThrow(validationError('mcp_toolset_invalid_expected_revision'));
    expect(() => registry.report('crm', registry.status().revision, observation))
      .toThrow(validationError('mcp_toolset_unknown_toolset'));
  });

  it.each<[string, unknown]>([
    ['shape', null],
    ['field', { ...observation, unexpected: true }],
    ['state', { ...observation, state: 'running' }],
    ['timestamp', { ...observation, observedAt: 'invalid' }],
    ['timestamp format', { ...observation, observedAt: '2026-08-21T15:00:00Z' }],
    ['version', { ...observation, version: '' }],
    ['reason code', { ...observation, reasonCode: 'invalid reason' }],
  ])('reports a typed refusal for an invalid observation %s', (_label, input) => {
    const registry = new McpToolsetRegistry({ crm: { mcpServers: { crm: server } } });
    const { definitionRevision } = registry.status().toolsets[0]!;
    expect(() => registry.report('crm', definitionRevision, input as McpToolsetObservation))
      .toThrow(validationError('mcp_toolset_invalid_observation'));
  });
});

describe('DaemonConfig.mcpToolsets local authority validation', () => {
  const baseConfig: DaemonConfig = {
    localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product',
    productId: 'test-product',
    serverUrl: 'http://localhost:3000',
    agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
  };

  it('accepts a bounded stdio definition', () => {
    expect(() =>
      createTestDaemonWithAdapters(
        {agentHome: testAgentHomeConfig(),  storage: { scratchRoot: testScratchRoot() },
          ...baseConfig,
          mcpToolsets: {
            acme: { mcpServers: { acme: { command: '/opt/acme/mcp', args: ['--stdio'] } } },
          },
        },
        [new StubRuntimeAdapter('claude', { kind: 'available' }, MCP_CAPABLE)],
      ),
    ).not.toThrow();
  });

  it('refuses a server name runtimes cannot express at daemon start', () => {
    expect(() =>
      createTestDaemonWithAdapters(
        {agentHome: testAgentHomeConfig(),  storage: { scratchRoot: testScratchRoot() },  ...baseConfig, mcpToolsets: { acme: { mcpServers: { 'acme.probe': { command: '/opt/acme/mcp' } } } } },
        [new StubRuntimeAdapter('codex', { kind: 'available' }, MCP_CAPABLE)],
      ),
    ).toThrow(/"acme\.probe", which cannot be expressed as a runtime MCP server name/);
  });

  it('rejects malformed ids, reserved names, and env/header fields synchronously', () => {
    const adapter = new StubRuntimeAdapter('claude', { kind: 'available' }, MCP_CAPABLE);
    expect(() =>
      createTestDaemonWithAdapters(
        {agentHome: testAgentHomeConfig(),  storage: { scratchRoot: testScratchRoot() },  ...baseConfig, mcpToolsets: { Acme: { mcpServers: { acme: { command: '/bin/true' } } } } },
        [adapter],
      ),
    ).toThrow(/invalid toolset id/);
    expect(() =>
      createTestDaemonWithAdapters(
        {agentHome: testAgentHomeConfig(),  storage: { scratchRoot: testScratchRoot() },
          ...baseConfig,
          mcpToolsets: {
            acme: { mcpServers: { byokagentmessage: { command: '/bin/true' } } },
          },
        },
        [adapter],
      ),
    ).toThrow(/reserved/);
    expect(() =>
      createTestDaemonWithAdapters(
        {agentHome: testAgentHomeConfig(),  storage: { scratchRoot: testScratchRoot() },
          ...baseConfig,
          mcpToolsets: {
            acme: {
              mcpServers: {
                acme: { command: '/bin/true', env: { TOKEN: 'must-not-be-forwarded' } },
              },
            },
          } as never,
        },
        [adapter],
      ),
    ).toThrow(/accepts only command, args, approveTools and taskContext/);
  });

  /**
   * Owner ruling (2026-09-15): every configured MCP server `command` is an
   * absolute path, refused at the registry rather than at one runtime. An
   * absolute path is not executor attestation — it only means the device named
   * a file instead of a PATH lookup performed in the child's environment.
   */
  it('refuses a non-absolute or option-like server command on every path that admits a definition', () => {
    const adapter = new StubRuntimeAdapter('claude', { kind: 'available' }, MCP_CAPABLE);
    const bare = { acme: { mcpServers: { acme: { command: 'acme-agent' } } } };
    const relative = { acme: { mcpServers: { acme: { command: './bin/acme-agent' } } } };
    const optionLike = { acme: { mcpServers: { acme: { command: '-n' } } } };

    // Writer 1: daemon construction, which is the only place `DaemonConfig`
    // reaches the registry.
    expect(() => createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(),  storage: { scratchRoot: testScratchRoot() },  ...baseConfig, mcpToolsets: bare }, [adapter]))
      .toThrow(/mcp_toolset_command_not_absolute/);
    expect(() => createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(),  storage: { scratchRoot: testScratchRoot() },  ...baseConfig, mcpToolsets: relative }, [adapter]))
      .toThrow(/mcp_toolset_command_not_absolute/);
    expect(() => createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(),  storage: { scratchRoot: testScratchRoot() },  ...baseConfig, mcpToolsets: optionLike }, [adapter]))
      .toThrow(/mcp_toolset_command_option_like/);

    // Writer 2: the registry's own constructor, reached directly by hosts that
    // build one themselves.
    expect(() => new McpToolsetRegistry(bare)).toThrow(/mcp_toolset_command_not_absolute/);
    expect(() => new McpToolsetRegistry(optionLike)).toThrow(/mcp_toolset_command_option_like/);

    // Writer 3: `reload`, the runtime update path — and it stays fail-closed,
    // leaving the previously admitted state untouched.
    const registry = new McpToolsetRegistry({
      acme: { mcpServers: { acme: { command: '/opt/acme/mcp' } } },
    });
    const before = registry.status();
    expect(() => registry.reload(bare, before.revision)).toThrow(/mcp_toolset_command_not_absolute/);
    expect(() => registry.reload(optionLike, before.revision)).toThrow(/mcp_toolset_command_option_like/);
    expect(registry.status()).toEqual(before);
    expect(registry.snapshot().toolsets.get('acme')?.mcpServers.acme).toMatchObject({ command: '/opt/acme/mcp' });
  });

  it('rejects rather than resolves, so no PATH lookup or normalization is attempted', () => {
    // `env` is on PATH on every box this suite runs on; a registry that
    // resolved would admit it by finding it, and the case would pass for the
    // wrong reason. It must be refused on shape alone.
    expect(() => new McpToolsetRegistry({ acme: { mcpServers: { acme: { command: 'env' } } } }))
      .toThrow(/mcp_toolset_command_not_absolute/);
    // A non-absolute spelling that WOULD normalize to an absolute path is
    // refused too: normalizing here would be this module inventing a second
    // authority over what the operator wrote.
    expect(() => new McpToolsetRegistry({
      acme: { mcpServers: { acme: { command: 'opt/../opt/acme/mcp' } } },
    })).toThrow(/mcp_toolset_command_not_absolute/);
  });
});

/**
 * The rule is one rule for all three runtimes: a refused definition is refused
 * before anything downstream of the registry — the admission `tools/list` probe,
 * the claim, and every adapter's `start()` — can act on it, so no adapter
 * decides whether the operator's command was acceptable.
 */
describe('absolute toolset command, consistently across every runtime', () => {
  const baseConfig: DaemonConfig = {
    localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product',
    productId: 'test-product',
    serverUrl: 'http://localhost:3000',
    agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
  };
  const configured = { acme: { mcpServers: { acme: { command: 'acme-agent' } } } };

  it('never probes, claims or starts a toolset whose command the registry refused, on pi, codex or claude', async () => {
    for (const runtime of ['pi', 'codex', 'claude'] as const) {
      const adapter = new StubRuntimeAdapter(runtime, { kind: 'available' }, MCP_CAPABLE);
      expect(() => createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(),  storage: { scratchRoot: testScratchRoot() },  ...baseConfig, mcpToolsets: configured }, [adapter]))
        .toThrow(/mcp_toolset_command_not_absolute/);

      // A daemon that refused the definition holds no snapshot carrying it, so
      // an offer requiring it reaches the runner as an unconfigured id.
      const sent: Envelope[] = [];
      const probe = vi.fn(stubToolsProbe);
      const runner = await makeRunner(adapter, sent, new Map<string, McpToolsetConfig>(), undefined, probe);
      await runner.handleEnvelope(
        createEnvelope(
          'task.offer',
          { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x', target: { lane: 'harness', harnessId: runtime, selection: { mode: 'device-default' } }, requiredToolsets: ['acme'] },
          { taskId: `task-refused-${runtime}`, seq: 1 },
        ),
      );

      expect(probe).not.toHaveBeenCalled();
      expect(adapter.startCalls).toHaveLength(0);
      expect(sent.some((envelope) => envelope.type === 'task.claim')).toBe(false);
      expect(sent.some((envelope) => envelope.type === 'task.decline')).toBe(true);
    }
  });
});

/**
 * Contract §8.1: the daemon's own context nonce, in a private file appended to
 * each admitted host toolset server's argv and to nothing else.
 *
 * These cases pin the INJECTION half of the task lane. The eight fail-closed
 * gates a nonce then passes through live in `task-assertion-broker.test.ts`;
 * what matters here is that the value the child receives is exactly the value
 * the daemon's registry will recognize, that each `(task, server)` gets its
 * own, and that a host's registry still cannot supply one of its own.
 */
describe('DaemonConfig.mcpToolsets field set', () => {
  const servers = { mcpServers: { acme: { command: '/opt/acme/mcp' } } };

  it.each(['mutationTools', 'readOnlyTools', 'exposure'])('rejects the unknown toolset field %s', (field) => {
    expect(() => new McpToolsetRegistry({
      acme: { ...servers, [field]: { acme: ['find_leads'] } } as never,
    })).toThrow(/accepts only mcpServers/);
  });

  it.each([
    ['a dotted name', 'acme.probe'],
    ['a name longer than 64 characters', `s${'x'.repeat(64)}`],
  ])('refuses %s for a server, because runtimes interpolate it into config keys and tool names', (_label, serverName) => {
    expect(() => new McpToolsetRegistry({
      acme: { mcpServers: { [serverName]: { command: '/opt/acme/mcp' } } },
    })).toThrow(/cannot be expressed as a runtime MCP server name/);
  });
});

describe('TaskRunner host toolset context nonce injection', () => {
  const itWithMemoryMcp = isAgentMemorySecureFilesystemAvailable(true) ? it : it.skip;

  async function agentRunner(
    adapter: StubRuntimeAdapter,
    sent: Envelope[],
    mcpToolsets: ReadonlyMap<string, McpToolsetConfig>,
    extra: Partial<TaskRunnerDeps> = {},
  ): Promise<TaskRunner> {
    const storeDir = await tmpDir('byok-host-toolset-store-');
    const registry = new McpToolsetRegistry(Object.fromEntries(mcpToolsets));
    const deps: TaskRunnerDeps = { advertisedHarnesses() { return testHarnesses(this.adapters); }, getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, advertisedCapabilities: advertiseEveryDeviceFlag, agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY, agentEgress: new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY }), scratchRoot: testScratchOwner(),
      mcpToolsetToolsProbe: stubToolsProbe,
      adapters: [adapter],
      agentHome: new AgentHomeManager({ hostStorageRoot: await tmpDir('byok-host-toolset-home-') }),
      agentSessionHandoffs: new AgentSessionHandoffStore(),
      deviceId: 'device-host-toolset',
      send: (envelope) => sent.push(envelope),
      blobClient: unusedBlobClient,
      approvalRegistry: new ApprovalRegistry(),
      storeDir,
      productId: 'host-toolset-product',
      tenantId: 'tenant-host-toolset',
      getMcpToolsetSnapshot: () => registry.snapshot(),
      // Contract §8.1's capability gate, open unless a case closes it via
      // `extra`. These cases are about WHAT is injected once the lane is open;
      // the gate itself gets its own case at the end of this block.
      hostTaskContextAvailable: () => true,
      ...extra,
    };
    return new TaskRunner(deps);
  }

  const twoToolsets = new Map<string, McpToolsetConfig>([
    ['acme.read.v1', { mcpServers: { acmeread: { command: '/opt/acme/read', args: ['--stdio'], taskContext: true } } }],
    ['acme.propose.v1', { mcpServers: { acmepropose: { command: '/opt/acme/propose', taskContext: true } } }],
  ]);

  async function offerAgentTask(runner: TaskRunner, taskId: string, requiredToolsets: string[]): Promise<void> {
    await runner.handleEnvelope(
      createEnvelope(
        'task.offer',
        {
          instruction: 'qualify the inbound lead',
          target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
          agentRef: { agentId: 'acme-agent', profileRevision: 'profile-rev-1' },
          session: { mode: 'fresh' },
          egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
          requiredToolsets,
        },
        { taskId, seq: 1 },
      ),
    );
  }

  it('gives each declared server its own nonce, bound to that server\'s frozen toolset id', async () => {
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const probe = vi.fn(stubToolsProbe);
    const runner = await agentRunner(adapter, sent, twoToolsets, { mcpToolsetToolsProbe: probe });

    await offerAgentTask(runner, 'task-host-toolset', ['acme.read.v1', 'acme.propose.v1']);

    expect(probe).toHaveBeenCalledWith('acmeread', { command: '/opt/acme/read', args: ['--stdio'] }, expect.anything());
    const servers = adapter.startCalls[0]?.ctx.mcpServers ?? {};
    const readToken = hostToolsetToken(servers.acmeread);
    const proposeToken = hostToolsetToken(servers.acmepropose);
    expect(readToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(proposeToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(readToken).not.toBe(proposeToken);

    // The injected value IS the registry key, and the registry — not the
    // caller, and not the server name — supplies the claims.
    expect(runner.hostToolsetContext(readToken!)).toEqual({
      status: 'active',
      taskId: 'task-host-toolset',
      agentRef: { agentId: 'acme-agent', profileRevision: 'profile-rev-1' },
      toolsetId: 'acme.read.v1',
    });
    expect(runner.hostToolsetContext(proposeToken!)).toMatchObject({ toolsetId: 'acme.propose.v1' });
    expect(runner.hostToolsetContext('not-a-nonce')).toEqual({ status: 'unknown' });

    // The argv the host configured is kept and the context file comes last.
    // What a child needs to dial this daemon travels with the nonce in that file.
    const acmeread = servers.acmeread;
    if (!acmeread || 'url' in acmeread) throw new Error('expected stdio acmeread');
    expect(acmeread.command).toBe('/opt/acme/read');
    expect(acmeread.args).toEqual(['--stdio', expect.stringContaining('host-toolset-')]);
    expect(acmeread.env).toBeUndefined();
    expect(servers.acmeread).not.toHaveProperty('taskContext');
    expect(reservedMcpContext(servers.acmeread).productId).toBe('host-toolset-product');
    // The nonce never leaves this device: nothing sent to the server carries it.
    expect(JSON.stringify(sent)).not.toContain(readToken);
    expect(JSON.stringify(sent)).not.toContain(proposeToken);

    adapter.sessions[0]?.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(runner.activeTaskCount).toBe(0));
  });

  it('launches an undeclared server with configured argv and creates no context', async () => {
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const server = { command: '/opt/acme/read', args: ['--stdio', '--read-only'] };
    const probe = vi.fn(stubToolsProbe);
    const scratchRoot = testScratchOwner();
    const runner = await agentRunner(adapter, [], new Map([
      ['acme.read.v1', { mcpServers: { acmeread: server } }],
    ]), { mcpToolsetToolsProbe: probe, scratchRoot });

    await offerAgentTask(runner, 'task-no-context', ['acme.read.v1']);

    expect(probe).toHaveBeenCalledExactlyOnceWith('acmeread', server, expect.anything());
    expect(adapter.startCalls[0]?.ctx.mcpServers?.acmeread).toEqual(server);
    expect((await fs.readdir(scratchRoot.root, { recursive: true })).some(file => file.includes('host-toolset-'))).toBe(false);
    expect(contextFor(runner).hostToolsetContextTokensByTask.has('task-no-context')).toBe(false);

    adapter.sessions[0]?.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(runner.activeTaskCount).toBe(0));
  });

  itWithMemoryMcp('never injects the host toolset nonce into an SDK-reserved server', async () => {
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE, false);
    const sent: Envelope[] = [];
    const runner = await agentRunner(adapter, sent, twoToolsets, {
      agentMemoryMcpBin: { command: 'node', args: ['memory-mcp.js'] },
      ...(process.platform === 'darwin' ? { resolveAgentMemoryFilesystemHelperBin: () => '/opt/byok-agent-memory-fs' } : {}),
    });

    await offerAgentTask(runner, 'task-reserved-clean', ['acme.read.v1']);

    const servers = adapter.startCalls[0]?.ctx.mcpServers ?? {};
    expect(servers.byokagentmemory).toBeDefined();
    // The memory lane has its own context token and its own authority; the
    // toolset nonce is not a general-purpose daemon credential.
    expect(hostToolsetToken(servers.byokagentmemory)).toBeUndefined();
    expect(reservedMcpToken(servers.byokagentmemory)).toBeDefined();
    expect(hostToolsetToken(servers.acmeread)).toMatch(/^[A-Za-z0-9_-]{43}$/);

    adapter.sessions[0]?.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(runner.activeTaskCount).toBe(0));
  });

  it('injects no nonce at all when the task lane capability is undeclared (§8.1/§8.3)', async () => {
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE, false);
    const sent: Envelope[] = [];
    const runner = await agentRunner(adapter, sent, twoToolsets, { hostTaskContextAvailable: () => false });

    await offerAgentTask(runner, 'task-no-capability', ['acme.read.v1', 'acme.propose.v1']);

    const servers = adapter.startCalls[0]?.ctx.mcpServers ?? {};
    // The servers still run — an undeclared task lane withdraws tool AUTHORITY,
    // it does not silently drop the toolset the offer asked for.
    expect(Object.keys(servers).sort()).toEqual(['acmepropose', 'acmeread']);
    expect(hostToolsetToken(servers.acmeread)).toBeUndefined();
    expect(hostToolsetToken(servers.acmepropose)).toBeUndefined();
    // Declared servers still receive a path that names no file.
    const acmeread = servers.acmeread;
    expect(acmeread && !('url' in acmeread) ? acmeread.args : undefined).toEqual(['--stdio', expect.stringContaining('host-toolset-')]);
  });

  it('treats an absent capability hook as undeclared rather than as permission', async () => {
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE, false);
    const sent: Envelope[] = [];
    // `undefined`, not `() => false`: a runner nobody told about the gate has
    // not been told the gate is open. §8.1 leaves no fallback for it to take.
    const runner = await agentRunner(adapter, sent, twoToolsets, { hostTaskContextAvailable: undefined });

    await offerAgentTask(runner, 'task-absent-hook', ['acme.read.v1']);

    const servers = adapter.startCalls[0]?.ctx.mcpServers ?? {};
    expect(hostToolsetToken(servers.acmeread)).toBeUndefined();
  });

  it('still refuses a host toolset registry that supplies its own env, nonce name included', () => {
    expect(
      () =>
        new McpToolsetRegistry({
          'acme.read.v1': {
            mcpServers: {
              acmeread: { command: '/opt/acme/read', env: { FORGED_CONTEXT: 'forged' } },
            },
          },
        } as never),
    ).toThrow(/accepts only command, args, approveTools and taskContext/);
  });
});
