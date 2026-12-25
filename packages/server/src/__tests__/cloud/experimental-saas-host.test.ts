/**
 * Simulated-port unit & isolation suite for `@byok-sdk/cloud/experimental/saas-host`.
 *
 * Kept strictly separate from real paired-daemon integration tests
 * (`examples/hosted-bot-collaboration/src/w10-saas-host-isolation.test.ts`) so
 * simulated port guarantees and real paired-device guarantees are reported separately.
 */
import { createSqliteByokCloud } from './support/sqlite-cloud';
import { describe, expect, it, vi } from 'vitest';
import {
  declareReadToolset,
  type Operation,
} from '@byok-sdk/protocol/extension-preview';
import {
  ByokCloudError,
  DeviceRetiredError,
  TaskOfferAppendRefusedError,
  tenantId,
  type ByokCloud,
  type DeviceRecord,
  type EnqueuedOffer,
  type TaskAttempt,
  type TenantId,
  type TerminalResult,
} from '../../../../cloud/src/index.js';
import { isCoreError } from '@byok-sdk/core';
import {
  ProcessLocalSaasHostStore,
  SaasHostRefusalError,
  createExperimentalSaasHost,
  createProcessLocalSaasHostStore,
  evaluateSaasHostEnvironment,
  operationDigest,
  operationKey,
  type DesensitizedTenantAccount,
  type SaasHostAccountLookup,
  type SaasHostAccountPort,
  type SaasHostCapability,
  type SaasHostStore,
} from '../../../../cloud/src/experimental/saas-host.js';

const { mcpToolset: [RENEWALS_OP] } = declareReadToolset({
  id: 'example-renewals',
  mcpToolset: ['renewals_due'],
});
const RENEWALS_ID = operationKey(RENEWALS_OP);

const RENEWALS_CAPABILITY: SaasHostCapability = {
  operation: RENEWALS_OP,
  requirements: {
    account: true,
    deviceCapabilities: ['agent-home-contract', 'toolset-selection'],
    harnessCapabilities: { mcpToolsets: true },
  },
};

const WRITE_MCP_OP: Operation = {
  extensionId: 'example-renewals',
  id: 'update_contract',
  location: 'device',
  protocol: 'mcp',
  custody: 'none',
  effect: 'write',
  needs: ['runtime'],
  recovery: 'confirm',
};

const RESULT_PROJECTION = {
  mode: 'result-document' as const,
  contract: 'example.renewals-due.v1',
  schema: {
    type: 'object' as const,
    properties: { accountLabel: { type: 'string' as const } },
    required: ['accountLabel'],
    additionalProperties: false,
  },
} as const;

interface HostPrivateAccountRecord extends DesensitizedTenantAccount {
  /** Secret kept strictly inside the simulated Host, never exposed via SaasHostAccountPort. */
  readonly secretToken: string;
}

class SimulatedHostAccountRegistry {
  readonly #records = new Map<string, HostPrivateAccountRecord>();

  bind(record: HostPrivateAccountRecord): void {
    const existing = this.#records.get(record.accountId);
    if (existing !== undefined && existing.tenantId !== record.tenantId) {
      throw new Error(`cross-tenant bind collision for ${record.accountId}`);
    }
    this.#records.set(record.accountId, Object.freeze({ ...record }));
  }

  setStatus(tenant: TenantId, accountId: string, status: DesensitizedTenantAccount['status']): void {
    const existing = this.#records.get(accountId);
    if (existing === undefined || existing.tenantId !== tenant) throw new Error('missing account');
    this.#records.set(accountId, Object.freeze({ ...existing, status }));
  }

  /** Desensitized read-only query port handed to `@byok-sdk/cloud/experimental/saas-host`. */
  asPort(options?: { readonly leakExtraSecretField?: boolean }): SaasHostAccountPort {
    return {
      getAccount: async (tenant: TenantId, accountId: string): Promise<SaasHostAccountLookup> => {
        const record = this.#records.get(accountId);
        if (record === undefined) return { kind: 'missing' };
        if (record.tenantId !== tenant) return { kind: 'cross_tenant' };
        const projected: DesensitizedTenantAccount = {
          accountId: record.accountId,
          tenantId: record.tenantId,
          declarationId: record.declarationId,
          accountLabel: record.accountLabel,
          status: record.status,
          ...(options?.leakExtraSecretField === true ? ({ secretToken: record.secretToken } as Record<string, unknown>) : {}),
        };
        return { kind: 'found', account: projected };
      },
      listAccounts: async (tenant: TenantId, declarationId?: string): Promise<readonly DesensitizedTenantAccount[]> => {
        const out: DesensitizedTenantAccount[] = [];
        for (const record of this.#records.values()) {
          if (record.tenantId !== tenant) continue;
          if (declarationId !== undefined && record.declarationId !== declarationId) continue;
          out.push({
            accountId: record.accountId,
            tenantId: record.tenantId,
            declarationId: record.declarationId,
            accountLabel: record.accountLabel,
            status: record.status,
            ...(options?.leakExtraSecretField === true ? ({ secretToken: record.secretToken } as Record<string, unknown>) : {}),
          });
        }
        return Object.freeze(out);
      },
    };
  }
}

interface SimulatedCloudState {
  readonly devices: Map<string, DeviceRecord>;
  readonly presence: Map<string, { readonly tenant: TenantId; readonly deviceId: string; readonly configuredToolsets?: readonly string[] }>;
  readonly attempts: Map<string, TaskAttempt>;
  readonly results: Map<string, TerminalResult>;
  readonly submitted: Array<{ readonly tenant: TenantId; readonly taskId: string; readonly deviceId: string }>;
}

function createSimulatedCloud(): { readonly cloud: ByokCloud; readonly state: SimulatedCloudState } {
  const base = createSqliteByokCloud().cloud;
  const state: SimulatedCloudState = {
    devices: new Map(),
    presence: new Map(),
    attempts: new Map(),
    results: new Map(),
    submitted: [],
  };

  const cloud: ByokCloud = {
    ...base,
    async listDevices(tenant) {
      return [...state.devices.values()].filter((device) => device.tenantId === tenant);
    },
    async listPresence(tenant) {
      return [...state.presence.values()]
        .filter((hint) => hint.tenant === tenant)
        .map((hint) => ({
          tenantId: tenant,
          deviceId: hint.deviceId,
          level: 'online' as const,
          observedAt: '2026-12-14T00:00:00.000Z',
          expiresAt: '2026-12-14T01:00:00.000Z',
          ...(hint.configuredToolsets === undefined ? {} : { configuredToolsets: [...hint.configuredToolsets] }),
        }));
    },
    async submitAgentExecution(tenant, input): Promise<EnqueuedOffer> {
      state.submitted.push({ tenant, taskId: input.taskId, deviceId: input.deviceId });
      const now = '2026-12-14T00:00:01.000Z';
      const attempt: TaskAttempt = {
        tenantId: tenant,
        taskId: input.taskId,
        deviceId: input.deviceId,
        agentRef: input.payload.agentRef,
        status: 'offered',
        offeredAt: now,
        updatedAt: now,
      };
      state.attempts.set(`${tenant}:${input.taskId}`, attempt);
      return {
        taskId: input.taskId,
        seq: 1,
        envelope: {
          v: 9,
          id: `00000000-0000-4000-8000-${String(state.submitted.length).padStart(12, '0')}`,
          type: 'task.offer',
          task_id: input.taskId,
          seq: 1,
          ts: now,
          payload: {
            instruction: input.payload.instruction,
            agentRef: input.payload.agentRef,
            session: input.payload.session,
            target: input.payload.target,
          },
        },
        attempt,
      };
    },
    async readTaskAttempt(tenant, taskId) {
      return state.attempts.get(`${tenant}:${taskId}`);
    },
    async readTaskResult(tenant, taskId) {
      return state.results.get(`${tenant}:${taskId}`);
    },
    async readTaskOffer() {
      return undefined;
    },
    async readActivity() {
      return undefined;
    },
    async readApprovalTimeline() {
      return undefined;
    },
    async cancelTask(tenant, taskId, reason) {
      const key = `${tenant}:${taskId}`;
      const existing = state.attempts.get(key);
      if (existing === undefined) throw new ByokCloudError('task_not_found', 'not found');
      const cancelled: TaskAttempt = {
        ...existing,
        status: 'cancelled',
        cancellation: { reason: reason ?? 'cancelled', requestedAt: '2026-12-14T00:00:02.000Z' },
        updatedAt: '2026-12-14T00:00:02.000Z',
      };
      state.attempts.set(key, cancelled);
      state.results.set(key, {
        taskId,
        state: 'cancelled',
        reason: reason ?? 'cancelled',
        recordedAt: '2026-12-14T00:00:02.000Z',
      });
      return cancelled;
    },
  };

  return { cloud, state };
}

const BASELINE_MCP_DEVICE_CAPABILITIES = [
  'agent-home-contract',
  'toolset-selection',
  'agent-egress-policy',
  'agent-egress-reliable-ack',
  'agent-egress-fresh-session',
] as const;

function makeDevice(
  tenant: TenantId,
  deviceId: string,
  overrides: Partial<DeviceRecord> = {},
): DeviceRecord {
  return {
    tenantId: tenant,
    productId: 'saas-test',
    deviceId,
    deviceName: `device-${deviceId}`,
    devicePublicKey: 'pub-key',
    proofKeyId: 'proof-1',
    proofKeyEpoch: 1,
    revoked: false,
    capabilities: [...BASELINE_MCP_DEVICE_CAPABILITIES],
    harnesses: [
      {
        id: 'pi',
        capabilities: {
          selectionModes: ['device-default'],
          steer: false,
          resume: true,
          effort: false,
          mcpToolsets: true,
          approvalInteractive: true,
        },
      },
    ],
    ...overrides,
  };
}

describe('@byok-sdk/cloud/experimental/saas-host (simulated ports)', () => {
  it('computes identical operationDigest for equivalent declarations and rejects write / desktop-only operations', async () => {
    const reordered: Operation = {
      recovery: 'retry',
      needs: ['runtime'],
      effect: 'read',
      custody: 'none',
      protocol: 'mcp',
      location: 'device',
      id: 'renewals_due',
      extensionId: 'example-renewals',
    };
    const [digestA, digestB] = await Promise.all([operationDigest(RENEWALS_OP), operationDigest(reordered)]);
    expect(digestA).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(digestA).toBe(digestB);

    const readEnv = evaluateSaasHostEnvironment(RENEWALS_OP);
    expect(readEnv).toEqual({ supported: true, blockers: [] });

    const writeEnv = evaluateSaasHostEnvironment(WRITE_MCP_OP);
    expect(writeEnv.supported).toBe(false);
    expect(writeEnv.blockers).toEqual([
      expect.objectContaining({ code: 'write_operation_unsupported', resolver: 'operator' }),
    ]);

    const cliAndFs: Operation = {
      extensionId: 'feishu',
      id: 'save',
      location: 'device',
      protocol: 'cli',
      custody: 'device',
      effect: 'write',
      needs: ['filesystem'],
      recovery: 'confirm',
    };
    const cliEnv = evaluateSaasHostEnvironment(cliAndFs);
    expect(cliEnv.supported).toBe(false);
    expect(cliEnv.blockers.map((b) => b.code)).toEqual([
      'environment_dependency_filesystem_unsupported',
      'environment_dependency_local_cli_unsupported',
      'environment_dependency_device_custody_unsupported',
      'write_operation_unsupported',
    ]);
  });

  it('enforces zero dispatches, zero tasks, and zero store writes on dryRunOperation and inspectDeclaration', async () => {
    const TENANT_A = tenantId('tenant-a');
    const { cloud, state } = createSimulatedCloud();
    const store = createProcessLocalSaasHostStore();
    const registry = new SimulatedHostAccountRegistry();

    state.devices.set('dev-a', makeDevice(TENANT_A, 'dev-a'));
    state.presence.set('dev-a', { tenant: TENANT_A, deviceId: 'dev-a', configuredToolsets: ['example-renewals'] });
    registry.bind({
      accountId: 'acct-a',
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      status: 'active',
      secretToken: 'TOP_SECRET_MUST_NOT_LEAK',
    });

    const host = createExperimentalSaasHost({
      cloud,
      store,
      accounts: registry.asPort({ leakExtraSecretField: true }),
      declarations: [RENEWALS_CAPABILITY, { operation: WRITE_MCP_OP }],
      clock: { now: () => new Date('2026-12-14T12:00:00.000Z') },
    });
    await host.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person', 'routine'] });

    const putGrantSpy = vi.spyOn(store, 'putGrant');
    const deleteGrantSpy = vi.spyOn(store, 'deleteGrant');
    const claimSpy = vi.spyOn(store, 'claimTaskOwnership');
    const putReceiptSpy = vi.spyOn(store, 'putReceipt');
    const submitSpy = vi.spyOn(cloud, 'submitAgentExecution');

    const inspection = await host.inspectDeclaration(RENEWALS_ID, TENANT_A);
    expect(inspection.dryRun).toBe(true);
    expect(inspection.digest).toBe(await operationDigest(RENEWALS_OP));
    expect(inspection.tenant?.accounts).toEqual([
      {
        accountId: 'acct-a',
        tenantId: TENANT_A,
        declarationId: RENEWALS_ID,
        accountLabel: 'acme-crm',
        status: 'active',
      },
    ]);
    // Extra secret fields accidentally returned by a Host adapter are stripped.
    expect(JSON.stringify(inspection)).not.toContain('TOP_SECRET_MUST_NOT_LEAK');

    const dryRun = await host.dryRunOperation({
      tenant: TENANT_A,
      actor: 'routine',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-a',
      terminalProjection: RESULT_PROJECTION,
    });
    expect(dryRun.admitted).toBe(true);
    if (!dryRun.admitted) throw new Error('expected dry-run admission');
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.digest).toBe(inspection.digest);
    expect(JSON.stringify(dryRun)).not.toContain('TOP_SECRET_MUST_NOT_LEAK');

    // Write operation dry-run is deterministically refused with zero side effects.
    const writeDryRun = await host.dryRunOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: operationKey(WRITE_MCP_OP),
      deviceId: 'dev-a',
    });
    expect(writeDryRun).toMatchObject({
      admitted: false,
      dryRun: true,
      code: 'write_operation_unsupported',
    });

    expect(putGrantSpy).not.toHaveBeenCalled();
    expect(deleteGrantSpy).not.toHaveBeenCalled();
    expect(claimSpy).not.toHaveBeenCalled();
    expect(putReceiptSpy).not.toHaveBeenCalled();
    expect(submitSpy).not.toHaveBeenCalled();
    expect(state.submitted).toHaveLength(0);
    expect(await host.listTenantReceipts(TENANT_A)).toEqual([]);
  });

  it('isolates tenants, refuses missing toolset inventory/capabilities/write/wrong-account/revocation, and isolates store instances', async () => {
    const TENANT_A = tenantId('tenant-a');
    const TENANT_B = tenantId('tenant-b');
    const { cloud, state } = createSimulatedCloud();
    const storeA = createProcessLocalSaasHostStore();
    const storeIsolated = createProcessLocalSaasHostStore();
    const registry = new SimulatedHostAccountRegistry();

    state.devices.set('dev-a', makeDevice(TENANT_A, 'dev-a'));
    state.presence.set('dev-a', { tenant: TENANT_A, deviceId: 'dev-a', configuredToolsets: ['example-renewals'] });
    state.devices.set('dev-b-no-presence', makeDevice(TENANT_B, 'dev-b-no-presence'));
    state.devices.set('dev-b-revoked', makeDevice(TENANT_B, 'dev-b-revoked', { revoked: true }));
    state.devices.set('dev-b-ok', makeDevice(TENANT_B, 'dev-b-ok'));
    state.presence.set('dev-b-ok', { tenant: TENANT_B, deviceId: 'dev-b-ok', configuredToolsets: ['example-renewals'] });

    registry.bind({
      accountId: 'acct-a',
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      status: 'active',
      secretToken: 'secret-a',
    });
    registry.bind({
      accountId: 'acct-b',
      tenantId: TENANT_B,
      declarationId: RENEWALS_ID,
      accountLabel: 'beta-crm',
      status: 'active',
      secretToken: 'secret-b',
    });

    let seq = 0;
    const host = createExperimentalSaasHost({
      cloud,
      store: storeA,
      accounts: registry.asPort(),
      declarations: [RENEWALS_CAPABILITY, { operation: WRITE_MCP_OP }],
      nextTaskId: () => `sim-task-${++seq}`,
      clock: { now: () => new Date('2026-12-14T12:00:00.000Z') },
    });

    await host.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });
    // Separate ProcessLocalSaasHostStore instance has no visibility into storeA.
    expect(await storeIsolated.getGrant(TENANT_A, RENEWALS_ID)).toBeUndefined();
    expect(storeA).toBeInstanceOf(ProcessLocalSaasHostStore);

    // Explicit actor validation: missing/invalid actor fails closed.
    expect(
      await host.dryRunOperation({
        tenant: TENANT_A,
        actor: 'invalid-actor' as never,
        declarationId: RENEWALS_ID,
        deviceId: 'dev-a',
      }),
    ).toMatchObject({ admitted: false, code: 'invalid_request' });

    // Tenant B ungranted -> refused.
    expect(
      await host.dispatchOperation({
        tenant: TENANT_B,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-b-ok',
        instruction: 'Read renewals',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).toMatchObject({ dispatched: false, refusal: { code: 'tenant_capability_not_granted' } });

    // Grant Tenant B and verify cross-tenant account, cross-tenant device, revoked device, and missing toolset inventory fail closed.
    await host.grantTenantCapability(TENANT_B, RENEWALS_ID, { allowedActors: ['person'] });
    expect(
      await host.dispatchOperation({
        tenant: TENANT_B,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-b-ok',
        accountId: 'acct-a',
        instruction: 'Use Tenant A account',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).toMatchObject({ dispatched: false, refusal: { code: 'cross_tenant_access_denied' } });
    expect(
      await host.dispatchOperation({
        tenant: TENANT_B,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-a',
        instruction: 'Use Tenant A device',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).toMatchObject({ dispatched: false, refusal: { code: 'device_not_found_in_tenant' } });
    expect(
      await host.dispatchOperation({
        tenant: TENANT_B,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-b-revoked',
        instruction: 'Use revoked device',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).toMatchObject({ dispatched: false, refusal: { code: 'device_revoked' } });
    // Absence of published presence toolset inventory fails closed.
    expect(
      await host.dispatchOperation({
        tenant: TENANT_B,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-b-no-presence',
        instruction: 'Device without toolset inventory',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'device_toolset_missing', missingToolsets: ['example-renewals'] },
    });

    // Write operation refused even if granted to Tenant A.
    await host.grantTenantCapability(TENANT_A, operationKey(WRITE_MCP_OP), { allowedActors: ['person'] });
    expect(
      await host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: operationKey(WRITE_MCP_OP),
        deviceId: 'dev-a',
        instruction: 'Mutate contract',
      }),
    ).toMatchObject({ dispatched: false, refusal: { code: 'write_operation_unsupported' } });

    // Dry-run succeeds, then grant/account revocation BEFORE dispatch must stop dispatch freshly.
    expect(
      await host.dryRunOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-a',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).toMatchObject({ admitted: true });

    registry.setStatus(TENANT_A, 'acct-a', 'revoked');
    expect(
      await host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-a',
        instruction: 'Dispatch after account revoke',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).toMatchObject({ dispatched: false, refusal: { code: 'tenant_account_unavailable' } });

    registry.setStatus(TENANT_A, 'acct-a', 'active');
    await host.revokeTenantCapability(TENANT_A, RENEWALS_ID);
    expect(
      await host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-a',
        instruction: 'Dispatch after grant revoke',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).toMatchObject({ dispatched: false, refusal: { code: 'tenant_capability_not_granted' } });

    expect(state.submitted).toHaveLength(0);
  });

  it('refuses duplicate dispatch, missing/conflicting outcomes, wrong account, and in-memory store reset without claiming recovery', async () => {
    const TENANT_A = tenantId('tenant-a');
    const TENANT_B = tenantId('tenant-b');
    const { cloud, state } = createSimulatedCloud();
    const store = createProcessLocalSaasHostStore();
    const registry = new SimulatedHostAccountRegistry();

    state.devices.set('dev-a', makeDevice(TENANT_A, 'dev-a'));
    state.presence.set('dev-a', { tenant: TENANT_A, deviceId: 'dev-a', configuredToolsets: ['example-renewals'] });
    registry.bind({
      accountId: 'acct-a',
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      status: 'active',
      secretToken: 'secret-a',
    });

    const host = createExperimentalSaasHost({
      cloud,
      store,
      accounts: registry.asPort(),
      declarations: [RENEWALS_CAPABILITY],
      clock: { now: () => new Date('2026-12-14T12:00:00.000Z') },
    });
    await host.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });

    const dispatched = await host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-a',
      taskId: 'task-fixed-1',
      instruction: 'List renewals',
      terminalProjection: RESULT_PROJECTION,
    });
    expect(dispatched.dispatched).toBe(true);
    expect(state.submitted).toHaveLength(1);

    // Same-tenant duplicate taskId refuses without re-dispatching.
    expect(
      await host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-a',
        taskId: 'task-fixed-1',
        instruction: 'Duplicate dispatch',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).toMatchObject({ dispatched: false, refusal: { code: 'task_outcome_conflict' } });
    expect(state.submitted).toHaveLength(1);

    // Wrong account in terminal document refuses without marking complete.
    const key = `${TENANT_A}:task-fixed-1`;
    state.attempts.set(key, { ...state.attempts.get(key)!, status: 'complete' });
    state.results.set(key, {
      taskId: 'task-fixed-1',
      state: 'complete',
      document: { accountLabel: 'wrong-crm' },
      recordedAt: '2026-12-14T12:01:00.000Z',
    });
    await expect(host.syncTenantOutcome(TENANT_A, 'task-fixed-1')).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'tenant_account_mismatch',
    });
    expect((await host.listTenantReceipts(TENANT_A))[0]?.status).toBe('offered');

    // Missing result while attempt is terminal refuses with task_outcome_missing.
    state.results.delete(key);
    await expect(host.syncTenantOutcome(TENANT_A, 'task-fixed-1')).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'task_outcome_missing',
    });

    // Matching result reconciles cleanly and is idempotent.
    state.results.set(key, {
      taskId: 'task-fixed-1',
      state: 'complete',
      document: { accountLabel: 'acme-crm' },
      recordedAt: '2026-12-14T12:01:00.000Z',
    });
    const receipt = await host.syncTenantOutcome(TENANT_A, 'task-fixed-1');
    expect(receipt.status).toBe('complete');
    expect(await host.syncTenantOutcome(TENANT_A, 'task-fixed-1')).toEqual(receipt);

    // Conflicting result after settlement refuses without overwriting.
    state.results.set(key, {
      taskId: 'task-fixed-1',
      state: 'failed',
      reason: 'tampered',
      recordedAt: '2026-12-14T12:02:00.000Z',
    });
    await expect(host.syncTenantOutcome(TENANT_A, 'task-fixed-1')).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'task_outcome_conflict',
    });
    expect((await host.listTenantReceipts(TENANT_A))[0]?.status).toBe('complete');

    // Cross-tenant sync fails closed.
    await expect(host.syncTenantOutcome(TENANT_B, 'task-fixed-1')).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'cross_tenant_access_denied',
    });

    // Resetting the in-memory store (process restart simulation) MUST fail closed and never claim recovery succeeded.
    const freshStore: SaasHostStore = createProcessLocalSaasHostStore();
    const restartedHost = createExperimentalSaasHost({
      cloud,
      store: freshStore,
      accounts: registry.asPort(),
      declarations: [RENEWALS_CAPABILITY],
    });
    await expect(restartedHost.syncTenantOutcome(TENANT_A, 'task-fixed-1')).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'task_not_found',
    });
    await expect(restartedHost.readTaskState(TENANT_A, 'task-fixed-1')).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'task_not_found',
    });
    await expect(restartedHost.cancelTask(TENANT_A, 'task-fixed-1', 'after reset')).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'task_not_found',
    });
    expect(await restartedHost.listTenantReceipts(TENANT_A)).toEqual([]);

    // Resetting cloud state while store still has an offered receipt also fails closed (no silent recovery or re-dispatch).
    const offeredDispatch = await host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-a',
      taskId: 'task-fixed-2',
      instruction: 'Check renewals before cloud reset',
      terminalProjection: RESULT_PROJECTION,
    });
    expect(offeredDispatch.dispatched).toBe(true);
    state.attempts.delete(`${TENANT_A}:task-fixed-2`);
    state.results.delete(`${TENANT_A}:task-fixed-2`);
    await expect(host.syncTenantOutcome(TENANT_A, 'task-fixed-2')).rejects.toThrow(SaasHostRefusalError);
    await expect(host.syncTenantOutcome(TENANT_A, 'task-fixed-2')).rejects.toMatchObject({
      code: 'task_outcome_missing',
    });
    expect(state.submitted).toHaveLength(2);
  });

  it('keeps dryRunOperation and dispatchOperation aligned on account-bound terminalProjection and baseline submitAgentExecution capabilities', async () => {
    const TENANT_A = tenantId('tenant-parity');
    const { cloud, core, stores } = createSqliteByokCloud({ longPollHoldMs: 50 });
    const store = createProcessLocalSaasHostStore();
    const registry = new SimulatedHostAccountRegistry();

    const registerRealDevice = async (deviceId: string, capabilities: readonly string[]) => {
      await stores.devices.register(TENANT_A, {
        productId: 'saas-test',
        deviceId,
        deviceName: `device-${deviceId}`,
        devicePublicKey: `pub-${deviceId}`,
        proofKeyId: 'proof-1',
        proofKeyEpoch: 1,
        expectedDeviceDigest: null,
      });
      await stores.devices.recordCapabilities(TENANT_A, {
        deviceId,
        capabilities: [...capabilities],
        harnesses: [
          {
            id: 'pi',
            capabilities: {
              selectionModes: ['device-default'],
              steer: false,
              resume: true,
              effort: false,
              mcpToolsets: true,
              approvalInteractive: true,
            },
          },
        ],
      });
      await core.presence.publish(TENANT_A, {
        deviceId,
        level: 'online',
        ttlMs: 60_000,
        minimumIntervalMs: 0,
        configuredToolsets: ['example-renewals'],
      });
    };

    // Intentionally omit `requirements.deviceCapabilities`: baseline offer capabilities must still be auto-enforced.
    const host = createExperimentalSaasHost({
      cloud,
      store,
      accounts: registry.asPort(),
      declarations: [{ operation: RENEWALS_OP, requirements: { account: true } }],
    });
    await host.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });
    registry.bind({
      accountId: 'acct-parity',
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      status: 'active',
      secretToken: 'secret-parity',
    });

    // 1. Device missing egress/fresh-session baseline capabilities must fail in BOTH dryRunOperation and dispatchOperation.
    await registerRealDevice('dev-partial', ['agent-home-contract', 'toolset-selection']);
    const partialDryRun = await host.dryRunOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-partial',
      terminalProjection: RESULT_PROJECTION,
    });
    const partialDispatch = await host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-partial',
      instruction: 'List renewals on partial device',
      terminalProjection: RESULT_PROJECTION,
    });
    expect(partialDryRun).toMatchObject({
      admitted: false,
      code: 'device_capability_missing',
      missingCapabilities: [
        'agent-egress-policy',
        'agent-egress-reliable-ack',
        'agent-egress-fresh-session',
      ],
    });
    expect(partialDispatch).toEqual({ dispatched: false, refusal: partialDryRun });

    // 2. Device missing toolset-selection for an MCP declaration must fail in BOTH even without manual deviceCapabilities.
    await registerRealDevice('dev-no-toolset-cap', [
      'agent-home-contract',
      'agent-egress-policy',
      'agent-egress-reliable-ack',
      'agent-egress-fresh-session',
    ]);
    const noToolsetCapDryRun = await host.dryRunOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-no-toolset-cap',
      terminalProjection: RESULT_PROJECTION,
    });
    expect(noToolsetCapDryRun).toMatchObject({
      admitted: false,
      code: 'device_capability_missing',
      missingCapabilities: ['toolset-selection'],
    });

    // 3. Full baseline device: omitted or non-result-document terminalProjection under requirements.account: true
    //    must refuse identically in BOTH dryRunOperation and dispatchOperation.
    await registerRealDevice('dev-full', BASELINE_MCP_DEVICE_CAPABILITIES);
    const omittedProjectionDryRun = await host.dryRunOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-full',
    });
    const omittedProjectionDispatch = await host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-full',
      instruction: 'Omitted projection',
    });
    expect(omittedProjectionDryRun).toMatchObject({
      admitted: false,
      code: 'tenant_account_unverified',
    });
    expect(omittedProjectionDispatch).toEqual({ dispatched: false, refusal: omittedProjectionDryRun });

    const malformedProjectionDryRun = await host.dryRunOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-full',
      terminalProjection: { mode: 'result-document' } as never,
    });
    const malformedProjectionDispatch = await host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-full',
      instruction: 'Malformed projection',
      terminalProjection: { mode: 'result-document' } as never,
    });
    expect(malformedProjectionDryRun).toMatchObject({
      admitted: false,
      code: 'invalid_request',
    });
    expect(malformedProjectionDispatch).toEqual({ dispatched: false, refusal: malformedProjectionDryRun });

    // 4. With valid result-document projection + baseline capabilities + quota entitlement, BOTH dryRun and real dispatch succeed.
    await core.quota.writeEntitlement(TENANT_A, {
      version: 1n,
      hardLimitBytes: 1_000_000_000n,
      maxObjectBytes: 100_000_000n,
      maxInlineBytes: 1_000_000n,
      mailboxLimitBytes: 100_000_000n,
      retentionPolicyId: 'test',
    });
    const admittedDryRun = await host.dryRunOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-full',
      terminalProjection: RESULT_PROJECTION,
    });
    expect(admittedDryRun.admitted).toBe(true);
    const dispatched = await host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-full',
      taskId: 'parity-real-dispatch',
      instruction: 'List renewals',
      terminalProjection: RESULT_PROJECTION,
    });
    expect(dispatched).toMatchObject({ dispatched: true, taskId: 'parity-real-dispatch' });
  });

  it('releases freshly claimed ownership on deterministic pre-commit submitAgentExecution refusals and retains it fail-closed on unknown or retired errors', async () => {
    const TENANT_A = tenantId('tenant-retry');
    const TENANT_B = tenantId('tenant-other');
    const { cloud: realCloud, core, stores } = createSqliteByokCloud({ longPollHoldMs: 50 });
    const store = createProcessLocalSaasHostStore();
    const registry = new SimulatedHostAccountRegistry();

    await stores.devices.register(TENANT_A, {
      productId: 'saas-test',
      deviceId: 'dev-retry',
      deviceName: 'device-retry',
      devicePublicKey: 'pub-retry',
      proofKeyId: 'proof-1',
      proofKeyEpoch: 1,
      expectedDeviceDigest: null,
    });
    await stores.devices.recordCapabilities(TENANT_A, {
      deviceId: 'dev-retry',
      capabilities: [...BASELINE_MCP_DEVICE_CAPABILITIES],
      harnesses: [
        {
          id: 'pi',
          capabilities: {
            selectionModes: ['device-default'],
            steer: false,
            resume: true,
            effort: false,
            mcpToolsets: true,
            approvalInteractive: true,
          },
        },
      ],
    });
    await core.presence.publish(TENANT_A, {
      deviceId: 'dev-retry',
      level: 'online',
      ttlMs: 60_000,
      minimumIntervalMs: 0,
      configuredToolsets: ['example-renewals'],
    });
    registry.bind({
      accountId: 'acct-retry',
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      status: 'active',
      secretToken: 'secret-retry',
    });

    const realHost = createExperimentalSaasHost({
      cloud: realCloud,
      store,
      accounts: registry.asPort(),
      declarations: [{ operation: RENEWALS_OP, requirements: { account: true } }],
    });
    await realHost.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });

    // 1. Missing storage entitlement on real createSqliteByokCloud() throws TaskOfferAppendRefusedError
    //    (cause: storage_entitlement_missing), releases freshly claimed ownership, and retries cleanly on the same taskId.
    const entitlementErr = await realHost
      .dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-retry',
        taskId: 'task-retry-entitlement',
        instruction: 'List renewals before entitlement',
        terminalProjection: RESULT_PROJECTION,
      })
      .then(() => undefined, (err: unknown) => err);
    expect(entitlementErr).toBeInstanceOf(TaskOfferAppendRefusedError);
    expect(isCoreError((entitlementErr as TaskOfferAppendRefusedError).cause, 'storage_entitlement_missing')).toBe(true);
    expect(await store.checkTaskOwnership(TENANT_A, 'task-retry-entitlement')).toBe('missing');

    await core.quota.writeEntitlement(TENANT_A, {
      version: 1n,
      hardLimitBytes: 1_000_000_000n,
      maxObjectBytes: 100_000_000n,
      maxInlineBytes: 1_000_000n,
      mailboxLimitBytes: 0n,
      retentionPolicyId: 'test',
    });

    // 2. Full mailbox (storage_quota_exceeded) also releases freshly claimed ownership so retry converges on one offer.
    const quotaErr = await realHost
      .dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-retry',
        taskId: 'task-retry-entitlement',
        instruction: 'List renewals before entitlement',
        terminalProjection: RESULT_PROJECTION,
      })
      .then(() => undefined, (err: unknown) => err);
    expect(quotaErr).toBeInstanceOf(TaskOfferAppendRefusedError);
    expect(isCoreError((quotaErr as TaskOfferAppendRefusedError).cause, 'storage_quota_exceeded')).toBe(true);
    expect(await store.checkTaskOwnership(TENANT_A, 'task-retry-entitlement')).toBe('missing');

    await core.quota.writeEntitlement(TENANT_A, {
      version: 2n,
      hardLimitBytes: 1_000_000_000n,
      maxObjectBytes: 100_000_000n,
      maxInlineBytes: 1_000_000n,
      mailboxLimitBytes: 100_000_000n,
      retentionPolicyId: 'test',
    });
    const retried = await realHost.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-retry',
      taskId: 'task-retry-entitlement',
      instruction: 'List renewals before entitlement',
      terminalProjection: RESULT_PROJECTION,
    });
    expect(retried).toMatchObject({ dispatched: true, taskId: 'task-retry-entitlement' });
    if (!retried.dispatched) throw new Error('expected retried dispatch to succeed');
    expect(retried.offer.seq).toBe(1);
    expect(await store.checkTaskOwnership(TENANT_A, 'task-retry-entitlement')).toBe('owned');
    expect((await core.mailbox.readAfter(TENANT_A, { deviceId: 'dev-retry', afterSeq: 0 })).messages).toHaveLength(1);

    // Direct store safety invariants: releaseTaskOwnership refuses cross-tenant release and refuses releasing tasks with receipts.
    await store.releaseTaskOwnership(TENANT_B, 'task-retry-entitlement');
    expect(await store.checkTaskOwnership(TENANT_A, 'task-retry-entitlement')).toBe('owned');
    await store.releaseTaskOwnership(TENANT_A, 'task-retry-entitlement');
    expect(await store.checkTaskOwnership(TENANT_A, 'task-retry-entitlement')).toBe('owned');

    // 3. Simulated errors: pre-commit agent_capability_missing releases, whereas unknown/transport errors and DeviceRetiredError retain fail-closed.
    const { cloud: simCloud, state } = createSimulatedCloud();
    const simStore = createProcessLocalSaasHostStore();
    state.devices.set('dev-sim', makeDevice(TENANT_A, 'dev-sim'));
    state.presence.set('dev-sim', { tenant: TENANT_A, deviceId: 'dev-sim', configuredToolsets: ['example-renewals'] });
    const simHost = createExperimentalSaasHost({
      cloud: simCloud,
      store: simStore,
      accounts: registry.asPort(),
      declarations: [{ operation: RENEWALS_OP, requirements: { account: true } }],
    });
    await simHost.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });

    const submitSpy = vi.spyOn(simCloud, 'submitAgentExecution');

    // Pre-commit agent_capability_missing race -> released, retry succeeds.
    submitSpy.mockRejectedValueOnce(new ByokCloudError('agent_capability_missing', 'capability disappeared mid-flight'));
    await expect(
      simHost.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-sim',
        taskId: 'task-cap-race',
        instruction: 'Race test',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).rejects.toMatchObject({ code: 'agent_capability_missing' });
    expect(await simStore.checkTaskOwnership(TENANT_A, 'task-cap-race')).toBe('missing');
    expect(
      await simHost.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-sim',
        taskId: 'task-cap-race',
        instruction: 'Race test',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).toMatchObject({ dispatched: true, taskId: 'task-cap-race' });

    // Unknown transport error -> ownership RETAINED fail-closed, retry hits task_outcome_conflict without calling submitAgentExecution again.
    submitSpy.mockClear();
    submitSpy.mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(
      simHost.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-sim',
        taskId: 'task-unknown-err',
        instruction: 'Transport timeout',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).rejects.toThrow('ECONNRESET');
    expect(await simStore.checkTaskOwnership(TENANT_A, 'task-unknown-err')).toBe('owned');
    expect(
      await simHost.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-sim',
        taskId: 'task-unknown-err',
        instruction: 'Transport timeout',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).toMatchObject({ dispatched: false, refusal: { code: 'task_outcome_conflict' } });
    expect(submitSpy).toHaveBeenCalledTimes(1);

    // TaskOfferAppendRefusedError wrapping a non-core/ambiguous transport error -> RETAINED fail-closed.
    submitSpy.mockClear();
    submitSpy.mockRejectedValueOnce(new TaskOfferAppendRefusedError('task-ambiguous-append', new Error('socket hang up')));
    await expect(
      simHost.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-sim',
        taskId: 'task-ambiguous-append',
        instruction: 'Ambiguous mailbox error',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).rejects.toBeInstanceOf(TaskOfferAppendRefusedError);
    expect(await simStore.checkTaskOwnership(TENANT_A, 'task-ambiguous-append')).toBe('owned');
    expect(
      await simHost.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-sim',
        taskId: 'task-ambiguous-append',
        instruction: 'Ambiguous mailbox error',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).toMatchObject({ dispatched: false, refusal: { code: 'task_outcome_conflict' } });
    expect(submitSpy).toHaveBeenCalledTimes(1);

    // DeviceRetiredError (device retired; offer rolled back cleanly) -> RETAINED fail-closed.
    submitSpy.mockClear();
    submitSpy.mockRejectedValueOnce(new DeviceRetiredError('dev-sim', 'device_revoked', { taskId: 'task-retired-err' }));
    await expect(
      simHost.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-sim',
        taskId: 'task-retired-err',
        instruction: 'Retired device',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).rejects.toBeInstanceOf(DeviceRetiredError);
    expect(await simStore.checkTaskOwnership(TENANT_A, 'task-retired-err')).toBe('owned');
    expect(
      await simHost.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-sim',
        taskId: 'task-retired-err',
        instruction: 'Retired device',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).toMatchObject({ dispatched: false, refusal: { code: 'task_outcome_conflict' } });
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  it('enforces revokeTenantCapability default (cancelInFlight: false) vs opt-in (cancelInFlight: true), TOCTOU grant fencing, and mid-dispatch crash recovery', async () => {
    const TENANT_A = tenantId('tenant-revoke-contract');
    const { cloud, state } = createSimulatedCloud();
    const sharedStore = createProcessLocalSaasHostStore();
    const registry = new SimulatedHostAccountRegistry();

    state.devices.set('dev-a', makeDevice(TENANT_A, 'dev-a'));
    state.presence.set('dev-a', { tenant: TENANT_A, deviceId: 'dev-a', configuredToolsets: ['example-renewals'] });
    registry.bind({
      accountId: 'acct-a',
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      status: 'active',
      secretToken: 'secret-a',
    });

    // Two independent stateless host instances sharing one store + cloud.
    const worker1 = createExperimentalSaasHost({
      cloud,
      store: sharedStore,
      accounts: registry.asPort(),
      declarations: [RENEWALS_CAPABILITY],
      clock: { now: () => new Date('2026-12-16T01:00:00.000Z') },
    });
    const worker2 = createExperimentalSaasHost({
      cloud,
      store: sharedStore,
      accounts: registry.asPort(),
      declarations: [RENEWALS_CAPABILITY],
      clock: { now: () => new Date('2026-12-16T01:00:05.000Z') },
    });

    await worker1.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });

    // 1. Default revokeTenantCapability (cancelInFlight: false) blocks future dispatches
    //    on Worker 2 without cancelling an already in-flight task dispatched on Worker 1.
    const d1 = await worker1.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-a',
      taskId: 'task-default-revoke',
      instruction: 'In-flight across default revoke',
      terminalProjection: RESULT_PROJECTION,
    });
    expect(d1.dispatched).toBe(true);

    const defaultRevoke = await worker2.revokeTenantCapability(TENANT_A, RENEWALS_ID);
    expect(defaultRevoke).toEqual({
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      revoked: true,
      cancelInFlight: false,
      cancelledTaskIds: [],
      alreadyTerminalTaskIds: [],
      pendingCancelTaskIds: [],
    });
    expect(state.attempts.get(`${TENANT_A}:task-default-revoke`)?.status).toBe('offered');
    expect(
      await worker1.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-a',
        taskId: 'task-blocked-after-default-revoke',
        instruction: 'Should refuse',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).toMatchObject({ dispatched: false, refusal: { code: 'tenant_capability_not_granted' } });

    // Complete task-default-revoke so it is already settled before opt-in cancelInFlight test.
    const key1 = `${TENANT_A}:task-default-revoke`;
    state.attempts.set(key1, { ...state.attempts.get(key1)!, status: 'complete' });
    state.results.set(key1, {
      taskId: 'task-default-revoke',
      state: 'complete',
      document: { accountLabel: 'acme-crm' },
      recordedAt: '2026-12-16T01:00:02.000Z',
    });
    const settled1 = await worker2.syncTenantOutcome(TENANT_A, 'task-default-revoke');
    expect(settled1.status).toBe('complete');

    // 2. Opt-in revokeTenantCapability({ cancelInFlight: true, reason }) cancels active
    //    tasks across instances while preserving already-settled receipts untouched.
    await worker1.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });
    const d2 = await worker1.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-a',
      taskId: 'task-inflight-cancel',
      instruction: 'Active task to cancel on revoke',
      terminalProjection: RESULT_PROJECTION,
    });
    expect(d2.dispatched).toBe(true);

    const optInRevoke = await worker2.revokeTenantCapability(TENANT_A, RENEWALS_ID, {
      cancelInFlight: true,
      reason: 'tenant_offboarding',
    });
    expect(optInRevoke).toEqual({
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      revoked: true,
      cancelInFlight: true,
      cancelledTaskIds: ['task-inflight-cancel'],
      alreadyTerminalTaskIds: [],
      pendingCancelTaskIds: [],
    });
    const syncedCancelled = await worker1.syncTenantOutcome(TENANT_A, 'task-inflight-cancel');
    expect(syncedCancelled).toMatchObject({
      taskId: 'task-inflight-cancel',
      status: 'cancelled',
      result: { state: 'cancelled', reason: 'tenant_offboarding' },
    });
    // Already-settled receipt remained complete.
    expect((await worker1.listTenantReceipts(TENANT_A)).find((r) => r.taskId === 'task-default-revoke')?.status).toBe(
      'complete',
    );

    // 3. Mid-dispatch crash recovery: simulate Worker 1 crashing after submitAgentExecution
    //    commits and BEFORE putReceipt writes the offered receipt. Worker 2 reconciles
    //    the completed outcome cleanly from durable task intent without task_not_found.
    await worker1.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });
    const putReceiptSpy = vi.spyOn(sharedStore, 'putReceipt').mockRejectedValueOnce(new Error('SIGKILL before putReceipt'));
    await expect(
      worker1.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-a',
        taskId: 'task-crash-pre-receipt',
        instruction: 'Crash before putReceipt',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).rejects.toThrow('SIGKILL before putReceipt');
    putReceiptSpy.mockRestore();

    expect(await sharedStore.getReceipt(TENANT_A, 'task-crash-pre-receipt')).toBeUndefined();
    expect(await sharedStore.getTaskIntent(TENANT_A, 'task-crash-pre-receipt')).toMatchObject({
      taskId: 'task-crash-pre-receipt',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-a',
      accountLabel: 'acme-crm',
    });

    // While still running in cloud, Worker 2 recovers the offered receipt cleanly.
    const recoveredOffered = await worker2.syncTenantOutcome(TENANT_A, 'task-crash-pre-receipt');
    expect(recoveredOffered).toMatchObject({
      taskId: 'task-crash-pre-receipt',
      status: 'offered',
      accountLabel: 'acme-crm',
    });

    // Once completed in cloud, concurrent syncTenantOutcome from both workers converges idempotently.
    const crashKey = `${TENANT_A}:task-crash-pre-receipt`;
    state.attempts.set(crashKey, { ...state.attempts.get(crashKey)!, status: 'complete' });
    state.results.set(crashKey, {
      taskId: 'task-crash-pre-receipt',
      state: 'complete',
      document: { accountLabel: 'acme-crm' },
      recordedAt: '2026-12-16T01:00:10.000Z',
    });
    const [rA, rB] = await Promise.all([
      worker1.syncTenantOutcome(TENANT_A, 'task-crash-pre-receipt'),
      worker2.syncTenantOutcome(TENANT_A, 'task-crash-pre-receipt'),
    ]);
    expect(rA).toEqual(rB);
    expect(rA.status).toBe('complete');

    // 4. Mid-submit revocation race: Worker 2 revokes with cancelInFlight: true while
    //    Worker 1 is paused inside submitAgentExecution -> Worker 1 converges to cancelled.
    const originalSubmit = cloud.submitAgentExecution.bind(cloud);
    const midRaceSubmit = vi.spyOn(cloud, 'submitAgentExecution').mockImplementationOnce(async (tenant, input) => {
      const midRevoke = await worker2.revokeTenantCapability(TENANT_A, RENEWALS_ID, {
        cancelInFlight: true,
        reason: 'mid_submit_revoke',
      });
      expect(midRevoke.pendingCancelTaskIds).toEqual(['task-mid-submit-revoke']);
      return originalSubmit(tenant, input);
    });
    const racedDispatch = await worker1.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-a',
      taskId: 'task-mid-submit-revoke',
      instruction: 'Revoked while submitAgentExecution in flight',
      terminalProjection: RESULT_PROJECTION,
    });
    midRaceSubmit.mockRestore();
    expect(racedDispatch.dispatched).toBe(true);
    const settledRace = await worker2.syncTenantOutcome(TENANT_A, 'task-mid-submit-revoke');
    expect(settledRace).toMatchObject({
      taskId: 'task-mid-submit-revoke',
      status: 'cancelled',
      result: { state: 'cancelled', reason: 'mid_submit_revoke' },
    });

    // 5. Monotonic late putReceipt('offered') race: Worker 1 pauses after submitAgentExecution
    //    commits while device finishes fast and Worker 2 settles 'complete' via syncTenantOutcome.
    //    Worker 1's late putReceipt('offered') must succeed monotonically without downgrading or throwing.
    await worker1.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });
    const origPutReceipt = sharedStore.putReceipt.bind(sharedStore);
    const lateOfferSpy = vi.spyOn(sharedStore, 'putReceipt').mockImplementationOnce(async (tenant, receipt) => {
      const fastKey = `${tenant}:${receipt.taskId}`;
      state.attempts.set(fastKey, { ...state.attempts.get(fastKey)!, status: 'complete' });
      state.results.set(fastKey, {
        taskId: receipt.taskId,
        state: 'complete',
        document: { accountLabel: 'acme-crm' },
        recordedAt: '2026-12-16T01:00:20.000Z',
      });
      const settledByWorker2 = await worker2.syncTenantOutcome(tenant, receipt.taskId);
      expect(settledByWorker2.status).toBe('complete');
      // Now Worker 1 resumes and executes its late putReceipt('offered').
      await origPutReceipt(tenant, receipt);
    });
    const fastDispatched = await worker1.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: 'dev-a',
      taskId: 'task-late-offered-race',
      instruction: 'Fast completion before putReceipt',
      terminalProjection: RESULT_PROJECTION,
    });
    lateOfferSpy.mockRestore();
    expect(fastDispatched).toMatchObject({ dispatched: true, taskId: 'task-late-offered-race' });
    expect(await sharedStore.getReceipt(TENANT_A, 'task-late-offered-race')).toMatchObject({
      taskId: 'task-late-offered-race',
      status: 'complete',
      accountLabel: 'acme-crm',
    });

    // Negative controls on ProcessLocalSaasHostStore.putReceipt:
    // (a) Mismatched identity on late 'offered' receipt fails closed.
    await expect(
      sharedStore.putReceipt(TENANT_A, {
        tenantId: TENANT_A,
        taskId: 'task-late-offered-race',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-other',
        accountId: 'acct-a',
        accountLabel: 'acme-crm',
        status: 'offered',
        recordedAt: '2026-12-16T01:00:21.000Z',
      }),
    ).rejects.toMatchObject({ name: 'ByokCloudError', code: 'coordination_input_invalid' });
    // (b) 'offered' receipt carrying a terminal result fails closed (parity with PostgresSaasHostStore).
    await expect(
      sharedStore.putReceipt(TENANT_A, {
        tenantId: TENANT_A,
        taskId: 'task-bad-offered-result',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-a',
        status: 'offered',
        result: {
          taskId: 'task-bad-offered-result',
          state: 'complete',
          recordedAt: '2026-12-16T01:00:21.000Z',
        },
        recordedAt: '2026-12-16T01:00:21.000Z',
      }),
    ).rejects.toMatchObject({ name: 'ByokCloudError', code: 'coordination_input_invalid' });

    // 6. Concurrent syncTenantOutcome intent-backfill vs terminal settle: Worker 1 reads
    //    result === undefined and enters recoveredFromIntent backfill; before Worker 1's
    //    putReceipt('offered') runs, Worker 2 settles 'complete'. Worker 1 must return the
    //    settled 'complete' receipt rather than a stale 'offered' snapshot or crashing.
    const crashBeforePut = vi.spyOn(sharedStore, 'putReceipt').mockRejectedValueOnce(new Error('crash pre-receipt'));
    await expect(
      worker1.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: 'dev-a',
        taskId: 'task-backfill-race',
        instruction: 'Backfill vs settle race',
        terminalProjection: RESULT_PROJECTION,
      }),
    ).rejects.toThrow('crash pre-receipt');
    crashBeforePut.mockRestore();

    const backfillRaceSpy = vi.spyOn(sharedStore, 'putReceipt').mockImplementationOnce(async (tenant, receipt) => {
      const bfKey = `${tenant}:${receipt.taskId}`;
      state.attempts.set(bfKey, { ...state.attempts.get(bfKey)!, status: 'complete' });
      state.results.set(bfKey, {
        taskId: receipt.taskId,
        state: 'complete',
        document: { accountLabel: 'acme-crm' },
        recordedAt: '2026-12-16T01:00:25.000Z',
      });
      await worker2.syncTenantOutcome(tenant, receipt.taskId);
      await origPutReceipt(tenant, receipt);
    });
    const backfilled = await worker1.syncTenantOutcome(TENANT_A, 'task-backfill-race');
    backfillRaceSpy.mockRestore();
    expect(backfilled).toMatchObject({
      taskId: 'task-backfill-race',
      status: 'complete',
      accountLabel: 'acme-crm',
    });
  });
});
