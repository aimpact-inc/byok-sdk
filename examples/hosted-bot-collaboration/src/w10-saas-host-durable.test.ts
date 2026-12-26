/**
 * Live Topology H durable SaaS Host validation (#3273):
 *   REAL Postgres 17 + REAL SeaweedFS S3 + 2 stateless SaaS Host HTTP workers +
 *   2 REAL paired `@byok-sdk/client` daemons + REAL stdio MCP server.
 *
 * Gated by the standard dataplane env pair (`BYOK_TEST_POSTGRES_URL` +
 * `BYOK_TEST_S3_ENDPOINT`; hard-fails when `BYOK_REQUIRE_DATAPLANE=1` and unset).
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Daemon, createDaemonWithAdapters } from '@byok-sdk/device';
import {
  type McpStdioServerConfig,
  type RuntimeAdapter,
  type RuntimeAdapterPrepareInput,
  type RuntimeAdapterPrepareResult,
  type RuntimeDetectResult,
  type RuntimeEnvironment,
  type RuntimeOperationStartInput,
  type Session,
  freezeRuntimeAdapterDescriptor,
} from '@byok-sdk/runtime';
import { buildRuntimeEnvironment } from '@byok-sdk/worker';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import {
  type ByokCloud,
  CLOUD_CAPABILITIES,
  createByokCloud,
  createHmacTokenSigner,
  createWebCrypto,
  fullCapabilityDeclaration,
} from '@byok-sdk/host';
import { type TenantId, tenantId } from '@byok-sdk/kernel';
import { createInProcessMailboxWake } from '@byok-sdk/store';
import {
  type ExperimentalSaasHost,
  type SaasHostCapability,
  createExperimentalSaasHost,
  operationKey,
} from '@byok-sdk/host';
import type {
  DesensitizedTenantAccount,
  SaasHostAccountLookup,
  SaasHostAccountPort,
} from '@byok-sdk/store';
import {
  PostgresProofReceiptRetentionAuthority,
  type PostgresSaasHostStore,
  R2ObjectMaintenanceStore,
  createPostgresCloudStores,
  createPostgresCoreStores,
  createPostgresSaasHostStore,
} from '@byok-sdk/store';
import { type ByokPool, createByokPool } from '@byok-sdk/store/postgres';
import { PostgresTenantErasure, migrate, migrationsDir } from '@byok-sdk/store/postgres/migrate';
import { createObjectStorageScope } from '../../../packages/store/src/__tests__/support/dataplane';
import { waitForReady } from '../../basic/goal-btw.test-support';
import { renewals } from '../../desktop-bot-app/extensions/starter';
import { SKIP_HOSTED_CLOUD } from './hosted-cloud.test-support';
import { POSTGRES_URL } from './postgres.test-support';

const PRODUCT_ID = 'w10-durable-saas-crm';
const TOKEN_SIGNING_SECRET = new Uint8Array(32).fill(11);
const CRM_MCP_FIXTURE = fileURLToPath(new URL('./crm-renewals-mcp.test-support.mjs', import.meta.url));
const RENEWALS_ID = operationKey(renewals);

const RENEWALS_CAPABILITY: SaasHostCapability = {
  operation: renewals,
  requirements: {
    account: true,
    deviceCapabilities: [
      'agent-home-contract',
      'agent-egress-policy',
      'agent-egress-reliable-ack',
      'agent-egress-fresh-session',
      'toolset-selection',
    ],
    harnessCapabilities: { mcpToolsets: true },
  },
};

const DEFAULT_EGRESS_POLICY = {
  policyRevision: 'default-v1',
  activity: { delivery: 'latest-value' as const, maxCoalesceMs: 250, maxEventBytes: 256 * 1024 },
  reliable: {
    maxPendingEventsPerAgent: 256,
    maxPendingBytesPerAgent: 4 * 1024 * 1024,
    maxPendingBytesPerTenant: 16 * 1024 * 1024,
  },
  transfers: { workspace: 'disabled' as const, transcript: 'disabled' as const, artifact: 'disabled' as const },
};

const RENEWALS_TERMINAL_PROJECTION = {
  mode: 'result-document' as const,
  contract: 'example.renewals-due.v1',
  schema: {
    type: 'object' as const,
    properties: {
      tenantLabel: { type: 'string' as const },
      accountLabel: { type: 'string' as const },
      contracts: {
        type: 'array' as const,
        items: {
          type: 'object' as const,
          properties: {
            contractId: { type: 'string' as const },
            customer: { type: 'string' as const },
            daysLeft: { type: 'integer' as const },
            annualSeats: { type: 'integer' as const },
          },
          required: ['contractId', 'customer', 'daysLeft', 'annualSeats'],
          additionalProperties: false,
        },
      },
    },
    required: ['tenantLabel', 'accountLabel', 'contracts'],
    additionalProperties: false,
  },
} as const;

class DesensitizedAccounts {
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

type SessionEvent = Session['events'] extends AsyncIterable<infer E> ? E : never;

async function callStdioMcpTool(
  server: McpStdioServerConfig,
  toolName: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  signal.throwIfAborted();
  const child = spawn(server.command, [...(server.args ?? [])], {
    env: { ...process.env, ...(server.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout });
  let nextId = 0;
  let exitError: Error | undefined;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const closed = once(child, 'close').catch(() => {});
  const rejectAll = (error: Error) => {
    exitError ??= error;
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };
  const onAbort = () => {
    rejectAll(new Error('MCP call aborted'));
    try {
      child.kill('SIGKILL');
    } catch {
      // Child already exited.
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  child.on('error', rejectAll);
  child.on('exit', (code, sig) => rejectAll(new Error(`MCP exited code=${String(code)} sig=${String(sig)}`)));
  lines.on('line', (line) => {
    if (!line.trim()) return;
    const response = JSON.parse(line) as { id?: number; result?: unknown; error?: { message: string } };
    if (response.id === undefined) return;
    const entry = pending.get(response.id);
    if (!entry) return;
    pending.delete(response.id);
    if (response.error) entry.reject(new Error(response.error.message));
    else entry.resolve(response.result);
  });
  const request = (method: string, params: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Error('MCP call aborted'));
      if (exitError) return reject(exitError);
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  try {
    await request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'w10-durable-runtime', version: '1.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const result = (await request('tools/call', { name: toolName, arguments: args })) as {
      structuredContent?: Record<string, unknown>;
      content?: Array<{ text?: string }>;
    };
    if (result.structuredContent !== undefined) return result.structuredContent;
    const text = result.content?.[0]?.text;
    return text !== undefined ? (JSON.parse(text) as Record<string, unknown>) : {};
  } finally {
    signal.removeEventListener('abort', onAbort);
    lines.close();
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
    await closed;
  }
}

class LiveCrmSession implements Session {
  readonly sessionRef: string;
  closed = false;
  readonly #queue: SessionEvent[] = [];
  #wake: (() => void) | undefined;
  #failure: Error | undefined;
  readonly #abort = new AbortController();
  readonly #work: Promise<void>;

  constructor(private readonly input: RuntimeOperationStartInput) {
    this.sessionRef = input.manifest.sessionRef ?? `live-crm-${input.manifest.taskId}`;
    this.#work = this.#run().catch((error: unknown) => {
      if (!this.closed) {
        this.#failure = error instanceof Error ? error : new Error(String(error));
        this.#wake?.();
        this.#wake = undefined;
      }
    });
  }

  readonly events: AsyncIterable<SessionEvent> = {
    [Symbol.asyncIterator]: async function* (this: LiveCrmSession) {
      while (!this.closed) {
        if (this.#failure) throw this.#failure;
        const next = this.#queue.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          this.#wake = resolve;
        });
      }
    }.bind(this),
  };

  async #run(): Promise<void> {
    if (this.input.kind !== 'instruction') return;
    const crmServer = this.input.mcpServers?.crm_renewals;
    if (!crmServer || 'url' in crmServer) throw new Error('crm_renewals MCP server missing');
    const mcpResult = await callStdioMcpTool(crmServer, renewals.id, { days: 30 }, this.#abort.signal);
    this.#emit({ type: 'progress', text: `renewals_due fetched ${JSON.stringify(mcpResult)}` });

    if (this.input.instruction.includes('[require-approval]')) {
      if (!this.input.approvalChannel) throw new Error('approvalChannel missing');
      const aborted = new Promise<{ approved: false; reason: string }>((resolve) => {
        if (this.#abort.signal.aborted) return resolve({ approved: false, reason: 'interrupted' });
        this.#abort.signal.addEventListener('abort', () => resolve({ approved: false, reason: 'interrupted' }), {
          once: true,
        });
      });
      const decision = await Promise.race([
        this.input.approvalChannel.request('Authorize delivering CRM renewals_due outcome?'),
        aborted,
      ]);
      if (this.#abort.signal.aborted) return;
      if (!decision.approved) {
        this.#emit({ type: 'progress', text: `rejected:${decision.reason ?? 'denied'}` });
        this.#emit({ type: 'turn_end' });
        return;
      }
    }

    const resultServer = this.input.mcpServers?.byokagentresult;
    if (resultServer && !('url' in resultServer)) {
      await callStdioMcpTool(resultServer, 'submit_result', mcpResult, this.#abort.signal);
    }
    this.#emit({ type: 'progress', text: JSON.stringify(mcpResult) });
    this.#emit({ type: 'turn_end' });
  }

  #emit(event: SessionEvent): void {
    this.#queue.push(event);
    this.#wake?.();
    this.#wake = undefined;
  }

  async steer(): Promise<void> {}
  async followUp(): Promise<void> {}
  async interrupt(): Promise<void> {
    this.#abort.abort();
  }
  async close(): Promise<void> {
    this.closed = true;
    this.#abort.abort();
    this.#wake?.();
    this.#wake = undefined;
    await this.#work.catch(() => {});
  }
}

class LiveCrmAdapter implements RuntimeAdapter {
  readonly descriptor = freezeRuntimeAdapterDescriptor({
    id: 'pi',
    selectionModes: ['device-default'],
    coordinator: 'prompt-only',
    readerResourceFolders: true,
    requiresMcpToolsetToolObservation: true,
    capabilities: { steer: false, resume: true, mcpToolsets: true, approvalInteractive: true },
  });
  readonly startedTaskIds: string[] = [];

  runtimeEnvironment(): Promise<RuntimeEnvironment> {
    return buildRuntimeEnvironment({ base: 'allowlist' });
  }

  async detect(): Promise<RuntimeDetectResult> {
    return { kind: 'available', version: '1.0.0' };
  }

  async prepare(_input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> {
    return {
      kind: 'prepared',
      operation: {
        start: async (input) => {
          this.startedTaskIds.push(input.manifest.taskId);
          return new LiveCrmSession(input);
        },
      },
    };
  }
}

interface LiveWorker {
  readonly url: string;
  readonly pool: ByokPool;
  readonly cloud: ByokCloud;
  readonly core: ReturnType<typeof createPostgresCoreStores>;
  readonly store: PostgresSaasHostStore;
  readonly host: ExperimentalSaasHost;
  close(): Promise<void>;
}

interface LiveDaemon {
  readonly tenant: TenantId;
  readonly deviceId: string;
  readonly daemon: Daemon;
  readonly adapter: LiveCrmAdapter;
  close(): Promise<void>;
}

describe.skipIf(SKIP_HOSTED_CLOUD)('W10 live Topology H durable Postgres + S3 multi-worker validation (#3273)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup().catch(() => {});
    }
  }, 30_000);

  async function bootLiveCluster() {
    const schema = `w10_durable_${randomBytes(6).toString('hex')}`;
    const admin = new pg.Pool({ connectionString: POSTGRES_URL!, max: 1 });
    await admin.query(`CREATE SCHEMA "${schema}"`);

    const objectScope = await createObjectStorageScope();
    const objectStorage = objectScope.config;

    const migrationPool = createByokPool({
      connectionString: POSTGRES_URL!,
      max: 2,
      options: `-c search_path=${schema}`,
    });
    await migrate(migrationPool, migrationsDir());
    await migrationPool.end();

    const accounts = new DesensitizedAccounts();
    const openedWorkers: LiveWorker[] = [];
    const openedDaemons: LiveDaemon[] = [];

    cleanups.push(async () => {
      await Promise.all(openedDaemons.splice(0).map((d) => d.close().catch(() => {})));
      await Promise.all(openedWorkers.splice(0).map((w) => w.close().catch(() => {})));
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).finally(() => admin.end());
    });

    const startWorker = async (options: { readonly inlineResultLimitBytes?: number } = {}): Promise<LiveWorker> => {
      const pool = createByokPool({
        connectionString: POSTGRES_URL!,
        max: 8,
        options: `-c search_path=${schema}`,
      });
      const clock = { now: () => new Date() };
      const crypto = createWebCrypto();
      const core = createPostgresCoreStores({ pool, clock, objectStorage });
      const stores = await createPostgresCloudStores({
        pool,
        clock,
        crypto,
        objectStorage,
        rateLimit: { tokensPerSecond: 1_000, burst: 1_000 },
      });
      const declared = fullCapabilityDeclaration();
      const cloud = createByokCloud({
        core,
        cloud: stores,
        crypto,
        clock,
        tokenSigner: createHmacTokenSigner(TOKEN_SIGNING_SECRET, clock),
        mailboxWake: createInProcessMailboxWake({ fallbackMs: 25 }),
        longPollHoldMs: 100,
        presenceTtlMs: 30_000,
        presenceMinimumIntervalMs: 0,
        proofReceiptRetention: { authority: new PostgresProofReceiptRetentionAuthority(pool) },
        capabilities: {
          ...declared,
          capabilities: declared.capabilities.filter((cap) => cap !== CLOUD_CAPABILITIES.blobsContentProxy),
        },
      });
      const store = createPostgresSaasHostStore({
        pool,
        clock,
        objectStorage,
        ...(options.inlineResultLimitBytes === undefined
          ? {}
          : { inlineResultLimitBytes: options.inlineResultLimitBytes }),
      });
      const host = createExperimentalSaasHost({
        cloud,
        store,
        accounts: accounts.asPort(),
        egressPolicy: DEFAULT_EGRESS_POLICY,
        declarations: [RENEWALS_CAPABILITY],
        clock,
      });

      const http = serve({ fetch: (req) => cloud.fetch(req), port: 0, hostname: '127.0.0.1' });
      if (!http.listening) await once(http, 'listening');
      const addr = http.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
      const url = `http://127.0.0.1:${addr.port}`;
      let closed = false;
      const worker: LiveWorker = {
        url,
        pool,
        cloud,
        core,
        store,
        host,
        async close() {
          if (closed) return;
          closed = true;
          await new Promise<void>((resolve) => {
            http.close(() => resolve());
            if ('closeAllConnections' in http) http.closeAllConnections();
          });
          await pool.end();
        },
      };
      openedWorkers.push(worker);
      return worker;
    };

    const pairDaemon = async (
      worker: LiveWorker,
      tenant: TenantId,
      opts: { readonly tenantLabel: string; readonly accountLabel: string },
    ): Promise<LiveDaemon> => {
      if ((await worker.core.quota.readEntitlement(tenant)) === undefined) {
        await worker.core.quota.writeEntitlement(tenant, {
          version: 1n,
          hardLimitBytes: 1_000_000_000n,
          maxObjectBytes: 100_000_000n,
          maxInlineBytes: 1_000_000n,
          mailboxLimitBytes: 100_000_000n,
          retentionPolicyId: 'test',
        });
      }
      const root = await mkdtemp(path.join(tmpdir(), 'w10-durable-daemon-'));
      const adapter = new LiveCrmAdapter();
      const daemon = createDaemonWithAdapters(
        {
          productId: PRODUCT_ID,
          productName: 'W10 Durable CRM SaaS Agent',
          localAgentRelease: { version: '0.0.0-test' },
          serverUrl: worker.url,
          storeDir: path.join(root, 'sdk'),
          deviceName: `live-${tenant}`,
          machineId: async () => undefined,
          shutdownGraceMs: 1_000,
          storage: { scratchRoot: path.join(root, 'scratch') },
          agentHome: { hostStorageRoot: path.join(root, 'homes') },
          agentMemoryMcp: 'off',
          agentEgress: { policy: DEFAULT_EGRESS_POLICY },
          mcpToolsets: {
            [renewals.extensionId]: {
              mcpServers: {
                crm_renewals: {
                  command: process.execPath,
                  args: [
                    CRM_MCP_FIXTURE,
                    '--tenant',
                    opts.tenantLabel,
                    '--account',
                    opts.accountLabel,
                  ],
                  approveTools: [renewals.id],
                },
              },
            },
          },
        },
        [adapter],
        {
          deviceCredentials: new InMemoryDeviceCredentialBackend(),
          longPoll: { retryDelayMs: 20, idleDelayMs: 20 },
          shutdown: { taskInterruptTimeoutMs: 500, outboxDrainTimeoutMs: 500 },
        },
      );
      const { code } = await worker.cloud.createPairingCode(tenant, { productId: PRODUCT_ID });
      const { deviceId } = await daemon.pair(code);
      await daemon.start();
      await waitForReady(daemon);
      await daemon.whenCapabilitiesSettled({ signal: AbortSignal.timeout(15_000) });
      await vi.waitFor(
        async () => {
          const hints = await worker.cloud.listPresence(tenant);
          expect(hints.some((h) => h.deviceId === deviceId)).toBe(true);
        },
        { timeout: 15_000, interval: 25 },
      );

      let closed = false;
      const handle: LiveDaemon = {
        tenant,
        deviceId,
        daemon,
        adapter,
        async close() {
          if (closed) return;
          closed = true;
          await daemon.stop().catch(() => {});
          await rm(root, { recursive: true, force: true });
        },
      };
      openedDaemons.push(handle);
      return handle;
    };

    return { accounts, objectStorage, startWorker, pairDaemon };
  }

  it('survives worker failover, blocks concurrent duplicate dispatch on a live daemon, offloads receipts to S3, and cancels in-flight live daemon work across workers on revokeTenantCapability({ cancelInFlight: true })', async () => {
    const cluster = await bootLiveCluster();
    const TENANT_A = tenantId('live-tenant-a');
    const TENANT_B = tenantId('live-tenant-b');

    cluster.accounts.bind({
      accountId: 'live-acct-a',
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      status: 'active',
    });
    cluster.accounts.bind({
      accountId: 'live-acct-b',
      tenantId: TENANT_B,
      declarationId: RENEWALS_ID,
      accountLabel: 'beta-crm',
      status: 'active',
    });

    // Force S3 receipt offload with a low inline threshold on both stateless workers.
    const workerA = await cluster.startWorker({ inlineResultLimitBytes: 128 });
    const workerB = await cluster.startWorker({ inlineResultLimitBytes: 128 });

    const daemonA = await cluster.pairDaemon(workerA, TENANT_A, {
      tenantLabel: 'live-tenant-a',
      accountLabel: 'acme-crm',
    });
    const daemonB = await cluster.pairDaemon(workerB, TENANT_B, {
      tenantLabel: 'live-tenant-b',
      accountLabel: 'beta-crm',
    });

    await workerA.host.grantTenantCapability(TENANT_A, RENEWALS_ID, { allowedActors: ['person'] });
    await workerB.host.grantTenantCapability(TENANT_B, RENEWALS_ID, { allowedActors: ['person'] });

    // 1. Concurrent duplicate dispatch across Worker A & Worker B -> exactly ONE dispatch executes on live daemonA.
    const [raceA, raceB] = await Promise.all([
      workerA.host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: daemonA.deviceId,
        taskId: 'live-race-task-1',
        instruction: 'List renewals due for Tenant A',
        terminalProjection: RENEWALS_TERMINAL_PROJECTION,
      }),
      workerB.host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: daemonA.deviceId,
        taskId: 'live-race-task-1',
        instruction: 'List renewals due for Tenant A',
        terminalProjection: RENEWALS_TERMINAL_PROJECTION,
      }),
    ]);
    expect([raceA, raceB].filter((r) => r.dispatched)).toHaveLength(1);
    expect([raceA, raceB].filter((r) => !r.dispatched && r.refusal.code === 'task_outcome_conflict')).toHaveLength(1);

    // Wait for live daemonA to finish executing the stdio MCP tool and settle via Worker B.
    await vi.waitFor(
      async () => {
        const attempt = await workerB.cloud.readTaskAttempt(TENANT_A, 'live-race-task-1');
        expect(attempt?.status).toBe('complete');
      },
      { timeout: 20_000, interval: 50 },
    );
    expect(daemonA.adapter.startedTaskIds.filter((id) => id === 'live-race-task-1')).toHaveLength(1);

    const receiptA = await workerB.host.syncTenantOutcome(TENANT_A, 'live-race-task-1');
    expect(receiptA).toMatchObject({
      tenantId: TENANT_A,
      taskId: 'live-race-task-1',
      status: 'complete',
      accountLabel: 'acme-crm',
      result: {
        state: 'complete',
        document: { tenantLabel: 'live-tenant-a', accountLabel: 'acme-crm' },
      },
    });
    // Confirm the receipt body offloaded cleanly into canonical S3/R2 storage.
    const receiptRow = await workerB.pool.query<{ result_body_kind: string; result_json: unknown }>(
      'SELECT result_body_kind, result_json FROM saas_host_execution_receipt WHERE tenant_id = $1 AND task_id = $2',
      [TENANT_A, 'live-race-task-1'],
    );
    expect(receiptRow.rows[0]).toEqual({ result_body_kind: 'object', result_json: null });

    // 2. Cross-worker revokeTenantCapability({ cancelInFlight: true }) cancels a live approval-gated
    //    task on daemonA without affecting Tenant B's live daemonB.
    const approvalDispatch = await workerA.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: daemonA.deviceId,
      taskId: 'live-revoke-cancel-1',
      instruction: '[require-approval] List renewals due for Tenant A',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    expect(approvalDispatch.dispatched).toBe(true);

    await vi.waitFor(
      async () => {
        const state = await workerB.host.readTaskState(TENANT_A, 'live-revoke-cancel-1');
        expect(state.attempt?.status).toBe('running');
        expect(state.approval?.head.state).toBe('waiting');
      },
      { timeout: 20_000, interval: 50 },
    );

    const revoked = await workerB.host.revokeTenantCapability(TENANT_A, RENEWALS_ID, {
      cancelInFlight: true,
      reason: 'live_tenant_revoke',
    });
    expect(revoked).toMatchObject({
      tenantId: TENANT_A,
      declarationId: RENEWALS_ID,
      revoked: true,
      cancelInFlight: true,
      cancelledTaskIds: ['live-revoke-cancel-1'],
    });

    await vi.waitFor(
      async () => {
        const attempt = await workerA.cloud.readTaskAttempt(TENANT_A, 'live-revoke-cancel-1');
        expect(attempt?.status).toBe('cancelled');
      },
      { timeout: 20_000, interval: 50 },
    );
    const cancelledReceipt = await workerA.host.syncTenantOutcome(TENANT_A, 'live-revoke-cancel-1');
    expect(cancelledReceipt).toMatchObject({
      taskId: 'live-revoke-cancel-1',
      status: 'cancelled',
      result: { state: 'cancelled', reason: 'live_tenant_revoke' },
    });

    // Shut down Worker A completely (failover drill): fresh Worker C reads all durable receipts
    // and Tenant B continues executing unaffected on Worker B.
    await daemonA.close();
    await workerA.close();
    const workerC = await cluster.startWorker({ inlineResultLimitBytes: 128 });
    expect(await workerC.host.listTenantReceipts(TENANT_A)).toEqual([receiptA, cancelledReceipt]);
    await expect(workerC.host.syncTenantOutcome(TENANT_B, 'live-race-task-1')).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'cross_tenant_access_denied',
    });

    const tenantBDispatch = await workerC.host.dispatchOperation({
      tenant: TENANT_B,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: daemonB.deviceId,
      taskId: 'live-tenant-b-1',
      instruction: 'List renewals due for Tenant B',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    expect(tenantBDispatch.dispatched).toBe(true);
    await vi.waitFor(
      async () => {
        const attempt = await workerC.cloud.readTaskAttempt(TENANT_B, 'live-tenant-b-1');
        expect(attempt?.status).toBe('complete');
      },
      { timeout: 20_000, interval: 50 },
    );
    expect(await workerC.host.syncTenantOutcome(TENANT_B, 'live-tenant-b-1')).toMatchObject({
      tenantId: TENANT_B,
      taskId: 'live-tenant-b-1',
      status: 'complete',
      accountLabel: 'beta-crm',
    });

    // Verify PostgresTenantErasure cleanly wipes Tenant A including offloaded S3 receipts.
    const erasure = new PostgresTenantErasure({
      pool: workerC.pool,
      clock: { now: () => new Date() },
      objectStorage: new R2ObjectMaintenanceStore(cluster.objectStorage),
      maxPagesPerRun: 100,
    });
    let eraseResult = await erasure.eraseTenant(TENANT_A, 'live-erase-a');
    while (eraseResult.status !== 'completed') {
      expect(eraseResult.status).not.toBe('conflict');
      eraseResult = await erasure.eraseTenant(TENANT_A, 'live-erase-a');
    }
    expect(await workerC.host.listTenantReceipts(TENANT_A)).toEqual([]);
    expect(await workerC.host.listTenantReceipts(TENANT_B)).toHaveLength(1);
  }, 60_000);
});
