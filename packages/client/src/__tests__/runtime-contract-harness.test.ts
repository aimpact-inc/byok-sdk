import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freezeRuntimeAdapterDescriptor, type RuntimeAdapterDescriptor, type RuntimeCapabilities, type RuntimeDetectResult, type RuntimeIsolationCapabilities } from '../types';
import {
  CONTRACT_CASES,
  absent,
  assertContractPlan,
  assertRuntimeCases,
  contractMode,
  contractTarget,
  expectDetectedVersion,
  type ContractPlan,
} from './runtime-contract/contract';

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