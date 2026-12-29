/**
 * Durable Topology H SaaS Host integration & multi-instance concurrency suite (#3273).
 *
 * Runs against REAL Postgres 17 + REAL SeaweedFS S3 (`docker-compose.test.yml`)
 * with ZERO `@byok-sdk/client` dependency — proving the cloud-only durable
 * composition (`@byok-sdk/cloud` + `@byok-sdk/cloud/experimental/saas-host` +
 * `@byok-sdk/cloud-dataplane`) covers:
 *   1. Restart recovery across fresh pools/instances (closing the in-memory
 *      `task_not_found` boundary from `2026-12-14-3220-054-p0-4-acceptance.md`).
 *   2. Mid-dispatch crash recovery (after `submitAgentExecution` commits and
 *      before `putReceipt` writes `saas_host_execution_receipt`).
 *   3. Multi-instance concurrent `dispatchOperation` (same-tenant & cross-tenant)
 *      with zero duplicate dispatches, plus concurrent `syncTenantOutcome` with
 *      first-terminal-wins immutability.
 *   4. Cross-instance `revokeTenantCapability` semantics (default
 *      `cancelInFlight: false` vs opt-in `{ cancelInFlight: true, reason }`,
 *      already-terminal preservation, late `task.complete` dominance, and
 *      concurrent dispatch-vs-revoke TOCTOU fencing).
 *   5. Canonical R2/S3 object offload (`tenants/<tenant>/objects/sha256/<hex>`),
 *      SHA-256 tamper refusal on readback, committed `artifactRefs` reference
 *      pinning (`object_reference`), and `PostgresTenantErasure`.
 *   6. Deterministic pre-commit refusal (`storage_entitlement_missing`)
 *      releasing ownership cleanly on Postgres so retry converges on one offer.
 */
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { type TenantId, contentHash, isCoreError, tenantId } from '@byok-sdk/kernel';
import { tenantObjectKey } from '../blob.js';
import { createMutableClock } from '../clock.js';
import type { Clock } from '../stores.js';
import {
  type ByokCloud,
  CLOUD_CAPABILITIES,
  createByokCloud,
  createHmacTokenSigner,
  createWebCrypto,
  fullCapabilityDeclaration,
} from '@byok-sdk/host';
import { TaskOfferAppendRefusedError } from '../errors.js';
import { createInProcessMailboxWake } from '../stores/in-process-wake.js';
import {
  type ExperimentalSaasHost,
  type SaasHostCapability,
  createExperimentalSaasHost,
  operationKey,
} from '@byok-sdk/host/experimental/saas-host';
import type {
  DesensitizedTenantAccount,
  SaasHostAccountLookup,
  SaasHostAccountPort,
} from '../stores/saas-host-port.js';
import { type AgentRef, type BlobRef, type Envelope, VERSION, createEnvelope } from '@byok-sdk/wire';
import {
  BYOK_BLOBS_PATH,
  BYOK_EVENTS_PATH,
  BYOK_MESSAGES_PATH,
  EventsPollResponseSchema,
  byokBlobFinalizePath,
} from '@byok-sdk/wire/internal';
import { declareReadToolset } from '@byok-sdk/host';
import { createDeviceSimulator, type DeviceSimulator } from '../../../testkit/src/index';
import { migrate } from '../migrate';
import type { ByokPool } from '../pool';
import { createPostgresCloudStores, PostgresProofReceiptRetentionAuthority, createPostgresSaasHostStore, R2ObjectMaintenanceStore, type PostgresSaasHostStore } from '../stores/index';
import { createPostgresCoreStores } from '../stores/core/index';
import { PostgresTenantErasure } from '../tenant-erasure';
import {
  createDataplaneScope,
  createObjectStorageScope,
  SKIP_DATAPLANE,
  SKIP_REASON,
  type DataplaneScope,
  type ObjectStorageScope,
} from './support/dataplane';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const ORIGIN = 'https://saas-host.invalid';
const PRODUCT_ID = 'saas-durable-test';
const TOKEN_SIGNING_KEY = new Uint8Array(32).fill(9);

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

const BASELINE_DEVICE_CAPABILITIES = [
  'agent-home-contract',
  'toolset-selection',
  'agent-egress-policy',
  'agent-egress-reliable-ack',
  'agent-egress-fresh-session',
  'terminal-projection-selection',
];

const RESULT_PROJECTION = {
  mode: 'result-document' as const,
  contract: 'example.renewals-due.v1',
  schema: {
    type: 'object' as const,
    properties: {
      accountLabel: { type: 'string' as const },
      note: { type: 'string' as const },
    },
    required: ['accountLabel'],
    additionalProperties: false,
  },
} as const;

class InMemoryHostAccounts {
  readonly #records = new Map<string, DesensitizedTenantAccount>();

  bind(record: DesensitizedTenantAccount): void {
    this.#records.set(record.accountId, Object.freeze({ ...record }));
  }

  asPort(): SaasHostAccountPort {
    return {
      getAccount: async (tenant: TenantId, accountId: string): Promise<SaasHostAccountLookup> => {
        const record = this.#records.get(accountId);
        if (record === undefined) return { kind: 'missing' };
        if (record.tenantId !== tenant) return { kind: 'cross_tenant' };
        return { kind: 'found', account: record };
      },
      listAccounts: async (tenant: TenantId, declarationId?: string): Promise<readonly DesensitizedTenantAccount[]> => {
        const out: DesensitizedTenantAccount[] = [];
        for (const record of this.#records.values()) {
          if (record.tenantId !== tenant) continue;
          if (declarationId !== undefined && record.declarationId !== declarationId) continue;
          out.push(record);
        }
        return Object.freeze(out);
      },
    };
  }
}

interface WorkerInstance {
  readonly pool: ByokPool;
  readonly cloud: ByokCloud;
  readonly core: ReturnType<typeof createPostgresCoreStores>;
  readonly store: PostgresSaasHostStore;
  readonly host: ExperimentalSaasHost;
  dispose(): Promise<void>;
}

async function createStatelessWorker(options: {
  readonly pool: ByokPool;
  readonly ownsPool: boolean;
  readonly objectStorage: ObjectStorageScope;
  readonly accounts: SaasHostAccountPort;
  readonly clock: Clock;
  readonly inlineResultLimitBytes?: number;
}): Promise<WorkerInstance> {
  const crypto = createWebCrypto();
  const core = createPostgresCoreStores({
    pool: options.pool,
    clock: options.clock,
    objectStorage: options.objectStorage.config,
  });
  const stores = await createPostgresCloudStores({
    pool: options.pool,
    clock: options.clock,
    crypto,
    objectStorage: options.objectStorage.config,
    rateLimit: { tokensPerSecond: 1_000, burst: 1_000 },
  });
  const full = fullCapabilityDeclaration();
  const cloud = createByokCloud({
    core,
    cloud: stores,
    crypto,
    clock: options.clock,
    tokenSigner: createHmacTokenSigner(TOKEN_SIGNING_KEY, options.clock),
    mailboxWake: createInProcessMailboxWake({ fallbackMs: 10 }),
    longPollHoldMs: 50,
    presenceMinimumIntervalMs: 0,
    proofReceiptRetention: { authority: new PostgresProofReceiptRetentionAuthority(options.pool) },
    capabilities: {
      ...full,
      capabilities: full.capabilities.filter((cap) => cap !== CLOUD_CAPABILITIES.blobsContentProxy),
    },
  });
  const store = createPostgresSaasHostStore({
    pool: options.pool,
    clock: options.clock,
    objectStorage: options.objectStorage.config,
    ...(options.inlineResultLimitBytes === undefined
      ? {}
      : { inlineResultLimitBytes: options.inlineResultLimitBytes }),
  });
  const host = createExperimentalSaasHost({
    cloud,
    store,
    accounts: options.accounts,
    declarations: [RENEWALS_CAPABILITY],
    clock: options.clock,
  });
  return {
    pool: options.pool,
    cloud,
    core,
    store,
    host,
    async dispose() {
      if (options.ownsPool) await options.pool.end();
    },
  };
}

interface SimulatedPairedDevice {
  readonly tenant: TenantId;
  readonly deviceId: string;
  readonly accessToken: string;
  readonly sim: DeviceSimulator;
  send(worker: WorkerInstance, ...messages: Envelope[]): Promise<void>;
  poll(worker: WorkerInstance): Promise<readonly Envelope[]>;
  uploadArtifact(worker: WorkerInstance, body: Buffer, contentType: string): Promise<BlobRef>;
}

async function grantEntitlement(worker: WorkerInstance, tenant: TenantId): Promise<void> {
  if ((await worker.core.quota.readEntitlement(tenant)) !== undefined) return;
  await worker.core.quota.writeEntitlement(tenant, {
    version: 1n,
    hardLimitBytes: 1_000_000_000n,
    maxObjectBytes: 100_000_000n,
    maxInlineBytes: 1_000_000n,
    mailboxLimitBytes: 100_000_000n,
    retentionPolicyId: 'test',
  });
}

async function pairSimulatedDevice(
  worker: WorkerInstance,
  tenant: TenantId,
  options: { readonly entitlement?: boolean; readonly deviceName?: string } = {},
): Promise<SimulatedPairedDevice> {
  if (options.entitlement !== false) await grantEntitlement(worker, tenant);
  let activeCloud = worker.cloud;
  const sim = await createDeviceSimulator({
    baseUrl: ORIGIN,
    fetch: async (input, init) => activeCloud.fetch(new Request(input, init)),
    deviceName: options.deviceName ?? `dev-${tenant}`,
  });
  const { code } = await worker.cloud.createPairingCode(tenant, { productId: PRODUCT_ID });
  const { deviceId, accessToken } = await sim.pair(code);
  let cursor = 0;

  const send = async (target: WorkerInstance, ...messages: Envelope[]): Promise<void> => {
    activeCloud = target.cloud;
    const response = await sim.request({ method: 'POST', path: BYOK_MESSAGES_PATH, body: { messages } });
    expect(response.status, response.text).toBe(200);
    expect(response.body, response.text).toMatchObject({ accepted: messages.length });
  };

  const poll = async (target: WorkerInstance): Promise<readonly Envelope[]> => {
    activeCloud = target.cloud;
    const response = await sim.request({ method: 'GET', path: `${BYOK_EVENTS_PATH}?cursor=${cursor}` });
    expect(response.status, response.text).toBe(200);
    const page = EventsPollResponseSchema.parse(response.body);
    if (page.events.length > 0) cursor = page.cursor;
    return page.events as Envelope[];
  };

  await send(
    worker,
    createEnvelope('conn.hello', {
      protocolVersions: [VERSION],
      capabilities: BASELINE_DEVICE_CAPABILITIES,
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
      deviceId,
      productId: PRODUCT_ID,
    }),
  );

  // Publish presence with configured toolset inventory.
  await worker.core.presence.publish(tenant, {
    deviceId,
    level: 'online',
    ttlMs: 300_000,
    minimumIntervalMs: 0,
    configuredToolsets: ['example-renewals'],
  });

  const uploadArtifact = async (target: WorkerInstance, body: Buffer, contentType: string): Promise<BlobRef> => {
    const crypto = createWebCrypto();
    const digest = await crypto.sha256(body);
    const reservationId = randomUUID();
    const headers = (extra: Record<string, string> = {}) => ({
      authorization: `Bearer ${accessToken}`,
      ...extra,
    });
    const created = await target.cloud.fetch(
      new Request(`${ORIGIN}${BYOK_BLOBS_PATH}`, {
        method: 'POST',
        headers: headers({ 'content-type': 'application/json', 'idempotency-key': reservationId }),
        body: JSON.stringify({ size: body.byteLength, contentType, contentHash: digest }),
      }),
    );
    expect(created.status, await created.clone().text()).toBe(200);
    const { blobId, uploadUrl } = (await created.json()) as { blobId: string; uploadUrl: string };
    const uploaded = await globalThis.fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': contentType },
      body,
    });
    expect(uploaded.ok, await uploaded.text()).toBe(true);
    const finalized = await target.cloud.fetch(
      new Request(`${ORIGIN}${byokBlobFinalizePath(blobId)}`, {
        method: 'POST',
        headers: headers({ 'idempotency-key': reservationId }),
      }),
    );
    expect(finalized.status, await finalized.text()).toBe(204);
    return {
      blobId,
      contentHash: digest,
      size: body.byteLength,
      contentType,
    };
  };

  return { tenant, deviceId, accessToken, sim, send, poll, uploadArtifact };
}

function defaultAgentRef(): AgentRef {
  return {
    agentId: `ext-${RENEWALS_OP.extensionId}-${RENEWALS_OP.id}`,
    profileRevision: 'rev-1',
  };
}

describe.skipIf(SKIP_DATAPLANE)(`PostgresSaasHostStore durable Topology H [postgres + seaweedfs] — ${SKIP_REASON}`, () => {
  async function openSubstrate(): Promise<{
    readonly scope: DataplaneScope;
    readonly objectStorage: ObjectStorageScope;
    readonly clock: Clock;
    readonly accounts: InMemoryHostAccounts;
  }> {
    const scope = await createDataplaneScope(12);
    await migrate(scope.pool, DEPLOY_SQL);
    const objectStorage = await createObjectStorageScope();
    const clock = createMutableClock(new Date('2026-12-16T00:00:00.000Z'));
    const accounts = new InMemoryHostAccounts();
    return { scope, objectStorage, clock, accounts };
  }

  it('recovers grants, ownership, task state, and terminal receipts across full worker restarts and enforces cross-tenant isolation', async () => {
    const { scope, objectStorage, clock, accounts } = await openSubstrate();
    const TENANT_A = tenantId('saas-restart-a');
    const TENANT_B = tenantId('saas-restart-b');
    accounts.bind({
      accountId: 'acct-a',
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      status: 'active',
    });

    let worker2: WorkerInstance | undefined;
    let worker3: WorkerInstance | undefined;
    try {
      const worker1 = await createStatelessWorker({
        pool: scope.pool,
        ownsPool: false,
        objectStorage,
        accounts: accounts.asPort(),
        clock,
      });
      const devA = await pairSimulatedDevice(worker1, TENANT_A);
      await pairSimulatedDevice(worker1, TENANT_B);
      await worker1.host.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });

      const dispatched = await worker1.host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: devA.deviceId,
        taskId: 'task-restart-1',
        instruction: 'List renewals due',
        terminalProjection: RESULT_PROJECTION,
      });
      expect(dispatched).toMatchObject({ dispatched: true, taskId: 'task-restart-1' });

      // Worker 2 opens on a brand-new ByokPool with zero shared in-memory state.
      worker2 = await createStatelessWorker({
        pool: scope.openRestartPool(8),
        ownsPool: true,
        objectStorage,
        accounts: accounts.asPort(),
        clock,
      });

      const inspected = await worker2.host.inspectDeclaration(RENEWALS_ID, TENANT_A);
      expect(inspected.tenant?.granted).toBe(true);
      expect((await worker2.host.readTaskState(TENANT_A, 'task-restart-1')).attempt?.status).toBe('offered');
      await expect(worker2.host.readTaskState(TENANT_B, 'task-restart-1')).rejects.toMatchObject({
        name: 'SaasHostRefusalError',
        code: 'cross_tenant_access_denied',
      });

      // Device polls offer and reports completion to restarted Worker 2.
      const events = await devA.poll(worker2);
      expect(events.map((e) => [e.type, e.task_id])).toEqual([['task.offer', 'task-restart-1']]);
      const agentRef = defaultAgentRef();
      await devA.send(
        worker2,
        createEnvelope('task.claim', { deviceId: devA.deviceId, agentRef, executor: { id: 'pi' } }, { taskId: 'task-restart-1' }),
        createEnvelope('task.started', {}, { taskId: 'task-restart-1' }),
        createEnvelope(
          'task.complete',
          {
            agentRef,
            executor: { id: 'pi' },
            sessionRef: 'session-restart-1',
            summary: 'Renewals fetched',
            document: { accountLabel: 'acme-crm', note: 'survived restart' },
          },
          { taskId: 'task-restart-1' },
        ),
      );

      const settled = await worker2.host.syncTenantOutcome(TENANT_A, 'task-restart-1');
      expect(settled).toMatchObject({
        tenantId: TENANT_A,
        taskId: 'task-restart-1',
        status: 'complete',
        accountLabel: 'acme-crm',
        result: {
          state: 'complete',
          document: { accountLabel: 'acme-crm', note: 'survived restart' },
        },
      });

      // Worker 3 opens after Worker 2 closes and replays the durable terminal receipt idempotently.
      await worker2.dispose();
      worker2 = undefined;
      worker3 = await createStatelessWorker({
        pool: scope.openRestartPool(4),
        ownsPool: true,
        objectStorage,
        accounts: accounts.asPort(),
        clock,
      });
      expect(await worker3.host.syncTenantOutcome(TENANT_A, 'task-restart-1')).toEqual(settled);
      expect(await worker3.host.listTenantReceipts(TENANT_A)).toEqual([settled]);
      expect(await worker3.host.listTenantReceipts(TENANT_B)).toEqual([]);
    } finally {
      await worker2?.dispose();
      await worker3?.dispose();
      await scope.dispose();
    }
  });

  it('recovers terminal outcome on a fresh worker after mid-dispatch crash before putReceipt and fails closed when submit never reached cloud', async () => {
    const { scope, objectStorage, clock, accounts } = await openSubstrate();
    const TENANT_A = tenantId('saas-crash-a');
    accounts.bind({
      accountId: 'acct-crash',
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      status: 'active',
    });

    let worker2: WorkerInstance | undefined;
    try {
      const worker1 = await createStatelessWorker({
        pool: scope.pool,
        ownsPool: false,
        objectStorage,
        accounts: accounts.asPort(),
        clock,
      });
      const devA = await pairSimulatedDevice(worker1, TENANT_A);
      await worker1.host.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });

      // Simulate Worker 1 dying right after submitAgentExecution commits and BEFORE putReceipt writes.
      const putSpy = vi.spyOn(worker1.store, 'putReceipt').mockRejectedValueOnce(new Error('worker SIGKILL before putReceipt'));
      await expect(
        worker1.host.dispatchOperation({
          tenant: TENANT_A,
          actor: 'person',
          declarationId: RENEWALS_ID,
          deviceId: devA.deviceId,
          taskId: 'task-mid-crash',
          instruction: 'Crash right after submit',
          terminalProjection: RESULT_PROJECTION,
        }),
      ).rejects.toThrow('worker SIGKILL before putReceipt');
      putSpy.mockRestore();

      // No receipt row yet, durable intent exists, and exactly 1 offer exists in outbox.
      expect(await worker1.store.getReceipt(TENANT_A, 'task-mid-crash')).toBeUndefined();
      expect(await worker1.store.getTaskIntent(TENANT_A, 'task-mid-crash')).toMatchObject({
        taskId: 'task-mid-crash',
        declarationId: RENEWALS_ID,
        deviceId: devA.deviceId,
        accountLabel: 'acme-crm',
      });
      const outboxCount = await scope.pool.query<{ n: string }>('SELECT count(*) AS n FROM outbox WHERE tenant_id = $1', [
        TENANT_A,
      ]);
      expect(Number(outboxCount.rows[0]!.n)).toBe(1);

      worker2 = await createStatelessWorker({
        pool: scope.openRestartPool(8),
        ownsPool: true,
        objectStorage,
        accounts: accounts.asPort(),
        clock,
      });
      const events = await devA.poll(worker2);
      expect(events.map((e) => e.task_id)).toEqual(['task-mid-crash']);
      const agentRef = defaultAgentRef();
      await devA.send(
        worker2,
        createEnvelope('task.claim', { deviceId: devA.deviceId, agentRef, executor: { id: 'pi' } }, { taskId: 'task-mid-crash' }),
        createEnvelope('task.started', {}, { taskId: 'task-mid-crash' }),
        createEnvelope(
          'task.complete',
          {
            agentRef,
            executor: { id: 'pi' },
            sessionRef: 'session-mid-crash',
            summary: 'Recovered after crash',
            document: { accountLabel: 'acme-crm' },
          },
          { taskId: 'task-mid-crash' },
        ),
      );

      // Fresh Worker 2 reconciles and commits the durable receipt with zero lost outcome.
      const recovered = await worker2.host.syncTenantOutcome(TENANT_A, 'task-mid-crash');
      expect(recovered).toMatchObject({
        taskId: 'task-mid-crash',
        status: 'complete',
        accountLabel: 'acme-crm',
      });
      expect(await worker2.store.getReceipt(TENANT_A, 'task-mid-crash')).toEqual(recovered);

      // Negative control: unknown transport failure BEFORE reaching cloud keeps ownership fail-closed
      // and syncTenantOutcome refuses with task_outcome_missing (never invents an outcome).
      const submitSpy = vi.spyOn(worker2.cloud, 'submitAgentExecution').mockRejectedValueOnce(new Error('ECONNRESET'));
      await expect(
        worker2.host.dispatchOperation({
          tenant: TENANT_A,
          actor: 'person',
          declarationId: RENEWALS_ID,
          deviceId: devA.deviceId,
          taskId: 'task-never-reached-cloud',
          instruction: 'Dropped before cloud',
          terminalProjection: RESULT_PROJECTION,
        }),
      ).rejects.toThrow('ECONNRESET');
      submitSpy.mockRestore();
      await expect(worker2.host.syncTenantOutcome(TENANT_A, 'task-never-reached-cloud')).rejects.toMatchObject({
        name: 'SaasHostRefusalError',
        code: 'task_outcome_missing',
      });
    } finally {
      await worker2?.dispose();
      await scope.dispose();
    }
  });

  it('guarantees zero duplicate dispatches and first-terminal-wins convergence under concurrent multi-instance workers', async () => {
    const { scope, objectStorage, clock, accounts } = await openSubstrate();
    const TENANT_A = tenantId('saas-race-a');
    const TENANT_B = tenantId('saas-race-b');
    accounts.bind({
      accountId: 'acct-race-a',
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      status: 'active',
    });
    accounts.bind({
      accountId: 'acct-race-b',
      tenantId: TENANT_B,
      declarationId: RENEWALS_ID,
      accountLabel: 'beta-crm',
      status: 'active',
    });

    const workers: WorkerInstance[] = [];
    try {
      for (let i = 0; i < 4; i += 1) {
        workers.push(
          await createStatelessWorker({
            pool: i === 0 ? scope.pool : scope.openRestartPool(4),
            ownsPool: i !== 0,
            objectStorage,
            accounts: accounts.asPort(),
            clock,
          }),
        );
      }
      const devA = await pairSimulatedDevice(workers[0]!, TENANT_A);
      const devB = await pairSimulatedDevice(workers[0]!, TENANT_B);
      await workers[0]!.host.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });
      await workers[0]!.host.grantTenantCapability(TENANT_B, RENEWALS_ID, { allowedActors: ['person'] });

      // 1. 4 independent workers race same-tenant dispatch on the exact same taskId.
      const sameTenantResults = await Promise.all(
        workers.map((worker) =>
          worker.host.dispatchOperation({
            tenant: TENANT_A,
            actor: 'person',
            declarationId: RENEWALS_ID,
            deviceId: devA.deviceId,
            taskId: 'task-race-same',
            instruction: 'Concurrent same-tenant dispatch',
            terminalProjection: RESULT_PROJECTION,
          }),
        ),
      );
      expect(sameTenantResults.filter((r) => r.dispatched)).toHaveLength(1);
      expect(
        sameTenantResults.filter((r) => !r.dispatched && r.refusal.code === 'task_outcome_conflict'),
      ).toHaveLength(3);
      const outboxA = await scope.pool.query<{ n: string }>('SELECT count(*) AS n FROM outbox WHERE tenant_id = $1', [
        TENANT_A,
      ]);
      expect(Number(outboxA.rows[0]!.n)).toBe(1);

      // 2. Cross-tenant race on a shared taskId across 2 independent workers.
      const [resA, resB] = await Promise.all([
        workers[1]!.host.dispatchOperation({
          tenant: TENANT_A,
          actor: 'person',
          declarationId: RENEWALS_ID,
          deviceId: devA.deviceId,
          taskId: 'task-race-cross',
          instruction: 'Tenant A cross race',
          terminalProjection: RESULT_PROJECTION,
        }),
        workers[2]!.host.dispatchOperation({
          tenant: TENANT_B,
          actor: 'person',
          declarationId: RENEWALS_ID,
          deviceId: devB.deviceId,
          taskId: 'task-race-cross',
          instruction: 'Tenant B cross race',
          terminalProjection: RESULT_PROJECTION,
        }),
      ]);
      const winners = [resA, resB].filter((r) => r.dispatched);
      const losers = [resA, resB].filter((r) => !r.dispatched);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(losers[0]!.dispatched).toBe(false);
      if (!losers[0]!.dispatched) {
        expect(losers[0]!.refusal.code).toBe('cross_tenant_access_denied');
      }

      // 3. Complete task-race-same and race 4 workers on syncTenantOutcome simultaneously.
      const events = await devA.poll(workers[0]!);
      expect(events.some((e) => e.task_id === 'task-race-same')).toBe(true);
      const agentRef = defaultAgentRef();
      await devA.send(
        workers[0]!,
        createEnvelope('task.claim', { deviceId: devA.deviceId, agentRef, executor: { id: 'pi' } }, { taskId: 'task-race-same' }),
        createEnvelope('task.started', {}, { taskId: 'task-race-same' }),
        createEnvelope(
          'task.complete',
          {
            agentRef,
            executor: { id: 'pi' },
            sessionRef: 'session-race-same',
            summary: 'Single winner',
            document: { accountLabel: 'acme-crm' },
          },
          { taskId: 'task-race-same' },
        ),
      );

      const synced = await Promise.all(
        workers.map((worker) => worker.host.syncTenantOutcome(TENANT_A, 'task-race-same')),
      );
      for (const receipt of synced) {
        expect(receipt).toEqual(synced[0]);
        expect(receipt.status).toBe('complete');
      }

      // First-terminal-wins immutability fence on PostgresSaasHostStore.settleReceipt.
      const conflict = await workers[3]!.store.settleReceipt(TENANT_A, {
        ...synced[0]!,
        status: 'failed',
        result: {
          taskId: 'task-race-same',
          state: 'failed',
          reason: 'late_tamper',
          recordedAt: '2026-12-16T00:05:00.000Z',
        },
        recordedAt: '2026-12-16T00:05:00.000Z',
      });
      expect(conflict).toEqual({ settled: false, existing: synced[0] });
    } finally {
      await Promise.all(workers.map((worker) => worker.dispose()));
      await scope.dispose();
    }
  });

  it('enforces cross-instance revokeTenantCapability semantics (default vs cancelInFlight, late complete dominance, and dispatch-vs-revoke race)', async () => {
    const { scope, objectStorage, clock, accounts } = await openSubstrate();
    const TENANT_A = tenantId('saas-revoke-a');
    accounts.bind({
      accountId: 'acct-revoke-a',
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      status: 'active',
    });

    let worker2: WorkerInstance | undefined;
    try {
      const worker1 = await createStatelessWorker({
        pool: scope.pool,
        ownsPool: false,
        objectStorage,
        accounts: accounts.asPort(),
        clock,
      });
      worker2 = await createStatelessWorker({
        pool: scope.openRestartPool(8),
        ownsPool: true,
        objectStorage,
        accounts: accounts.asPort(),
        clock,
      });
      const devA = await pairSimulatedDevice(worker1, TENANT_A);
      const agentRef = defaultAgentRef();

      // 1. Default revokeTenantCapability (cancelInFlight: false) stops future admission on
      //    Worker 1 without cancelling an already in-flight task.
      await worker1.host.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });
      const keep = await worker1.host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: devA.deviceId,
        taskId: 'task-keep-inflight',
        instruction: 'Survive default revoke',
        terminalProjection: RESULT_PROJECTION,
      });
      expect(keep.dispatched).toBe(true);

      const defaultRes = await worker2.host.revokeTenantCapability(TENANT_A, RENEWALS_ID);
      expect(defaultRes).toEqual({
        tenantId: TENANT_A,
        declarationId: RENEWALS_ID,
        revoked: true,
        cancelInFlight: false,
        cancelledTaskIds: [],
        alreadyTerminalTaskIds: [],
        pendingCancelTaskIds: [],
      });
      expect(
        await worker1.host.dispatchOperation({
          tenant: TENANT_A,
          actor: 'person',
          declarationId: RENEWALS_ID,
          deviceId: devA.deviceId,
          taskId: 'task-refused-after-revoke',
          instruction: 'Must refuse',
          terminalProjection: RESULT_PROJECTION,
        }),
      ).toMatchObject({ dispatched: false, refusal: { code: 'tenant_capability_not_granted' } });

      // task-keep-inflight completes and settles as 'complete'.
      await devA.poll(worker1);
      await devA.send(
        worker1,
        createEnvelope('task.claim', { deviceId: devA.deviceId, agentRef, executor: { id: 'pi' } }, { taskId: 'task-keep-inflight' }),
        createEnvelope('task.started', {}, { taskId: 'task-keep-inflight' }),
        createEnvelope(
          'task.complete',
          { agentRef, executor: { id: 'pi' }, sessionRef: 'session-keep', summary: 'Done', document: { accountLabel: 'acme-crm' } },
          { taskId: 'task-keep-inflight' },
        ),
      );
      expect((await worker2.host.syncTenantOutcome(TENANT_A, 'task-keep-inflight')).status).toBe('complete');

      // 2. Opt-in cancelInFlight: true across workers: cancels both unclaimed ('offered') and
      //    claimed/running tasks while preserving already-settled 'task-keep-inflight'.
      await worker1.host.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });
      await worker1.host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: devA.deviceId,
        taskId: 'task-unclaimed',
        instruction: 'Remains unclaimed',
        terminalProjection: RESULT_PROJECTION,
      });
      await worker1.host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: devA.deviceId,
        taskId: 'task-running',
        instruction: 'Claimed and running',
        terminalProjection: RESULT_PROJECTION,
      });
      const polled = await devA.poll(worker1);
      expect(polled.map((e) => e.task_id).sort()).toEqual(['task-running', 'task-unclaimed']);
      await devA.send(
        worker1,
        createEnvelope('task.claim', { deviceId: devA.deviceId, agentRef, executor: { id: 'pi' } }, { taskId: 'task-running' }),
        createEnvelope('task.started', {}, { taskId: 'task-running' }),
      );

      const cancelRes = await worker2.host.revokeTenantCapability(TENANT_A, RENEWALS_ID, {
        cancelInFlight: true,
        reason: 'compliance_stop',
      });
      expect(cancelRes).toEqual({
        tenantId: TENANT_A,
        declarationId: RENEWALS_ID,
        revoked: true,
        cancelInFlight: true,
        cancelledTaskIds: ['task-running', 'task-unclaimed'],
        alreadyTerminalTaskIds: [],
        pendingCancelTaskIds: [],
      });

      // Unclaimed task is immediately terminal cancelled; running task has task.cancel queued.
      expect(await worker1.host.syncTenantOutcome(TENANT_A, 'task-unclaimed')).toMatchObject({
        taskId: 'task-unclaimed',
        status: 'cancelled',
        result: { state: 'cancelled', reason: 'compliance_stop' },
      });
      const cancelEvents = await devA.poll(worker2);
      expect(cancelEvents.some((e) => e.type === 'task.cancel' && e.task_id === 'task-running')).toBe(true);

      // Even if the device races a late task.complete on task-running, the Host cancellation
      // tombstone wins across BOTH workers (never applies a success outcome).
      await devA.send(
        worker1,
        createEnvelope(
          'task.complete',
          { agentRef, executor: { id: 'pi' }, sessionRef: 'session-running', summary: 'Late complete', document: { accountLabel: 'acme-crm' } },
          { taskId: 'task-running' },
        ),
      );
      const runningSynced = await worker2.host.syncTenantOutcome(TENANT_A, 'task-running');
      expect(runningSynced).toMatchObject({
        taskId: 'task-running',
        status: 'cancelled',
        result: { state: 'cancelled', reason: 'compliance_stop' },
      });
      expect(await worker1.host.syncTenantOutcome(TENANT_A, 'task-keep-inflight')).toMatchObject({
        taskId: 'task-keep-inflight',
        status: 'complete',
      });

      // 3. Concurrent dispatch-vs-revoke race across 2 pools: every task that slips in before
      //    revocation MUST be cancelled, and every task after MUST be refused.
      await worker1.host.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });
      const raceTaskIds = ['race-rev-1', 'race-rev-2', 'race-rev-3', 'race-rev-4'];
      const [revokeOutcome, ...dispatches] = await Promise.all([
        worker2.host.revokeTenantCapability(TENANT_A, RENEWALS_ID, {
          cancelInFlight: true,
          reason: 'concurrent_kill_switch',
        }),
        ...raceTaskIds.map((taskId) =>
          worker1.host.dispatchOperation({
            tenant: TENANT_A,
            actor: 'person',
            declarationId: RENEWALS_ID,
            deviceId: devA.deviceId,
            taskId,
            instruction: `Race ${taskId}`,
            terminalProjection: RESULT_PROJECTION,
          }),
        ),
      ]);
      expect(revokeOutcome.revoked).toBe(true);
      for (const result of dispatches) {
        if (result.dispatched) {
          const settled = await worker2.host.syncTenantOutcome(TENANT_A, result.taskId);
          expect(settled.status).toBe('cancelled');
          expect(settled.result?.reason).toBe('concurrent_kill_switch');
        } else {
          expect(result.refusal.code).toBe('tenant_capability_not_granted');
        }
      }
    } finally {
      await worker2?.dispose();
      await scope.dispose();
    }
  });

  it('offloads large terminal receipts to canonical R2/S3, pins committed artifactRefs, refuses tampered bytes, and erases cleanly via PostgresTenantErasure', async () => {
    const { scope, objectStorage, clock, accounts } = await openSubstrate();
    const TENANT_A = tenantId('saas-s3-a');
    const TENANT_B = tenantId('saas-s3-b');
    accounts.bind({
      accountId: 'acct-s3-a',
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      status: 'active',
    });
    accounts.bind({
      accountId: 'acct-s3-b',
      tenantId: TENANT_B,
      declarationId: RENEWALS_ID,
      accountLabel: 'beta-crm',
      status: 'active',
    });

    let worker2: WorkerInstance | undefined;
    try {
      const worker1 = await createStatelessWorker({
        pool: scope.pool,
        ownsPool: false,
        objectStorage,
        accounts: accounts.asPort(),
        clock,
        // Force real S3 offload for payloads > 128 bytes.
        inlineResultLimitBytes: 128,
      });
      const devA = await pairSimulatedDevice(worker1, TENANT_A);
      const devB = await pairSimulatedDevice(worker1, TENANT_B);
      await worker1.host.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });
      await worker1.host.grantTenantCapability(TENANT_B, RENEWALS_ID, { allowedActors: ['person'] });

      await worker1.host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: devA.deviceId,
        taskId: 'task-s3-a',
        instruction: 'Large outcome with artifact',
        terminalProjection: RESULT_PROJECTION,
      });
      await worker1.host.dispatchOperation({
        tenant: TENANT_B,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: devB.deviceId,
        taskId: 'task-s3-b',
        instruction: 'Tenant B large outcome',
        terminalProjection: RESULT_PROJECTION,
      });

      const artifactRefA = await devA.uploadArtifact(worker1, Buffer.from('tenant-a-crm-export-csv', 'utf8'), 'text/csv');
      const largeNoteA = 'A'.repeat(512);
      const largeNoteB = 'B'.repeat(512);
      const agentRef = defaultAgentRef();

      await devA.poll(worker1);
      await devA.send(
        worker1,
        createEnvelope('task.claim', { deviceId: devA.deviceId, agentRef, executor: { id: 'pi' } }, { taskId: 'task-s3-a' }),
        createEnvelope('task.started', {}, { taskId: 'task-s3-a' }),
        createEnvelope(
          'task.complete',
          {
            agentRef,
            executor: { id: 'pi' },
            sessionRef: 'session-s3-a',
            summary: 'Completed with artifact',
            document: { accountLabel: 'acme-crm', note: largeNoteA },
            artifactRefs: [artifactRefA],
          },
          { taskId: 'task-s3-a' },
        ),
      );
      await devB.poll(worker1);
      await devB.send(
        worker1,
        createEnvelope('task.claim', { deviceId: devB.deviceId, agentRef, executor: { id: 'pi' } }, { taskId: 'task-s3-b' }),
        createEnvelope('task.started', {}, { taskId: 'task-s3-b' }),
        createEnvelope(
          'task.complete',
          {
            agentRef,
            executor: { id: 'pi' },
            sessionRef: 'session-s3-b',
            summary: 'Tenant B done',
            document: { accountLabel: 'beta-crm', note: largeNoteB },
          },
          { taskId: 'task-s3-b' },
        ),
      );

      const receiptA = await worker1.host.syncTenantOutcome(TENANT_A, 'task-s3-a');
      const receiptB = await worker1.host.syncTenantOutcome(TENANT_B, 'task-s3-b');
      expect(receiptA.status).toBe('complete');
      expect(receiptB.status).toBe('complete');

      // Verify Postgres stores ONLY the canonical object pointer (result_json IS NULL) and pins both references.
      const rowA = await scope.pool.query<{
        result_body_kind: string;
        result_json: unknown;
        result_object_hash: string | null;
        result_byte_size: bigint | null;
      }>(
        `SELECT result_body_kind, result_json, result_object_hash, result_byte_size
           FROM saas_host_execution_receipt
          WHERE tenant_id = $1 AND task_id = $2`,
        [TENANT_A, 'task-s3-a'],
      );
      expect(rowA.rows[0]?.result_body_kind).toBe('object');
      expect(rowA.rows[0]?.result_json).toBeNull();
      const receiptObjectHash = contentHash(rowA.rows[0]!.result_object_hash!);
      expect(rowA.rows[0]!.result_byte_size).toBeGreaterThan(128n);

      const refsA = await scope.pool.query<{ hash: string; ref_kind: string; ref_id: string }>(
        `SELECT hash, ref_kind, ref_id
           FROM object_reference
          WHERE tenant_id = $1 AND ref_id = $2
          ORDER BY ref_kind`,
        [TENANT_A, 'task-s3-a'],
      );
      expect(refsA.rows).toEqual([
        { hash: artifactRefA.contentHash, ref_kind: 'saas_host_artifact', ref_id: 'task-s3-a' },
        { hash: receiptObjectHash, ref_kind: 'saas_host_receipt', ref_id: 'task-s3-a' },
      ]);

      // #3325: a terminal settled before its artifact pin committed (the old
      // commit order) is repaired by the next syncTenantOutcome, which replays
      // the identical terminal instead of returning early. No second pin.
      await scope.pool.query(
        `DELETE FROM object_reference WHERE tenant_id = $1 AND ref_id = $2 AND ref_kind = 'saas_host_artifact'`,
        [TENANT_A, 'task-s3-a'],
      );
      await scope.pool.query(
        `UPDATE object_manifest SET ref_count = 0 WHERE tenant_id = $1 AND hash = $2`,
        [TENANT_A, artifactRefA.contentHash],
      );
      expect(await worker1.host.syncTenantOutcome(TENANT_A, 'task-s3-a')).toEqual(receiptA);
      expect(await worker1.host.syncTenantOutcome(TENANT_A, 'task-s3-a')).toEqual(receiptA);
      const repairedA = await scope.pool.query<{ hash: string; ref_kind: string; ref_id: string }>(
        `SELECT hash, ref_kind, ref_id FROM object_reference
          WHERE tenant_id = $1 AND ref_id = $2 ORDER BY ref_kind`,
        [TENANT_A, 'task-s3-a'],
      );
      expect(repairedA.rows).toEqual(refsA.rows);
      const artifactManifestA = await worker1.core.objects.get(TENANT_A, contentHash(artifactRefA.contentHash));
      expect(artifactManifestA?.refCount).toBe(1);

      // Restarted Worker 2 hydrates the full offloaded receipt cleanly from SeaweedFS S3.
      worker2 = await createStatelessWorker({
        pool: scope.openRestartPool(8),
        ownsPool: true,
        objectStorage,
        accounts: accounts.asPort(),
        clock,
        inlineResultLimitBytes: 128,
      });
      expect(await worker2.host.listTenantReceipts(TENANT_A)).toEqual([receiptA]);
      expect(await worker2.host.listTenantReceipts(TENANT_B)).toEqual([receiptB]);

      // Out-of-band object tampering with identical byte length MUST fail closed on SHA-256 verification.
      const keyA = tenantObjectKey(TENANT_A, receiptObjectHash);
      const originalRes = await objectStorage.client.fetch(`${objectStorage.config.endpoint}/${objectStorage.bucket}/${keyA}`);
      expect(originalRes.ok).toBe(true);
      const originalBytes = new Uint8Array(await originalRes.arrayBuffer());
      const tamperedBytes = new Uint8Array(originalBytes);
      tamperedBytes[tamperedBytes.length - 1] = tamperedBytes[tamperedBytes.length - 1]! ^ 0x01;
      const putTampered = await objectStorage.client.fetch(
        `${objectStorage.config.endpoint}/${objectStorage.bucket}/${keyA}`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json', 'content-length': String(tamperedBytes.byteLength) },
          body: tamperedBytes,
        },
      );
      expect(putTampered.ok).toBe(true);

      const tamperErr = await worker2.store.getReceipt(TENANT_A, 'task-s3-a').then(() => undefined, (err: unknown) => err);
      expect(isCoreError(tamperErr, 'storage_integrity_mismatch')).toBe(true);

      // Restore original bytes and run PostgresTenantErasure on Tenant A; Tenant B must remain intact.
      const restoreRes = await objectStorage.client.fetch(
        `${objectStorage.config.endpoint}/${objectStorage.bucket}/${keyA}`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json', 'content-length': String(originalBytes.byteLength) },
          body: originalBytes,
        },
      );
      expect(restoreRes.ok).toBe(true);

      const erasure = new PostgresTenantErasure({
        pool: scope.pool,
        clock,
        objectStorage: new R2ObjectMaintenanceStore(objectStorage.config),
        maxPagesPerRun: 100,
      });
      let erased = await erasure.eraseTenant(TENANT_A, 'erase-saas-tenant-a');
      while (erased.status !== 'completed') {
        expect(erased.status).not.toBe('conflict');
        erased = await erasure.eraseTenant(TENANT_A, 'erase-saas-tenant-a');
      }
      expect(erased.r2ObjectsDeleted).toBeGreaterThanOrEqual(2n);
      expect(await worker2.store.getGrant(TENANT_A, RENEWALS_ID)).toBeUndefined();
      expect(await worker2.store.checkTaskOwnership(TENANT_A, 'task-s3-a')).toBe('missing');
      expect(await worker2.store.listReceipts(TENANT_A)).toEqual([]);

      // Tenant B's grants, ownership, receipt, and S3 object remain completely intact.
      expect(await worker2.store.getGrant(TENANT_B, RENEWALS_ID)).toBeDefined();
      expect(await worker2.host.listTenantReceipts(TENANT_B)).toEqual([receiptB]);
    } finally {
      await worker2?.dispose();
      await scope.dispose();
    }
  });

  it('releases freshly claimed ownership on Postgres when submitAgentExecution refuses pre-commit (missing entitlement) so retry converges on one offer', async () => {
    const { scope, objectStorage, clock, accounts } = await openSubstrate();
    const TENANT_A = tenantId('saas-retry-pg');
    accounts.bind({
      accountId: 'acct-retry-pg',
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      status: 'active',
    });

    try {
      const worker = await createStatelessWorker({
        pool: scope.pool,
        ownsPool: false,
        objectStorage,
        accounts: accounts.asPort(),
        clock,
      });
      // Pair device WITHOUT storage entitlement so mailbox append deterministically refuses pre-commit.
      const devA = await pairSimulatedDevice(worker, TENANT_A, { entitlement: false });
      await worker.host.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });

      const err = await worker.host
        .dispatchOperation({
          tenant: TENANT_A,
          actor: 'person',
          declarationId: RENEWALS_ID,
          deviceId: devA.deviceId,
          taskId: 'task-pg-entitlement-retry',
          instruction: 'Missing entitlement first attempt',
          terminalProjection: RESULT_PROJECTION,
        })
        .then(() => undefined, (caught: unknown) => caught);
      expect(err).toBeInstanceOf(TaskOfferAppendRefusedError);
      expect(isCoreError((err as TaskOfferAppendRefusedError).cause, 'storage_entitlement_missing')).toBe(true);
      expect(await worker.store.checkTaskOwnership(TENANT_A, 'task-pg-entitlement-retry')).toBe('missing');

      await grantEntitlement(worker, TENANT_A);
      const retried = await worker.host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: devA.deviceId,
        taskId: 'task-pg-entitlement-retry',
        instruction: 'Missing entitlement first attempt',
        terminalProjection: RESULT_PROJECTION,
      });
      expect(retried).toMatchObject({ dispatched: true, taskId: 'task-pg-entitlement-retry' });
      const outbox = await scope.pool.query<{ n: string }>('SELECT count(*) AS n FROM outbox WHERE tenant_id = $1', [
        TENANT_A,
      ]);
      expect(Number(outbox.rows[0]!.n)).toBe(1);
    } finally {
      await scope.dispose();
    }
  });

  it('handles late putReceipt(offered) and intent backfill monotonically when another worker concurrently settles a terminal S3-offloaded receipt', async () => {
    const { scope, objectStorage, clock, accounts } = await openSubstrate();
    const TENANT_A = tenantId('saas-monotonic-a');
    accounts.bind({
      accountId: 'acct-mono-a',
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      status: 'active',
    });

    let worker2: WorkerInstance | undefined;
    try {
      const worker1 = await createStatelessWorker({
        pool: scope.pool,
        ownsPool: false,
        objectStorage,
        accounts: accounts.asPort(),
        clock,
        inlineResultLimitBytes: 128,
      });
      worker2 = await createStatelessWorker({
        pool: scope.openRestartPool(8),
        ownsPool: true,
        objectStorage,
        accounts: accounts.asPort(),
        clock,
        inlineResultLimitBytes: 128,
      });
      const devA = await pairSimulatedDevice(worker1, TENANT_A);
      await worker1.host.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });
      const agentRef = defaultAgentRef();

      // 1. Worker 1 pauses right before putReceipt('offered') while device completes fast and
      //    Worker 2 settles a large S3-offloaded terminal receipt via syncTenantOutcome.
      const origPutReceipt = worker1.store.putReceipt.bind(worker1.store);
      const lateOfferedSpy = vi.spyOn(worker1.store, 'putReceipt').mockImplementationOnce(async (tenant, receipt) => {
        await devA.poll(worker2!);
        await devA.send(
          worker2!,
          createEnvelope('task.claim', { deviceId: devA.deviceId, agentRef, executor: { id: 'pi' } }, { taskId: receipt.taskId }),
          createEnvelope('task.started', {}, { taskId: receipt.taskId }),
          createEnvelope(
            'task.complete',
            {
              agentRef,
              executor: { id: 'pi' },
              sessionRef: 'session-fast-complete',
              summary: 'Completed before putReceipt',
              document: { accountLabel: 'acme-crm', note: 'M'.repeat(256) },
            },
            { taskId: receipt.taskId },
          ),
        );
        const settled = await worker2!.host.syncTenantOutcome(tenant, receipt.taskId);
        expect(settled.status).toBe('complete');
        await origPutReceipt(tenant, receipt);
      });

      const dispatched = await worker1.host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: devA.deviceId,
        taskId: 'task-pg-late-offered',
        instruction: 'Fast completion before putReceipt',
        terminalProjection: RESULT_PROJECTION,
      });
      lateOfferedSpy.mockRestore();
      expect(dispatched).toMatchObject({ dispatched: true, taskId: 'task-pg-late-offered' });

      // Terminal S3-offloaded row stays intact without downgrade.
      const dbRow = await scope.pool.query<{ status: string; result_body_kind: string }>(
        'SELECT status, result_body_kind FROM saas_host_execution_receipt WHERE tenant_id = $1 AND task_id = $2',
        [TENANT_A, 'task-pg-late-offered'],
      );
      expect(dbRow.rows[0]).toEqual({ status: 'complete', result_body_kind: 'object' });
      expect(await worker2.store.getReceipt(TENANT_A, 'task-pg-late-offered')).toMatchObject({
        taskId: 'task-pg-late-offered',
        status: 'complete',
        accountLabel: 'acme-crm',
      });

      // Mismatched identity on late 'offered' receipt still fails closed.
      await expect(
        worker1.store.putReceipt(TENANT_A, {
          tenantId: TENANT_A,
          taskId: 'task-pg-late-offered',
          declarationId: RENEWALS_ID,
          deviceId: 'dev-wrong',
          accountId: 'acct-mono-a',
          accountLabel: 'acme-crm',
          status: 'offered',
          recordedAt: '2026-12-16T00:01:00.000Z',
        }),
      ).rejects.toMatchObject({ name: 'ByokCloudError', code: 'coordination_input_invalid' });

      // 2. Concurrent syncTenantOutcome intent-backfill vs terminal settle on Postgres.
      const crashSpy = vi.spyOn(worker1.store, 'putReceipt').mockRejectedValueOnce(new Error('crash before putReceipt'));
      await expect(
        worker1.host.dispatchOperation({
          tenant: TENANT_A,
          actor: 'person',
          declarationId: RENEWALS_ID,
          deviceId: devA.deviceId,
          taskId: 'task-pg-backfill-race',
          instruction: 'Backfill vs settle race on Postgres',
          terminalProjection: RESULT_PROJECTION,
        }),
      ).rejects.toThrow('crash before putReceipt');
      crashSpy.mockRestore();

      const backfillSpy = vi.spyOn(worker1.store, 'putReceipt').mockImplementationOnce(async (tenant, receipt) => {
        await devA.poll(worker2!);
        await devA.send(
          worker2!,
          createEnvelope('task.claim', { deviceId: devA.deviceId, agentRef, executor: { id: 'pi' } }, { taskId: receipt.taskId }),
          createEnvelope('task.started', {}, { taskId: receipt.taskId }),
          createEnvelope(
            'task.complete',
            {
              agentRef,
              executor: { id: 'pi' },
              sessionRef: 'session-backfill-race',
              summary: 'Settled during backfill',
              document: { accountLabel: 'acme-crm', note: 'N'.repeat(256) },
            },
            { taskId: receipt.taskId },
          ),
        );
        await worker2!.host.syncTenantOutcome(tenant, receipt.taskId);
        await origPutReceipt(tenant, receipt);
      });
      const synced = await worker1.host.syncTenantOutcome(TENANT_A, 'task-pg-backfill-race');
      backfillSpy.mockRestore();
      expect(synced).toMatchObject({
        taskId: 'task-pg-backfill-race',
        status: 'complete',
        accountLabel: 'acme-crm',
      });
    } finally {
      await worker2?.dispose();
      await scope.dispose();
    }
  });
});
