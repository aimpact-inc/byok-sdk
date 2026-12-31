import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import {
  type AgentEvent as WireAgentEvent,
  type AgentRef as WireAgentRef,
  type DefaultModelSelectionMode as WireDefaultModelSelectionMode,
  type ExecutionTarget as WireExecutionTarget,
  HARNESS_TODO_TOOLS as WIRE_HARNESS_TODO_TOOLS,
  type HarnessSelection as WireHarnessSelection,
  type HarnessTodoTool as WireHarnessTodoTool,
  type ProviderProfileBinding as WireProviderProfileBinding,
  type RuntimeFailureClass as WireRuntimeFailureClass,
  type RuntimeId as WireRuntimeId,
  type RuntimeQuotaScope as WireRuntimeQuotaScope,
  type RuntimeVersionPolicyProjection as WireRuntimeVersionPolicyProjection,
  type SelectionMode as WireSelectionMode,
  type SkillId as WireSkillId,
  type TaskDeclineCode as WireTaskDeclineCode,
  type TaskFailure as WireTaskFailure,
  type UnrecognizedToken,
  type TerminalProjectionSelection as WireTerminalProjectionSelection,
  TerminalProjectionSelectionSchema,
} from '@byok-sdk/wire';
import { type PreparedAgentMemoryMode as WirePreparedAgentMemoryMode } from '@byok-sdk/wire/internal';
import { DECLINE_CODES as WIRE_DECLINE_CODES } from '../../../wire/src/messages-task-lifecycle.js';
import {
  PROVIDER_MODEL_CAPABILITIES as WIRE_PROVIDER_MODEL_CAPABILITIES,
} from '../../../wire/src/provider-profile-binding.js';
import {
  INPUT_PREPARATION_WIRE_VERSION,
  RUNTIME_IDS as WIRE_RUNTIME_IDS,
  type RuntimeUnavailableCause as WireRuntimeUnavailableCause,
} from '@byok-sdk/wire';
import {
  HARNESS_SERVICE_TIER_MAX_LENGTH as WIRE_HARNESS_SERVICE_TIER_MAX_LENGTH,
  HARNESS_SERVICE_TIER_TOKEN as WIRE_HARNESS_SERVICE_TIER_TOKEN,
  PREPARED_AGENT_MEMORY_MODES as WIRE_PREPARED_AGENT_MEMORY_MODES,
  RUNTIME_FAILURE_CLASSES as WIRE_RUNTIME_FAILURE_CLASSES,
  RUNTIME_QUOTA_SCOPES as WIRE_RUNTIME_QUOTA_SCOPES,
} from '../../../wire/src/capability-constants.js';
import {
  RUNTIME_UNAVAILABLE_CAUSES as WIRE_RUNTIME_UNAVAILABLE_CAUSES,
  TERMINAL_INFERENCE_USAGE_MODEL_MAX_LENGTH as WIRE_TERMINAL_INFERENCE_USAGE_MODEL_MAX_LENGTH,
} from '../../../wire/src/protocol-values.js';
import { boundFailureReason } from '../../../wire/src/failure-reason.js';
import { runtimeTaskInput } from '../daemon/task-runner/support';
import type { AcceptedOfferPayload } from '../daemon/task-runner/deps';
import type { FileScopeGuardCode, FileScopeGuardReason } from '@byok-sdk/runtime/internal';
import type { LoginShellUnavailableCode } from '../../../platform/src/login-shell-environment.js';
import type { ServiceEnvironmentUnavailableCode } from '@byok-sdk/runtime';
import type {
  SafeFileAccess,
  SafeFileGuardCode,
  SafeFileGuardReason,
} from '../../../platform/src/platform/safe-file.js';
import type { ExecutionScratch as PlatformExecutionScratch } from '@byok-sdk/platform';
import { boundRuntimeFailureReason } from '@byok-sdk/runtime/internal';
import { parseTerminalProjectionSelection } from '@byok-sdk/runtime/internal';
import {
  parseFileScopeDenial,
  parseToolAuthorizationCall,
  parseToolAuthorizationIpcConfig,
  parseToolAuthorizationVerdict,
  toolAuthorizationUnavailableVerdict,
} from '@byok-sdk/runtime/internal';
import type { ExecutionScratch as RuntimeExecutionScratch } from '@byok-sdk/runtime';
import {
  type AgentEvent,
  type AgentRef,
  type DefaultModelSelectionMode,
  type ExecutionTarget,
  HARNESS_TODO_TOOLS,
  type HarnessSelection,
  PREPARED_AGENT_MEMORY_MODES,
  PROVIDER_MODEL_CAPABILITIES,
  type PreparedAgentMemoryMode,
  type ProviderProfileBinding,
  RUNTIME_FAILURE_CLASSES,
  RUNTIME_IDS,
  RUNTIME_QUOTA_SCOPES,
  RUNTIME_UNAVAILABLE_CAUSES,
  type RuntimeFailureClass,
  type RuntimeId,
  type RuntimeQuotaScope,
  type RuntimeUnavailableCause,
  type RuntimeVersionPolicyProjection,
  type SelectionMode,
  type SkillId,
  type TaskDeclineCode,
  type TaskFailure,
  type TerminalProjectionSelection,
} from '@byok-sdk/runtime';
import {
  HARNESS_SERVICE_TIER_MAX_LENGTH,
  HARNESS_SERVICE_TIER_TOKEN,
  type HarnessTodoTool,
  TERMINAL_INFERENCE_USAGE_MODEL_MAX_LENGTH,
} from '@byok-sdk/runtime/internal';
import {
  INPUT_PREPARATION_CONTRACT_VERSION,
  TASK_DECLINE_CODES,
} from '../../../runtime/src/runtime-contract/types.js';
import { type RuntimeCapabilities, freezeRuntimeAdapterDescriptor } from '@byok-sdk/runtime';
import type { RuntimeAdapterDescriptor, RuntimeDetectResult } from '@byok-sdk/runtime/internal';
import type { RuntimeIsolationCapabilities } from '../../../runtime/src/types.js';
import {
  CONTRACT_CASES,
  absent,
  assertContractPlan,
  assertRuntimeCases,
  contractMode,
  contractTarget,
  expectDetectedVersion,
  type ContractPlan,
} from '../../../worker/src/__tests__/runtime-contract/contract';

/**
 * #1103: the runtime contract suite's own admission rules, exercised without a
 * real runtime CLI. The suite's live cases need an installed CLI, but the
 * rules that decide whether a runtime may RUN AT ALL — the plan admits every
 * case, a skip names a reason, an advertised capability is never skipped, and
 * the version case rejects a broken detector parser — are pure and belong in
 * `bun run test`. Removing any of them makes a latest-CLI run report a false
 * pass.
 */

const CONTROL_KEYS = ['BYOK_RUNTIME_CONTRACT', 'BYOK_CONTRACT_CODEX_BIN', 'BYOK_CONTRACT_CODEX_VERSION'] as const;
const savedEnv = Object.fromEntries(CONTROL_KEYS.map((key) => [key, process.env[key]]));
beforeEach(() => {
  for (const key of CONTROL_KEYS) delete process.env[key];
});
afterEach(() => {
  for (const key of CONTROL_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const skipEveryCase = (): ContractPlan => Object.fromEntries(
  Object.keys(CONTRACT_CASES).map((id) => [id, { skip: 'fixture case' }]),
) as unknown as ContractPlan;

const isolation = (bits: Partial<RuntimeIsolationCapabilities>): RuntimeIsolationCapabilities => ({
  userInstructions: false, userOutputStyle: false, userMemory: false, userSkills: false, userHookContext: false,
  userMcpServers: false, sessionPersistence: false, ...bits,
});

const descriptor = (capabilities: Partial<RuntimeCapabilities> = {}): RuntimeAdapterDescriptor =>
  freezeRuntimeAdapterDescriptor({
    id: 'fixture-runtime',
    selectionModes: ['device-default'],
    capabilities: { steer: false, resume: false, approvalInteractive: false, ...capabilities },
  });

describe('runtime contract plan admission', () => {
  it('admits a complete plan whose every case is explicitly skipped with a reason', () => {
    expect(() => assertContractPlan(descriptor(), skipEveryCase(), {})).not.toThrow();
  });

  it('refuses a plan that omits a case instead of running a smaller suite', () => {
    const plan: Record<string, unknown> = { ...skipEveryCase() };
    delete plan['detect.version'];
    expect(() => assertContractPlan(descriptor(), plan as unknown as ContractPlan, {})).toThrow(/missing the detect\.version case/);
  });

  it('refuses a skip with no reason', () => {
    const plan = { ...skipEveryCase(), drafts: { skip: '   ' } };
    expect(() => assertContractPlan(descriptor(), plan, {})).toThrow(/skip needs a reason/);
  });

  it('refuses a runtime case skipped with no reason', () => {
    expect(() => assertRuntimeCases('runtime cases', { 'x.case': ['a runtime case', { skip: '  ' }] })).toThrow(/x\.case skip needs a reason/);
  });

  it.each([
    ['mcp.submitResult', { mcpToolsets: true }],
    ['drafts', { messageDraft: true }],
    ['gate.auto', { toolAuthorizationAuto: true }],
    ['isolation.userInstructions', { isolation: isolation({ userInstructions: true }) }],
    ['isolation.userOutputStyle', { isolation: isolation({ userOutputStyle: true }) }],
    ['isolation.userMemory', { isolation: isolation({ userMemory: true }) }],
    ['isolation.userSkills', { isolation: isolation({ userSkills: true }) }],
    ['isolation.userHookContext', { isolation: isolation({ userHookContext: true }) }],
    ['isolation.userMcp', { isolation: isolation({ userMcpServers: true }) }],
    ['isolation.sessionPersistence', { isolation: isolation({ sessionPersistence: true }) }],
  ] as const)('refuses to skip %s when the descriptor advertises it', (id, capabilities) => {
    const plan = { ...skipEveryCase(), [id]: { skip: 'hiding an advertised capability' } } as ContractPlan;
    expect(() => assertContractPlan(descriptor(capabilities), plan, {})).toThrow(/advertised by the descriptor and cannot be skipped/);
  });

  describe('absent isolation sources', () => {
    const evidence = 'https://example.invalid/runtime/docs#no-memory';
    const memoryTrue = descriptor({ isolation: isolation({ userMemory: true }) });
    const plan = { ...skipEveryCase(), 'isolation.userMemory': absent(evidence) };
    const checked = { ...skipEveryCase(), 'isolation.userMemory': { run: async () => {} } };

    it('admits an advertised source whose plan entry and record name the same evidence', () => {
      expect(() => assertContractPlan(memoryTrue, plan, { userMemory: evidence })).not.toThrow();
    });

    it.each([
      ['an absent plan entry with no record entry', plan, {}, /must be the userMemory entry/],
      ['an absent plan entry whose evidence differs from the record', plan, { userMemory: 'https://example.invalid/other' }, /must be the userMemory entry/],
      ['a record entry whose case is a check', checked, { userMemory: evidence }, /so the isolation\.userMemory case must be declared absent/],
      ['blank evidence in both the plan and the record', { ...skipEveryCase(), 'isolation.userMemory': absent(' ') }, { userMemory: ' ' }, /must be the userMemory entry/],
      ['an absent declaration on a case that is not an isolation source', { ...checked, 'isolation.userMcp': absent(evidence) }, {}, /not an isolation source/],
    ] as const)('refuses %s', (_label, candidate, record, error) => {
      expect(() => assertContractPlan(memoryTrue, candidate as ContractPlan, record)).toThrow(error);
    });

    it('refuses an absent declaration on a source the descriptor does not advertise', () => {
      expect(() => assertContractPlan(descriptor(), plan, { userMemory: evidence })).toThrow(/descriptor must advertise userMemory/);
    });
  });
});

describe('runtime contract run selection', () => {
  it('refuses to start without an explicit mode', () => {
    expect(() => contractMode()).toThrow(/BYOK_RUNTIME_CONTRACT must be minimum or latest/);
    process.env.BYOK_RUNTIME_CONTRACT = 'newest';
    expect(() => contractMode()).toThrow(/BYOK_RUNTIME_CONTRACT must be minimum or latest/);
  });

  it('reads the mode from the environment', () => {
    process.env.BYOK_RUNTIME_CONTRACT = 'latest';
    expect(contractMode()).toBe('latest');
    process.env.BYOK_RUNTIME_CONTRACT = 'minimum';
    expect(contractMode()).toBe('minimum');
  });

  it('fails a selected runtime with no executable instead of skipping it', async () => {
    process.env.BYOK_RUNTIME_CONTRACT = 'minimum';
    expect(() => contractTarget('codex', '0.175.0')).toThrow(/BYOK_CONTRACT_CODEX_BIN must name the installed codex executable/);
    process.env.BYOK_CONTRACT_CODEX_BIN = 'codex';
    expect(() => contractTarget('codex', '0.175.0')).toThrow(/BYOK_CONTRACT_CODEX_BIN must name the installed codex executable/);
    process.env.BYOK_CONTRACT_CODEX_BIN = path.join(os.tmpdir(), 'byok-contract-missing-codex');
    expect(() => contractTarget('codex', '0.175.0')).toThrow(/BYOK_CONTRACT_CODEX_BIN must name the installed codex executable/);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-contract-target-'));
    try {
      const bin = path.join(dir, 'codex');
      await fs.writeFile(bin, '#!/bin/sh\n', { mode: 0o755 });
      process.env.BYOK_CONTRACT_CODEX_BIN = bin;
      process.env.BYOK_RUNTIME_CONTRACT = 'latest';
      // A latest run must name the version it installed; the suite never
      // assumes the minimum token stands in for an untested latest one.
      expect(() => contractTarget('codex', '0.175.0')).toThrow(/BYOK_CONTRACT_CODEX_VERSION/);
      process.env.BYOK_CONTRACT_CODEX_VERSION = '0.180.0';
      expect(contractTarget('codex', '0.175.0')).toEqual({
        runtime: 'codex', mode: 'latest', minimumVersion: '0.175.0', expectedVersion: '0.180.0', bin,
      });
      process.env.BYOK_RUNTIME_CONTRACT = 'minimum';
      delete process.env.BYOK_CONTRACT_CODEX_VERSION;
      expect(contractTarget('codex', '0.175.0').expectedVersion).toBe('0.175.0');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('runtime contract detect.version catches a forced detector break', () => {
  const identifies = (version: string, expected: string) => version.trim() === expected;
  const target = { expectedVersion: '0.175.0', minimumVersion: '0.175.0' };
  const detected = (overrides: { version?: string; state?: 'allow' | 'block' } = {}): RuntimeDetectResult => ({
    kind: 'available',
    version: overrides.version ?? '0.175.0',
    versionVerdict: overrides.state === 'block'
      ? { state: 'block', minimumVersion: '0.175.0', matched: '0.175.0' }
      : { state: 'allow', minimumVersion: '0.175.0' },
  });

  it('passes the minimum and newer latest tokens with an allow verdict', () => {
    expect(() => expectDetectedVersion(detected(), target, identifies)).not.toThrow();
    const latestTarget = { expectedVersion: '0.180.0', minimumVersion: '0.175.0' };
    expect(() => expectDetectedVersion(detected({ version: '0.180.0' }), latestTarget, identifies)).not.toThrow();
  });

  it('fails when a broken adapter parser returns text its own detector cannot identify', () => {
    // The file's own reading rejects the adapter's parsed value: the exact
    // failure a broken version parser produces on a latest run.
    expect(() => expectDetectedVersion(detected({ version: 'codex-cli 0.175.0' }), target, identifies))
      .toThrow(/detected "codex-cli 0\.175\.0", expected 0\.175\.0/);
  });

  it('fails when a version >= minimum is blocked instead of allowed', () => {
    expect(() => expectDetectedVersion(detected({ state: 'block' }), target, identifies)).toThrow();
  });

  it('fails when a detector reports no version at all', () => {
    expect(() => expectDetectedVersion({ kind: 'not-found' } as RuntimeDetectResult, target, identifies))
      .toThrow(/detect\(\):/);
  });
});

describe('runtime contract wire parity and device offer mapping', () => {
  it('keeps runtime-contract constants and types in exact parity with protocol wire shapes', () => {
    expect(RUNTIME_IDS).toEqual(WIRE_RUNTIME_IDS);
    expect(PROVIDER_MODEL_CAPABILITIES).toEqual(WIRE_PROVIDER_MODEL_CAPABILITIES);
    expect(HARNESS_TODO_TOOLS).toEqual(WIRE_HARNESS_TODO_TOOLS);
    expect(HARNESS_SERVICE_TIER_MAX_LENGTH).toBe(WIRE_HARNESS_SERVICE_TIER_MAX_LENGTH);
    expect(HARNESS_SERVICE_TIER_TOKEN.source).toBe(WIRE_HARNESS_SERVICE_TIER_TOKEN.source);
    expect(HARNESS_SERVICE_TIER_TOKEN.flags).toBe(WIRE_HARNESS_SERVICE_TIER_TOKEN.flags);
    expect(TERMINAL_INFERENCE_USAGE_MODEL_MAX_LENGTH).toBe(WIRE_TERMINAL_INFERENCE_USAGE_MODEL_MAX_LENGTH);
    expect(RUNTIME_FAILURE_CLASSES).toEqual(WIRE_RUNTIME_FAILURE_CLASSES);
    expect(RUNTIME_QUOTA_SCOPES).toEqual(WIRE_RUNTIME_QUOTA_SCOPES);
    expect(RUNTIME_UNAVAILABLE_CAUSES).toEqual(WIRE_RUNTIME_UNAVAILABLE_CAUSES);
    expect(PREPARED_AGENT_MEMORY_MODES).toEqual(WIRE_PREPARED_AGENT_MEMORY_MODES);
    expect(TASK_DECLINE_CODES).toEqual(WIRE_DECLINE_CODES);
    expect(INPUT_PREPARATION_CONTRACT_VERSION).toBe(INPUT_PREPARATION_WIRE_VERSION);

    expectTypeOf<AgentRef>().toEqualTypeOf<WireAgentRef>();
    expectTypeOf<SkillId>().toEqualTypeOf<WireSkillId>();
    expectTypeOf<RuntimeId>().toEqualTypeOf<WireRuntimeId>();
    expectTypeOf<SelectionMode>().toEqualTypeOf<WireSelectionMode>();
    expectTypeOf<DefaultModelSelectionMode>().toEqualTypeOf<WireDefaultModelSelectionMode>();
    expectTypeOf<ProviderProfileBinding>().toEqualTypeOf<WireProviderProfileBinding>();
    expectTypeOf<HarnessSelection>().toEqualTypeOf<WireHarnessSelection>();
    expectTypeOf<ExecutionTarget>().toEqualTypeOf<WireExecutionTarget>();
    expectTypeOf<AgentEvent>().toEqualTypeOf<WireAgentEvent>();
    expectTypeOf<HarnessTodoTool>().toEqualTypeOf<WireHarnessTodoTool>();
    expectTypeOf<Exclude<RuntimeFailureClass, 'quota'>>().toEqualTypeOf<WireRuntimeFailureClass>();
    expectTypeOf<RuntimeQuotaScope>().toEqualTypeOf<WireRuntimeQuotaScope>();
    expectTypeOf<TaskFailure>().toExtend<WireTaskFailure>();
    expectTypeOf<RuntimeUnavailableCause | UnrecognizedToken>().toEqualTypeOf<WireRuntimeUnavailableCause>();
    expectTypeOf<RuntimeVersionPolicyProjection>().toEqualTypeOf<WireRuntimeVersionPolicyProjection>();
    expectTypeOf<PreparedAgentMemoryMode>().toEqualTypeOf<WirePreparedAgentMemoryMode>();
    expectTypeOf<TerminalProjectionSelection>().toEqualTypeOf<WireTerminalProjectionSelection>();
    expectTypeOf<TaskDeclineCode | UnrecognizedToken>().toEqualTypeOf<WireTaskDeclineCode>();
  });

  it('bounds failure reasons identically to protocol boundFailureReason', () => {
    const samples = [
      'ordinary provider error',
      'Authorization: Bearer sk-secret-token-1234567890abcdef and https://user:pass@example.com/path',
      '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY----- tail',
      'x'.repeat(3_000),
      '🔥'.repeat(800),
    ];
    for (const sample of samples) {
      expect(boundRuntimeFailureReason(sample)).toBe(boundFailureReason(sample));
    }
  });

  it('validates terminalProjection selections identically to TerminalProjectionSelectionSchema', () => {
    const valid: readonly unknown[] = [
      { mode: 'none' },
      {
        mode: 'result-document',
        contract: 'example.review.v1',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['summary'],
          properties: { summary: { type: 'string', minLength: 1, maxLength: 64 } },
        },
      },
    ];
    for (const candidate of valid) {
      expect(parseTerminalProjectionSelection(candidate)).toEqual(TerminalProjectionSelectionSchema.parse(candidate));
    }

    const invalid: readonly unknown[] = [
      null,
      { mode: 'none', extra: true },
      { mode: 'result-document', contract: 'BAD_CONTRACT', schema: { type: 'object' } },
      { mode: 'result-document', contract: 'ok.v1', schema: { type: 'string' } },
      { mode: 'result-document', contract: 'ok.v1', schema: { type: 'object', additionalProperties: true } },
      { mode: 'result-document', contract: 'ok.v1', schema: { type: 'object', $ref: '#/$defs/x' } },
      { mode: 'result-document', contract: 'ok.v1', schema: { type: 'object', description: 'a'.repeat(33_000) } },
    ];
    for (const candidate of invalid) {
      expect(TerminalProjectionSelectionSchema.safeParse(candidate).success).toBe(false);
      expect(() => parseTerminalProjectionSelection(candidate)).toThrow(TypeError);
    }
  });

  it('maps only runtime contract fields in runtimeTaskInput and omits wire-only offer fields', () => {
    const offer = {
      instruction: 'check the tree',
      agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
      session: { mode: 'resume', sessionRef: 'sess-42' },
      requiredToolsets: ['docs'],
      requiredSkills: ['review'],
      limits: { maxDurationMs: 60_000 },
      target: {
        lane: 'harness',
        harnessId: 'pi',
        selection: {
          mode: 'byok-profile',
          providerProfile: {
            profileRef: 'default',
            profileRevision: '1',
            profileHash: `sha256:${'a'.repeat(64)}`,
            requiredCapabilities: ['image-input'],
          },
          modelId: 'gpt-5',
        },
        effort: 'high',
        serviceTier: 'flex',
        serviceTierFallback: 'default',
      },
      terminalProjection: { mode: 'none' },
      images: [{ blob: { blobId: 'b1', contentHash: `sha256:${'b'.repeat(64)}`, size: 4, contentType: 'image/png' }, mediaType: 'image/png' }],
    } as unknown as AcceptedOfferPayload;

    const mapped = runtimeTaskInput(offer);
    expect(mapped).toEqual({
      target: offer.target,
      limits: { maxDurationMs: 60_000 },
      instruction: 'check the tree',
      sessionRef: 'sess-42',
      effort: 'high',
      serviceTier: 'flex',
      serviceTierFallback: 'default',
    });
    expect(Object.keys(mapped).sort()).toEqual([
      'effort', 'instruction', 'limits', 'serviceTier', 'serviceTierFallback', 'sessionRef', 'target',
    ]);
  });

  it('keeps platform/runtime split types and tool-authorization IPC wire codec identical across boundaries', () => {
    expectTypeOf<LoginShellUnavailableCode>().toEqualTypeOf<ServiceEnvironmentUnavailableCode>();
    expectTypeOf<SafeFileAccess>().toEqualTypeOf<'read' | 'write'>();
    expectTypeOf<SafeFileGuardCode>().toEqualTypeOf<FileScopeGuardCode>();
    expectTypeOf<SafeFileGuardReason>().toEqualTypeOf<FileScopeGuardReason>();
    expectTypeOf<PlatformExecutionScratch>().toEqualTypeOf<RuntimeExecutionScratch>();

    const token = 'a'.repeat(64);
    const cfg = parseToolAuthorizationIpcConfig({
      url: 'http://127.0.0.1:43210/authorize-tool',
      token,
      timeoutMs: 2500,
    });
    expect(cfg).toEqual({ url: 'http://127.0.0.1:43210/authorize-tool', token, timeoutMs: 2500 });
    expect(parseToolAuthorizationCall({
      toolCallId: 'call-1',
      toolName: 'read',
      input: { path: 'a.txt' },
      cwd: '/tmp/workspace',
    })).toEqual({
      toolCallId: 'call-1',
      toolName: 'read',
      input: { path: 'a.txt' },
      cwd: '/tmp/workspace',
    });
    const denial = {
      toolCallId: 'call-1',
      toolName: 'read',
      code: 'file_scope_denied',
      reason: 'outside_scope',
      rootId: 'home',
      access: 'read',
    };
    expect(parseFileScopeDenial(denial)).toEqual(denial);
    expect(parseToolAuthorizationVerdict({ decision: 'deny', code: 'tool_authorization_denied', reason: 'blocked' })).toEqual({
      decision: 'deny',
      code: 'tool_authorization_denied',
      reason: 'blocked',
    });
    expect(toolAuthorizationUnavailableVerdict()).toEqual({
      decision: 'deny',
      code: 'tool_authorization_unavailable',
      reason: 'tool authorization is unavailable',
    });
  });
});
