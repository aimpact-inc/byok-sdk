import { testScratchOwner, testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { createTestDaemonWithAdapters } from './fixtures/test-device';
import { TestServer } from './fixtures/test-server';
import { McpToolsetRegistry } from '../daemon/toolset-registry';
import * as mcpProbe from '../daemon/mcp-tools-probe';
import * as piInputPreparation from '../../../worker/src/adapters/pi/input-preparation';
import { mapPiMessageToAgentEvent } from '../../../worker/src/adapters/pi/events.js';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type Envelope,
  type InputPreparationOfferBinding,
  type TaskOfferPlainPayload,
  createEnvelope,
} from '@byok-sdk/wire';
import { type PreparedOfferDeclineCode } from '@byok-sdk/wire/internal';
import { TaskOfferPlainPayloadSchema } from '../../../wire/src/messages-task-offer.js';
import { AgentHomeManager } from '../agent-home';
import { AgentSessionHandoffStore } from '../daemon/agent-session-handoff-store';
import { ApprovalRegistry } from '../daemon/approvals';
import type { BlobResolver } from '../daemon/blob-client';
import { testRuntimeEnv } from './fixtures/runtime-env';
import { TaskRunner } from '../daemon/task-runner';
import { contextFor } from '../daemon/task-runner/context';
import * as taskRunnerMcpContexts from '../daemon/task-runner/mcp-contexts';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import { PREPARED_CONTEXT_OVERFLOW_REASON_PREFIX, PREPARED_USAGE_UNAVAILABLE_REASON_PREFIX } from '@byok-sdk/kernel/internal';
import { RESULT_NOT_SUBMITTED_REASON_PREFIX } from '../daemon/task-runner/result-reason-prefixes';
import {
  InputPreparationStore,
  type CounterReservationInput,
  type InputPreparationArtifact,
} from '../daemon/input-preparation-store';
import { SUPPORTED_PREPARED_COMPILER_VERSION } from '@byok-sdk/runtime/internal';
import { createPreparedToolSurfaceAssembler, fingerprintPreparedToolSurface } from '../daemon/prepared-tool-surface';
import { admitPreparedOffer } from '../daemon/prepared-offer-admission';
import { type PreparedAgentMemoryState } from '@byok-sdk/runtime';
import { preparedMemoryProjection } from '@byok-sdk/runtime/internal';
import * as preparedAgentMemory from '../daemon/observe-prepared-memory';
import * as agentMemory from '../daemon/agent-memory';
import { createInputPreparationService } from '../daemon/input-preparation-service';
import {
  type InputPreparationModelV1,
  type InputPreparationRuntimeIdentityV1,
  validateInputPreparationLimits,
} from '@byok-sdk/runtime';
import {
  INPUT_PREPARATION_ARTIFACT_FORMAT,
  INPUT_PREPARATION_VERSION,
  type InputPreparationAccountingPolicyRefV1,
  type InputPreparationArtifactSummaryV1,
  type InputPreparationBindingV1,
  type InputPreparationCounterEvidenceV1,
  inputPreparationRuntimeIdentityString,
  preparedToolBindingDigest,
} from '@byok-sdk/runtime/internal';
import type { McpToolsetConfig, RuntimeCapabilities } from '@byok-sdk/runtime';
import { RuntimeDisposalFailure } from '@byok-sdk/platform';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { observationOf } from '../../../runtime/src/__tests__/fixtures/mcp-observation';
import { validatePreparedAgentMemoryObservation } from '@byok-sdk/runtime/internal';
import { AGENT_MEMORY_MCP_SERVER_INFO, AGENT_MEMORY_TOOLS } from '../agent-memory/mcp-server';
import { AGENT_MEMORY_MCP_SERVER_NAME } from '@byok-sdk/runtime/internal';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { FRESH_OFFER } from './fixtures/fresh-offer';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';
import { reservedMcpContext, reservedMcpToken } from '../../../platform/src/__tests__/fixtures/execution-scratch';

/**
 * The prepared `task.offer` end to end through the real `TaskRunner`, the real
 * durable `InputPreparationStore`, and the real digest functions both sides
 * compute with.
 *
 * Nothing about the counted record is faked into agreement: the fixture below
 * builds it the way a preparation builds it — same
 * `fingerprintPreparedToolSurface`, same
 * `preparedToolBindingDigest` — and every mismatch case perturbs exactly ONE of
 * those inputs. A test that hard-coded the digests would pass forever after a
 * formula change, which is the one thing this lane cannot afford.
 *
 * The properties under test:
 *
 * - The pin lands strictly BEFORE the claim, asserted as an order on the same
 *   connection spy the claim goes out on.
 * - Two runners racing one reference produce exactly one claim; the loser sends
 *   a decline and dispatches nothing.
 * - Every compared item declines with its own reason, claims nothing and pins
 *   nothing.
 * - A missing record, and a record that is not ready, decline by name.
 * - A replay after the pin reads back the same pin rather than taking a second.
 * - An ordinary `task.offer` (no `preparation`) is untouched.
 */

const MCP_CAPABLE: RuntimeCapabilities = {
  preparedLane: true,
  steer: false,
  resume: true,
  approvalInteractive: true,
  mcpToolsets: true,
};

const unusedBlobClient: BlobResolver = {
  resolveInstruction: async () => { throw new Error('not used'); },
  uploadArtifact: async () => { throw new Error('not used'); },
};

const AGENT_REF = { agentId: 'agent-prepared-1', profileRevision: 'profile-rev-1' } as const;
const SUMMARY_SELECTION = { mode: 'result-document' as const, contract: 'test.internal-summary.v1', schema: {
  type: 'object' as const, additionalProperties: false as const, required: ['schemaVersion', 'text'],
  properties: { schemaVersion: { const: 'test.internal-summary.v1' }, text: { type: 'string' as const } },
} };
const DEVICE_ID = 'device-prepared-1';
const SCOPE_ID = 'scope-prepared-1';
const REQUEST_ID = 'prep-request-1';
const REQUEST_DIGEST = 'request-digest-1';
const ENVELOPE_DIGEST = 'envelope-digest-1';

const TOOL_MANIFEST_DIGEST = 'tool-manifest-digest-1';
const POLICY_REVISION = 'limits-policy-r1';
const TOOLSET_ID = 'team';
const SERVER_NAME = 'teamserver';
const TOOLSET_REVISION = 'team-definition-r1';

const MEMORY: PreparedAgentMemoryState = {
  observation: validatePreparedAgentMemoryObservation({
    serverInfo: AGENT_MEMORY_MCP_SERVER_INFO,
    protocolVersion: '2025-03-26',
    tools: AGENT_MEMORY_TOOLS.map(({ name, description, inputSchema, _meta }) => ({ name, description, inputSchema, _meta })),
  }),
};

/** Synthetic fixture identity: never resolved from the installed fork. */
const RUNTIME: InputPreparationRuntimeIdentityV1 = {
  packageName: '@byok-sdk/pi-coding-agent',
  packageVersion: '0.85.1002',
  tarballIntegrity: 'sha512-'+ 'YQ=='.repeat(1),
  upstreamCommit: 'd981de1229ef899957bbe968bc8dcda02a21f477',
  provenanceDigest: 'a'.repeat(64), closureDigest: 'b'.repeat(64),
  envelopeFormat: 'pi.session.prepared-input',
  requestFormat: 'pi.openai-completions.prepared',
  compilerVersion: SUPPORTED_PREPARED_COMPILER_VERSION,
};

/** The projection a compiler would have proved over this lane's P(D). */
const PROJECTION = { version: 3, kind: 'content_complete', digest: 'a'.repeat(64) } as const;
const RESIDUAL = [{ key: 'max_tokens', valueClass: 'bounded_integer' }] as const;

/** The Host ruling that makes this lane's one residual key applicable. */
const ACCOUNTING_POLICY_REF: InputPreparationAccountingPolicyRefV1 = {
  revision: 'accounting-r1',
  ruledRuntime: inputPreparationRuntimeIdentityString(RUNTIME),
  ruledTarget: { endpoint: 'https://api.z.ai/api/coding/paas/v4', modelId: 'glm-4.6' },
  ruledResidualKeys: ['max_tokens'],
};

/**
 * A SYNTHETIC production-authority marker, written directly into the store.
 *
 * It exists only to move this lane past the readiness gate for these tests: the
 * record is authored into the durable store, so it never travels through
 * `validateProviderEvidence` and never faces the digest/target comparison a
 * real count is checked by. It is NOT evidence that any HTTP observation ever
 * happened, and nothing in this file places a counter call.
 */
const SYNTHETIC_PROVIDER_COUNT_FOR_LANE_TESTS = 'provider' as const;

/**
 * The counter evidence an optional counter leaves on a prepared record. A
 * record with none is equally ready; the lane fixture keeps a provider count so
 * the lane is exercised with the optional tightener present.
 */
const COUNTER_EVIDENCE: InputPreparationCounterEvidenceV1 = {
  method: 'fixture.tokenizer',
  methodVersion: '0',
  authority: SYNTHETIC_PROVIDER_COUNT_FOR_LANE_TESTS,
  value: 128,
  coverage: { covered: true },
  providerEvidence: {
    projectionDigest: PROJECTION.digest,
    endpoint: 'https://api.z.ai/api/coding/paas/v4',
    modelId: 'glm-4.6',
    asserted: { httpStatus: 200, usageFields: { prompt_tokens: 128 }, responseDigest: 'e'.repeat(64) },
  },
  target: { endpoint: 'https://api.z.ai/api/coding/paas/v4', modelId: 'glm-4.6' },
  calledAt: '2026-01-01T00:00:00.000Z',
  completedAt: '2026-01-01T00:00:01.000Z',
};

const MODEL: InputPreparationModelV1 = {
  id: 'glm-4.6',
  name: 'GLM 4.6',
  api: 'openai-completions',
  provider: 'zai',
  baseUrl: 'https://api.z.ai/api/coding/paas/v4',
  reasoning: false,
  input: ['text'],
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8_192,
};

/** The SDK memory helpers and an external secure-fs helper, as a memory-capable daemon configures them. */
const MEMORY_BINS = {
  resolveAgentMemoryFilesystemHelperBin: () => '/external/proved-agent-memory-helper',
  agentMemoryMcpBin: { command: '/sdk/agent-memory-mcp', args: [] },
  agentMemoryDescribeBin: { command: '/sdk/agent-memory-describe', args: [] },
} as const;

const dirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

// Stop test-owned daemons before removing the directories they use.
const ownedCleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of ownedCleanups.splice(0)) await clean();
  await Promise.all(dirs.splice(0).map(
    (dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  ));
});

interface Lane {
  readonly store: InputPreparationStore;
  /** The daemon store directory the record log lives under, so a restart can be reconstructed over it. */
  readonly storeDir: string;
  readonly recordId: string;
  readonly observation: ReturnType<typeof observationOf>;
  readonly toolsets: ReadonlyMap<string, McpToolsetConfig>;
  readonly serverCommand: string;
  readonly definitionRevisions: ReadonlyMap<string, string>;
}

function binding(overrides: Partial<InputPreparationBindingV1> = {}): InputPreparationBindingV1 {
  return {
    agentMemory: 'none',
    scopeId: SCOPE_ID,
    deviceId: DEVICE_ID,
    agentRef: AGENT_REF.agentId,
    profileId: 'profile-prepared-1',
    profileRevision: AGENT_REF.profileRevision,
    source: { revision: 'source-r1', digest: 'source-digest-1' },
    target: { endpoint: MODEL.baseUrl, modelId: MODEL.id },
    policyRevision: POLICY_REVISION,
    runtime: RUNTIME,
    requestDigest: REQUEST_DIGEST,
    accountingPolicyRef: ACCOUNTING_POLICY_REF,
    ...overrides,
  };
}

function artifact(recordId: string): InputPreparationArtifact {
  return {
    format: INPUT_PREPARATION_ARTIFACT_FORMAT,
    version: INPUT_PREPARATION_VERSION,
    recordId,
    requestDigest: REQUEST_DIGEST,
    envelopeDigest: ENVELOPE_DIGEST,
    toolManifestDigest: TOOL_MANIFEST_DIGEST,
    requestBody: '{"model":"glm-4.6","messages":[]}',
    counterProjection: '{"model":"glm-4.6"}',
    projection: PROJECTION,
    residual: [...RESIDUAL],
    envelope: { format: 'pi.session.prepared-input', version: 3 },
  };
}

/**
 * Build the durable record a preparation would have written on THIS machine,
 * for THIS toolset.
 *
 * `summaryOverrides` is how every mismatch case below perturbs exactly one
 * compared item: the record is otherwise identical to what the admission will
 * recompute, so a decline can only come from the perturbation.
 */
async function lane(options: {
  readonly summaryOverrides?: Partial<InputPreparationArtifactSummaryV1>;
  readonly bindingOverrides?: Partial<InputPreparationBindingV1>;
  readonly modelOverride?: InputPreparationModelV1;
  readonly counted?: boolean;
  readonly registryRevision?: boolean;
  readonly taskContext?: true;
} = {}): Promise<Lane> {
  const serverCommand = path.join(await tempDir('byok-prepared-bin-'), 'teamserver');
  await fs.writeFile(serverCommand, '#!/bin/sh\nexec true\n');

  const server = {
    command: serverCommand,
    args: ['--stdio'],
    ...(options.taskContext === true ? { taskContext: options.taskContext } : {}),
  };
  const toolsets: ReadonlyMap<string, McpToolsetConfig> = new Map([
    [TOOLSET_ID, { mcpServers: { [SERVER_NAME]: server } }],
  ]);
  const revision = options.registryRevision
    ? new McpToolsetRegistry(Object.fromEntries(toolsets)).status().toolsets[0]!.definitionRevision
    : TOOLSET_REVISION;
  const definitionRevisions = new Map([[TOOLSET_ID, revision]]);

  const observation = observationOf({ [SERVER_NAME]: ['echo'] }, { toolsetId: TOOLSET_ID });
  const fingerprinted = await fingerprintPreparedToolSurface({
    agentMemory: 'none',
    memory: null,
    observation,
    runtimeIdentity: inputPreparationRuntimeIdentityString(RUNTIME),
    toolsetDefinitionRevisions: { [TOOLSET_ID]: revision },
  });
  if (!fingerprinted.ok) throw new Error(`fixture surface refused: ${fingerprinted.detail}: ${fingerprinted.message}`);

  const toolBindingDigest = preparedToolBindingDigest({
    agentMemory: 'none',
    toolsetDefinitionRevisions: { [TOOLSET_ID]: revision },
    servers: [{
      serverName: SERVER_NAME,
      toolsetId: TOOLSET_ID,
      command: serverCommand,
      args: ['--stdio'],
    }],
  });

  const summary: InputPreparationArtifactSummaryV1 = {
    requestDigest: REQUEST_DIGEST,
    envelopeDigest: ENVELOPE_DIGEST,
    toolManifestDigest: TOOL_MANIFEST_DIGEST,
    requestBytes: 33,
    projectionBytes: 19,
    // The readiness inputs a fixture must state honestly: a projection the
    // compiler did NOT prove content-complete, or a residual key the Host
    // ruling does not name, keeps every record unready.
    projection: PROJECTION,
    residual: [...RESIDUAL],
    observationDigest: fingerprinted.fingerprint.observationDigest,
    toolBindingDigest,
    toolNames: [...fingerprinted.fingerprint.toolNames],
    ...options.summaryOverrides,
  };

  const storeDir = await tempDir('byok-prepared-prep-store-');
  const store = new InputPreparationStore({
    storeDir,
    retentionMs: 60 * 60 * 1000,
    retryHorizonMs: 60 * 60 * 1000,
  });
  await store.open();
  const reserved = await store.reserve({
    key: { scopeId: SCOPE_ID, agentRef: AGENT_REF.agentId, requestId: REQUEST_ID },
    requestDigest: REQUEST_DIGEST,
    binding: binding(options.bindingOverrides),
    model: options.modelOverride ?? MODEL,
    maxInFlight: 8,
  });
  const reservation: CounterReservationInput = {
    recordId: reserved.record.recordId,
    artifact: artifact(reserved.record.recordId),
    summary,
    requestContentTextOnly: true,
    bounds: { maxScopeAggregateBytes: 10_000_000, maxCounterCallsPerScope: 4 },
  };
  await store.commitCounterReservation(reservation);
  if (options.counted !== false) {
    await store.update(reserved.record.recordId, { state: 'prepared', counter: COUNTER_EVIDENCE });
  }

  return {
    store,
    storeDir,
    recordId: reserved.record.recordId,
    observation,
    toolsets,
    serverCommand,
    definitionRevisions,
  };
}

async function makeRunner(built: Lane, adapter: StubRuntimeAdapter, sent: Envelope[], extra: Partial<TaskRunnerDeps> = {}): Promise<TaskRunner> {
  const storeDir = await tempDir('byok-prepared-runner-store-');
  return new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); }, advertisedCapabilities: advertiseEveryDeviceFlag, getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, scratchRoot: testScratchOwner(),
    adapters: [adapter],
    deviceId: DEVICE_ID,
    send: (envelope) => sent.push(envelope),
    blobClient: unusedBlobClient,
    approvalRegistry: new ApprovalRegistry(),
    storeDir,
    productId: 'prepared-offer-lane',
    tenantId: 'tenant-prepared',
    agentResultMcpBin: { command: process.execPath, args: ['result-helper'] },
    agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    agentHome: new AgentHomeManager({ hostStorageRoot: await tempDir('byok-prepared-home-') }),
    agentSessionHandoffs: new AgentSessionHandoffStore(),
    getMcpToolsetSnapshot: () => built,
    mcpToolsetToolsProbe: async (serverName) => built.observation[serverName]!,
    inputPreparationLane: {
      store: built.store,
      authorizeAgentMemory: async () => {},
      open: () => built.store.open(),
      runtime: RUNTIME,
      policyRevision: POLICY_REVISION,
    },
    ...extra,
  });
}

function preparedOffer(
  taskId: string,
  preparation: InputPreparationOfferBinding,
  seq = 1,
  overrides: Partial<TaskOfferPlainPayload> = {},
): Envelope {
  const { requiredToolsets: overriddenToolsets, ...rest } = overrides;
  return createEnvelope(
    'task.offer',
    {
      session: { mode: 'fresh' },
      egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
      agentRef: AGENT_REF,
      preparation,
      agentMemory: 'none',
      ...rest,
      ...(Object.hasOwn(overrides, 'requiredToolsets')
        ? (overriddenToolsets === undefined ? {} : { requiredToolsets: overriddenToolsets })
        : { requiredToolsets: [TOOLSET_ID] }),
    },
    { taskId, seq },
  );
}

function reference(built: Lane, overrides: Partial<InputPreparationOfferBinding> = {}): InputPreparationOfferBinding {
  return {
    reference: built.recordId,
    requestDigest: REQUEST_DIGEST,
    artifactDigest: ENVELOPE_DIGEST,
    ...overrides,
  };
}

function declineOf(sent: readonly Envelope[]): { readonly code: string | undefined; readonly reason: string } {
  const declined = sent.find((envelope) => envelope.type === 'task.decline');
  if (declined === undefined || declined.type !== 'task.decline' || declined.payload.sealed !== undefined) throw new Error('no task.decline was sent');
  return { code: declined.payload.code, reason: declined.payload.reason };
}

function declineReason(sent: readonly Envelope[]): string {
  return declineOf(sent).reason;
}

function declineCode(sent: readonly Envelope[]): string | undefined {
  return declineOf(sent).code;
}

async function memoryOnlyRecord(mode: 'read' | 'read-write' = 'read'): Promise<{
  readonly store: InputPreparationStore;
  readonly recordId: string;
}> {
  const store = new InputPreparationStore({
    storeDir: await tempDir('byok-prepared-memory-only-runner-store-'),
    retentionMs: 60 * 60 * 1000,
    retryHorizonMs: 60 * 60 * 1000,
  });
  await store.open();
  const memoryProjection = preparedMemoryProjection(mode, MEMORY, inputPreparationRuntimeIdentityString(RUNTIME));
  const fingerprinted = await fingerprintPreparedToolSurface({
    agentMemory: mode, memory: MEMORY, observation: {},
    runtimeIdentity: inputPreparationRuntimeIdentityString(RUNTIME),
    toolsetDefinitionRevisions: {},
  });
  if (!fingerprinted.ok) throw new Error(fingerprinted.message);
  const reserved = await store.reserve({
    key: { scopeId: SCOPE_ID, agentRef: AGENT_REF.agentId, requestId: 'memory-only-request' },
    requestDigest: REQUEST_DIGEST, binding: binding({ agentMemory: mode }), model: MODEL, maxInFlight: 8,
  });
  if (reserved.kind !== 'created') throw new Error('memory-only record was not created');
  const summary: InputPreparationArtifactSummaryV1 = {
    requestDigest: REQUEST_DIGEST, envelopeDigest: ENVELOPE_DIGEST, toolManifestDigest: TOOL_MANIFEST_DIGEST,
    requestBytes: 33, projectionBytes: 19, projection: PROJECTION, residual: [...RESIDUAL],
    observationDigest: fingerprinted.fingerprint.observationDigest,
    toolBindingDigest: preparedToolBindingDigest({
      agentMemory: mode,
      toolsetDefinitionRevisions: {}, servers: [],
    }),
    toolNames: memoryProjection.tools.map((tool) => tool.name).sort(),
  };
  await store.commitCounterReservation({
    recordId: reserved.record.recordId, artifact: artifact(reserved.record.recordId), summary,
    requestContentTextOnly: true, bounds: { maxScopeAggregateBytes: 10_000_000, maxCounterCallsPerScope: 4 },
  });
  await store.update(reserved.record.recordId, { state: 'prepared', counter: COUNTER_EVIDENCE });
  return { store, recordId: reserved.record.recordId };
}

/** A sealed record whose tool surface is empty: no Agent memory, no Host MCP toolsets. */
async function toollessRecord(options: {
  /** Digests counted elsewhere (the real daemon assembler) instead of by this fixture. */
  readonly counted?: { readonly toolBindingDigest: string; readonly observationDigest: string };
} = {}): Promise<{
  readonly store: InputPreparationStore;
  readonly recordId: string;
}> {
  const store = new InputPreparationStore({
    storeDir: await tempDir('byok-prepared-toolless-runner-store-'),
    retentionMs: 60 * 60 * 1000,
    retryHorizonMs: 60 * 60 * 1000,
  });
  await store.open();
  const fingerprinted = await fingerprintPreparedToolSurface({
    agentMemory: 'none', memory: null, observation: {}, terminalProjection: SUMMARY_SELECTION,
    runtimeIdentity: inputPreparationRuntimeIdentityString(RUNTIME),
    toolsetDefinitionRevisions: {},
  });
  if (!fingerprinted.ok) throw new Error(fingerprinted.message);
  const reserved = await store.reserve({
    key: { scopeId: SCOPE_ID, agentRef: AGENT_REF.agentId, requestId: 'toolless-request' },
    requestDigest: REQUEST_DIGEST, binding: binding({ terminalProjection: SUMMARY_SELECTION }), model: MODEL, maxInFlight: 8,
  });
  if (reserved.kind !== 'created') throw new Error('toolless record was not created');
  const summary: InputPreparationArtifactSummaryV1 = {
    requestDigest: REQUEST_DIGEST, envelopeDigest: ENVELOPE_DIGEST, toolManifestDigest: TOOL_MANIFEST_DIGEST,
    requestBytes: 33, projectionBytes: 19, projection: PROJECTION, residual: [...RESIDUAL],
    observationDigest: options.counted?.observationDigest ?? fingerprinted.fingerprint.observationDigest,
    toolBindingDigest: options.counted?.toolBindingDigest ?? preparedToolBindingDigest({
      agentMemory: 'none',
      toolsetDefinitionRevisions: {}, servers: [],
    }),
    toolNames: [...fingerprinted.fingerprint.toolNames],
  };
  await store.commitCounterReservation({
    recordId: reserved.record.recordId, artifact: artifact(reserved.record.recordId), summary,
    requestContentTextOnly: true, bounds: { maxScopeAggregateBytes: 10_000_000, maxCounterCallsPerScope: 4 },
  });
  await store.update(reserved.record.recordId, { state: 'prepared', counter: COUNTER_EVIDENCE });
  return { store, recordId: reserved.record.recordId };
}

describe('a prepared offer is admitted only by item-by-item equality with its record', () => {
  it('declines an unsupported prepared lane before pin, prepare or claim', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, { ...MCP_CAPABLE, preparedLane: false });
    const prepare = vi.spyOn(adapter, 'prepare');
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent);
    await runner.handleEnvelope(preparedOffer('unsupported-prepared', reference(built)));
    expect(declineReason(sent)).toBe('runtime "pi" cannot run a prepared input');
    expect(sent.find((e) => e.type === 'task.decline')?.payload).toMatchObject({ retryable: false });
    expect(sent.some((e) => e.type === 'task.claim')).toBe(false);
    expect(built.store.get(built.recordId)?.pin).toBeUndefined();
    expect(prepare).not.toHaveBeenCalled();
    expect(adapter.preparedStartCalls).toHaveLength(0);
  });
  it('binds only the toolsets the record names, so an unrelated registry toolset does not perturb the digests', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent, {
      getMcpToolsetSnapshot: () => ({
        toolsets: built.toolsets,
        definitionRevisions: new Map([...built.definitionRevisions, ['unrelated', 'unrelated-definition-r1']]),
      }),
    });

    await runner.handleEnvelope(preparedOffer('task-unrelated-registry-toolset', reference(built)));

    expect(sent.some((envelope) => envelope.type === 'task.decline') ? declineReason(sent) : undefined).toBeUndefined();
    expect(adapter.preparedStartCalls).toHaveLength(1);
    expect(adapter.preparedStartCalls[0]!.preparation.toolsetDefinitionRevisions).toEqual({ [TOOLSET_ID]: TOOLSET_REVISION });
    await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'task-unrelated-registry-toolset', seq: 2 }));
  });

  it('runs a single-tool result-document offer with no requiredToolsets and no message egress to a document terminal', async () => {
    const record = await toollessRecord();
    const support = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const selector = SUMMARY_SELECTION;
    const document = { schemaVersion: 'test.internal-summary.v1', text: 'Frozen input summary.' };
    const order: string[] = [];
    const runner = await makeRunner(support, adapter, sent, {
      send: (envelope) => {
        if (envelope.type === 'task.claim') order.push('claim');
        sent.push(envelope);
      },
      beforeClaim: async () => {
        order.push(record.store.get(record.recordId)?.pin === undefined ? 'unpinned-at-claim' : 'pin');
      },
      inputPreparationLane: {
        store: record.store,
        authorizeAgentMemory: async () => {},
        open: () => record.store.open(),
        runtime: RUNTIME,
        policyRevision: POLICY_REVISION,

      },
    });

    const offer = preparedOffer('task-toolless-summary', {
      reference: record.recordId, requestDigest: REQUEST_DIGEST, artifactDigest: ENVELOPE_DIGEST,
    }, 1, { requiredToolsets: undefined, terminalProjection: selector });
    expect(offer.payload).not.toHaveProperty('requiredToolsets');
    expect(offer.payload).not.toHaveProperty('messageEgress');

    await runner.handleEnvelope(offer);

    expect(sent.some((envelope) => envelope.type === 'task.decline') ? declineReason(sent) : undefined).toBeUndefined();
    expect(order).toEqual(['pin', 'claim']);
    expect(sent.filter((envelope) => envelope.type === 'task.claim')).toHaveLength(1);
    expect(record.store.get(record.recordId)?.pin?.taskId).toBe('task-toolless-summary');
    expect(adapter.startCalls).toHaveLength(0);
    expect(adapter.preparedStartCalls).toHaveLength(1);
    const start = adapter.preparedStartCalls[0]!;
    // Exactly one SDK result tool; no Host MCP or Agent memory tools.
    expect(Object.keys(start.input.mcpServers ?? {})).toEqual(['byokagentresult']);
    expect(record.store.get(record.recordId)?.artifact?.toolNames).toEqual(['submit_result']);
    expect(start.input.mcpToolsetTools).toBeUndefined();
    expect(start.preparation.agentMemory).toBe('none');
    expect(start.preparation.toolsetDefinitionRevisions).toEqual({});

    const session = adapter.sessions[0]!;
    const staged = await runner.submitAgentResult({ contextToken: reservedMcpToken(start.input.mcpServers!.byokagentresult), outcome: document });
    expect(staged.state).toBe('staged');
    session.emit({ type: 'usage', inputTokens: 1_000, outputTokens: 10 });
    session.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(sent.some((envelope) => envelope.type === 'task.complete')).toBe(true));

    const completed = sent.find((envelope) => envelope.type === 'task.complete');
    if (completed?.type !== 'task.complete' || completed.payload.sealed !== undefined) throw new Error('no task.complete');
    expect(completed.payload.document).toEqual(document);
    expect(start.preparation.terminalProjection).toEqual(selector);
    // No message egress: nothing was published on the Agent message lane.
    expect(sent.some((envelope) => envelope.type === 'agent.message.publish')).toBe(false);
    await vi.waitFor(() => expect(record.store.get(record.recordId)?.pin).toBeUndefined());
  });

  it('pins the record strictly before the claim, then starts the prepared variant', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    // Observed on the SAME spy the claim goes out on, so the assertion is an
    // order between two real events rather than two independent facts.
    const order: string[] = [];
    const runner = await makeRunner(built, adapter, sent, {
      send: (envelope) => {
        if (envelope.type === 'task.claim') order.push('claim');
        sent.push(envelope);
      },
      beforeClaim: async () => {
        order.push(built.store.get(built.recordId)?.pin === undefined ? 'unpinned-at-claim' : 'pin');
      },
    });

    await runner.handleEnvelope(preparedOffer('task-prepared-ok', reference(built)));

    expect(sent.filter((envelope) => envelope.type === 'task.decline')).toHaveLength(0);
    expect(order).toEqual(['pin', 'claim']);
    expect(built.store.get(built.recordId)?.pin).toMatchObject({ taskId: 'task-prepared-ok' });
    expect(built.store.get(built.recordId)?.pin?.manifestDigest).toMatch(/^[0-9a-f]{64}$/u);

    // The prepared variant, not an instruction start with an empty string.
    expect(adapter.startCalls).toHaveLength(0);
    expect(adapter.preparedStartCalls).toHaveLength(1);
    const launched = adapter.preparedStartCalls[0]!.preparation;
    expect(launched.reference).toEqual({
      scopeId: SCOPE_ID,
      agentRef: AGENT_REF.agentId,
      requestId: REQUEST_ID,
      recordId: built.recordId,
    });
    expect(launched.artifactPath).toBe(built.store.artifactPathOf(built.store.get(built.recordId)!));
    expect(launched.expected.envelopeDigest).toBe(ENVELOPE_DIGEST);
    expect(launched.expected.toolManifestDigest).toBe(TOOL_MANIFEST_DIGEST);
    // The model comes from the durable record, never from the envelope on disk.
    expect(launched.expected.model).toEqual(MODEL);
    expect(launched.expected.binding).toEqual({
      inputIdentity: 'source-r1:source-digest-1',
      runtimeIdentity: inputPreparationRuntimeIdentityString(RUNTIME),
      policyIdentity: POLICY_REVISION,
      profileRevision: AGENT_REF.profileRevision,
    });
    expect(launched).not.toHaveProperty('permissionMode');

    await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'task-prepared-ok', seq: 2 }));
  });

  it('admits a sealed memory-only artifact with no Host MCP server map', async () => {
    const store = new InputPreparationStore({
      storeDir: await tempDir('byok-prepared-memory-only-store-'),
      retentionMs: 60 * 60 * 1000,
      retryHorizonMs: 60 * 60 * 1000,
    });
    await store.open();
    const memoryProjection = preparedMemoryProjection('read', MEMORY, inputPreparationRuntimeIdentityString(RUNTIME));
    const fingerprinted = await fingerprintPreparedToolSurface({
      agentMemory: 'read', memory: MEMORY, observation: {},
      runtimeIdentity: inputPreparationRuntimeIdentityString(RUNTIME),
      toolsetDefinitionRevisions: {},
    });
    if (!fingerprinted.ok) throw new Error(fingerprinted.message);
    const reserved = await store.reserve({
      key: { scopeId: SCOPE_ID, agentRef: AGENT_REF.agentId, requestId: 'memory-only-request' },
      requestDigest: REQUEST_DIGEST,
      binding: binding({ agentMemory: 'read' }),
      model: MODEL,
      maxInFlight: 8,
    });
    if (reserved.kind !== 'created') throw new Error('memory-only record was not created');
    const summary: InputPreparationArtifactSummaryV1 = {
      requestDigest: REQUEST_DIGEST, envelopeDigest: ENVELOPE_DIGEST, toolManifestDigest: TOOL_MANIFEST_DIGEST,
      requestBytes: 33, projectionBytes: 19, projection: PROJECTION, residual: [...RESIDUAL],
      observationDigest: fingerprinted.fingerprint.observationDigest,
      toolBindingDigest: preparedToolBindingDigest({
        agentMemory: 'read',
        toolsetDefinitionRevisions: {}, servers: [],
      }),
      toolNames: memoryProjection.tools.map((tool) => tool.name).sort(),
    };
    await store.commitCounterReservation({
      recordId: reserved.record.recordId,
      artifact: artifact(reserved.record.recordId),
      summary,
      requestContentTextOnly: true,
      bounds: { maxScopeAggregateBytes: 10_000_000, maxCounterCallsPerScope: 4 },
    });
    await store.update(reserved.record.recordId, { state: 'prepared', counter: COUNTER_EVIDENCE });
    const record = store.get(reserved.record.recordId);
    if (record === undefined) throw new Error('memory-only record disappeared');

    const admitted = await admitPreparedOffer({
      record, artifactPath: store.artifactPathOf(record), offered: {
        reference: record.recordId, requestDigest: REQUEST_DIGEST, artifactDigest: ENVELOPE_DIGEST,
      },
      agentRef: AGENT_REF, deviceId: DEVICE_ID, policyRevision: POLICY_REVISION, runtime: RUNTIME,
      offeredAgentMemory: 'read', memory: MEMORY,
      observation: {}, servers: [], toolsetDefinitionRevisions: {}, nowMs: Date.now(),
    });
    if (!admitted.ok) throw new Error(`${admitted.code}: ${admitted.detail}`);
    expect(admitted.launch.agentMemory).toBe('read');
    expect(admitted.launch.memory).toBe(MEMORY);
  });

  it('pins and claims a memory-only record before minting its task context, and an occupied pin mints none', async () => {
    const memoryRecord = await memoryOnlyRecord();
    const support = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const observedEnvs: Readonly<Record<string, string>>[] = [];
    const observe = vi.spyOn(preparedAgentMemory, 'observePreparedMemory')
      .mockImplementation(async (_describe, env) => {
        observedEnvs.push(env);
        return MEMORY;
      });
    let runner!: TaskRunner;
    const preparationLane = {
      store: memoryRecord.store,
      authorizeAgentMemory: async () => {},
      open: () => memoryRecord.store.open(),
      runtime: RUNTIME,
      policyRevision: POLICY_REVISION,
    };
    try {
      runner = await makeRunner(support, adapter, sent, {
        ...MEMORY_BINS,
        inputPreparationLane: preparationLane,
        beforeClaim: async () => {
          expect(contextFor(runner).memoryContextByToken.size).toBe(0);
        },
      });
      const offer = (taskId: string, seq: number) => preparedOffer(taskId, {
        reference: memoryRecord.recordId, requestDigest: REQUEST_DIGEST, artifactDigest: ENVELOPE_DIGEST,
      }, seq, { agentMemory: 'read', requiredToolsets: undefined });

      await runner.handleEnvelope(offer('task-memory-only-winner', 1));

      expect(sent.filter((envelope) => envelope.type === 'task.claim')).toHaveLength(1);
      expect(memoryRecord.store.get(memoryRecord.recordId)?.pin?.taskId).toBe('task-memory-only-winner');
      expect(adapter.preparedStartCalls).toHaveLength(1);
      expect(observedEnvs).toHaveLength(1);
      for (const env of observedEnvs) {
        expect(env.BYOK_STORE_DIR).toBeUndefined();
        expect(env.BYOK_PRODUCT_ID).toBeUndefined();
        expect(env.BYOK_AGENT_MEMORY_CONTEXT).toBeUndefined();
        expect(env.BYOK_PREPARED_AGENT_MEMORY_MODE).toBeUndefined();
      }
      const start = adapter.preparedStartCalls[0]!.input;
      expect(Object.keys(start.mcpServers ?? {})).toEqual([AGENT_MEMORY_MCP_SERVER_NAME]);
      const reserved = start.mcpServers?.[AGENT_MEMORY_MCP_SERVER_NAME];
      expect(reserved && !('url' in reserved) ? reserved.env : undefined).toBeUndefined();
      expect(reservedMcpContext(reserved)).toMatchObject({ mode: 'read', toolList: 'complete' });
      expect(reservedMcpToken(reserved)).toMatch(/^[0-9a-f-]+\.[0-9a-f-]+$/u);
      expect(start.mcpToolsetTools).toBeUndefined();

      const loserAdapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
      const loserSent: Envelope[] = [];
      const loser = await makeRunner(support, loserAdapter, loserSent, {
        ...MEMORY_BINS,
        inputPreparationLane: preparationLane,
      });
      await loser.handleEnvelope(offer('task-memory-only-loser', 2));
      expect(declineCode(loserSent)).toBe('preparation_already_pinned');
      expect(loserAdapter.preparedStartCalls).toHaveLength(0);
      expect(contextFor(loser).memoryContextByToken.size).toBe(0);
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'task-memory-only-winner', seq: 3 }));
    } finally {
      observe.mockRestore();
    }
  });

  it('declines a prepared memory-reader selecting read-write even when its record matches', async () => {
    const record = await memoryOnlyRecord('read-write');
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const observe = vi.spyOn(preparedAgentMemory, 'observePreparedMemory').mockResolvedValue(MEMORY);
    try {
      const runner = await makeRunner(await lane(), adapter, sent, {
        ...MEMORY_BINS,
        inputPreparationLane: {
          store: record.store, authorizeAgentMemory: async () => {}, open: () => record.store.open(),
          runtime: RUNTIME, policyRevision: POLICY_REVISION,
        },
      });
      await runner.handleEnvelope(preparedOffer('task-prepared-reader-write', {
        reference: record.recordId, requestDigest: REQUEST_DIGEST, artifactDigest: ENVELOPE_DIGEST,
      }, 1, { homeAccess: 'memory-reader', agentMemory: 'read-write', requiredToolsets: undefined }));
      expect(sent.filter((e) => e.type === 'task.decline').map((e) => e.payload)).toEqual([
        expect.objectContaining({
          reason: 'agentMemory read-write requires a writer; a memory-reader Attempt reads memory only',
          code: 'agent_memory_selection_invalid', retryable: false, agentRef: AGENT_REF,
        }),
      ]);
      expect(sent.some((e) => e.type === 'task.claim')).toBe(false);
    } finally {
      observe.mockRestore();
    }
  });

  it('declines a memory selection that differs from the sealed binding before pin or helper launch', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent);

    await runner.handleEnvelope(preparedOffer('task-memory-selection-mismatch', reference(built), 1, { agentMemory: 'read' }));

    expect(declineOf(sent)).toEqual({ code: 'agent_memory_mismatch', reason: 'the offered Agent memory selection differs from the named preparation' });
    expect(built.store.get(built.recordId)?.pin).toBeUndefined();
    expect(adapter.preparedStartCalls).toHaveLength(0);
  });

  it('admits a prepared offer against a record that only exists on disk, on a daemon that has opened nothing yet', async () => {
    // PHASE 1 — one daemon lifetime writes the record, then ends. Its store
    // instance is closed, so its replayed map is gone and every read through it
    // refuses; nothing it held can be mistaken for a durable fact below.
    const built = await lane();
    const storeDir = built.storeDir;
    const recordId = built.recordId;
    const offered = reference(built);
    built.store.close();
    expect(() => built.store.get(recordId)).toThrow(/has not been opened/u);

    // PHASE 2 — a brand-new daemon lifetime over the SAME directory. A fresh
    // `InputPreparationStore`, a fresh once-only open latch standing in for the
    // preparation service's `ensureOpen` (the only production path that used to
    // open the store, reached only from prepare/lookup/cancel), a fresh lane
    // and a fresh `TaskRunner`. No record state crosses the boundary — the
    // phase-1 store is closed and the lane is rebuilt; the daemon-side probe
    // results a real restart would re-derive are reused as inputs. Without the
    // lane's own `open()` the record on disk is invisible to the offer path and
    // the offer declines `preparation_not_found`, non-retryably.
    const restarted = new InputPreparationStore({
      storeDir,
      retentionMs: 60 * 60 * 1000,
      retryHorizonMs: 60 * 60 * 1000,
    });
    let opening: Promise<void> | undefined;
    let openCalls = 0;
    const ensureOpen = (): Promise<void> => (opening ??= (async () => {
      openCalls += 1;
      await restarted.open();
    })());
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent, {
      inputPreparationLane: {
        store: restarted,
        authorizeAgentMemory: async () => {},
        open: ensureOpen,
        runtime: RUNTIME,
        policyRevision: POLICY_REVISION,
      },
    });

    await runner.handleEnvelope(preparedOffer('task-prepared-restart', offered));

    expect(sent.filter((envelope) => envelope.type === 'task.decline')).toHaveLength(0);
    expect(sent.filter((envelope) => envelope.type === 'task.claim')).toHaveLength(1);
    expect(restarted.get(recordId)?.pin).toMatchObject({ taskId: 'task-prepared-restart' });
    expect(adapter.preparedStartCalls).toHaveLength(1);
    // The expectation the prepared launch carries is the model off the RECORD
    // replayed from disk in phase 2 — equality, not mere presence, because a
    // record that replayed a different model identity would still be present.
    expect(adapter.preparedStartCalls[0]!.preparation.expected.model).toEqual(MODEL);
    // One latch, not one replay per offer: the lane adds no second open authority.
    expect(openCalls).toBe(1);

    await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'task-prepared-restart', seq: 2 }));
  });

  it('releases the pin when the Execution reaches a terminal', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent);

    await runner.handleEnvelope(preparedOffer('task-prepared-terminal', reference(built)));
    expect(built.store.get(built.recordId)?.pin?.taskId).toBe('task-prepared-terminal');

    // A prepared Execution completes only with provider usage observed.
    adapter.sessions[0]!.emit({ type: 'usage', inputTokens: 1_000, outputTokens: 10 });
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(sent.some((envelope) => envelope.type === 'task.complete')).toBe(true));
    await vi.waitFor(() => expect(built.store.get(built.recordId)?.pin).toBeUndefined());
  });

  it('reports the prepared observation: initial = the first provider call, max = the largest', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent);
    await runner.handleEnvelope(preparedOffer('task-prepared-observed', reference(built)));

    // Three provider calls: D, then two tool continuations. The initial call
    // is neither the largest nor the last.
    const session = adapter.sessions[0]!;
    session.emit({ type: 'usage', contextSource: 'estimate', contextTokens: MODEL.contextWindow * 2, contextWindow: MODEL.contextWindow });
    session.emit({ type: 'usage', inputTokens: 1_200, cachedInputTokens: 0, outputTokens: 30 });
    session.emit({ type: 'tool_use', tool: 'mcp__team__list', input: {}, toolCallId: 'c1' });
    session.emit({ type: 'usage', inputTokens: 5_400, cachedInputTokens: 1_200, outputTokens: 20 });
    session.emit({ type: 'usage', inputTokens: 3_100, cachedInputTokens: 3_000, outputTokens: 40 });
    session.emit({ type: 'usage', contextSource: 'estimate', contextWindow: MODEL.contextWindow });
    session.emit({ type: 'turn_end' });

    await vi.waitFor(() => expect(sent.some((envelope) => envelope.type === 'task.complete')).toBe(true));
    const completed = sent.find((envelope) => envelope.type === 'task.complete');
    if (completed?.type !== 'task.complete' || completed.payload.sealed !== undefined) throw new Error('no task.complete');
    expect(completed.payload.preparedObservation).toEqual({
      requestDigest: REQUEST_DIGEST,
      initialPromptTokens: 1_200,
      maxPromptTokens: 5_400,
    });
  });

  it('fails closed with context_overflow when a call reaches the prepared model\'s context window', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent);
    await runner.handleEnvelope(preparedOffer('task-prepared-overflow', reference(built)));

    const session = adapter.sessions[0]!;
    session.emit({ type: 'usage', inputTokens: 150_000, outputTokens: 30 });
    // Exactly AT the window is overflow: the boundary is `>=`, not `>`.
    session.emit({ type: 'usage', inputTokens: MODEL.contextWindow, outputTokens: 1 });

    await vi.waitFor(() => expect(sent.some((envelope) => envelope.type === 'task.fail')).toBe(true));
    const failed = sent.find((envelope) => envelope.type === 'task.fail');
    if (failed?.type !== 'task.fail' || failed.payload.sealed !== undefined) throw new Error('no task.fail');
    expect(failed.payload.reason.startsWith(`${PREPARED_CONTEXT_OVERFLOW_REASON_PREFIX}:`)).toBe(true);
    expect(failed.payload.retryable).toBe(false);
    expect(failed.payload.preparedObservation).toEqual({
      requestDigest: REQUEST_DIGEST,
      initialPromptTokens: 150_000,
      maxPromptTokens: MODEL.contextWindow,
    });
    // Torn down, not left running, and never reported as success.
    expect(session.interruptCalled).toBe(true);
    expect(sent.some((envelope) => envelope.type === 'task.complete')).toBe(false);
  });

  it('keeps a call just below the context window a success', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent);
    await runner.handleEnvelope(preparedOffer('task-prepared-below', reference(built)));

    adapter.sessions[0]!.emit({ type: 'usage', inputTokens: MODEL.contextWindow - 1, outputTokens: 1 });
    adapter.sessions[0]!.emit({ type: 'turn_end' });

    await vi.waitFor(() => expect(sent.some((envelope) => envelope.type === 'task.complete')).toBe(true));
    expect(sent.some((envelope) => envelope.type === 'task.fail')).toBe(false);
  });

  it('fails closed with usage_unavailable when a prepared Execution settles with no usage observed', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent);
    await runner.handleEnvelope(preparedOffer('task-prepared-no-usage', reference(built)));

    adapter.sessions[0]!.emit({ type: 'progress', text: 'an answer nobody can check' });
    adapter.sessions[0]!.emit({ type: 'usage', contextSource: 'estimate', contextTokens: 42, contextWindow: MODEL.contextWindow });
    adapter.sessions[0]!.emit({ type: 'turn_end' });

    await vi.waitFor(() => expect(sent.some((envelope) => envelope.type === 'task.fail')).toBe(true));
    const failed = sent.find((envelope) => envelope.type === 'task.fail');
    if (failed?.type !== 'task.fail' || failed.payload.sealed !== undefined) throw new Error('no task.fail');
    expect(failed.payload.reason.startsWith(`${PREPARED_USAGE_UNAVAILABLE_REASON_PREFIX}:`)).toBe(true);
    expect(failed.payload.retryable).toBe(false);
    expect(failed.payload.preparedObservation).toBeUndefined();
    expect(sent.some((envelope) => envelope.type === 'task.complete')).toBe(false);
  });

  it('fails closed with usage_unavailable when the FIRST call\'s usage is unreadable, never promoting the next call to initial', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent);
    await runner.handleEnvelope(preparedOffer('task-prepared-unreadable', reference(built)));

    // What `adapters/pi/events.ts` emits for an assistant message_end whose
    // usage block cannot be read: the call is still counted, with no prompt.
    adapter.sessions[0]!.emit({ type: 'usage', outputTokens: 12 });
    adapter.sessions[0]!.emit({ type: 'usage', inputTokens: 4_000, outputTokens: 20 });
    adapter.sessions[0]!.emit({ type: 'turn_end' });

    await vi.waitFor(() => expect(sent.some((envelope) => envelope.type === 'task.fail')).toBe(true));
    const failed = sent.find((envelope) => envelope.type === 'task.fail');
    if (failed?.type !== 'task.fail' || failed.payload.sealed !== undefined) throw new Error('no task.fail');
    expect(failed.payload.reason.startsWith(`${PREPARED_USAGE_UNAVAILABLE_REASON_PREFIX}:`)).toBe(true);
    expect(failed.payload.reason).toContain('provider call 1 ');
    expect(failed.payload.preparedObservation).toBeUndefined();
    expect(sent.some((envelope) => envelope.type === 'task.complete')).toBe(false);
  });

  it('fails closed with usage_unavailable when a provider call reports no prompt count', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent);
    await runner.handleEnvelope(preparedOffer('task-prepared-zero-usage', reference(built)));

    // The Pi runtime leaves a call's usage at zeros when the provider streams
    // none; zero prompt tokens for a non-empty D is not an observation.
    adapter.sessions[0]!.emit({ type: 'usage', inputTokens: 0, outputTokens: 0 });

    await vi.waitFor(() => expect(sent.some((envelope) => envelope.type === 'task.fail')).toBe(true));
    const failed = sent.find((envelope) => envelope.type === 'task.fail');
    if (failed?.type !== 'task.fail' || failed.payload.sealed !== undefined) throw new Error('no task.fail');
    expect(failed.payload.reason.startsWith(`${PREPARED_USAGE_UNAVAILABLE_REASON_PREFIX}:`)).toBe(true);
    expect(sent.some((envelope) => envelope.type === 'task.complete')).toBe(false);
  });

  it('admits exactly one of two runners racing one reference; the loser claims nothing and dispatches nothing', async () => {
    const built = await lane();
    const left = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const right = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const leftSent: Envelope[] = [];
    const rightSent: Envelope[] = [];
    // Two independent runners over ONE durable store — the shape two daemon
    // processes racing the same reference would have, minus the process
    // boundary the store's own serialization is what makes irrelevant.
    const leftRunner = await makeRunner(built, left, leftSent);
    const rightRunner = await makeRunner(built, right, rightSent);

    await Promise.all([
      leftRunner.handleEnvelope(preparedOffer('task-race-left', reference(built))),
      rightRunner.handleEnvelope(preparedOffer('task-race-right', reference(built), 2)),
    ]);

    const claims = [...leftSent, ...rightSent].filter((envelope) => envelope.type === 'task.claim');
    expect(claims).toHaveLength(1);
    const dispatched = left.preparedStartCalls.length + right.preparedStartCalls.length;
    expect(dispatched).toBe(1);

    const loser = left.preparedStartCalls.length === 0 ? leftSent : rightSent;
    expect(declineCode(loser)).toBe('preparation_already_pinned');
    // The winner's pin is the one that survives, and it names the winner.
    const winnerTaskId = claims[0]!.task_id;
    expect(built.store.get(built.recordId)?.pin?.taskId).toBe(winnerTaskId);

    await leftRunner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'task-race-left', seq: 9 }));
    await rightRunner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'task-race-right', seq: 9 }));
  });

  it('reads back the same pin for a redelivered offer rather than taking a second one', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent);

    await runner.handleEnvelope(preparedOffer('task-prepared-replay', reference(built)));
    const first = built.store.get(built.recordId)?.pin;
    expect(first?.taskId).toBe('task-prepared-replay');

    // The runner's own redelivery guard answers this one, which is exactly the
    // point: a redelivered offer for an already-claimed task never reaches the
    // pin at all, so the record still carries one pin, unchanged.
    await runner.handleEnvelope(preparedOffer('task-prepared-replay', reference(built), 2));
    expect(built.store.get(built.recordId)?.pin).toEqual(first);
    expect(sent.filter((envelope) => envelope.type === 'task.claim')).toHaveLength(1);
    expect(adapter.preparedStartCalls).toHaveLength(1);

    await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'task-prepared-replay', seq: 3 }));
  });

  // A second delivery of the same offer under a new seq reaches the runner
  // while the first delivery waits in `open()`. Whatever the first delivery
  // then does, the second one must open nothing and send nothing.
  it.each([
    { first: 'opens and starts', sent: ['task.claim', 'task.started'], starts: 1 },
    { first: 'fails to open', sent: ['task.decline'], starts: 0 },
    { first: 'is cancelled before claim', sent: ['task.decline'], starts: 0 },
    { first: 'is cancelled with a reason', sent: ['task.decline'], starts: 0 },
  ] as const)('answers a redelivered offer that arrives during open() with nothing when the first $first', async (testCase) => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const opens: Array<{ readonly release: () => void; readonly fail: () => void }> = [];
    const runner = await makeRunner(built, adapter, sent, {
      inputPreparationLane: {
        store: built.store,
        authorizeAgentMemory: async () => {},
        open: () => new Promise<void>((resolve, reject) => {
          opens.push({
            release: () => { void built.store.open().then(resolve); },
            fail: () => reject(new Error('gc failed')),
          });
        }),
        runtime: RUNTIME,
        policyRevision: POLICY_REVISION,
      },
    });
    const taskId = 'task-prepared-overlap';

    const first = runner.handleEnvelope(preparedOffer(taskId, reference(built), 1));
    await vi.waitFor(() => expect(opens).toHaveLength(1));
    const second = runner.handleEnvelope(preparedOffer(taskId, reference(built), 2));
    if (testCase.first === 'is cancelled before claim' || testCase.first === 'is cancelled with a reason') {
      await runner.handleEnvelope(createEnvelope('task.cancel', testCase.first === 'is cancelled with a reason' ? { reason: 'stop' } : {}, { taskId, seq: 3 }));
    }
    if (testCase.first === 'fails to open') opens[0]!.fail();
    else opens[0]!.release();
    await first;
    // A second delivery that reached `open()` is let through here, so the
    // assertions below see everything it would do.
    opens.slice(1).forEach((open) => open.release());
    await second;

    expect(sent.map((envelope) => envelope.type)).toEqual(testCase.sent);
    if (testCase.first === 'is cancelled before claim' || testCase.first === 'is cancelled with a reason') {
      expect(sent[0]!.payload).toMatchObject({ reason: testCase.first === 'is cancelled with a reason' ? 'cancelled before claim: stop' : 'cancelled before claim', retryable: false });
    }
    expect(adapter.preparedStartCalls).toHaveLength(testCase.starts);
    expect(opens).toHaveLength(1);
    if (testCase.starts === 1) {
      // The running Execution still holds its pin.
      expect(built.store.get(built.recordId)?.pin?.taskId).toBe(taskId);
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId, seq: 4 }));
    }
  });
});

describe('a retained startup owner keeps its preparation pin until disposal and terminal commit are confirmed', () => {
  /** Far past both retention horizons, so GC would collect any unpinned record. */
  const afterRetention = (): number => Date.now() + 10 * 60 * 60 * 1000;

  async function expectRetained(built: Lane, taskId: string): Promise<void> {
    expect(built.store.get(built.recordId)?.pin?.taskId).toBe(taskId);
    await built.store.gc(afterRetention());
    const record = built.store.get(built.recordId);
    expect(record?.artifactBytes).toBeGreaterThan(0);
    await expect(fs.readFile(built.store.artifactPathOf(record!), 'utf8')).resolves.toBeDefined();
  }

  async function expectReleased(built: Lane): Promise<void> {
    expect(built.store.get(built.recordId)?.pin).toBeUndefined();
    await built.store.gc(afterRetention());
    expect(built.store.get(built.recordId)).toBeUndefined();
  }

  /** Cancel while start() still runs, so the offer ends with a retained startup owner. */
  async function cancelDuringStart(extra: Partial<TaskRunnerDeps> = {}) {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const releaseStart = adapter.blockStart();
    const runner = await makeRunner(built, adapter, sent, extra);
    const taskId = 'task-prepared-startup-retained';
    const offered = runner.handleEnvelope(preparedOffer(taskId, reference(built)));
    await vi.waitFor(() => expect(adapter.preparedStartCalls).toHaveLength(1));
    await runner.handleEnvelope(createEnvelope('task.cancel', { reason: 'stop' }, { taskId, seq: 2 }));
    await offered;
    // Under `device.json`, `task.cancelled` waits until the late session closes.
    expect(sent.filter((envelope) => envelope.task_id === taskId && envelope.type === 'task.cancelled')).toHaveLength(0);
    // Stop the 1s startup retry timer, so only the shutdown calls below dispose the owner.
    runner.stopAcceptingOffers();
    return { built, adapter, runner, sent, taskId, releaseStart };
  }

  it('keeps the pin while start has not returned and while the late session cannot close', async () => {
    const { built, adapter, runner, sent, taskId, releaseStart } = await cancelDuringStart();
    await expectRetained(built, taskId);

    releaseStart();
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
    const session = adapter.sessions[0]!;
    const close = session.close.bind(session);
    let closeConfirmed = false;
    session.close = async () => {
      if (!closeConfirmed) throw new RuntimeDisposalFailure({ stage: 'quiescence', reason: 'fixture tree remains live' });
      await close();
    };

    await expect(runner.shutdownActiveTasks('close fails')).rejects.toMatchObject({ name: 'RuntimeDisposalFailure' });
    expect(sent.filter((envelope) => envelope.task_id === taskId && envelope.type === 'task.cancelled')).toHaveLength(0);
    await expectRetained(built, taskId);

    closeConfirmed = true;
    await runner.shutdownActiveTasks('close succeeds');
    expect(session.closeCalled).toBe(true);
    expect(sent.filter((envelope) => envelope.task_id === taskId && envelope.type === 'task.cancelled')).toHaveLength(1);
    await expectReleased(built);
  });

  it('keeps the pin when disposal succeeds but the terminal commit fails', async () => {
    let committed = false;
    const { built, adapter, runner, sent, taskId, releaseStart } = await cancelDuringStart({
      awaitTerminalCommit: async () => { if (!committed) throw new Error('fixture terminal commit is not durable'); },
    });

    releaseStart();
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
    await expect(runner.shutdownActiveTasks('commit fails')).rejects.toMatchObject({ name: 'RuntimeDisposalFailure' });
    expect(adapter.sessions[0]!.closeCalled).toBe(true);
    expect(sent.filter((envelope) => envelope.task_id === taskId && envelope.type === 'task.cancelled')).toHaveLength(1);
    await expectRetained(built, taskId);

    committed = true;
    await runner.shutdownActiveTasks('commit succeeds');
    expect(sent.filter((envelope) => envelope.task_id === taskId && envelope.type === 'task.cancelled')).toHaveLength(1);
    await expectReleased(built);
  });
});

describe('daemon shutdown waits for a prepared offer that is still inside start()', () => {
  /** Hold a prepared offer inside start(), past the stopping check, shut down, then let start() return. */
  async function shutDownDuringStart(stopOffersFirst: boolean) {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const releaseStart = adapter.blockStart();
    const runner = await makeRunner(built, adapter, sent);
    const taskId = 'task-prepared-shutdown-during-start';

    const offered = runner.handleEnvelope(preparedOffer(taskId, reference(built)));
    await vi.waitFor(() => expect(adapter.preparedStartCalls).toHaveLength(1));
    if (stopOffersFirst) {
      // The daemon order aborts the start, so the offer settles while start() still runs.
      runner.stopAcceptingOffers();
      const shutdown = runner.shutdownActiveTasks('daemon shutting down');
      await offered;
      releaseStart();
      await shutdown;
    } else {
      const shutdown = runner.shutdownActiveTasks('daemon shutting down');
      releaseStart();
      await Promise.all([offered, shutdown]);
    }

    return {
      built,
      session: adapter.sessions[0]!,
      sent: sent.filter((envelope) => envelope.task_id === taskId).map((envelope) => envelope.type),
    };
  }

  it('does not leave the Execution running when start() returns after shutdownActiveTasks began', async () => {
    const { built, session, sent } = await shutDownDuringStart(false);

    expect(sent).toEqual(['task.claim', 'task.started', 'task.fail']);
    expect(session.interruptCalled).toBe(true);
    expect(session.closeCalled).toBe(true);
    expect(built.store.get(built.recordId)?.pin).toBeUndefined();
  });

  it('closes the late session and releases the pin in the daemon order: stopAcceptingOffers, then shutdownActiveTasks', async () => {
    const { built, session, sent } = await shutDownDuringStart(true);

    expect(sent).toEqual(['task.claim', 'task.fail']);
    expect(session.closeCalled).toBe(true);
    expect(built.store.get(built.recordId)?.pin).toBeUndefined();
  });
});

describe('every compared item declines by its own name, with no claim and no pin', () => {
  it('declines a service tier on a frozen prepared request before adapter preparation', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const prepare = vi.spyOn(adapter, 'prepare');
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent, { adapters: [{
      descriptor: { ...adapter.descriptor, supportsServiceTier: true },
      detect: () => adapter.detect(), runtimeEnvironment: () => adapter.runtimeEnvironment(), prepare,
    }] });
    await runner.handleEnvelope(preparedOffer('prepared-tier', reference(built), 1, {
      target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' }, serviceTier: 'fast' },
    }));
    expect(declineOf(sent)).toEqual({
      code: 'bad_request', reason: 'invalid_request: per-task service tier cannot change a frozen prepared request',
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(sent.some(e => e.type === 'task.claim')).toBe(false);
    expect(built.store.get(built.recordId)?.pin).toBeUndefined();
  });

  interface Case {
    readonly name: string;
    readonly code: PreparedOfferDeclineCode;
    readonly build: () => Promise<{
      readonly built: Lane;
      readonly offered: InputPreparationOfferBinding;
      /** For the one item that can only drift on the LIVE side. */
      readonly runnerOverrides?: Partial<TaskRunnerDeps>;
    }>;
  }

  const cases: Case[] = [
    {
      name: 'a reference no record on this device answers to',
      code: 'preparation_not_found',
      build: async () => {
        const built = await lane();
        return { built, offered: reference(built, { reference: 'f'.repeat(64) }) };
      },
    },
    {
      name: 'a record that was never counted',
      code: 'preparation_not_ready',
      build: async () => {
        const built = await lane({ counted: false });
        return { built, offered: reference(built) };
      },
    },
    {
      name: 'a record whose compiler proved nothing about P(D)',
      code: 'preparation_not_ready',
      build: async () => {
        const built = await lane({
          summaryOverrides: { projection: { version: 3, kind: 'unknown', digest: PROJECTION.digest }, residual: [] },
        });
        return { built, offered: reference(built) };
      },
    },
    {
      name: 'a record carrying a residual key the Host ruling never covered',
      code: 'preparation_not_ready',
      build: async () => {
        const built = await lane({
          summaryOverrides: { residual: [{ key: 'stream_options', valueClass: 'object_shape' }] },
        });
        return { built, offered: reference(built) };
      },
    },
    {
      name: 'a record whose accounting ruling was made for another runtime',
      code: 'preparation_not_ready',
      build: async () => {
        const built = await lane({
          bindingOverrides: {
            accountingPolicyRef: { ...ACCOUNTING_POLICY_REF, ruledRuntime: 'another-runtime@1+abc.1' },
          },
        });
        return { built, offered: reference(built) };
      },
    },
    {
      name: 'a record counted on another device row',
      code: 'preparation_device_mismatch',
      build: async () => {
        const built = await lane({ bindingOverrides: { deviceId: 'device-somewhere-else' } });
        return { built, offered: reference(built) };
      },
    },
    {
      name: 'a record counted for another Agent',
      code: 'preparation_agent_mismatch',
      build: async () => {
        const built = await lane({ bindingOverrides: { agentRef: 'agent-somewhere-else' } });
        return { built, offered: reference(built) };
      },
    },
    {
      name: 'a record counted under another profile revision',
      code: 'preparation_profile_revision_mismatch',
      build: async () => {
        const built = await lane({ bindingOverrides: { profileRevision: 'profile-rev-0' } });
        return { built, offered: reference(built) };
      },
    },
    {
      name: 'a limits-policy revision that moved since the count',
      code: 'preparation_policy_revision_mismatch',
      build: async () => {
        const built = await lane({ bindingOverrides: { policyRevision: 'limits-policy-r0' } });
        return { built, offered: reference(built) };
      },
    },
    {
      name: 'a re-presented request digest the record does not carry',
      code: 'preparation_request_digest_mismatch',
      build: async () => {
        const built = await lane();
        return { built, offered: reference(built, { requestDigest: 'request-digest-from-another-request' }) };
      },
    },
    {
      name: 'a re-presented envelope digest the record does not carry',
      code: 'preparation_artifact_digest_mismatch',
      build: async () => {
        const built = await lane();
        return { built, offered: reference(built, { artifactDigest: 'envelope-digest-from-another-count' }) };
      },
    },
    {
      name: 'an artifact compiled against a native closure this device no longer has',
      code: 'preparation_runtime_identity_mismatch',
      build: async () => {
        const runtime = { ...RUNTIME, provenanceDigest: 'a'.repeat(64), closureDigest: 'b'.repeat(64), packageVersion: '0.85.1001' };
        // The accounting ruling moves WITH the runtime it was ruled for, so the
        // record stays ready and the only difference left is the one this case
        // is about: the closure the device has now.
        const built = await lane({
          bindingOverrides: {
            runtime,
            accountingPolicyRef: {
              ...ACCOUNTING_POLICY_REF,
              ruledRuntime: inputPreparationRuntimeIdentityString(runtime),
            },
          },
        });
        return { built, offered: reference(built) };
      },
    },
    {
      name: 'a model-visible tool set that is not the counted one',
      code: 'preparation_tool_set_mismatch',
      build: async () => {
        const built = await lane({
          summaryOverrides: {
            toolNames: [`mcp__${SERVER_NAME}__echo`, `mcp__${SERVER_NAME}__vanished`],
          },
        });
        return { built, offered: reference(built) };
      },
    },
    {
      name: 'a live toolset with no executor definition revision',
      code: 'preparation_tool_surface_unfingerprintable',
      build: async () => {
        const built = await lane();
        return { built, offered: reference(built), runnerOverrides: {
          getMcpToolsetSnapshot: () => ({ toolsets: built.toolsets, definitionRevisions: new Map() }),
        } };
      },
    },
    {
      name: 'a definition revision or argv the record did not bind',
      code: 'preparation_tool_binding_digest_mismatch',
      build: async () => {
        const built = await lane({ summaryOverrides: { toolBindingDigest: 'e'.repeat(64) } });
        return { built, offered: reference(built) };
      },
    },
    {
      name: 'a schema surface the record did not count',
      code: 'preparation_observation_digest_mismatch',
      build: async () => {
        const built = await lane({ summaryOverrides: { observationDigest: 'a'.repeat(64) } });
        return { built, offered: reference(built) };
      },
    },
  ];

  it.each(cases)('declines $name as $code', async ({ code, build }) => {
    const { built, offered, runnerOverrides } = await build();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent, runnerOverrides ?? {});

    await runner.handleEnvelope(preparedOffer(`task-${code}`, offered));

    expect(declineCode(sent)).toBe(code);
    expect(declineReason(sent)).not.toContain(code);
    const declined = sent.find((envelope) => envelope.type === 'task.decline');
    expect(declined?.type === 'task.decline' ? declined.payload.retryable : undefined).toBe(false);
    expect(sent.filter((envelope) => envelope.type === 'task.claim')).toHaveLength(0);
    expect(adapter.preparedStartCalls).toHaveLength(0);
    expect(adapter.startCalls).toHaveLength(0);
    expect(built.store.get(built.recordId)?.pin).toBeUndefined();
  });

  it('admits a counted preparation when its toolset reloads during runtime detection', async () => {
    const built = await lane({ registryRevision: true, taskContext: true });
    const registry = new McpToolsetRegistry(Object.fromEntries(built.toolsets));
    const admittedSnapshot = registry.snapshot();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    vi.spyOn(adapter, 'detect').mockImplementationOnce(async () => {
      registry.reload({ [TOOLSET_ID]: { mcpServers: { [SERVER_NAME]: { command: built.serverCommand, args: ['--reloaded'] } } } }, admittedSnapshot.revision);
      return { kind: 'available' };
    });
    const sent: Envelope[] = [];
    const getMcpToolsetSnapshot = vi.fn(() => registry.snapshot());
    const runner = await makeRunner(built, adapter, sent, { getMcpToolsetSnapshot, hostTaskContextAvailable: () => true });
    try {
      await runner.handleEnvelope(preparedOffer('task-prepared-reload-during-detect', reference(built)));

      expect(registry.snapshot().definitionRevisions.get(TOOLSET_ID)).not.toBe(admittedSnapshot.definitionRevisions.get(TOOLSET_ID));
      expect(getMcpToolsetSnapshot).toHaveBeenCalledTimes(1);
      expect(sent.map(envelope => envelope.type)).toEqual(['task.claim', 'task.started']);
      const start = adapter.preparedStartCalls[0]!;
      expect(start.preparation.toolsetDefinitionRevisions).toEqual({ [TOOLSET_ID]: admittedSnapshot.definitionRevisions.get(TOOLSET_ID) });
      expect(start.input.mcpServers?.[SERVER_NAME]).toEqual({
        command: built.serverCommand,
        args: ['--stdio', expect.stringMatching(/host-toolset-[0-9a-f-]+-context\.json$/u)],
        taskContext: true,
      });
    } finally {
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'task-prepared-reload-during-detect', seq: 2 }));
    }
  });

  it('declines a prepared offer on a daemon with no input-preparation lane at all', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent, { inputPreparationLane: undefined });

    await runner.handleEnvelope(preparedOffer('task-no-lane', reference(built)));

    expect(declineCode(sent)).toBe('preparation_lane_unconfigured');
    expect(sent.filter((envelope) => envelope.type === 'task.claim')).toHaveLength(0);
    expect(built.store.get(built.recordId)?.pin).toBeUndefined();
  });

  it('declines a prepared offer when the preparation store cannot be opened at all', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    // The lane is configured, the record is on disk and counted, and the
    // reference names it. The ONLY thing that fails is the open the lane awaits
    // before its first lookup — the failure a restarted daemon meets when the
    // store directory is unreadable. It must not be reported as
    // `preparation_not_found`: an unopened store and an empty one mean opposite
    // things, and the offer would otherwise be refused for a record that exists.
    const runner = await makeRunner(built, adapter, sent, {
      inputPreparationLane: {
        store: built.store,
        authorizeAgentMemory: async () => {},
        open: () => Promise.reject(new Error('disk gone')),
        runtime: RUNTIME,
        policyRevision: POLICY_REVISION,
      },
    });

    await runner.handleEnvelope(preparedOffer('task-store-unavailable', reference(built)));

    const declines = sent.filter((envelope) => envelope.type === 'task.decline');
    expect(declines).toHaveLength(1);
    expect(declineCode(sent)).toBe('preparation_store_unavailable');
    expect(declineReason(sent)).toContain('disk gone');
    const declined = declines[0]!;
    expect(declined.type === 'task.decline' ? declined.payload.retryable : undefined).toBe(false);
    expect(sent.filter((envelope) => envelope.type === 'task.claim')).toHaveLength(0);
    expect(built.store.get(built.recordId)?.pin).toBeUndefined();
    expect(adapter.preparedStartCalls).toHaveLength(0);
    expect(adapter.startCalls).toHaveLength(0);
  });

  // `task.decline` leaves this device. A store open error can be a Node
  // filesystem error that names its absolute path; the reason must not carry it.
  it('declines an unopenable store with the filesystem error but no local path', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const brokenStoreDir = await tempDir('byok prepared broken store-');
    // A file where the record directory goes, so the real open fails.
    await fs.writeFile(path.join(brokenStoreDir, 'input-preparation'), 'not a directory');
    const brokenStore = new InputPreparationStore({
      storeDir: brokenStoreDir,
      retentionMs: 60 * 60 * 1000,
      retryHorizonMs: 60 * 60 * 1000,
    });
    const runner = await makeRunner(built, adapter, sent, {
      inputPreparationLane: {
        store: brokenStore,
        authorizeAgentMemory: async () => {},
        open: () => brokenStore.open(),
        runtime: RUNTIME,
        policyRevision: POLICY_REVISION,
      },
    });

    await runner.handleEnvelope(preparedOffer('task-store-path', reference(built)));

    expect(declineOf(sent)).toEqual({
      code: 'preparation_store_unavailable',
      reason: "the preparation store could not be opened: ENOTDIR: not a directory, mkdir '<local path>'",
    });
    expect(declineReason(sent)).not.toContain(brokenStoreDir);
    expect(declineReason(sent)).not.toContain(path.basename(brokenStoreDir));
  });

  it('declines a pin the store cannot write with the store\'s own message, never the filesystem path', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    // A directory where the record log goes, so the real pin append fails.
    // The store wraps that filesystem error in a fixed message, so this
    // reason needs no redaction; the test keeps that fact pinned.
    const recordLog = path.join(built.storeDir, 'input-preparation', 'records.jsonl');
    await fs.rm(recordLog);
    await fs.mkdir(recordLog);
    const runner = await makeRunner(built, adapter, sent);

    await runner.handleEnvelope(preparedOffer('task-pin-path', reference(built)));

    expect(declineOf(sent)).toEqual({
      code: 'preparation_not_ready',
      reason: 'the preparation pin could not be written: '
        + 'the input-preparation record could not be durably written; the log is quarantined until it is revalidated',
    });
    expect(declineReason(sent)).not.toContain(built.storeDir);
    expect(sent.filter((envelope) => envelope.type === 'task.claim')).toHaveLength(0);
    expect(adapter.preparedStartCalls).toHaveLength(0);
  });
});

describe('prepared Agent memory admission declines with its exact typed reason', () => {
  const MEMORY_HELPER = MEMORY_BINS;

  function nothingCommitted(sent: readonly Envelope[], adapter: StubRuntimeAdapter, runner: TaskRunner): void {
    expect(sent.filter((envelope) => envelope.type === 'task.claim')).toHaveLength(0);
    expect(adapter.preparedStartCalls).toHaveLength(0);
    expect(contextFor(runner).memoryContextByToken.size).toBe(0);
  }

  async function memoryOnlyRunner(extra: Partial<TaskRunnerDeps> = {}) {
    const memoryRecord = await memoryOnlyRecord();
    const support = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(support, adapter, sent, {
      ...MEMORY_HELPER,
      inputPreparationLane: {
        store: memoryRecord.store,
        authorizeAgentMemory: async () => {},
        open: () => memoryRecord.store.open(),
        runtime: RUNTIME,
        policyRevision: POLICY_REVISION,
      },
      ...extra,
    });
    const offer = (taskId: string, seq = 1) => preparedOffer(taskId, {
      reference: memoryRecord.recordId, requestDigest: REQUEST_DIGEST, artifactDigest: ENVELOPE_DIGEST,
    }, seq, { agentMemory: 'read', requiredToolsets: undefined });
    return { memoryRecord, adapter, sent, runner, offer };
  }

  it('declines a lowered local ceiling as scope_denied: agent_memory_denied through the real service authority', async () => {
    let ceiling: 'none' | 'read' | 'read-write' = 'read';
    const service = createInputPreparationService({
      storeDir: await tempDir('byok-prepared-ceiling-service-'),
      limits: validateInputPreparationLimits({
        revision: POLICY_REVISION, maxRequestBytes: 1_000, maxArtifactBytes: 1_000, maxScopeAggregateBytes: 1_000,
        maxInFlight: 1, maxCounterCallsPerScope: 1, counterTimeoutMs: 1_000, preparationDeadlineMs: 1_000,
        retentionMs: 60_000, retryHorizonMs: 60_000,
      }),
      authorityResolver: {
        async resolveSource({ source }) { return { authorized: true, source }; },
        async resolveScope(claim) { return { authorized: true, grant: { ...claim, scopeId: SCOPE_ID, agentMemory: ceiling } }; },
      },
      compiler: { runtime: RUNTIME, compile: async () => { throw new Error('not used'); } } as never,
      toolSurface: {
        resolveBinding: async () => { throw new Error('not used'); },
        assemble: async () => { throw new Error('not used'); },
      },
    });
    const observe = vi.spyOn(preparedAgentMemory, 'observePreparedMemory');
    try {
      const fixture = await memoryOnlyRunner();
      const runner = await makeRunner(await lane(), fixture.adapter, fixture.sent, {
        ...MEMORY_HELPER,
        inputPreparationLane: {
          store: fixture.memoryRecord.store,
          authorizeAgentMemory: (binding) => service.authorizeAgentMemory(binding),
          open: () => fixture.memoryRecord.store.open(),
          runtime: RUNTIME,
          policyRevision: POLICY_REVISION,
        },
      });
      // The record was prepared under a read ceiling; the operator lowers it.
      await expect(service.authorizeAgentMemory(fixture.memoryRecord.store.get(fixture.memoryRecord.recordId)!.binding)).resolves.toBeUndefined();
      ceiling = 'none';

      await runner.handleEnvelope(fixture.offer('task-memory-ceiling'));

      expect(declineOf(fixture.sent)).toEqual({ code: 'scope_denied', reason: 'agent_memory_denied' });
      expect(fixture.memoryRecord.store.get(fixture.memoryRecord.recordId)?.pin).toBeUndefined();
      expect(observe).not.toHaveBeenCalled();
      nothingCommitted(fixture.sent, fixture.adapter, runner);
    } finally {
      observe.mockRestore();
    }
  });

  it('declines an unavailable secure platform as unsupported_input: agent_memory_unavailable without probing', async () => {
    // Native Linux is available without any helper, so dropping the helper
    // alone does not make the platform unavailable on every OS: force the
    // single platform gate closed instead.
    const available = vi.spyOn(agentMemory, 'isAgentMemorySecureFilesystemAvailable').mockReturnValue(false);
    const observe = vi.spyOn(preparedAgentMemory, 'observePreparedMemory');
    try {
      const fixture = await memoryOnlyRunner();
      await fixture.runner.handleEnvelope(fixture.offer('task-memory-unavailable'));
      expect(declineOf(fixture.sent)).toEqual({ code: 'unsupported_input', reason: 'agent_memory_unavailable' });
      expect(available).toHaveBeenCalled();
      expect(observe).not.toHaveBeenCalled();
      nothingCommitted(fixture.sent, fixture.adapter, fixture.runner);
    } finally {
      available.mockRestore();
      observe.mockRestore();
    }
  });

  it('declines a failed descriptor probe as toolsets_unobservable: agent_memory_descriptor_unobservable, never echoing transport text', async () => {
    const observe = vi.spyOn(preparedAgentMemory, 'observePreparedMemory')
      .mockRejectedValue(new Error('MCP server exited before the exchange completed: /private/secret/path'));
    try {
      const fixture = await memoryOnlyRunner();
      await fixture.runner.handleEnvelope(fixture.offer('task-memory-descriptor-unobservable'));
      expect(declineOf(fixture.sent)).toEqual({ code: 'toolsets_unobservable', reason: 'agent_memory_descriptor_unobservable' });
      expect(fixture.memoryRecord.store.get(fixture.memoryRecord.recordId)?.pin).toBeUndefined();
      nothingCommitted(fixture.sent, fixture.adapter, fixture.runner);
    } finally {
      observe.mockRestore();
    }
  });

  it.each([
    ['the observed descriptor', { ...MEMORY, observation: { ...MEMORY.observation, protocolVersion: '2025-06-18' } }, 'preparation_observation_digest_mismatch'],
  ] as const)('declines drift in %s at offer admission before pin, with no claim and no token', async (_label, drifted, reason) => {
    const observe = vi.spyOn(preparedAgentMemory, 'observePreparedMemory').mockResolvedValue(drifted as PreparedAgentMemoryState);
    try {
      const fixture = await memoryOnlyRunner();
      await fixture.runner.handleEnvelope(fixture.offer('task-memory-drift'));
      expect(declineCode(fixture.sent)).toBe(reason);
      expect(fixture.memoryRecord.store.get(fixture.memoryRecord.recordId)?.pin).toBeUndefined();
      nothingCommitted(fixture.sent, fixture.adapter, fixture.runner);
    } finally {
      observe.mockRestore();
    }
  });

  it('revokes the minted memory token and emits one truthful task.fail when the post-claim launch fails', async () => {
    const observe = vi.spyOn(preparedAgentMemory, 'observePreparedMemory').mockResolvedValue(MEMORY);
    try {
      const fixture = await memoryOnlyRunner();
      fixture.adapter.startError = new Error('prepared runtime refused to start');
      const tokens = contextFor(fixture.runner).memoryContextByToken;
      const registered = vi.spyOn(tokens, 'set');
      await fixture.runner.handleEnvelope(fixture.offer('task-memory-launch-fails'));

      expect(fixture.sent.filter((envelope) => envelope.type === 'task.claim')).toHaveLength(1);
      // The token WAS minted for the launch that failed…
      const minted = registered.mock.calls[0]?.[0];
      expect(minted).toMatch(/^[0-9a-f-]+\.[0-9a-f-]+$/u);
      // …and is gone once the offer settled, with the file that carried it:
      // no memory operation can use it.
      const memoryServer = fixture.adapter.preparedStartCalls[0]!.input.mcpServers![AGENT_MEMORY_MCP_SERVER_NAME]!;
      if ('url' in memoryServer) throw new Error('expected stdio memory helper');
      await expect(fs.stat(memoryServer.args!.at(-1)!)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(tokens.has(minted!)).toBe(false);
      expect(tokens.size).toBe(0);
      await expect(fixture.runner.recallAgentMemory({ contextToken: minted!, path: 'MEMORY.md' })).rejects.toThrow(/invalid, expired/u);
      const failures = fixture.sent.filter((envelope) => envelope.type === 'task.fail');
      expect(failures).toHaveLength(1);
      expect(failures[0]!.payload).toMatchObject({ retryable: false, agentRef: AGENT_REF });
      expect(fixture.sent.some((envelope) => envelope.type === 'task.complete')).toBe(false);
      await vi.waitFor(() => expect(fixture.memoryRecord.store.get(fixture.memoryRecord.recordId)?.pin).toBeUndefined());
    } finally {
      observe.mockRestore();
    }
  });

  it('turns a post-claim memory binding failure into a truthful task.fail instead of a raw throw', async () => {
    const observe = vi.spyOn(preparedAgentMemory, 'observePreparedMemory').mockResolvedValue(MEMORY);
    const bind = vi.spyOn(taskRunnerMcpContexts, 'withAgentMemoryMcp').mockImplementation(() => {
      throw new Error('agent_memory_launch_invalid');
    });
    try {
      const fixture = await memoryOnlyRunner();
      await expect(fixture.runner.handleEnvelope(fixture.offer('task-memory-bind-fails'))).resolves.toBeUndefined();

      expect(fixture.sent.filter((envelope) => envelope.type === 'task.claim')).toHaveLength(1);
      const failures = fixture.sent.filter((envelope) => envelope.type === 'task.fail');
      expect(failures).toHaveLength(1);
      expect(failures[0]!.payload).toMatchObject({
        reason: 'agent_memory_unavailable: the sealed Agent memory helper could not be bound for launch',
        retryable: false,
        agentRef: AGENT_REF,
      });
      expect(fixture.adapter.preparedStartCalls).toHaveLength(0);
      expect(contextFor(fixture.runner).memoryContextByToken.size).toBe(0);
      await vi.waitFor(() => expect(fixture.memoryRecord.store.get(fixture.memoryRecord.recordId)?.pin).toBeUndefined());
    } finally {
      observe.mockRestore();
      bind.mockRestore();
    }
  });
});

describe('ordinary offers are untouched by the prepared lane', () => {
  it('runs a task.offer without a preparation on the instruction lane while a preparation record sits in the store', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent);

    await runner.handleEnvelope(createEnvelope(
      'task.offer',
      {
        instruction: 'an ordinary instruction',
        target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
        agentRef: AGENT_REF,
        ...FRESH_OFFER,
        requiredToolsets: [TOOLSET_ID],
      },
      { taskId: 'task-ordinary', seq: 1 },
    ));

    expect(sent.filter((envelope) => envelope.type === 'task.decline')).toHaveLength(0);
    expect(adapter.startCalls).toHaveLength(1);
    // The Agent lane prepends its memory guidance; the offered instruction is
    // still the one that reached the runtime.
    expect(adapter.startCalls[0]?.task.instruction).toContain('an ordinary instruction');
    expect(adapter.preparedStartCalls).toHaveLength(0);
    // Nothing on the ordinary lane touches a preparation record.
    expect(built.store.get(built.recordId)?.pin).toBeUndefined();

    await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'task-ordinary', seq: 2 }));
  });
});

describe('prepared continuation terminal authority', () => {
  it('daemon projection emits exactly one task.fail for a typed Pi refusal, without completing or retrying', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent);
    const taskId = 'prepared-continuation-refused';
    await runner.handleEnvelope(preparedOffer(taskId, reference(built), 1));
    expect(adapter.sessions).toHaveLength(1);
    let failure: unknown;
    try {
      mapPiMessageToAgentEvent({ type: 'prepared_run_refused', code: 'prepared_context_drift', sequence: 2 });
    } catch (error) { failure = error; }
    expect(failure).toMatchObject({ name: 'RuntimeExecutionFailure', message: 'prepared_context_drift' });
    adapter.sessions[0]!.fail(failure as Error);
    await vi.waitFor(() => expect(sent.find(event => event.type === 'task.fail')?.payload)
      .toMatchObject({ reason: 'prepared_context_drift', retryable: false }));
    expect(sent.filter(event => event.type === 'task.fail')).toHaveLength(1);
    expect(sent.some(event => event.type === 'task.complete')).toBe(false);
    expect(adapter.preparedStartCalls).toHaveLength(1);
  });
});

describe('prepared daemon-authored message egress', () => {
  const messageEgress = { mode: 'required', contract: 'example.chat.v1', contentType: 'text/markdown', maxBytes: 10_000 } as const;

  it.each([false, true])('uses no reserved helper (bins configured: %s), publishes the final text and waits for exact acceptance', async configured => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const preflight = vi.fn(async () => { throw new Error('prepared must not run helper preflight'); });
    const runner = await makeRunner(built, adapter, sent, {
      tenantId: 'tenant-prepared',
      agentMessageMcpPreflight: preflight,
      ...(configured ? {
        agentMessageMcpBin: { command: '/unused/message', args: [] },
        agentMemoryMcpBin: { command: '/unused/memory', args: [] },
      } : {}),
    });
    const taskId = `prepared-message-${configured}`;
    await runner.handleEnvelope(preparedOffer(taskId, reference(built), 1, { messageEgress }));
    expect(declineReasonOrNone(sent)).toBeUndefined();
    expect(adapter.preparedStartCalls).toHaveLength(1);
    expect(Object.keys(adapter.preparedStartCalls[0]!.input.mcpServers ?? {})).toEqual([SERVER_NAME]);
    expect(preflight).not.toHaveBeenCalled();
    const session = adapter.sessions[0]!;
    session.emit({ type: 'progress', text: 'earlier reasoning' });
    session.emit({ type: 'tool_use', tool: 'teamserver_echo' });
    const delta = mapPiMessageToAgentEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '**prepared reply**' } });
    expect(delta).toEqual({ type: 'progress', text: '**prepared reply**' });
    session.emit(delta!);
    session.emit({ type: 'usage', inputTokens: 1200, outputTokens: 20 });
    session.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(sent.some(e => e.type === 'agent.message.publish')).toBe(true));
    const published = sent.find(e => e.type === 'agent.message.publish');
    if (published?.type !== 'agent.message.publish' || published.payload.sealed !== undefined) throw new Error('missing message');
    expect(published.payload.body).toBe('**prepared reply**');
    expect(sent.some(e => e.type === 'task.complete')).toBe(false);
    const exact = {
      agentRef: AGENT_REF, sessionRef: published.payload.sessionRef,
      contract: published.payload.contract, messageId: published.payload.messageId,
      cursor: published.payload.cursor, contentHash: published.payload.contentHash,
    };
    await runner.handleEnvelope(createEnvelope('agent.message.disposition', {
      ...exact, outcome: 'held', receiptId: '10000000-0000-4000-8000-000000000001', reasonCode: 'freshness_pending',
    }, { taskId, seq: 2 }));
    expect(sent.some(e => e.type === 'task.complete')).toBe(false);
    await runner.handleEnvelope(createEnvelope('agent.message.disposition', {
      ...exact, outcome: 'accepted', receiptId: '10000000-0000-4000-8000-000000000002',
    }, { taskId, seq: 3 }));
    await vi.waitFor(() => expect(sent.some(e => e.type === 'task.complete')).toBe(true));
    const completed = sent.find(e => e.type === 'task.complete');
    expect(completed?.payload).toMatchObject({ preparedObservation: { requestDigest: REQUEST_DIGEST, initialPromptTokens: 1200, maxPromptTokens: 1200 } });
    await runner.shutdownActiveTasks('test complete');
  });

  it.each(['missing', 'unreadable', 'overflow'] as const)('publishes no body when prepared usage is %s', async usage => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
    const sent: Envelope[] = [];
    const runner = await makeRunner(built, adapter, sent, { tenantId: 'tenant-prepared' });
    await runner.handleEnvelope(preparedOffer('prepared-no-message', reference(built), 1, { messageEgress }));
    expect(adapter.sessions).toHaveLength(1);
    const session = adapter.sessions[0]!;
    session.emit({ type: 'progress', text: 'must never be published' });
    if (usage === 'unreadable') session.emit({ type: 'usage', outputTokens: 10 });
    if (usage === 'overflow') session.emit({ type: 'usage', inputTokens: MODEL.contextWindow, outputTokens: 10 });
    session.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(sent.some(e => e.type === 'task.fail')).toBe(true));
    expect(sent.some(e => e.type === 'agent.message.publish' || e.type === 'task.complete')).toBe(false);
    await runner.shutdownActiveTasks('test complete');
  });

});

describe('a tool-less prepared record (requiredToolsets [], agentMemory none, the offer omits requiredToolsets)', () => {
  const ALL_MODES: RuntimeCapabilities = { ...MCP_CAPABLE };
  const selector = SUMMARY_SELECTION;
  const document = { schemaVersion: 'test.internal-summary.v1', text: 'Frozen input summary.' };

  function toollessLane(record: { readonly store: InputPreparationStore }) {
    return {
      store: record.store,
      authorizeAgentMemory: async () => {},
      open: () => record.store.open(),
      runtime: RUNTIME,
      policyRevision: POLICY_REVISION,
    };
  }

  function toollessOffer(recordId: string, taskId: string, overrides: Partial<TaskOfferPlainPayload> = {}): Envelope {
    return preparedOffer(taskId, { reference: recordId, requestDigest: REQUEST_DIGEST, artifactDigest: ENVELOPE_DIGEST },
      1, { requiredToolsets: undefined, terminalProjection: selector, ...overrides });
  }

  function expectNothingCommitted(
    sent: readonly Envelope[],
    adapter: StubRuntimeAdapter,
    record: { readonly store: InputPreparationStore; readonly recordId: string },
  ): void {
    const declined = sent.find((envelope) => envelope.type === 'task.decline');
    expect(declined?.type === 'task.decline' ? declined.payload.retryable : undefined).toBe(false);
    expect(sent.filter((envelope) => envelope.type === 'task.claim')).toHaveLength(0);
    expect(adapter.preparedStartCalls).toHaveLength(0);
    expect(adapter.startCalls).toHaveLength(0);
    expect(record.store.get(record.recordId)?.pin).toBeUndefined();
  }

  async function run(
    record: { readonly store: InputPreparationStore; readonly recordId: string },
    offer: (recordId: string) => Envelope,
    options: {
      readonly adapter?: StubRuntimeAdapter;
      readonly extra?: Partial<TaskRunnerDeps>;
      readonly support?: Lane;
    } = {},
  ) {
    const support = options.support ?? await lane();
    const adapter = options.adapter ?? new StubRuntimeAdapter('pi', { kind: 'available' }, ALL_MODES);
    const sent: Envelope[] = [];
    const pin = vi.spyOn(record.store, 'pin');
    const runner = await makeRunner(support, adapter, sent, {
      inputPreparationLane: toollessLane(record),
      ...options.extra,
    });
    await runner.handleEnvelope(offer(record.recordId));
    return { sent, adapter, runner, pin };
  }

  it('admits a record counted by the real daemon assembler: producer, admission and launch agree on both digests', async () => {
    const counted = await createPreparedToolSurfaceAssembler({
      toolsetRegistry: new McpToolsetRegistry({
        unrelated: { mcpServers: { otherserver: { command: process.execPath, args: ['--version'] } } },
      }),
      runtimeEnv: async () => ({ PATH: process.env.PATH ?? '' }),
    }).assemble({
      agentMemory: 'none', requiredToolsets: [], terminalProjection: SUMMARY_SELECTION,
      runtimeIdentity: inputPreparationRuntimeIdentityString(RUNTIME),
    });
    if (!counted.ok) throw new Error(`${counted.code}: ${counted.detail}`);
    const record = await toollessRecord({ counted: counted.surface });
    const stored = record.store.get(record.recordId);
    if (stored === undefined) throw new Error('tool-less record disappeared');
    const admitted = await admitPreparedOffer({
      record: stored, artifactPath: record.store.artifactPathOf(stored),
      offered: { reference: record.recordId, requestDigest: REQUEST_DIGEST, artifactDigest: ENVELOPE_DIGEST },
      agentRef: AGENT_REF, deviceId: DEVICE_ID, policyRevision: POLICY_REVISION, runtime: RUNTIME,
      offeredAgentMemory: 'none', memory: null, terminalProjection: SUMMARY_SELECTION,
      observation: {}, servers: [], toolsetDefinitionRevisions: {}, nowMs: Date.now(),
    });
    if (!admitted.ok) throw new Error(`${admitted.code}: ${admitted.detail}`);
    expect(admitted.launch.agentMemory).toBe('none');
    expect(admitted.launch.memory).toBeNull();
    expect(admitted.launch.toolsetDefinitionRevisions).toEqual({});
    // Admission recomputed both digests from live facts and matched the producer's.
    expect(admitted.launch.toolBindingDigest).toBe(counted.surface.toolBindingDigest);
    expect(admitted.launch.observationDigest).toBe(counted.surface.observationDigest);
  });

  it('still declines a missing observation while servers are projected (fail closed, not defaulted)', async () => {
    const built = await lane();
    const stored = built.store.get(built.recordId);
    if (stored === undefined) throw new Error('record disappeared');
    const declined = await admitPreparedOffer({
      record: stored, artifactPath: built.store.artifactPathOf(stored),
      offered: reference(built),
      agentRef: AGENT_REF, deviceId: DEVICE_ID, policyRevision: POLICY_REVISION, runtime: RUNTIME,
      offeredAgentMemory: 'none', memory: null,
      observation: undefined,
      servers: [{ serverName: SERVER_NAME, toolsetId: TOOLSET_ID, command: built.serverCommand, args: ['--stdio'] }],
      toolsetDefinitionRevisions: { [TOOLSET_ID]: TOOLSET_REVISION }, nowMs: Date.now(),
    });
    expect(declined).toMatchObject({ ok: false, code: 'preparation_tool_set_mismatch' });
  });

  it('declines a tool-bearing record for a tool-less offer (preparation_tool_set_mismatch), before any pin', async () => {
    const built = await lane();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, ALL_MODES);
    const { sent, pin } = await run(built, (id) => toollessOffer(id, 'task-toolbearing-for-toolless', { terminalProjection: undefined }), { adapter, support: built });
    expect(declineCode(sent)).toBe('preparation_tool_set_mismatch');
    expectNothingCommitted(sent, adapter, built);
    expect(pin).not.toHaveBeenCalled();
  });

  it('declines a tool-less record for an offer that names a toolset (preparation_tool_set_mismatch), before any pin', async () => {
    const record = await toollessRecord();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, ALL_MODES);
    const { sent, pin } = await run(record, (id) => toollessOffer(id, 'task-toolless-for-toolbearing', { requiredToolsets: [TOOLSET_ID] }), {
      adapter,
    });
    expect(declineCode(sent)).toBe('preparation_tool_set_mismatch');
    expectNothingCommitted(sent, adapter, record);
    expect(pin).not.toHaveBeenCalled();
  });

  it('declines an Agent memory selection that differs from a tool-less record, and a tool-less offer for a memory record', async () => {
    const record = await toollessRecord();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, ALL_MODES);
    const wantsMemory = await run(record, (id) => toollessOffer(id, 'task-toolless-wants-memory', { agentMemory: 'read' }), { adapter });
    expect(declineOf(wantsMemory.sent)).toEqual({ code: 'agent_memory_mismatch', reason: 'the offered Agent memory selection differs from the named preparation' });
    expectNothingCommitted(wantsMemory.sent, adapter, record);

    const memoryRecord = await memoryOnlyRecord();
    const memoryAdapter = new StubRuntimeAdapter('pi', { kind: 'available' }, ALL_MODES);
    const wantsNone = await run(memoryRecord, (id) => toollessOffer(id, 'task-memory-record-wants-none', { agentMemory: 'none' }), { adapter: memoryAdapter });
    expect(declineOf(wantsNone.sent)).toEqual({ code: 'agent_memory_mismatch', reason: 'the offered Agent memory selection differs from the named preparation' });
    expectNothingCommitted(wantsNone.sent, memoryAdapter, memoryRecord);
  });

  it('is rejected by the protocol schema when an offer names an empty requiredToolsets', () => {
    const parsed = TaskOfferPlainPayloadSchema.safeParse({
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY, target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
      agentRef: AGENT_REF, preparation: { reference: 'r', requestDigest: REQUEST_DIGEST, artifactDigest: ENVELOPE_DIGEST },
      agentMemory: 'none', requiredToolsets: [], terminalProjection: selector,
    });
    expect(parsed.success).toBe(false);
  });

  it('fails without a submitted outcome even on a v3 server with no result-document capability flag', async () => {
    const record = await toollessRecord();
    const { sent, adapter } = await run(record, id => toollessOffer(id, 'task-no-submission'));
    expect(sent.some(envelope => envelope.type === 'task.decline')).toBe(false);
    const session = adapter.sessions[0]!;
    session.emit({ type: 'progress', text: JSON.stringify(document) });
    session.emit({ type: 'usage', inputTokens: 1_000, outputTokens: 10 });
    session.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(sent.some(envelope => envelope.type === 'task.fail')).toBe(true));
    const failed = sent.find(envelope => envelope.type === 'task.fail');
    if (failed?.type !== 'task.fail' || failed.payload.sealed !== undefined) throw new Error('expected task.fail');
    expect(failed.payload.reason.startsWith(RESULT_NOT_SUBMITTED_REASON_PREFIX)).toBe(true);
    expect(failed.payload.retryable).toBe(false);
    expect(sent.some(envelope => envelope.type === 'task.complete')).toBe(false);
  });

  it('declines a different frozen result schema before pin, claim or launch', async () => {
    const record = await toollessRecord();
    const { sent, adapter, pin } = await run(record, id => toollessOffer(id, 'task-schema-drift', {
      terminalProjection: { ...selector, schema: { ...selector.schema, required: ['schemaVersion'] } },
    }));
    expect(declineCode(sent)).toBe('preparation_result_schema_mismatch');
    expectNothingCommitted(sent, adapter, record);
    expect(pin).not.toHaveBeenCalled();
  });

  it('fails usage_unavailable and completes nothing when no usage was observed before turn_end', async () => {
    const record = await toollessRecord();
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, ALL_MODES);
    const { sent } = await run(record, (id) => toollessOffer(id, 'task-toolless-no-usage'), { adapter });
    adapter.sessions[0]!.emit({ type: 'progress', text: JSON.stringify(document) });
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(sent.some((envelope) => envelope.type === 'task.fail')).toBe(true));
    const failed = sent.find((envelope) => envelope.type === 'task.fail');
    if (failed?.type !== 'task.fail' || failed.payload.sealed !== undefined) throw new Error('no task.fail');
    expect(failed.payload.reason.startsWith(`${PREPARED_USAGE_UNAVAILABLE_REASON_PREFIX}:`)).toBe(true);
    expect(sent.some((envelope) => envelope.type === 'task.complete')).toBe(false);
  });
});

function declineReasonOrNone(sent: readonly Envelope[]): string | undefined {
  const declined = sent.find(e => e.type === 'task.decline');
  return declined?.type === 'task.decline' && declined.payload.sealed === undefined ? declined.payload.reason : undefined;
}

it('the real daemon sends prepared Agent egress to the Host as the runtime produced it', async () => {
  // Synthetic preparation authority only: reuse the durable ready record.
  // Runner, daemon routing and transport all execute normally.
  const built = await lane({ registryRevision: true, bindingOverrides: { deviceId: 'device-1' } });
  const server = await TestServer.start();
  const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, MCP_CAPABLE);
  const compiler = {
    runtime: RUNTIME, compile: async () => { throw new Error('fixture is already prepared'); },
  } as never;
  vi.spyOn(mcpProbe, 'probeMcpServer').mockImplementation(async () => built.observation[SERVER_NAME]!);
  const daemon = createTestDaemonWithAdapters({ storage: { scratchRoot: testScratchRoot() },
    localAgentRelease: { version: '0.0.0-test' }, productName: 'Prepared egress', productId: 'prepared-egress-transport',
    serverUrl: server.url, storeDir: built.storeDir,
    agentHome: { hostStorageRoot: await tempDir('prepared-wire-home-') },
    agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
    mcpToolsets: Object.fromEntries(built.toolsets),
    inputPreparation: {
      limits: { revision: POLICY_REVISION, maxRequestBytes: 256000, maxArtifactBytes: 200000,
        maxScopeAggregateBytes: 400000, maxInFlight: 4, maxCounterCallsPerScope: 8,
        counterTimeoutMs: 5000, preparationDeadlineMs: 8000, retentionMs: 60000, retryHorizonMs: 30000 },
      authorityResolver: {
        resolveScope: async (claim) => ({
          authorized: true,
          grant: { ...claim, scopeId: SCOPE_ID, agentMemory: 'none' as const },
        }),
        resolveSource: async () => { throw new Error('no preparation requested'); },
      },
    },
  }, [adapter], { inputPreparationCompiler: () => compiler });
  ownedCleanups.push(async () => { await daemon.stop(); await server.close(); vi.restoreAllMocks(); });
  const device = await daemon.pair('prepared-wire-pair');
  expect(device.deviceId).toBe('device-1');
  await daemon.start();
  const taskId = 'prepared-wire-task';
  server.send(preparedOffer(taskId, reference(built), server.nextSeq()));
  await server.waitFor(e => e.type === 'task.started' && e.task_id === taskId);
  // Each event is awaited on the wire before the next one: the latest-value
  // lane keeps only the newest event of one batch.
  const toolUse = { type: 'tool_use', tool: '/private/path/tool', input: { argv: ['--synthetic-secret=prepared'] } } as const;
  adapter.sessions[0]!.emit(toolUse);
  const progressed = await server.waitFor(e => e.type === 'task.progress' && e.task_id === taskId);
  expect(progressed.payload).toMatchObject({ events: [toolUse] });
  adapter.sessions[0]!.emit({ type: 'progress', text: 'private prepared reply' });
  adapter.sessions[0]!.emit({ type: 'usage', inputTokens: 1200, outputTokens: 10 });
  adapter.sessions[0]!.emit({ type: 'turn_end' });
  const completed = await server.waitFor(e => e.type === 'task.complete' && e.task_id === taskId);
  expect(completed.payload).toMatchObject({ summary: 'private prepared reply', preparedObservation: { requestDigest: REQUEST_DIGEST, initialPromptTokens: 1200, maxPromptTokens: 1200 } });
});
