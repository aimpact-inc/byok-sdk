import { spawn } from 'node:child_process';
import { createPrivateKey, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import {
  buildRuntimeEnvironment,
  createDaemonWithAdapters,
  freezeRuntimeAdapterDescriptor,
  type Daemon,
  type McpStdioServerConfig,
  type RuntimeAdapter,
  type RuntimeAdapterPrepareInput,
  type RuntimeAdapterPrepareResult,
  type RuntimeCapabilities,
  type RuntimeDetectResult,
  type RuntimeEnvironment,
  type RuntimeOperationStartInput,
  type Session,
} from '@byok-sdk/client';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import {
  ByokCloudError,
  createInMemoryByokCloud,
  createInProcessMailboxWake,
  fullCapabilityDeclaration,
  tenantId,
  type ByokCloud,
  type TenantId,
} from '@byok-sdk/cloud';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitForReady } from '../../basic/goal-btw.test-support';
import {
  CRM_RENEWALS_DUE_DECLARATION,
  CRM_RENEWALS_DUE_RESULT_CONTRACT,
  CRM_RENEWALS_DUE_TOOLSET_ID,
  CapabilityDeclarationError,
  TopologyHRefusalError,
  TopologyHSaasHost,
  declarePortableCapability,
  evaluateTopologyHEnvironment,
  toPortableOperationSpec,
  type CapabilityDeclarationInput,
} from './capability-extension';

const CRM_MCP_FIXTURE = fileURLToPath(new URL('./crm-renewals-mcp.test-support.mjs', import.meta.url));
const PRODUCT_ID = 'w10-saas-crm-agent';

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

const CRM_RENEWALS_RESULT_SCHEMA = {
  type: 'object',
  properties: {
    tenantLabel: { type: 'string' },
    accountLabel: { type: 'string' },
    contracts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          contractId: { type: 'string' },
          customer: { type: 'string' },
          daysLeft: { type: 'integer' },
          annualSeats: { type: 'integer' },
        },
        required: ['contractId', 'customer', 'daysLeft', 'annualSeats'],
        additionalProperties: false,
      },
    },
  },
  required: ['tenantLabel', 'accountLabel', 'contracts'],
  additionalProperties: false,
} as const;

const REPORT_PRINT_PDF_DECLARATION = declarePortableCapability({
  id: 'report.print_pdf',
  domain: 'reporting',
  description: 'Render an HTML summary to PDF using the local desktop renderer.',
  executionLocation: 'device',
  protocol: 'internal',
  environmentDependencies: ['desktop-renderer'],
  credentialCustody: 'none',
  effectKind: 'write',
  recoveryKind: 'confirm',
});

const FEISHU_CLI_SAVE_DECLARATION = declarePortableCapability({
  id: 'feishu.save',
  domain: 'collaboration',
  description: 'Save a document through the user-authenticated local Feishu CLI.',
  executionLocation: 'device',
  protocol: 'cli',
  environmentDependencies: ['local-cli-auth', 'filesystem'],
  credentialCustody: 'device',
  effectKind: 'write',
  recoveryKind: 'confirm',
});

const DINGTALK_CLI_CONNECT_DECLARATION = declarePortableCapability({
  id: 'dingtalk.connect',
  domain: 'collaboration',
  description: 'Authorize a local DingTalk CLI account session.',
  executionLocation: 'device',
  protocol: 'cli',
  environmentDependencies: ['local-cli-auth'],
  credentialCustody: 'device',
  effectKind: 'write',
  recoveryKind: 'confirm',
});

type Event = Session['events'] extends AsyncIterable<infer E> ? E : never;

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
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const closed = once(child, 'close').catch(() => {});
  const onAbort = () => {
    for (const entry of pending.values()) entry.reject(new Error('MCP call aborted'));
    pending.clear();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  child.on('error', (error) => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  });
  child.on('exit', () => {
    for (const entry of pending.values()) entry.reject(new Error(`MCP server exited before answering ${toolName}`));
    pending.clear();
  });
  child.stderr.resume();
  lines.on('line', (line) => {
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
      signal.throwIfAborted();
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  try {
    await request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'w10-test-runtime', version: '1.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const result = (await request('tools/call', { name: toolName, arguments: args })) as {
      structuredContent?: Record<string, unknown>;
      content?: Array<{ type?: string; text?: string }>;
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
      // Child already exited.
    }
    await closed;
  }
}

class CrmTestSession implements Session {
  readonly sessionRef: string;
  closed = false;
  interrupted = false;
  readonly #queue: Event[] = [];
  #wake: (() => void) | undefined;
  #failure: Error | undefined;
  readonly #abort = new AbortController();
  readonly #work: Promise<void>;

  constructor(private readonly input: RuntimeOperationStartInput) {
    this.sessionRef = input.manifest.sessionRef ?? `crm-session-${input.manifest.taskId}`;
    this.#work = this.#run().catch((error: unknown) => {
      if (!this.closed) {
        this.#failure = error instanceof Error ? error : new Error(String(error));
        this.#wake?.();
        this.#wake = undefined;
      }
    });
  }

  readonly events: AsyncIterable<Event> = {
    [Symbol.asyncIterator]: async function* (this: CrmTestSession) {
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
    if (!crmServer || 'url' in crmServer) {
      throw new Error('CRM toolset server crm_renewals was not projected to runtime');
    }
    const mcpResult = await callStdioMcpTool(crmServer, 'renewals_due', { days: 30 }, this.#abort.signal);
    this.#emit({ type: 'progress', text: `crm.renewals_due fetched ${JSON.stringify(mcpResult)}` });

    if (this.input.instruction.includes('[require-approval]')) {
      if (!this.input.approvalChannel) {
        throw new Error('approvalChannel missing for interactive approval test');
      }
      const aborted = new Promise<{ approved: false; reason: string }>((resolve) => {
        if (this.#abort.signal.aborted) {
          resolve({ approved: false, reason: 'interrupted' });
          return;
        }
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

  #emit(event: Event): void {
    this.#queue.push(event);
    this.#wake?.();
    this.#wake = undefined;
  }

  async steer(): Promise<void> {}
  async followUp(): Promise<void> {}
  async interrupt(): Promise<void> {
    this.interrupted = true;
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

class CrmTestAdapter implements RuntimeAdapter {
  readonly descriptor;
  readonly startedTaskIds: string[] = [];

  constructor(capabilities: RuntimeCapabilities = { steer: false, resume: true, mcpToolsets: true, approvalInteractive: true }) {
    this.descriptor = freezeRuntimeAdapterDescriptor({
      id: 'pi',
      selectionModes: ['device-default'],
      coordinator: 'prompt-only',
      readerResourceFolders: true,
      requiresMcpToolsetToolObservation: true,
      capabilities,
    });
  }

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
          return new CrmTestSession(input);
        },
      },
    };
  }
}

interface PairedDaemonHandle {
  readonly tenant: TenantId;
  readonly deviceId: string;
  readonly accessToken: string;
  readonly daemon: Daemon;
  readonly adapter: CrmTestAdapter;
  stop(): Promise<void>;
}

interface SaaSHarness {
  readonly cloud: ByokCloud;
  readonly host: TopologyHSaasHost;
  readonly url: string;
  pairDevice(
    tenant: TenantId,
    options?: {
      readonly deviceName?: string;
      readonly configureCrmToolset?: boolean;
      readonly tenantLabel?: string;
      readonly accountLabel?: string;
      readonly capabilities?: RuntimeCapabilities;
    },
  ): Promise<PairedDaemonHandle>;
  close(): Promise<void>;
}

async function startTopologyHSaasHarness(): Promise<SaaSHarness> {
  const { cloud, core } = createInMemoryByokCloud({
    longPollHoldMs: 100,
    mailboxWake: createInProcessMailboxWake({ fallbackMs: 10 }),
    presenceTtlMs: 30_000,
    presenceMinimumIntervalMs: 0,
    capabilities: fullCapabilityDeclaration(),
  });
  const server = serve({ fetch: (request) => cloud.fetch(request), port: 0, hostname: '127.0.0.1' });
  if (!server.listening) await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
  const url = `http://127.0.0.1:${addr.port}`;

  const host = new TopologyHSaasHost(cloud, {
    egressPolicy: DEFAULT_EGRESS_POLICY,
    declarations: [
      CRM_RENEWALS_DUE_DECLARATION,
      REPORT_PRINT_PDF_DECLARATION,
      FEISHU_CLI_SAVE_DECLARATION,
      DINGTALK_CLI_CONNECT_DECLARATION,
    ],
  });

  const cleanups: Array<() => Promise<void>> = [];

  return {
    cloud,
    host,
    url,
    async pairDevice(tenant, options = {}) {
      if ((await core.quota.readEntitlement(tenant)) === undefined) {
        await core.quota.writeEntitlement(tenant, {
          version: 1n,
          hardLimitBytes: 1_000_000_000n,
          maxObjectBytes: 100_000_000n,
          maxInlineBytes: 1_000_000n,
          mailboxLimitBytes: 100_000_000n,
          retentionPolicyId: 'test',
        });
      }
      const root = await mkdtemp(path.join(tmpdir(), 'w10-saas-device-'));
      const adapter = new CrmTestAdapter(options.capabilities);
      const credentials = new InMemoryDeviceCredentialBackend();
      const daemon = createDaemonWithAdapters(
        {
          productId: PRODUCT_ID,
          productName: 'W10 CRM SaaS Agent',
          localAgentRelease: { version: '0.0.0-test' },
          serverUrl: url,
          storeDir: path.join(root, 'sdk'),
          deviceName: options.deviceName ?? `device-${tenant}`,
          machineId: async () => undefined,
          shutdownGraceMs: 1_000,
          storage: { scratchRoot: path.join(root, 'scratch') },
          agentHome: { hostStorageRoot: path.join(root, 'homes') },
          agentMemoryMcp: 'off',
          agentEgress: { policy: DEFAULT_EGRESS_POLICY },
          ...(options.configureCrmToolset === false
            ? {}
            : {
                mcpToolsets: {
                  [CRM_RENEWALS_DUE_TOOLSET_ID]: {
                    exposure: 'direct',
                    mcpServers: {
                      crm_renewals: {
                        command: process.execPath,
                        args: [
                          CRM_MCP_FIXTURE,
                          '--tenant',
                          options.tenantLabel ?? tenant,
                          '--account',
                          options.accountLabel ?? `${tenant}-crm`,
                        ],
                        approveTools: ['renewals_due'],
                      },
                    },
                  },
                },
              }),
        },
        [adapter],
        {
          deviceCredentials: credentials,
          longPoll: { retryDelayMs: 20, idleDelayMs: 20 },
          shutdown: { taskInterruptTimeoutMs: 500, outboxDrainTimeoutMs: 500 },
        },
      );

      const stop = async () => {
        await daemon.stop().catch(() => {});
        await rm(root, { recursive: true, force: true });
      };
      cleanups.push(stop);

      const { code } = await cloud.createPairingCode(tenant, { productId: PRODUCT_ID });
      const enrollment = await daemon.pair(code);
      const saved = await credentials.read();
      if (!saved) throw new Error('Expected paired device credential record');
      const challengeRes = await fetch(`${url}/byok/challenge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: enrollment.deviceId }),
      });
      const { nonce } = (await challengeRes.json()) as { nonce: string };
      const signature = sign(
        null,
        Buffer.from(`byok-nonce-v1\n${nonce}`, 'utf8'),
        createPrivateKey(saved.devicePrivateKeyPem),
      ).toString('base64url');
      const tokenRes = await fetch(`${url}/byok/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: enrollment.deviceId, nonce, signature }),
      });
      const { accessToken } = (await tokenRes.json()) as { accessToken: string };
      await daemon.start();
      await waitForReady(daemon);
      await daemon.whenCapabilitiesSettled({ signal: AbortSignal.timeout(5_000) });
      await vi.waitFor(async () => {
        const hints = await cloud.listPresence(tenant);
        expect(hints.some((h) => h.deviceId === enrollment.deviceId)).toBe(true);
      }, { timeout: 5_000, interval: 20 });

      return {
        tenant,
        deviceId: enrollment.deviceId,
        accessToken,
        daemon,
        adapter,
        stop,
      };
    },
    async close() {
      await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        if ('closeAllConnections' in server) server.closeAllConnections();
      });
    },
  };
}

describe('W10 Topology H multi-tenant SaaS Host isolation (#3167, ADR-0088 D5/D6)', () => {
  const harnesses: SaaSHarness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) {
      await h.close();
    }
  });

  async function bootHarness(): Promise<SaaSHarness> {
    const h = await startTopologyHSaasHarness();
    harnesses.push(h);
    return h;
  }

  it('defines non-finance crm.renewals_due declaration with ADR-0088 D6 traits, desensitized inspection, and fail-closed parser', () => {
    const serialized = JSON.stringify(CRM_RENEWALS_DUE_DECLARATION).toLowerCase();
    for (const forbidden of ['market', 'quote', 'stock', 'fund', 'finance', 'aiphabee', 'salesko', 'secret', 'token', 'password']) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(CRM_RENEWALS_DUE_DECLARATION).toMatchObject({
      schema: 'byok.capability-extension.v1',
      id: 'crm.renewals_due',
      domain: 'crm',
      executionLocation: 'device',
      protocol: 'mcp',
      environmentDependencies: ['runtime', 'connection'],
      credentialCustody: 'service',
      effectKind: 'read',
      recoveryKind: 'retry',
      requiredToolsets: ['crm.renewals_due'],
    });
    expect(Object.isFrozen(CRM_RENEWALS_DUE_DECLARATION)).toBe(true);
    expect(Object.isFrozen(CRM_RENEWALS_DUE_DECLARATION.environmentDependencies)).toBe(true);

    // Portable preview operation projection matches Personal Host operation preview structure.
    expect(toPortableOperationSpec(CRM_RENEWALS_DUE_DECLARATION)).toEqual({
      id: 'crm.renewals_due',
      location: 'device',
      protocol: 'mcp',
      custody: 'service',
      effect: 'read',
      needs: ['runtime'],
      recovery: 'retry',
    });

    expect(evaluateTopologyHEnvironment(CRM_RENEWALS_DUE_DECLARATION)).toEqual({
      supported: true,
      blockers: [],
    });

    // Rejects untrusted prototypes, getters, embedded commands, and secret fields without calling getters or echoing secrets.
    const spy = vi.fn(() => 'SECRET-VALUE');
    const base: CapabilityDeclarationInput = {
      id: 'crm.contacts',
      domain: 'crm',
      description: 'Read contacts',
      executionLocation: 'service',
      protocol: 'http',
      environmentDependencies: ['connection'],
      credentialCustody: 'service',
      effectKind: 'read',
      recoveryKind: 'retry',
    };
    const badInputs: unknown[] = [
      { ...base, id: 'crm?token=LEAK_SECRET' },
      { ...base, command: '/bin/sh', args: ['-c', 'LEAK_SECRET'] },
      { ...base, credential: 'LEAK_SECRET' },
      { ...base, token: 'LEAK_SECRET' },
      { ...base, execute: spy },
      Object.defineProperty({ ...base }, 'description', { enumerable: true, get: spy }),
      Object.assign(Object.create({ extra: true }), base),
      { ...base, environmentDependencies: ['runtime', 'runtime'] },
    ];
    for (const candidate of badInputs) {
      let caught: unknown;
      try {
        declarePortableCapability(candidate as CapabilityDeclarationInput);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CapabilityDeclarationError);
      expect((caught as Error).message).not.toContain('LEAK_SECRET');
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('enforces two-tenant strict execution & isolation over real @byok-sdk/cloud and paired device daemons (no Personal Host)', async () => {
    const h = await bootHarness();
    const TENANT_A = tenantId('tenant-a');
    const TENANT_B = tenantId('tenant-b');

    const deviceA = await h.pairDevice(TENANT_A, {
      deviceName: 'tenant-a-crm-daemon',
      tenantLabel: 'tenant-a',
      accountLabel: 'acme-crm',
    });
    const deviceB = await h.pairDevice(TENANT_B, {
      deviceName: 'tenant-b-crm-daemon',
      tenantLabel: 'tenant-b',
      accountLabel: 'beta-crm',
    });

    // Tenant A is granted crm.renewals_due and bound to Tenant A's CRM connection.
    h.host.grantTenantCapability(TENANT_A, 'crm.renewals_due');
    h.host.bindTenantConnection(TENANT_A, {
      connectionId: 'conn-crm-tenant-a',
      declarationId: 'crm.renewals_due',
      accountLabel: 'Acme CRM Prod',
      credentialRef: 'crm-secret-alpha-only',
    });

    // Desensitized inspection never exposes credentialRef and keeps Tenant B ungranted.
    const inspectA = h.host.inspectDeclaration('crm.renewals_due', TENANT_A);
    const inspectB = h.host.inspectDeclaration('crm.renewals_due', TENANT_B);
    expect(inspectA.tenant).toMatchObject({
      tenantId: TENANT_A,
      granted: true,
      enabled: true,
      connections: [{ connectionId: 'conn-crm-tenant-a', accountLabel: 'Acme CRM Prod', status: 'active' }],
    });
    expect(JSON.stringify(inspectA)).not.toContain('crm-secret-alpha-only');
    expect(inspectB.tenant).toMatchObject({
      tenantId: TENANT_B,
      granted: false,
      enabled: false,
      connections: [],
    });

    // 1. Tenant B denied when ungranted: explicit refusal, zero dispatch, zero attempt, zero adapter work.
    const ungrantedB = await h.host.dispatchOperation({
      tenant: TENANT_B,
      declarationId: 'crm.renewals_due',
      deviceId: deviceB.deviceId,
      instruction: 'Check renewals due for Tenant B',
    });
    expect(ungrantedB).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        tenant: TENANT_B,
        declarationId: 'crm.renewals_due',
        code: 'tenant_capability_not_granted',
      },
    });
    expect((await h.cloud.listTaskAttempts(TENANT_B, { limit: 10 })).attempts).toHaveLength(0);
    expect(deviceB.adapter.startedTaskIds).toHaveLength(0);

    // 2. Tenant A allowed: executes real MCP toolset via paired daemon + Host approval + isolated outcome receipt.
    const dispatchA = await h.host.dispatchOperation({
      tenant: TENANT_A,
      declarationId: 'crm.renewals_due',
      deviceId: deviceA.deviceId,
      instruction: 'List CRM renewals due within 30 days [require-approval]',
      terminalProjection: {
        mode: 'result-document',
        contract: CRM_RENEWALS_DUE_RESULT_CONTRACT,
        schema: CRM_RENEWALS_RESULT_SCHEMA,
      },
    });
    expect(dispatchA.dispatched).toBe(true);
    if (!dispatchA.dispatched) throw new Error('expected dispatchA to succeed');
    const taskIdA = dispatchA.taskId;

    // Wait until Tenant A's daemon raises task.await_approval on @byok-sdk/cloud.
    await vi.waitFor(async () => {
      const stateA = await h.host.readTaskState(TENANT_A, taskIdA);
      expect(stateA.approvals?.entries.some((e) => e.event.type === 'approval_requested')).toBe(true);
    }, { timeout: 10_000, interval: 25 });

    // Cross-tenant isolation WHILE Tenant A's task is active and awaiting approval:
    await expect(h.host.approveTask(TENANT_B, taskIdA)).rejects.toMatchObject({
      name: 'TopologyHRefusalError',
      code: 'cross_tenant_access_denied',
    });
    await expect(h.host.readTaskState(TENANT_B, taskIdA)).rejects.toMatchObject({
      name: 'TopologyHRefusalError',
      code: 'cross_tenant_access_denied',
    });
    await expect(h.cloud.approveTask(TENANT_B, taskIdA)).rejects.toMatchObject({
      name: 'ByokCloudError',
      code: 'task_not_found',
    });
    await expect(h.cloud.rejectTask(TENANT_B, taskIdA)).rejects.toMatchObject({
      name: 'ByokCloudError',
      code: 'task_not_found',
    });
    await expect(h.cloud.cancelTask(TENANT_B, taskIdA)).rejects.toMatchObject({
      name: 'ByokCloudError',
      code: 'task_not_found',
    });
    expect(await h.cloud.readTaskAttempt(TENANT_B, taskIdA)).toBeUndefined();
    expect(await h.cloud.readTaskOffer(TENANT_B, taskIdA)).toBeUndefined();
    expect(await h.cloud.readApprovalTimeline(TENANT_B, taskIdA)).toBeUndefined();
    expect(await h.cloud.readActivity(TENANT_B, taskIdA)).toBeUndefined();
    expect((await h.cloud.listDevices(TENANT_B)).map((d) => d.deviceId)).toEqual([deviceB.deviceId]);

    // Cross-tenant device message spoof / replay: Tenant B's device token cannot inject task.claim/task.complete for taskIdA.
    const spoofRes = await fetch(`${h.url}/byok/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${deviceB.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        messages: [
          {
            v: 9,
            id: '00000000-0000-4000-8000-000000000099',
            type: 'task.complete',
            task_id: taskIdA,
            ts: new Date().toISOString(),
            payload: {
              executor: { id: 'pi' },
              summary: 'spoofed cross-tenant completion',
              sessionRef: 'spoof-session',
            },
          },
        ],
      }),
    });
    expect(spoofRes.status).toBe(200);
    const spoofBody = (await spoofRes.json()) as {
      accepted: number;
      rejected?: number;
      outcomes?: Array<{ id: string; outcome: string; reason?: string }>;
    };
    expect(spoofBody.accepted).toBe(0);
    expect(spoofBody.rejected).toBe(1);
    expect(spoofBody.outcomes).toEqual([
      { id: '00000000-0000-4000-8000-000000000099', outcome: 'rejected', reason: 'not_permitted' },
    ]);

    // Tenant A approves its own task; daemon completes via submit_result.
    await h.host.approveTask(TENANT_A, taskIdA);
    await vi.waitFor(async () => {
      const attempt = await h.cloud.readTaskAttempt(TENANT_A, taskIdA);
      expect(attempt?.status).toBe('complete');
    }, { timeout: 10_000, interval: 25 });

    const receiptA = await h.host.syncTenantOutcome(TENANT_A, taskIdA);
    expect(receiptA.status).toBe('complete');
    expect(receiptA.result?.state).toBe('complete');
    if (receiptA.result?.state !== 'complete') throw new Error('expected complete result');
    expect(receiptA.result.document).toEqual({
      tenantLabel: 'tenant-a',
      accountLabel: 'acme-crm',
      contracts: [
        { contractId: 'ACME-2027-01', customer: 'Acme Logistics', daysLeft: 5, annualSeats: 120 },
        { contractId: 'ACME-2027-02', customer: 'Northstar Freight', daysLeft: 18, annualSeats: 45 },
      ],
    });

    // Tenant B still sees zero receipts, zero task result, zero terminal receipt for taskIdA.
    expect(h.host.listTenantReceipts(TENANT_B)).toEqual([]);
    expect(await h.cloud.readTaskResult(TENANT_B, taskIdA)).toBeUndefined();
    expect(await h.cloud.readTerminalReceipt(TENANT_B, taskIdA)).toBeUndefined();
    expect(JSON.stringify(await h.cloud.readTaskOffer(TENANT_A, taskIdA))).not.toContain('crm-secret-alpha-only');
    expect(JSON.stringify(receiptA)).not.toContain('crm-secret-alpha-only');

    // 3. Grant Tenant B capability and verify cross-tenant connection/device hijacking fails closed.
    h.host.grantTenantCapability(TENANT_B, 'crm.renewals_due');

    // Tenant B missing its own connection -> refused before dispatch.
    const missingConnB = await h.host.dispatchOperation({
      tenant: TENANT_B,
      declarationId: 'crm.renewals_due',
      deviceId: deviceB.deviceId,
      instruction: 'List CRM renewals due for Tenant B',
    });
    expect(missingConnB).toMatchObject({
      dispatched: false,
      refusal: { code: 'tenant_connection_missing' },
    });

    // Cross-tenant connection theft / replay fails closed.
    expect(() =>
      h.host.bindTenantConnection(TENANT_B, {
        connectionId: 'conn-crm-tenant-a',
        declarationId: 'crm.renewals_due',
        accountLabel: 'Hijacked',
        credentialRef: 'hijack',
      }),
    ).toThrow(TopologyHRefusalError);
    expect(() => h.host.resolveTenantConnectionCredential(TENANT_B, 'conn-crm-tenant-a')).toThrow(
      TopologyHRefusalError,
    );
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_B,
        declarationId: 'crm.renewals_due',
        deviceId: deviceB.deviceId,
        connectionId: 'conn-crm-tenant-a',
        instruction: 'Use Tenant A connection',
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'cross_tenant_access_denied' },
    });

    // Cross-tenant device targeting fails closed in both SaaS Host and raw @byok-sdk/cloud.
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_B,
        declarationId: 'crm.renewals_due',
        deviceId: deviceA.deviceId,
        instruction: 'Target Tenant A device from Tenant B',
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'tenant_connection_missing' },
    });

    // Bind Tenant B's own isolated CRM connection and verify Tenant B cannot target deviceA even with its own connection!
    h.host.bindTenantConnection(TENANT_B, {
      connectionId: 'conn-crm-tenant-b',
      declarationId: 'crm.renewals_due',
      accountLabel: 'Beta CRM Prod',
      credentialRef: 'crm-secret-beta-only',
    });
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_B,
        declarationId: 'crm.renewals_due',
        deviceId: deviceA.deviceId,
        instruction: 'Target Tenant A device from Tenant B',
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'device_not_found_in_tenant' },
    });
    await expect(
      h.cloud.submitAgentExecution(TENANT_B, {
        taskId: 'cross-tenant-direct-cloud-attempt',
        deviceId: deviceA.deviceId,
        payload: {
          instruction: 'Bypass host to target Tenant A device',
          agentRef: { agentId: 'evil-agent', profileRevision: 'rev-1' },
          session: { mode: 'fresh' },
          target: { lane: 'auto' },
          egressPolicy: DEFAULT_EGRESS_POLICY,
          terminalProjection: { mode: 'none' },
        },
      }),
    ).rejects.toThrow(ByokCloudError);
    expect(await h.cloud.readTaskAttempt(TENANT_B, 'cross-tenant-direct-cloud-attempt')).toBeUndefined();

    // Cross-tenant taskId replay fails closed before touching cloud.
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_B,
        taskId: taskIdA,
        declarationId: 'crm.renewals_due',
        deviceId: deviceB.deviceId,
        instruction: 'Replay Tenant A taskId under Tenant B',
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'cross_tenant_access_denied' },
    });

    // Actor-scoped grant & disabled grant refuse before dispatch.
    h.host.grantTenantCapability(TENANT_B, 'crm.renewals_due', { enabled: false });
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_B,
        declarationId: 'crm.renewals_due',
        deviceId: deviceB.deviceId,
        instruction: 'Disabled grant must refuse',
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'tenant_capability_disabled' },
    });
    h.host.grantTenantCapability(TENANT_B, 'crm.renewals_due', { enabled: true, allowedActors: ['person'] });
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_B,
        actor: 'routine',
        declarationId: 'crm.renewals_due',
        deviceId: deviceB.deviceId,
        instruction: 'Ungranted actor must refuse',
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'tenant_capability_not_granted' },
    });

    // 4. Tenant B executes with its own connection and paired device daemon: strictly isolated outcomes.
    const dispatchB = await h.host.dispatchOperation({
      tenant: TENANT_B,
      declarationId: 'crm.renewals_due',
      deviceId: deviceB.deviceId,
      instruction: 'List CRM renewals due within 30 days',
      terminalProjection: {
        mode: 'result-document',
        contract: CRM_RENEWALS_DUE_RESULT_CONTRACT,
        schema: CRM_RENEWALS_RESULT_SCHEMA,
      },
    });
    expect(dispatchB.dispatched).toBe(true);
    if (!dispatchB.dispatched) throw new Error('expected dispatchB to succeed');
    const taskIdB = dispatchB.taskId;

    await vi.waitFor(async () => {
      expect((await h.cloud.readTaskAttempt(TENANT_B, taskIdB))?.status).toBe('complete');
    }, { timeout: 10_000, interval: 25 });

    const receiptB = await h.host.syncTenantOutcome(TENANT_B, taskIdB);
    expect(receiptB.status).toBe('complete');
    if (receiptB.result?.state !== 'complete') throw new Error('expected complete result for Tenant B');
    expect(receiptB.result.document).toEqual({
      tenantLabel: 'tenant-b',
      accountLabel: 'beta-crm',
      contracts: [
        { contractId: 'BETA-2027-01', customer: 'Beta Retail Group', daysLeft: 3, annualSeats: 300 },
        { contractId: 'BETA-2027-02', customer: 'Cedar Clinics', daysLeft: 29, annualSeats: 60 },
      ],
    });
    expect(JSON.stringify(receiptB)).not.toContain('ACME-');
    expect(JSON.stringify(receiptA)).not.toContain('BETA-');
    expect(h.host.resolveTenantConnectionCredential(TENANT_A, 'conn-crm-tenant-a')).toBe('crm-secret-alpha-only');
    expect(h.host.resolveTenantConnectionCredential(TENANT_B, 'conn-crm-tenant-b')).toBe('crm-secret-beta-only');

    // Revoking Tenant B's connection and device stops Tenant B without affecting Tenant A.
    h.host.revokeTenantConnection(TENANT_B, 'conn-crm-tenant-b');
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_B,
        declarationId: 'crm.renewals_due',
        deviceId: deviceB.deviceId,
        instruction: 'Should fail after connection revoke',
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'tenant_connection_unavailable' },
    });
    await h.cloud.revokeDevice(TENANT_B, deviceB.deviceId);
    expect((await h.cloud.listDevices(TENANT_A)).map((d) => d.deviceId)).toEqual([deviceA.deviceId]);
    expect(h.host.listTenantReceipts(TENANT_A)).toHaveLength(1);
    expect(h.host.listTenantReceipts(TENANT_B)).toHaveLength(1);
  }, 25_000);

  it('refuses ADR-0088 D6 unsupported Topology H environment dependencies (desktop-renderer, local CLI) and device capability mismatches before dispatch', async () => {
    const h = await bootHarness();
    const TENANT_A = tenantId('tenant-env-check');

    // Device 1: full CRM capabilities, NO Personal Host, NO desktop renderer, NO local CLI login.
    const fullDevice = await h.pairDevice(TENANT_A, {
      deviceName: 'headless-daemon-full',
      tenantLabel: 'tenant-a',
      accountLabel: 'acme-crm',
    });
    // Device 2: adapter lacks mcpToolsets capability (no toolset-selection advertised) and lacks approvalInteractive.
    const restrictedDevice = await h.pairDevice(TENANT_A, {
      deviceName: 'headless-daemon-restricted',
      configureCrmToolset: false,
      capabilities: { steer: false, resume: true, mcpToolsets: false, approvalInteractive: false },
    });
    // Device 3: adapter supports mcpToolsets, but device has NOT configured crm.renewals_due toolset.
    const noToolsetDevice = await h.pairDevice(TENANT_A, {
      deviceName: 'headless-daemon-no-toolset',
      configureCrmToolset: false,
      capabilities: { steer: false, resume: true, mcpToolsets: true, approvalInteractive: false },
    });

    h.host.grantTenantCapability(TENANT_A, 'crm.renewals_due');
    h.host.grantTenantCapability(TENANT_A, 'report.print_pdf');
    h.host.grantTenantCapability(TENANT_A, 'feishu.save');
    h.host.grantTenantCapability(TENANT_A, 'dingtalk.connect');
    h.host.bindTenantConnection(TENANT_A, {
      connectionId: 'conn-crm-env',
      declarationId: 'crm.renewals_due',
      accountLabel: 'Acme CRM',
      credentialRef: 'crm-secret-env',
    });

    // 1. ADR-0088 D6: desktop-renderer (e.g., local print-PDF) is refused deterministically before dispatch.
    const printPdfInspection = h.host.inspectDeclaration('report.print_pdf', TENANT_A);
    expect(printPdfInspection.topologyH.supported).toBe(false);
    expect(printPdfInspection.topologyH.blockers[0]).toMatchObject({
      code: 'environment_dependency_desktop_renderer_unsupported',
      dependency: 'desktop-renderer',
      resolver: 'owner',
    });
    const printPdfResult = await h.host.dispatchOperation({
      tenant: TENANT_A,
      declarationId: 'report.print_pdf',
      deviceId: fullDevice.deviceId,
      instruction: 'Print local PDF',
    });
    expect(printPdfResult).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        code: 'environment_dependency_desktop_renderer_unsupported',
        missingDependencies: ['desktop-renderer'],
      },
    });

    // 2. ADR-0088 D6: device-local CLI login (Feishu / DingTalk CLI) is refused deterministically before dispatch.
    const feishuResult = await h.host.dispatchOperation({
      tenant: TENANT_A,
      declarationId: 'feishu.save',
      deviceId: fullDevice.deviceId,
      instruction: 'Save report via local feishu CLI',
    });
    expect(feishuResult).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        code: 'environment_dependency_local_cli_unsupported',
        missingDependencies: ['local-cli-auth', 'filesystem'],
      },
    });
    const dingtalkResult = await h.host.dispatchOperation({
      tenant: TENANT_A,
      declarationId: 'dingtalk.connect',
      deviceId: fullDevice.deviceId,
      instruction: 'Connect local dingtalk CLI',
    });
    expect(dingtalkResult).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        code: 'environment_dependency_local_cli_unsupported',
      },
    });

    // 3. Device capability mismatch: restricted device lacks toolset-selection flag.
    const missingFlagResult = await h.host.dispatchOperation({
      tenant: TENANT_A,
      declarationId: 'crm.renewals_due',
      deviceId: restrictedDevice.deviceId,
      instruction: 'Attempt CRM query on device without mcpToolsets',
    });
    expect(missingFlagResult).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        code: 'device_capability_missing',
        missingCapabilities: ['toolset-selection'],
      },
    });

    // Even for an operation requiring extra unsupported capability flags (e.g. sealed-payload-v2 / native-sessions), fails closed.
    const extraMissingFlag = await h.host.dispatchOperation({
      tenant: TENANT_A,
      declarationId: 'crm.renewals_due',
      deviceId: fullDevice.deviceId,
      extraRequiredDeviceCapabilities: ['sealed-payload-v2', 'native-sessions'],
      instruction: 'Require unadvertised device capabilities',
    });
    expect(extraMissingFlag).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        code: 'device_capability_missing',
        missingCapabilities: ['sealed-payload-v2', 'native-sessions'],
      },
    });

    // Direct @byok-sdk/cloud bypass also refuses restrictedDevice on toolset-selection with zero attempt created.
    await expect(
      h.cloud.submitAgentExecution(TENANT_A, {
        taskId: 'direct-cloud-missing-cap',
        deviceId: restrictedDevice.deviceId,
        payload: {
          instruction: 'Direct submit requiring toolsets',
          agentRef: { agentId: 'crm-agent', profileRevision: 'rev-1' },
          session: { mode: 'fresh' },
          target: { lane: 'auto' },
          requiredToolsets: ['crm.renewals_due'],
          egressPolicy: DEFAULT_EGRESS_POLICY,
          terminalProjection: { mode: 'none' },
        },
      }),
    ).rejects.toMatchObject({ name: 'ByokCloudError', code: 'agent_capability_missing' });
    expect(await h.cloud.readTaskAttempt(TENANT_A, 'direct-cloud-missing-cap')).toBeUndefined();

    // 4. Harness capability mismatch: interactive approval required on harness with approvalInteractive: false.
    const interactiveDecl = declarePortableCapability({
      id: 'crm.interactive_review',
      domain: 'crm',
      description: 'CRM review requiring interactive approval',
      executionLocation: 'device',
      protocol: 'mcp',
      environmentDependencies: ['runtime', 'connection'],
      credentialCustody: 'service',
      effectKind: 'read',
      recoveryKind: 'confirm',
      requiredDeviceCapabilities: ['agent-home-contract', 'toolset-selection'],
      requiredHarnessCapabilities: { mcpToolsets: true, approvalInteractive: true },
    });
    h.host.registerDeclaration(interactiveDecl);
    h.host.grantTenantCapability(TENANT_A, interactiveDecl.id);
    h.host.bindTenantConnection(TENANT_A, {
      connectionId: 'conn-crm-interactive',
      declarationId: interactiveDecl.id,
      accountLabel: 'Acme CRM',
      credentialRef: 'crm-secret-interactive',
    });
    const harnessMismatch = await h.host.dispatchOperation({
      tenant: TENANT_A,
      declarationId: interactiveDecl.id,
      deviceId: noToolsetDevice.deviceId,
      instruction: 'Requires interactive approval harness',
    });
    expect(harnessMismatch).toMatchObject({
      dispatched: false,
      refusal: { code: 'device_harness_missing' },
    });

    // 5. Missing configured toolset on device (presence reports configuredToolsets: []).
    const missingToolset = await h.host.dispatchOperation({
      tenant: TENANT_A,
      declarationId: 'crm.renewals_due',
      deviceId: noToolsetDevice.deviceId,
      instruction: 'Requires crm.renewals_due toolset',
    });
    expect(missingToolset).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        code: 'device_toolset_missing',
        missingToolsets: ['crm.renewals_due'],
      },
    });

    // Zero tasks were dispatched or started across all refused operations.
    expect((await h.cloud.listTaskAttempts(TENANT_A, { limit: 20 })).attempts).toHaveLength(0);
    expect(fullDevice.adapter.startedTaskIds).toHaveLength(0);
    expect(restrictedDevice.adapter.startedTaskIds).toHaveLength(0);
    expect(noToolsetDevice.adapter.startedTaskIds).toHaveLength(0);
  }, 25_000);
});
