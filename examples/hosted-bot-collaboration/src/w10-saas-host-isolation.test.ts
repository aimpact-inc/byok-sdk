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
  createInProcessMailboxWake,
  fullCapabilityDeclaration,
  tenantId,
  type ByokCloud,
  type TenantId,
} from '@byok-sdk/cloud';
import { createSqliteByokCloud } from '../../../packages/server/src/__tests__/cloud/support/sqlite-cloud';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitForReady } from '../../basic/goal-btw.test-support';
import { inspectOperation, logicalId, type Operation } from '@byok-sdk/protocol/extension-preview';
import {
  SaasHostRefusalError,
  createExperimentalSaasHost,
  createProcessLocalSaasHostStore,
  operationDigest,
  operationKey,
  type DesensitizedTenantAccount,
  type ExperimentalSaasHost,
  type SaasHostAccountLookup,
  type SaasHostAccountPort,
  type SaasHostCapability,
  type SaasHostStore,
} from '@byok-sdk/cloud/experimental/saas-host';
import { renewals } from '../../desktop-bot-app/extensions/starter';

// The desktop starter's own operation. This Host adds only its requirements.
const RENEWALS: SaasHostCapability = {
  operation: renewals,
  requirements: {
    account: true,
    deviceCapabilities: [
      'agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session', 'toolset-selection',
    ],
    harnessCapabilities: { mcpToolsets: true },
  },
};
const RENEWALS_ID = operationKey(renewals);
const RENEWALS_RESULT_CONTRACT = 'example.renewals-due.v1';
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

const CRM_RENEWALS_RESULT_SCHEMA_WITHOUT_ACCOUNT = {
  type: 'object',
  properties: {
    tenantLabel: { type: 'string' },
    contracts: CRM_RENEWALS_RESULT_SCHEMA.properties.contracts,
  },
  required: ['tenantLabel', 'contracts'],
  additionalProperties: false,
} as const;

const RENEWALS_TERMINAL_PROJECTION = {
  mode: 'result-document' as const,
  contract: RENEWALS_RESULT_CONTRACT,
  schema: CRM_RENEWALS_RESULT_SCHEMA,
};

const REPORT_PRINT_PDF = {
  extensionId: 'report', id: 'print-pdf', location: 'device', protocol: 'internal', custody: 'none', effect: 'write',
  needs: ['renderer'], recovery: 'confirm',
} as const satisfies Operation;
const FEISHU_SAVE = {
  extensionId: 'feishu', id: 'save', location: 'device', protocol: 'cli', custody: 'device', effect: 'write',
  needs: ['cli', 'filesystem'], recovery: 'confirm',
} as const satisfies Operation;
const DINGTALK_CONNECT = {
  extensionId: 'dingtalk', id: 'connect', location: 'device', protocol: 'cli', custody: 'device', effect: 'write',
  needs: [], recovery: 'confirm',
} as const satisfies Operation;
const WRITE_CRM_MUTATE = {
  extensionId: renewals.extensionId, id: 'update_renewal', location: 'device', protocol: 'mcp', custody: 'none', effect: 'write',
  needs: ['runtime'], recovery: 'confirm',
} as const satisfies Operation;

/**
 * Example-owned tenant account & credential registry.
 * Credentials stay strictly inside this Host-local fixture; only the desensitized
 * `SaasHostAccountPort` projection is handed to `@byok-sdk/cloud/experimental/saas-host`.
 */
class ExampleHostAccountStore {
  readonly #accounts = new Map<TenantId, Map<string, DesensitizedTenantAccount>>();
  readonly #owners = new Map<string, TenantId>();
  readonly #credentials = new Map<string, string>();

  bindAccount(
    tenant: TenantId,
    input: {
      readonly accountId: string;
      readonly declarationId: string;
      readonly accountLabel: string;
      readonly credentialRef: string;
      readonly status?: DesensitizedTenantAccount['status'];
    },
  ): DesensitizedTenantAccount {
    if (!logicalId(input.accountId)) {
      throw new SaasHostRefusalError('invalid_capability_declaration', 'Account id must be a logical identifier.');
    }
    if (typeof input.accountLabel !== 'string' || input.accountLabel.length === 0 || input.accountLabel !== input.accountLabel.trim()) {
      throw new SaasHostRefusalError('invalid_capability_declaration', 'Account label must be a non-empty trimmed string.');
    }
    const existingOwner = this.#owners.get(input.accountId);
    if (existingOwner !== undefined && existingOwner !== tenant) {
      throw new SaasHostRefusalError('cross_tenant_access_denied', `Account ${input.accountId} is owned by another tenant.`);
    }
    const record: DesensitizedTenantAccount = Object.freeze({
      accountId: input.accountId,
      tenantId: tenant,
      declarationId: input.declarationId,
      accountLabel: input.accountLabel,
      status: input.status ?? 'active',
    });
    let tenantMap = this.#accounts.get(tenant);
    if (!tenantMap) {
      tenantMap = new Map();
      this.#accounts.set(tenant, tenantMap);
    }
    tenantMap.set(record.accountId, record);
    this.#owners.set(record.accountId, tenant);
    this.#credentials.set(`${tenant}\0${record.accountId}`, input.credentialRef);
    return record;
  }

  revokeAccount(tenant: TenantId, accountId: string): void {
    const owner = this.#owners.get(accountId);
    if (owner !== undefined && owner !== tenant) {
      throw new SaasHostRefusalError('cross_tenant_access_denied', `Tenant ${tenant} cannot revoke another tenant's account.`);
    }
    const existing = this.#accounts.get(tenant)?.get(accountId);
    if (!existing) {
      throw new SaasHostRefusalError('tenant_account_missing', `Account ${accountId} does not exist in tenant ${tenant}.`);
    }
    this.#accounts.get(tenant)!.set(accountId, Object.freeze({ ...existing, status: 'revoked' }));
    this.#credentials.delete(`${tenant}\0${accountId}`);
  }

  resolvePrivateCredential(tenant: TenantId, accountId: string): string {
    const owner = this.#owners.get(accountId);
    if (owner !== undefined && owner !== tenant) {
      throw new SaasHostRefusalError('cross_tenant_access_denied', `Tenant ${tenant} cannot access account ${accountId}.`);
    }
    const record = this.#accounts.get(tenant)?.get(accountId);
    if (!record) {
      throw new SaasHostRefusalError('tenant_account_missing', `Account ${accountId} is not bound in tenant ${tenant}.`);
    }
    if (record.status !== 'active') {
      throw new SaasHostRefusalError('tenant_account_unavailable', `Account ${accountId} in tenant ${tenant} is ${record.status}.`);
    }
    const secret = this.#credentials.get(`${tenant}\0${accountId}`);
    if (secret === undefined) {
      throw new SaasHostRefusalError('tenant_account_unavailable', `Account ${accountId} has no active credential.`);
    }
    return secret;
  }

  asPort(): SaasHostAccountPort {
    return {
      getAccount: async (tenant: TenantId, accountId: string): Promise<SaasHostAccountLookup> => {
        const owner = this.#owners.get(accountId);
        if (owner !== undefined && owner !== tenant) return { kind: 'cross_tenant' };
        const record = this.#accounts.get(tenant)?.get(accountId);
        if (!record) return { kind: 'missing' };
        return { kind: 'found', account: record };
      },
      listAccounts: async (tenant: TenantId, declarationId?: string): Promise<readonly DesensitizedTenantAccount[]> => {
        const list = [...(this.#accounts.get(tenant)?.values() ?? [])];
        return Object.freeze(declarationId === undefined ? list : list.filter((item) => item.declarationId === declarationId));
      },
    };
  }
}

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
  let exitError: Error | undefined;
  let stderrText = '';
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
  child.on('error', (error) => {
    rejectAll(error);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderrText += chunk.toString('utf8');
  });
  child.on('exit', (code, sig) => {
    const detail = stderrText.trim();
    rejectAll(
      new Error(
        `MCP server exited before answering ${toolName} (code=${String(code)}, signal=${String(sig)})${detail ? `: ${detail}` : ''}`,
      ),
    );
  });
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
      if (signal.aborted) {
        reject(new Error('MCP call aborted'));
        return;
      }
      if (exitError) {
        reject(exitError);
        return;
      }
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
    const mcpResult = await callStdioMcpTool(crmServer, renewals.id, { days: 30 }, this.#abort.signal);
    this.#emit({ type: 'progress', text: `renewals_due fetched ${JSON.stringify(mcpResult)}` });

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

    const submittedDocument = this.input.instruction.includes('[omit-account-label]')
      ? { tenantLabel: mcpResult.tenantLabel, contracts: mcpResult.contracts }
      : mcpResult;
    const resultServer = this.input.mcpServers?.byokagentresult;
    if (resultServer && !('url' in resultServer)) {
      await callStdioMcpTool(resultServer, 'submit_result', submittedDocument, this.#abort.signal);
    }
    this.#emit({ type: 'progress', text: JSON.stringify(submittedDocument) });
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
  readonly host: ExperimentalSaasHost;
  readonly store: SaasHostStore;
  readonly accounts: ExampleHostAccountStore;
  readonly declarations: readonly SaasHostCapability[];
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
  const { cloud, core } = createSqliteByokCloud({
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

  const store = createProcessLocalSaasHostStore();
  const accounts = new ExampleHostAccountStore();
  const declarations: readonly SaasHostCapability[] = [
    RENEWALS,
    { operation: REPORT_PRINT_PDF },
    { operation: FEISHU_SAVE },
    { operation: DINGTALK_CONNECT },
    { operation: WRITE_CRM_MUTATE },
  ];
  const host = createExperimentalSaasHost({
    cloud,
    store,
    accounts: accounts.asPort(),
    egressPolicy: DEFAULT_EGRESS_POLICY,
    declarations,
  });

  const cleanups: Array<() => Promise<void>> = [];

  return {
    cloud,
    host,
    store,
    accounts,
    declarations,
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
                  [renewals.extensionId]: {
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
                        approveTools: [renewals.id],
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
      await daemon.whenCapabilitiesSettled({ signal: AbortSignal.timeout(15_000) });
      await vi.waitFor(async () => {
        const hints = await cloud.listPresence(tenant);
        expect(hints.some((h) => h.deviceId === enrollment.deviceId)).toBe(true);
      }, { timeout: 15_000, interval: 20 });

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
      try {
        await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          if ('closeAllConnections' in server) server.closeAllConnections();
        });
      }
    },
  };
}

describe('W10 Topology H multi-tenant SaaS Host isolation — real paired daemons (#3167, #3218, ADR-0088 D5/D6)', () => {
  const harnesses: SaaSHarness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) {
      await h.close();
    }
  }, 25_000);

  async function bootHarness(): Promise<SaaSHarness> {
    const h = await startTopologyHSaasHarness();
    harnesses.push(h);
    return h;
  }

  async function waitForTaskComplete(cloud: ByokCloud, tenant: TenantId, taskId: string): Promise<void> {
    let unexpectedTerminal: string | undefined;
    await vi.waitFor(async () => {
      const attempt = await cloud.readTaskAttempt(tenant, taskId);
      if (attempt?.status === 'failed' || attempt?.status === 'cancelled') {
        const result = await cloud.readTaskResult(tenant, taskId);
        unexpectedTerminal = `Task ${taskId} ended as ${attempt.status}: ${JSON.stringify(result)}`;
        return;
      }
      expect(attempt?.status).toBe('complete');
    }, { timeout: 20_000, interval: 25 });
    if (unexpectedTerminal !== undefined) throw new Error(unexpectedTerminal);
  }

  it('loads the same operation and digest as a Personal Host and applies its own facts to it', async () => {
    const { needs: _needs, recovery: _recovery, ...binding } = renewals;
    expect(inspectOperation(renewals, {
      ...binding, source: 'user', available: true, enabled: true, environment: ['runtime'], grants: { person: true },
    }).entries.person).toEqual({ visible: true, ready: true });

    const { host } = await bootHarness();
    const inspection = await host.inspectDeclaration(RENEWALS_ID);
    expect(inspection.declaration.operation).toEqual(renewals);
    expect(inspection.digest).toBe(await operationDigest(renewals));
    expect(inspection.environment).toEqual({ supported: true, blockers: [] });

    const deviceCapabilities = ['toolset-selection'];
    const harnessCapabilities = { mcpToolsets: true, approvalInteractive: true };
    const registered = host.registerDeclaration({
      operation: { ...renewals, id: 'caller-edit' }, requirements: { account: true, deviceCapabilities, harnessCapabilities },
    });
    deviceCapabilities.length = 0;
    harnessCapabilities.approvalInteractive = false;
    expect(registered.requirements).toEqual({
      account: true,
      deviceCapabilities: ['toolset-selection'],
      harnessCapabilities: { mcpToolsets: true, approvalInteractive: true },
    });

    const execute = vi.fn(() => 'LEAK_SECRET');
    for (const change of [{ credential: 'LEAK_SECRET' }, { command: 'LEAK_SECRET' }, { get recovery() { return execute(); } }]) {
      const operation = Object.defineProperties({ ...renewals }, Object.getOwnPropertyDescriptors(change)) as Operation;
      expect(() => host.registerDeclaration({ operation })).toThrow(/^Invalid operation preview$/);
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it('enforces two-tenant strict execution, dry-run zero-dispatch, & isolation over real @byok-sdk/cloud and paired device daemons', async () => {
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

    // Tenant A is granted the renewals operation and bound to Tenant A's CRM account (credentials stay in Host).
    await h.host.grantTenantCapability(TENANT_A, RENEWALS_ID);
    h.accounts.bindAccount(TENANT_A, {
      accountId: 'conn-crm-tenant-a',
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      credentialRef: 'crm-secret-alpha-only',
    });

    // Desensitized inspection never exposes credentialRef and keeps Tenant B ungranted.
    const inspectA = await h.host.inspectDeclaration(RENEWALS_ID, TENANT_A);
    const inspectB = await h.host.inspectDeclaration(RENEWALS_ID, TENANT_B);
    expect(inspectA.digest).toBe(await operationDigest(renewals));
    expect(inspectB.digest).toBe(inspectA.digest);
    expect(inspectA.tenant).toMatchObject({
      tenantId: TENANT_A,
      granted: true,
      enabled: true,
      accounts: [{ accountId: 'conn-crm-tenant-a', accountLabel: 'acme-crm', status: 'active' }],
    });
    expect(JSON.stringify(inspectA)).not.toContain('crm-secret-alpha-only');
    expect(inspectB.tenant).toMatchObject({
      tenantId: TENANT_B,
      granted: false,
      enabled: false,
      accounts: [],
    });

    // Dry-run succeeds for Tenant A and refuses for Tenant B with ZERO dispatches, tasks, receipts, or daemon starts.
    const dryRunA = await h.host.dryRunOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceA.deviceId,
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    expect(dryRunA).toMatchObject({
      admitted: true,
      dryRun: true,
      tenant: TENANT_A,
      actor: 'person',
      digest: inspectA.digest,
      account: { accountId: 'conn-crm-tenant-a', accountLabel: 'acme-crm', status: 'active' },
    });
    expect(JSON.stringify(dryRunA)).not.toContain('crm-secret-alpha-only');
    expect((await h.cloud.listTaskAttempts(TENANT_A, { limit: 10 })).attempts).toHaveLength(0);
    expect(await h.host.listTenantReceipts(TENANT_A)).toEqual([]);
    expect(deviceA.adapter.startedTaskIds).toHaveLength(0);

    // 1. Tenant B denied when ungranted: explicit refusal, zero dispatch, zero attempt, zero adapter work.
    const ungrantedB = await h.host.dispatchOperation({
      tenant: TENANT_B,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceB.deviceId,
      instruction: 'Check renewals due for Tenant B',
    });
    expect(ungrantedB).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        tenant: TENANT_B,
        declarationId: RENEWALS_ID,
        code: 'tenant_capability_not_granted',
      },
    });
    expect((await h.cloud.listTaskAttempts(TENANT_B, { limit: 10 })).attempts).toHaveLength(0);
    expect(deviceB.adapter.startedTaskIds).toHaveLength(0);

    // 2. Tenant A allowed: executes real MCP toolset via paired daemon + Host approval + isolated outcome receipt.
    const dispatchA = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceA.deviceId,
      instruction: 'List CRM renewals due within 30 days [require-approval]',
      terminalProjection: {
        mode: 'result-document',
        contract: RENEWALS_RESULT_CONTRACT,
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
    }, { timeout: 20_000, interval: 25 });

    // Cross-tenant isolation WHILE Tenant A's task is active and awaiting approval:
    await expect(h.host.approveTask(TENANT_B, taskIdA)).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'cross_tenant_access_denied',
    });
    await expect(h.host.readTaskState(TENANT_B, taskIdA)).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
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
    }, { timeout: 20_000, interval: 25 });

    const receiptA = await h.host.syncTenantOutcome(TENANT_A, taskIdA);
    expect(receiptA.status).toBe('complete');
    expect(receiptA.accountLabel).toBe('acme-crm');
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
    expect(await h.host.listTenantReceipts(TENANT_B)).toEqual([]);
    expect(await h.cloud.readTaskResult(TENANT_B, taskIdA)).toBeUndefined();
    expect(await h.cloud.readTerminalReceipt(TENANT_B, taskIdA)).toBeUndefined();
    expect(JSON.stringify(await h.cloud.readTaskOffer(TENANT_A, taskIdA))).not.toContain('crm-secret-alpha-only');
    expect(JSON.stringify(receiptA)).not.toContain('crm-secret-alpha-only');

    // 3. Grant Tenant B capability and verify cross-tenant account/device hijacking fails closed.
    await h.host.grantTenantCapability(TENANT_B, RENEWALS_ID);

    // Tenant B missing its own account -> refused before dispatch.
    const missingAccountB = await h.host.dispatchOperation({
      tenant: TENANT_B,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceB.deviceId,
      instruction: 'List CRM renewals due for Tenant B',
    });
    expect(missingAccountB).toMatchObject({
      dispatched: false,
      refusal: { code: 'tenant_account_missing' },
    });

    // Cross-tenant account theft / replay fails closed.
    expect(() =>
      h.accounts.bindAccount(TENANT_B, {
        accountId: 'conn-crm-tenant-a',
        declarationId: RENEWALS_ID,
        accountLabel: 'Hijacked',
        credentialRef: 'hijack',
      }),
    ).toThrow(SaasHostRefusalError);
    expect(() => h.accounts.resolvePrivateCredential(TENANT_B, 'conn-crm-tenant-a')).toThrow(SaasHostRefusalError);
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_B,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: deviceB.deviceId,
        accountId: 'conn-crm-tenant-a',
        instruction: 'Use Tenant A account',
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'cross_tenant_access_denied' },
    });

    // Cross-tenant device targeting fails closed in both SaaS Host and raw @byok-sdk/cloud.
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_B,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: deviceA.deviceId,
        instruction: 'Target Tenant A device from Tenant B',
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'tenant_account_missing' },
    });

    // Bind Tenant B's own isolated CRM account and verify Tenant B cannot target deviceA even with its own account!
    h.accounts.bindAccount(TENANT_B, {
      accountId: 'conn-crm-tenant-b',
      declarationId: RENEWALS_ID,
      accountLabel: 'beta-crm',
      credentialRef: 'crm-secret-beta-only',
    });
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_B,
        actor: 'person',
        declarationId: RENEWALS_ID,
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
        actor: 'person',
        taskId: taskIdA,
        declarationId: RENEWALS_ID,
        deviceId: deviceB.deviceId,
        instruction: 'Replay Tenant A taskId under Tenant B',
        terminalProjection: RENEWALS_TERMINAL_PROJECTION,
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'cross_tenant_access_denied' },
    });

    // Actor-scoped grant & disabled grant refuse before dispatch.
    await h.host.grantTenantCapability(TENANT_B, RENEWALS_ID, { enabled: false });
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_B,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: deviceB.deviceId,
        instruction: 'Disabled grant must refuse',
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'tenant_capability_disabled' },
    });
    await h.host.grantTenantCapability(TENANT_B, RENEWALS_ID, { enabled: true, allowedActors: ['person'] });
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_B,
        actor: 'routine',
        declarationId: RENEWALS_ID,
        deviceId: deviceB.deviceId,
        instruction: 'Ungranted actor must refuse',
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'tenant_capability_not_granted' },
    });

    // 4. Tenant B executes with its own account and paired device daemon: strictly isolated outcomes.
    const dispatchB = await h.host.dispatchOperation({
      tenant: TENANT_B,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceB.deviceId,
      instruction: 'List CRM renewals due within 30 days',
      terminalProjection: {
        mode: 'result-document',
        contract: RENEWALS_RESULT_CONTRACT,
        schema: CRM_RENEWALS_RESULT_SCHEMA,
      },
    });
    expect(dispatchB.dispatched).toBe(true);
    if (!dispatchB.dispatched) throw new Error('expected dispatchB to succeed');
    const taskIdB = dispatchB.taskId;

    await vi.waitFor(async () => {
      expect((await h.cloud.readTaskAttempt(TENANT_B, taskIdB))?.status).toBe('complete');
    }, { timeout: 20_000, interval: 25 });

    const receiptB = await h.host.syncTenantOutcome(TENANT_B, taskIdB);
    expect(receiptB.status).toBe('complete');
    expect(receiptB.accountLabel).toBe('beta-crm');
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
    expect(h.accounts.resolvePrivateCredential(TENANT_A, 'conn-crm-tenant-a')).toBe('crm-secret-alpha-only');
    expect(h.accounts.resolvePrivateCredential(TENANT_B, 'conn-crm-tenant-b')).toBe('crm-secret-beta-only');

    // Revoking Tenant B's account and device stops Tenant B without affecting Tenant A.
    h.accounts.revokeAccount(TENANT_B, 'conn-crm-tenant-b');
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_B,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: deviceB.deviceId,
        instruction: 'Should fail after account revoke',
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'tenant_account_unavailable' },
    });
    await h.cloud.revokeDevice(TENANT_B, deviceB.deviceId);
    expect((await h.cloud.listDevices(TENANT_A)).map((d) => d.deviceId)).toEqual([deviceA.deviceId]);
    expect(await h.host.listTenantReceipts(TENANT_A)).toHaveLength(1);
    expect(await h.host.listTenantReceipts(TENANT_B)).toHaveLength(1);
  }, 45_000);

  it('refuses write operations, ADR-0088 D6 unsupported Topology H environment dependencies, and device capability/toolset mismatches before dispatch', async () => {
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
    // Device 3: adapter supports mcpToolsets, but device has NOT configured the renewals toolset.
    const noToolsetDevice = await h.pairDevice(TENANT_A, {
      deviceName: 'headless-daemon-no-toolset',
      configureCrmToolset: false,
      capabilities: { steer: false, resume: true, mcpToolsets: true, approvalInteractive: false },
    });

    await h.host.grantTenantCapability(TENANT_A, RENEWALS_ID);
    await h.host.grantTenantCapability(TENANT_A, operationKey(REPORT_PRINT_PDF));
    await h.host.grantTenantCapability(TENANT_A, operationKey(FEISHU_SAVE));
    await h.host.grantTenantCapability(TENANT_A, operationKey(DINGTALK_CONNECT));
    await h.host.grantTenantCapability(TENANT_A, operationKey(WRITE_CRM_MUTATE));
    h.accounts.bindAccount(TENANT_A, {
      accountId: 'conn-crm-env',
      declarationId: RENEWALS_ID,
      accountLabel: 'Acme CRM',
      credentialRef: 'crm-secret-env',
    });

    // 0. Write operation on MCP runtime is refused deterministically before dispatch.
    const writeInspect = await h.host.inspectDeclaration(operationKey(WRITE_CRM_MUTATE), TENANT_A);
    expect(writeInspect.environment.supported).toBe(false);
    expect(writeInspect.environment.blockers[0]).toMatchObject({
      code: 'write_operation_unsupported',
      resolver: 'operator',
    });
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: operationKey(WRITE_CRM_MUTATE),
        deviceId: fullDevice.deviceId,
        instruction: 'Attempt write MCP operation',
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        code: 'write_operation_unsupported',
      },
    });

    // 1. ADR-0088 D6: desktop-renderer (e.g., local print-PDF) is refused deterministically before dispatch.
    const printPdfInspection = await h.host.inspectDeclaration(operationKey(REPORT_PRINT_PDF), TENANT_A);
    expect(printPdfInspection.environment.supported).toBe(false);
    expect(printPdfInspection.environment.blockers[0]).toMatchObject({
      code: 'environment_dependency_desktop_renderer_unsupported',
      dependency: 'renderer',
      resolver: 'owner',
    });
    const printPdfResult = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: operationKey(REPORT_PRINT_PDF),
      deviceId: fullDevice.deviceId,
      instruction: 'Print local PDF',
    });
    expect(printPdfResult).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        code: 'environment_dependency_desktop_renderer_unsupported',
        missingDependencies: ['renderer'],
      },
    });

    // 2. ADR-0088 D6: device-local CLI login (Feishu / DingTalk CLI) is refused deterministically before dispatch.
    const feishuResult = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: operationKey(FEISHU_SAVE),
      deviceId: fullDevice.deviceId,
      instruction: 'Save report via local feishu CLI',
    });
    expect(feishuResult).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        code: 'environment_dependency_local_cli_unsupported',
        missingDependencies: ['cli', 'filesystem'],
      },
    });
    const dingtalkResult = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: operationKey(DINGTALK_CONNECT),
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
      actor: 'person',
      declarationId: RENEWALS_ID,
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
      actor: 'person',
      declarationId: RENEWALS_ID,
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
          requiredToolsets: [renewals.extensionId],
          egressPolicy: DEFAULT_EGRESS_POLICY,
          terminalProjection: { mode: 'none' },
        },
      }),
    ).rejects.toMatchObject({ name: 'ByokCloudError', code: 'agent_capability_missing' });
    expect(await h.cloud.readTaskAttempt(TENANT_A, 'direct-cloud-missing-cap')).toBeUndefined();

    // 4. Harness capability mismatch: interactive approval required on harness with approvalInteractive: false.
    const interactiveDecl = h.host.registerDeclaration({
      operation: { ...renewals, id: 'interactive-review', recovery: 'confirm' },
      requirements: {
        account: true,
        deviceCapabilities: ['agent-home-contract', 'toolset-selection'],
        harnessCapabilities: { mcpToolsets: true, approvalInteractive: true },
      },
    });
    await h.host.grantTenantCapability(TENANT_A, interactiveDecl.id);
    h.accounts.bindAccount(TENANT_A, {
      accountId: 'conn-crm-interactive',
      declarationId: interactiveDecl.id,
      accountLabel: 'Acme CRM',
      credentialRef: 'crm-secret-interactive',
    });
    const harnessMismatch = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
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
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: noToolsetDevice.deviceId,
      instruction: 'Requires the renewals toolset',
    });
    expect(missingToolset).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        code: 'device_toolset_missing',
        missingToolsets: [renewals.extensionId],
      },
    });

    // Zero tasks were dispatched or started across all refused operations.
    expect((await h.cloud.listTaskAttempts(TENANT_A, { limit: 20 })).attempts).toHaveLength(0);
    expect(fullDevice.adapter.startedTaskIds).toHaveLength(0);
    expect(restrictedDevice.adapter.startedTaskIds).toHaveLength(0);
    expect(noToolsetDevice.adapter.startedTaskIds).toHaveLength(0);
  }, 45_000);

  it('enforces tenant account and executed account consistency on dispatch and outcome reconciliation', async () => {
    const h = await bootHarness();
    const TENANT_A = tenantId('tenant-a');

    const deviceA = await h.pairDevice(TENANT_A, {
      deviceName: 'tenant-a-account-check-device',
      tenantLabel: 'tenant-a',
      accountLabel: 'acme-crm',
    });
    const wrongAccountDevice = await h.pairDevice(TENANT_A, {
      deviceName: 'tenant-a-wrong-account-device',
      tenantLabel: 'tenant-a',
      accountLabel: 'beta-crm',
    });

    await h.host.grantTenantCapability(TENANT_A, RENEWALS_ID);

    // 1. Blank or untrimmed accountLabel fails closed at account binding.
    for (const invalidAccount of ['', '   ', ' acme-crm', 'acme-crm ']) {
      expect(() =>
        h.accounts.bindAccount(TENANT_A, {
          accountId: 'conn-crm-invalid',
          declarationId: RENEWALS_ID,
          accountLabel: invalidAccount,
          credentialRef: 'secret-invalid',
        }),
      ).toThrow(SaasHostRefusalError);
    }

    h.accounts.bindAccount(TENANT_A, {
      accountId: 'conn-crm-tenant-a',
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      credentialRef: 'secret-crm-a',
    });

    // 2. Account-bound dispatch without result-document projection refuses before dispatch.
    const missingProjection = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceA.deviceId,
      instruction: 'Must refuse account-bound dispatch without result-document',
    });
    expect(missingProjection).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        code: 'tenant_account_unverified',
      },
    });
    expect((await h.cloud.listTaskAttempts(TENANT_A, { limit: 10 })).attempts).toHaveLength(0);
    expect(deviceA.adapter.startedTaskIds).toEqual([]);

    // 3. Mismatched device toolset account fails closed in syncTenantOutcome without accepting the receipt.
    const mismatchDispatch = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: wrongAccountDevice.deviceId,
      instruction: 'List renewals on misconfigured device toolset account',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    if (!mismatchDispatch.dispatched) throw new Error('expected mismatchDispatch to be offered');
    await vi.waitFor(async () => {
      expect((await h.cloud.readTaskAttempt(TENANT_A, mismatchDispatch.taskId))?.status).toBe('complete');
    }, { timeout: 20_000, interval: 25 });

    await expect(h.host.syncTenantOutcome(TENANT_A, mismatchDispatch.taskId)).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'tenant_account_mismatch',
      details: {
        taskId: mismatchDispatch.taskId,
        accountId: 'conn-crm-tenant-a',
        expectedAccount: 'acme-crm',
        actualAccount: 'beta-crm',
      },
    });
    // Repeat sync remains fail-closed and receipt never becomes complete or stores mismatched output.
    await expect(h.host.syncTenantOutcome(TENANT_A, mismatchDispatch.taskId)).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'tenant_account_mismatch',
    });
    const receiptsAfterMismatch = await h.host.listTenantReceipts(TENANT_A);
    expect(receiptsAfterMismatch).toMatchObject([
      {
        taskId: mismatchDispatch.taskId,
        accountId: 'conn-crm-tenant-a',
        accountLabel: 'acme-crm',
        status: 'offered',
      },
    ]);
    expect(receiptsAfterMismatch[0]?.result).toBeUndefined();

    // 4. Completed document omitting accountLabel fails closed as unverified.
    const unverifiedDispatch = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceA.deviceId,
      instruction: 'List renewals [omit-account-label]',
      terminalProjection: {
        mode: 'result-document',
        contract: `${RENEWALS_RESULT_CONTRACT}.no-account`,
        schema: CRM_RENEWALS_RESULT_SCHEMA_WITHOUT_ACCOUNT,
      },
    });
    if (!unverifiedDispatch.dispatched) throw new Error('expected unverifiedDispatch to be offered');
    await vi.waitFor(async () => {
      expect((await h.cloud.readTaskAttempt(TENANT_A, unverifiedDispatch.taskId))?.status).toBe('complete');
    }, { timeout: 20_000, interval: 25 });

    await expect(h.host.syncTenantOutcome(TENANT_A, unverifiedDispatch.taskId)).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'tenant_account_unverified',
      details: {
        taskId: unverifiedDispatch.taskId,
        accountId: 'conn-crm-tenant-a',
        expectedAccount: 'acme-crm',
      },
    });
    const unverifiedReceipt = (await h.host.listTenantReceipts(TENANT_A)).find((r) => r.taskId === unverifiedDispatch.taskId);
    expect(unverifiedReceipt).toMatchObject({ status: 'offered', accountLabel: 'acme-crm' });
    expect(unverifiedReceipt?.result).toBeUndefined();

    // 5. Matching account succeeds, then rebinding account to a new label rejects stale device account (ADR-0088 D3).
    const matchedDispatch = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceA.deviceId,
      instruction: 'List renewals with matching account',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    if (!matchedDispatch.dispatched) throw new Error('expected matchedDispatch to succeed');
    await vi.waitFor(async () => {
      expect((await h.cloud.readTaskAttempt(TENANT_A, matchedDispatch.taskId))?.status).toBe('complete');
    }, { timeout: 20_000, interval: 25 });

    const matchedReceipt = await h.host.syncTenantOutcome(TENANT_A, matchedDispatch.taskId);
    expect(matchedReceipt).toMatchObject({
      taskId: matchedDispatch.taskId,
      accountId: 'conn-crm-tenant-a',
      accountLabel: 'acme-crm',
      status: 'complete',
    });

    h.accounts.bindAccount(TENANT_A, {
      accountId: 'conn-crm-tenant-a',
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm-v2',
      credentialRef: 'secret-crm-a-v2',
    });
    const postRebindDispatch = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceA.deviceId,
      instruction: 'List renewals after tenant account switch while device still uses acme-crm',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    if (!postRebindDispatch.dispatched) throw new Error('expected postRebindDispatch to be offered');
    await vi.waitFor(async () => {
      expect((await h.cloud.readTaskAttempt(TENANT_A, postRebindDispatch.taskId))?.status).toBe('complete');
    }, { timeout: 20_000, interval: 25 });

    await expect(h.host.syncTenantOutcome(TENANT_A, postRebindDispatch.taskId)).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'tenant_account_mismatch',
      details: {
        taskId: postRebindDispatch.taskId,
        accountId: 'conn-crm-tenant-a',
        expectedAccount: 'acme-crm-v2',
        actualAccount: 'acme-crm',
      },
    });
    // Historical receipt keeps its original accountLabel untouched.
    expect(await h.host.listTenantReceipts(TENANT_A)).toContainEqual(matchedReceipt);
  }, 45_000);

  it('enforces capability grant, account, and device revocation while preserving prior receipts and leaving Tenant C unaffected', async () => {
    const h = await bootHarness();
    const TENANT_A = tenantId('tenant-a');
    const TENANT_C = tenantId('tenant-c');

    const deviceA = await h.pairDevice(TENANT_A, {
      deviceName: 'tenant-a-revoke-device',
      tenantLabel: 'tenant-a',
      accountLabel: 'acme-crm',
    });
    const deviceC = await h.pairDevice(TENANT_C, {
      deviceName: 'tenant-c-independent-device',
      tenantLabel: 'tenant-c',
      accountLabel: 'gamma-crm',
    });

    await h.host.grantTenantCapability(TENANT_A, RENEWALS_ID);
    h.accounts.bindAccount(TENANT_A, {
      accountId: 'conn-crm-tenant-a',
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      credentialRef: 'secret-crm-a',
    });
    await h.host.grantTenantCapability(TENANT_C, RENEWALS_ID);
    h.accounts.bindAccount(TENANT_C, {
      accountId: 'conn-crm-tenant-c',
      declarationId: RENEWALS_ID,
      accountLabel: 'gamma-crm',
      credentialRef: 'secret-crm-c',
    });

    // Record an initial completed receipt for both Tenant A and Tenant C.
    const initialA = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceA.deviceId,
      instruction: 'Initial Tenant A CRM read',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    if (!initialA.dispatched) throw new Error('expected initialA dispatch to succeed');
    await waitForTaskComplete(h.cloud, TENANT_A, initialA.taskId);

    const initialC = await h.host.dispatchOperation({
      tenant: TENANT_C,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceC.deviceId,
      instruction: 'Initial Tenant C CRM read',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    if (!initialC.dispatched) throw new Error('expected initialC dispatch to succeed');
    await waitForTaskComplete(h.cloud, TENANT_C, initialC.taskId);

    const receiptAInitial = await h.host.syncTenantOutcome(TENANT_A, initialA.taskId);
    const receiptCInitial = await h.host.syncTenantOutcome(TENANT_C, initialC.taskId);
    expect(receiptAInitial.status).toBe('complete');
    expect(receiptCInitial.status).toBe('complete');

    // 1. Disable Tenant A's capability grant -> immediate tenant_capability_disabled refusal, prior receipt kept, Tenant C unaffected.
    await h.host.grantTenantCapability(TENANT_A, RENEWALS_ID, { enabled: false });
    expect((await h.host.inspectDeclaration(RENEWALS_ID, TENANT_A)).tenant).toMatchObject({
      granted: true,
      enabled: false,
    });
    const disabledDispatch = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceA.deviceId,
      instruction: 'Must refuse when capability disabled',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    expect(disabledDispatch).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        tenant: TENANT_A,
        code: 'tenant_capability_disabled',
      },
    });
    expect((await h.cloud.listTaskAttempts(TENANT_A, { limit: 10 })).attempts).toHaveLength(1);
    expect(deviceA.adapter.startedTaskIds).toEqual([initialA.taskId]);
    expect(await h.host.listTenantReceipts(TENANT_A)).toEqual([receiptAInitial]);

    // Tenant C remains unaffected.
    const cAfterGrantDisable = await h.host.dispatchOperation({
      tenant: TENANT_C,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceC.deviceId,
      instruction: 'Tenant C continues after Tenant A grant disabled',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    expect(cAfterGrantDisable.dispatched).toBe(true);
    if (!cAfterGrantDisable.dispatched) throw new Error('expected Tenant C dispatch to succeed');
    await vi.waitFor(async () => {
      expect((await h.cloud.readTaskAttempt(TENANT_C, cAfterGrantDisable.taskId))?.status).toBe('complete');
    }, { timeout: 20_000, interval: 25 });
    await h.host.syncTenantOutcome(TENANT_C, cAfterGrantDisable.taskId);

    // 2. Make Tenant A's account unavailable (disabled, then revoked) -> immediate tenant_account_unavailable refusal.
    await h.host.grantTenantCapability(TENANT_A, RENEWALS_ID, { enabled: true });
    h.accounts.bindAccount(TENANT_A, {
      accountId: 'conn-crm-tenant-a',
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      credentialRef: 'secret-crm-a',
      status: 'disabled',
    });
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: deviceA.deviceId,
        instruction: 'Must refuse with disabled account',
        terminalProjection: RENEWALS_TERMINAL_PROJECTION,
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'tenant_account_unavailable' },
    });
    expect(() => h.accounts.resolvePrivateCredential(TENANT_A, 'conn-crm-tenant-a')).toThrow(SaasHostRefusalError);

    h.accounts.revokeAccount(TENANT_A, 'conn-crm-tenant-a');
    expect(
      await h.host.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: deviceA.deviceId,
        accountId: 'conn-crm-tenant-a',
        instruction: 'Must refuse with revoked account',
        terminalProjection: RENEWALS_TERMINAL_PROJECTION,
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: { code: 'tenant_account_unavailable' },
    });
    expect((await h.cloud.listTaskAttempts(TENANT_A, { limit: 10 })).attempts).toHaveLength(1);
    expect(await h.host.listTenantReceipts(TENANT_A)).toEqual([receiptAInitial]);
    expect(h.accounts.resolvePrivateCredential(TENANT_C, 'conn-crm-tenant-c')).toBe('secret-crm-c');

    // 3. Rebind an active account for Tenant A and verify device revocation (`device_revoked` & cloud device retirement).
    h.accounts.bindAccount(TENANT_A, {
      accountId: 'conn-crm-tenant-a-rebound',
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      credentialRef: 'secret-crm-a-rebound',
      status: 'active',
    });

    // Verify explicit `device_revoked` admission refusal when cloud directory flags `device.revoked: true`.
    const softRevokedCloud: ByokCloud = {
      ...h.cloud,
      async listDevices(tenant) {
        const list = await h.cloud.listDevices(tenant);
        return tenant === TENANT_A ? list.map((d) => ({ ...d, revoked: true })) : list;
      },
    };
    const softRevokedAccounts = new ExampleHostAccountStore();
    softRevokedAccounts.bindAccount(TENANT_A, {
      accountId: 'conn-crm-soft-check',
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      credentialRef: 'secret-soft-check',
    });
    const softRevokedHost = createExperimentalSaasHost({
      cloud: softRevokedCloud,
      accounts: softRevokedAccounts.asPort(),
      egressPolicy: DEFAULT_EGRESS_POLICY,
      declarations: [RENEWALS],
    });
    await softRevokedHost.grantTenantCapability(TENANT_A, RENEWALS_ID);
    expect(
      await softRevokedHost.dispatchOperation({
        tenant: TENANT_A,
        actor: 'person',
        declarationId: RENEWALS_ID,
        deviceId: deviceA.deviceId,
        instruction: 'Must refuse soft-revoked device',
        terminalProjection: RENEWALS_TERMINAL_PROJECTION,
      }),
    ).toMatchObject({
      dispatched: false,
      refusal: {
        admitted: false,
        tenant: TENANT_A,
        code: 'device_revoked',
      },
    });
    expect((await h.cloud.listTaskAttempts(TENANT_A, { limit: 10 })).attempts).toHaveLength(1);

    // Now revoke Tenant A's device on real @byok-sdk/cloud while an active task is awaiting approval.
    const inflightA = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceA.deviceId,
      accountId: 'conn-crm-tenant-a-rebound',
      instruction: 'In-flight task before device revocation [require-approval]',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    if (!inflightA.dispatched) throw new Error('expected inflightA dispatch to succeed');
    await vi.waitFor(async () => {
      const state = await h.host.readTaskState(TENANT_A, inflightA.taskId);
      expect(state.approvals?.entries.some((e) => e.event.type === 'approval_requested')).toBe(true);
    }, { timeout: 20_000, interval: 25 });

    await h.cloud.revokeDevice(TENANT_A, deviceA.deviceId);
    expect(await h.cloud.listDevices(TENANT_A)).toEqual([]);

    // Active task is settled as cancelled with terminalCause `device_revoked`, and prior receipt remains intact.
    const inflightAttempt = await h.cloud.readTaskAttempt(TENANT_A, inflightA.taskId);
    expect(inflightAttempt).toMatchObject({ status: 'cancelled', terminalCause: 'device_revoked' });
    const inflightReceipt = await h.host.syncTenantOutcome(TENANT_A, inflightA.taskId);
    expect(inflightReceipt).toMatchObject({
      tenantId: TENANT_A,
      taskId: inflightA.taskId,
      accountId: 'conn-crm-tenant-a-rebound',
      accountLabel: 'acme-crm',
      status: 'cancelled',
      result: { state: 'cancelled', terminalCause: 'device_revoked' },
    });

    // Subsequent dispatch on the revoked device is refused immediately.
    const afterDeviceRevoke = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceA.deviceId,
      accountId: 'conn-crm-tenant-a-rebound',
      instruction: 'Must fail after device revocation',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    expect(afterDeviceRevoke).toMatchObject({
      dispatched: false,
      refusal: { code: 'device_not_found_in_tenant' },
    });
    expect((await h.cloud.listTaskAttempts(TENANT_A, { limit: 10 })).attempts).toHaveLength(2);
    expect(deviceA.adapter.startedTaskIds).toEqual([initialA.taskId, inflightA.taskId]);
    expect(await h.host.listTenantReceipts(TENANT_A)).toHaveLength(2);
    expect(await h.host.listTenantReceipts(TENANT_A)).toContainEqual(receiptAInitial);

    // Independent Tenant C remains completely operational.
    expect((await h.cloud.listDevices(TENANT_C)).map((d) => d.deviceId)).toEqual([deviceC.deviceId]);
    const finalC = await h.host.dispatchOperation({
      tenant: TENANT_C,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceC.deviceId,
      instruction: 'Tenant C unaffected after Tenant A full revocation',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    expect(finalC.dispatched).toBe(true);
    if (!finalC.dispatched) throw new Error('expected finalC dispatch to succeed');
    await vi.waitFor(async () => {
      expect((await h.cloud.readTaskAttempt(TENANT_C, finalC.taskId))?.status).toBe('complete');
    }, { timeout: 20_000, interval: 25 });
    const receiptCFinal = await h.host.syncTenantOutcome(TENANT_C, finalC.taskId);
    expect(receiptCFinal.status).toBe('complete');
    expect(await h.host.listTenantReceipts(TENANT_C)).toHaveLength(3);
  }, 45_000);

  it('cancels an active Topology H task with cross-tenant isolation and settles terminal cancelled state', async () => {
    const h = await bootHarness();
    const TENANT_A = tenantId('tenant-a');
    const TENANT_B = tenantId('tenant-b');

    const deviceA = await h.pairDevice(TENANT_A, {
      deviceName: 'tenant-a-cancel-device',
      tenantLabel: 'tenant-a',
      accountLabel: 'acme-crm',
    });
    await h.pairDevice(TENANT_B, {
      deviceName: 'tenant-b-observer-device',
      tenantLabel: 'tenant-b',
      accountLabel: 'beta-crm',
    });

    await h.host.grantTenantCapability(TENANT_A, RENEWALS_ID);
    h.accounts.bindAccount(TENANT_A, {
      accountId: 'conn-crm-tenant-a',
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      credentialRef: 'secret-crm-a',
    });

    const dispatchA = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceA.deviceId,
      instruction: 'List CRM renewals due [require-approval]',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    if (!dispatchA.dispatched) throw new Error('expected dispatchA to succeed');
    const taskIdA = dispatchA.taskId;

    // Wait until the task is actively claimed, running, and awaiting approval on deviceA.
    await vi.waitFor(async () => {
      const state = await h.host.readTaskState(TENANT_A, taskIdA);
      expect(state.attempt?.status).toBe('running');
      expect(state.approvals?.entries.some((e) => e.event.type === 'approval_requested')).toBe(true);
    }, { timeout: 20_000, interval: 25 });
    expect(deviceA.adapter.startedTaskIds).toEqual([taskIdA]);

    // Cross-tenant cancellation and inspection fail closed while active.
    await expect(h.host.cancelTask(TENANT_B, taskIdA, 'cross-tenant cancel')).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'cross_tenant_access_denied',
    });
    await expect(h.cloud.cancelTask(TENANT_B, taskIdA, 'direct cloud cross-tenant cancel')).rejects.toMatchObject({
      name: 'ByokCloudError',
      code: 'task_not_found',
    });
    await expect(h.host.syncTenantOutcome(TENANT_B, taskIdA)).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'cross_tenant_access_denied',
    });
    expect((await h.cloud.readTaskAttempt(TENANT_A, taskIdA))?.status).toBe('running');

    // Tenant A cancels the active task.
    const cancelAck = await h.host.cancelTask(TENANT_A, taskIdA, 'operator cancelled active task');
    expect(cancelAck).toMatchObject({
      taskId: taskIdA,
      status: 'cancel_requested',
      cancellation: { reason: 'operator cancelled active task' },
    });

    await vi.waitFor(async () => {
      const attempt = await h.cloud.readTaskAttempt(TENANT_A, taskIdA);
      expect(attempt?.status).toBe('cancelled');
    }, { timeout: 20_000, interval: 25 });

    // Authoritative terminal cancelled result and idempotent repeat cancellation/reconciliation.
    const terminalResult = await h.cloud.readTaskResult(TENANT_A, taskIdA);
    expect(terminalResult).toMatchObject({
      taskId: taskIdA,
      state: 'cancelled',
      reason: 'operator cancelled active task',
    });
    const synced1 = await h.host.syncTenantOutcome(TENANT_A, taskIdA);
    const synced2 = await h.host.syncTenantOutcome(TENANT_A, taskIdA);
    expect(synced1).toMatchObject({
      tenantId: TENANT_A,
      taskId: taskIdA,
      accountId: 'conn-crm-tenant-a',
      accountLabel: 'acme-crm',
      status: 'cancelled',
      result: terminalResult,
    });
    expect(synced2).toEqual(synced1);
    expect(await h.host.cancelTask(TENANT_A, taskIdA, 'ignored repeat cancel reason')).toMatchObject({
      taskId: taskIdA,
      status: 'cancelled',
      cancellation: { reason: 'operator cancelled active task' },
    });

    // Zero re-dispatch and zero cross-tenant access after settlement.
    expect(deviceA.adapter.startedTaskIds).toEqual([taskIdA]);
    expect((await h.cloud.listTaskAttempts(TENANT_A, { limit: 10 })).attempts).toHaveLength(1);
    expect(await h.host.listTenantReceipts(TENANT_B)).toEqual([]);
    expect(await h.cloud.readTaskAttempt(TENANT_B, taskIdA)).toBeUndefined();
    expect(await h.cloud.readTaskResult(TENANT_B, taskIdA)).toBeUndefined();
    await expect(h.host.cancelTask(TENANT_B, taskIdA, 'post-terminal cross-tenant cancel')).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'cross_tenant_access_denied',
    });
  }, 45_000);

  it('reconciles completed Topology H outcomes idempotently via syncTenantOutcome after lost notification and fails closed after in-memory store reset', async () => {
    const h = await bootHarness();
    const TENANT_A = tenantId('tenant-a');
    const TENANT_B = tenantId('tenant-b');

    const deviceA = await h.pairDevice(TENANT_A, {
      deviceName: 'tenant-a-reconcile-device',
      tenantLabel: 'tenant-a',
      accountLabel: 'acme-crm',
    });

    await h.host.grantTenantCapability(TENANT_A, RENEWALS_ID);
    h.accounts.bindAccount(TENANT_A, {
      accountId: 'conn-crm-tenant-a',
      declarationId: RENEWALS_ID,
      accountLabel: 'acme-crm',
      credentialRef: 'secret-crm-a',
    });

    // 1. Dispatch and let device complete on @byok-sdk/cloud without Host polling/updating its receipt (lost notification).
    const dispatch1 = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceA.deviceId,
      instruction: 'List CRM renewals due within 30 days',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    if (!dispatch1.dispatched) throw new Error('expected dispatch1 to succeed');
    const taskId1 = dispatch1.taskId;

    await vi.waitFor(async () => {
      expect((await h.cloud.readTaskAttempt(TENANT_A, taskId1))?.status).toBe('complete');
    }, { timeout: 20_000, interval: 25 });

    // Before syncTenantOutcome, Host receipt still sits at `offered` (lost notification simulation).
    expect(await h.host.listTenantReceipts(TENANT_A)).toMatchObject([
      { tenantId: TENANT_A, taskId: taskId1, accountLabel: 'acme-crm', status: 'offered' },
    ]);

    const expectedDocument = {
      tenantLabel: 'tenant-a',
      accountLabel: 'acme-crm',
      contracts: [
        { contractId: 'ACME-2027-01', customer: 'Acme Logistics', daysLeft: 5, annualSeats: 120 },
        { contractId: 'ACME-2027-02', customer: 'Northstar Freight', daysLeft: 18, annualSeats: 45 },
      ],
    };

    const first = await h.host.syncTenantOutcome(TENANT_A, taskId1);
    const second = await h.host.syncTenantOutcome(TENANT_A, taskId1);
    const [concurrentA, concurrentB] = await Promise.all([
      h.host.syncTenantOutcome(TENANT_A, taskId1),
      h.host.syncTenantOutcome(TENANT_A, taskId1),
    ]);

    expect(first.status).toBe('complete');
    expect(first.accountLabel).toBe('acme-crm');
    expect(first.result?.state).toBe('complete');
    if (first.result?.state !== 'complete') throw new Error('expected complete TerminalResult');
    expect(first.result.document).toEqual(expectedDocument);
    expect(second).toEqual(first);
    expect(concurrentA).toEqual(first);
    expect(concurrentB).toEqual(first);

    // Exactly one attempt, one receipt, and one device dispatch — zero re-dispatch or duplicate attempts.
    expect((await h.cloud.listTaskAttempts(TENANT_A, { limit: 10 })).attempts).toHaveLength(1);
    expect(await h.host.listTenantReceipts(TENANT_A)).toEqual([first]);
    expect(deviceA.adapter.startedTaskIds).toEqual([taskId1]);
    await expect(h.host.syncTenantOutcome(TENANT_B, taskId1)).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'cross_tenant_access_denied',
    });

    // 2. Syncing before completion stays at `offered` without re-dispatching, then settles once complete.
    const dispatch2 = await h.host.dispatchOperation({
      tenant: TENANT_A,
      actor: 'person',
      declarationId: RENEWALS_ID,
      deviceId: deviceA.deviceId,
      instruction: 'List CRM renewals due [require-approval]',
      terminalProjection: RENEWALS_TERMINAL_PROJECTION,
    });
    if (!dispatch2.dispatched) throw new Error('expected dispatch2 to succeed');
    const taskId2 = dispatch2.taskId;

    await vi.waitFor(async () => {
      const state = await h.host.readTaskState(TENANT_A, taskId2);
      expect(state.approvals?.entries.some((e) => e.event.type === 'approval_requested')).toBe(true);
    }, { timeout: 20_000, interval: 25 });

    const preTerminalSync = await h.host.syncTenantOutcome(TENANT_A, taskId2);
    expect(preTerminalSync).toMatchObject({
      tenantId: TENANT_A,
      taskId: taskId2,
      accountLabel: 'acme-crm',
      status: 'offered',
    });
    expect(preTerminalSync.result).toBeUndefined();

    await h.host.approveTask(TENANT_A, taskId2);
    await vi.waitFor(async () => {
      expect((await h.cloud.readTaskAttempt(TENANT_A, taskId2))?.status).toBe('complete');
    }, { timeout: 20_000, interval: 25 });

    const settledA = await h.host.syncTenantOutcome(TENANT_A, taskId2);
    const settledB = await h.host.syncTenantOutcome(TENANT_A, taskId2);
    expect(settledA.status).toBe('complete');
    expect(settledA.accountLabel).toBe('acme-crm');
    if (settledA.result?.state !== 'complete') throw new Error('expected complete TerminalResult for taskId2');
    expect(settledA.result.document).toEqual(expectedDocument);
    expect(settledB).toEqual(settledA);

    expect((await h.cloud.listTaskAttempts(TENANT_A, { limit: 10 })).attempts).toHaveLength(2);
    expect(deviceA.adapter.startedTaskIds).toEqual([taskId1, taskId2]);

    // 3. Resetting the in-memory SaasHostStore MUST fail closed and NEVER claim recovery succeeded or re-dispatch.
    const resetHost = createExperimentalSaasHost({
      cloud: h.cloud,
      store: createProcessLocalSaasHostStore(),
      accounts: h.accounts.asPort(),
      egressPolicy: DEFAULT_EGRESS_POLICY,
      declarations: h.declarations,
    });
    await expect(resetHost.syncTenantOutcome(TENANT_A, taskId1)).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'task_not_found',
    });
    await expect(resetHost.readTaskState(TENANT_A, taskId1)).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'task_not_found',
    });
    await expect(resetHost.cancelTask(TENANT_A, taskId1, 'after memory reset')).rejects.toMatchObject({
      name: 'SaasHostRefusalError',
      code: 'task_not_found',
    });
    expect(await resetHost.listTenantReceipts(TENANT_A)).toEqual([]);
    expect((await h.cloud.listTaskAttempts(TENANT_A, { limit: 10 })).attempts).toHaveLength(2);
    expect(deviceA.adapter.startedTaskIds).toEqual([taskId1, taskId2]);
  }, 45_000);
});
