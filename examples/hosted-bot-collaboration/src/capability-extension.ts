import { randomUUID } from 'node:crypto';
import {
  AgentExecutionInputSchema,
  ByokCloudError,
  isTenantId,
  type ActivityTail,
  type AgentExecutionInput,
  type AgentRef,
  type ApprovalTimelineTail,
  type ApproveTaskOptions,
  type ByokCloud,
  type DeviceRecord,
  type EnqueuedAgentControl,
  type EnqueuedOffer,
  type RejectTaskOptions,
  type TaskAttempt,
  type TaskOfferReadback,
  type TenantId,
  type TerminalResult,
} from '@byok-sdk/cloud';

type PresenceHint = Awaited<ReturnType<ByokCloud['listPresence']>>[number];
type ExecutionTarget = AgentExecutionInput['payload']['target'];
type EgressPolicy = AgentExecutionInput['payload']['egressPolicy'];
type TerminalProjection = AgentExecutionInput['payload']['terminalProjection'];

export const EXECUTION_LOCATIONS = ['device', 'host', 'service'] as const;
export type ExecutionLocation = (typeof EXECUTION_LOCATIONS)[number];

export const CAPABILITY_PROTOCOLS = ['mcp', 'cli', 'http', 'internal'] as const;
export type CapabilityProtocol = (typeof CAPABILITY_PROTOCOLS)[number];

export const ENVIRONMENT_DEPENDENCIES = [
  'runtime',
  'connection',
  'desktop-renderer',
  'local-cli-auth',
  'filesystem',
] as const;
export type EnvironmentDependency = (typeof ENVIRONMENT_DEPENDENCIES)[number];

export const CREDENTIAL_CUSTODIES = ['none', 'device', 'host', 'service'] as const;
export type CredentialCustody = (typeof CREDENTIAL_CUSTODIES)[number];

export const EFFECT_KINDS = ['read', 'write'] as const;
export type EffectKind = (typeof EFFECT_KINDS)[number];

export const RECOVERY_KINDS = ['retry', 'read-back', 'confirm'] as const;
export type RecoveryKind = (typeof RECOVERY_KINDS)[number];

export const CAPABILITY_ACTORS = ['person', 'bot', 'routine'] as const;
export type CapabilityActor = (typeof CAPABILITY_ACTORS)[number];

const LOGICAL_ID_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
const LOGICAL_ID_MAX_LENGTH = 128;

const ALLOWED_DECLARATION_KEYS = new Set([
  'schema',
  'id',
  'domain',
  'description',
  'executionLocation',
  'protocol',
  'environmentDependencies',
  'credentialCustody',
  'effectKind',
  'recoveryKind',
  'requiredDeviceCapabilities',
  'requiredToolsets',
  'requiredHarnessCapabilities',
]);

const ALLOWED_HARNESS_CAPABILITY_KEYS = new Set(['mcpToolsets', 'approvalInteractive']);

const FORBIDDEN_DECLARATION_KEYS = new Set([
  'command',
  'args',
  'env',
  'execute',
  'spawn',
  'credential',
  'credentials',
  'token',
  'secret',
  'apiKey',
  'password',
  'authorization',
  'headers',
  'url',
]);

export interface HarnessCapabilityRequirements {
  readonly mcpToolsets?: boolean;
  readonly approvalInteractive?: boolean;
}

export interface CapabilityDeclarationInput {
  readonly schema?: 'byok.capability-extension.v1';
  readonly id: string;
  readonly domain: string;
  readonly description: string;
  readonly executionLocation: ExecutionLocation;
  readonly protocol: CapabilityProtocol;
  readonly environmentDependencies: readonly EnvironmentDependency[];
  readonly credentialCustody: CredentialCustody;
  readonly effectKind: EffectKind;
  readonly recoveryKind: RecoveryKind;
  readonly requiredDeviceCapabilities?: readonly string[];
  readonly requiredToolsets?: readonly string[];
  readonly requiredHarnessCapabilities?: HarnessCapabilityRequirements;
}

/**
 * Shared, credential-free capability declaration (ADR-0088 D2/D5/D6).
 * Portable across Personal Host (Topology L) and SaaS Host (Topology H)
 * without carrying credentials, executable commands, or tenant state.
 */
export interface PortableCapabilityDeclaration {
  readonly schema: 'byok.capability-extension.v1';
  readonly id: string;
  readonly domain: string;
  readonly description: string;
  readonly executionLocation: ExecutionLocation;
  readonly protocol: CapabilityProtocol;
  readonly environmentDependencies: readonly EnvironmentDependency[];
  readonly credentialCustody: CredentialCustody;
  readonly effectKind: EffectKind;
  readonly recoveryKind: RecoveryKind;
  readonly requiredDeviceCapabilities: readonly string[];
  readonly requiredToolsets: readonly string[];
  readonly requiredHarnessCapabilities: HarnessCapabilityRequirements;
}

export interface PortableOperationSpec {
  readonly id: string;
  readonly location: ExecutionLocation;
  readonly protocol: CapabilityProtocol;
  readonly custody: CredentialCustody;
  readonly effect: EffectKind;
  readonly needs: readonly ('cli' | 'renderer' | 'filesystem' | 'runtime')[];
  readonly recovery: RecoveryKind;
}

export type TopologyHRefusalCode =
  | 'invalid_capability_declaration'
  | 'tenant_capability_not_granted'
  | 'tenant_capability_disabled'
  | 'tenant_connection_missing'
  | 'tenant_connection_unavailable'
  | 'cross_tenant_access_denied'
  | 'device_not_found_in_tenant'
  | 'device_revoked'
  | 'device_capability_missing'
  | 'device_toolset_missing'
  | 'device_harness_missing'
  | 'environment_dependency_desktop_renderer_unsupported'
  | 'environment_dependency_local_cli_unsupported'
  | 'environment_dependency_filesystem_unsupported'
  | 'environment_dependency_device_custody_unsupported'
  | 'environment_dependency_runtime_missing';

export interface TopologyHBlocker {
  readonly code: TopologyHRefusalCode;
  readonly dependency?: EnvironmentDependency;
  readonly resolver: 'owner' | 'operator';
  readonly message: string;
}

export class CapabilityDeclarationError extends Error {
  readonly code = 'invalid_capability_declaration' as const;

  constructor(message = 'Invalid capability declaration') {
    super(message);
    this.name = 'CapabilityDeclarationError';
  }
}

export class TopologyHRefusalError extends Error {
  constructor(
    readonly code: TopologyHRefusalCode,
    message: string,
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'TopologyHRefusalError';
  }
}

function assertPlainObject(value: unknown): asserts value is Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    throw new CapabilityDeclarationError();
  }
}

function readOwnValueEntries(value: object, allowedKeys: ReadonlySet<string>): [string, unknown][] {
  const keys = Reflect.ownKeys(value);
  const entries: [string, unknown][] = [];
  for (const key of keys) {
    if (typeof key !== 'string') throw new CapabilityDeclarationError();
    if (FORBIDDEN_DECLARATION_KEYS.has(key) || !allowedKeys.has(key)) {
      throw new CapabilityDeclarationError();
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.enumerable !== true || !('value' in descriptor)) {
      throw new CapabilityDeclarationError();
    }
    entries.push([key, descriptor.value]);
  }
  return entries;
}

function isLogicalId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= LOGICAL_ID_MAX_LENGTH && LOGICAL_ID_PATTERN.test(value);
}

function freezeUniqueArray<T extends string>(
  raw: unknown,
  validate: (item: unknown) => item is T,
): readonly T[] {
  if (!Array.isArray(raw) || Reflect.ownKeys(raw).length !== raw.length + 1) {
    throw new CapabilityDeclarationError();
  }
  const seen = new Set<T>();
  const out: T[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(raw, i);
    if (!desc || desc.enumerable !== true || !('value' in desc)) {
      throw new CapabilityDeclarationError();
    }
    const item = desc.value;
    if (!validate(item) || seen.has(item)) {
      throw new CapabilityDeclarationError();
    }
    seen.add(item);
    out.push(item);
  }
  return Object.freeze(out);
}

function assertEnum<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new CapabilityDeclarationError();
  }
  return value as T;
}

/**
 * Validate and freeze a portable capability declaration without executing any
 * getters or leaking untrusted values in errors.
 */
export function declarePortableCapability(input: CapabilityDeclarationInput): PortableCapabilityDeclaration {
  assertPlainObject(input);
  const entries = new Map(readOwnValueEntries(input, ALLOWED_DECLARATION_KEYS));

  const schema = entries.has('schema') ? entries.get('schema') : 'byok.capability-extension.v1';
  if (schema !== 'byok.capability-extension.v1') throw new CapabilityDeclarationError();

  const id = entries.get('id');
  const domain = entries.get('domain');
  const description = entries.get('description');
  if (!isLogicalId(id) || !isLogicalId(domain)) throw new CapabilityDeclarationError();
  if (typeof description !== 'string' || description.trim().length === 0 || description.length > 512) {
    throw new CapabilityDeclarationError();
  }

  const executionLocation = assertEnum(entries.get('executionLocation'), EXECUTION_LOCATIONS);
  const protocol = assertEnum(entries.get('protocol'), CAPABILITY_PROTOCOLS);
  const environmentDependencies = freezeUniqueArray(
    entries.get('environmentDependencies'),
    (item): item is EnvironmentDependency =>
      typeof item === 'string' && ENVIRONMENT_DEPENDENCIES.includes(item as EnvironmentDependency),
  );
  const credentialCustody = assertEnum(entries.get('credentialCustody'), CREDENTIAL_CUSTODIES);
  const effectKind = assertEnum(entries.get('effectKind'), EFFECT_KINDS);
  const recoveryKind = assertEnum(entries.get('recoveryKind'), RECOVERY_KINDS);

  const requiredDeviceCapabilities = entries.has('requiredDeviceCapabilities')
    ? freezeUniqueArray(entries.get('requiredDeviceCapabilities'), isLogicalId)
    : Object.freeze([] as string[]);

  const requiredToolsets = entries.has('requiredToolsets')
    ? freezeUniqueArray(entries.get('requiredToolsets'), isLogicalId)
    : Object.freeze([] as string[]);

  let requiredHarnessCapabilities: HarnessCapabilityRequirements = Object.freeze({});
  if (entries.has('requiredHarnessCapabilities')) {
    const rawHarness = entries.get('requiredHarnessCapabilities');
    assertPlainObject(rawHarness);
    const harnessEntries = readOwnValueEntries(rawHarness, ALLOWED_HARNESS_CAPABILITY_KEYS);
    const parsedHarness: { mcpToolsets?: boolean; approvalInteractive?: boolean } = {};
    for (const [k, v] of harnessEntries) {
      if (typeof v !== 'boolean') throw new CapabilityDeclarationError();
      if (k === 'mcpToolsets') parsedHarness.mcpToolsets = v;
      if (k === 'approvalInteractive') parsedHarness.approvalInteractive = v;
    }
    requiredHarnessCapabilities = Object.freeze(parsedHarness);
  }

  return Object.freeze({
    schema: 'byok.capability-extension.v1' as const,
    id,
    domain,
    description,
    executionLocation,
    protocol,
    environmentDependencies,
    credentialCustody,
    effectKind,
    recoveryKind,
    requiredDeviceCapabilities,
    requiredToolsets,
    requiredHarnessCapabilities,
  });
}

/**
 * Project a portable declaration to the minimal personal-host preview operation
 * shape (`needs` maps `local-cli-auth` -> `cli`, `desktop-renderer` -> `renderer`).
 */
export function toPortableOperationSpec(declaration: PortableCapabilityDeclaration): PortableOperationSpec {
  const needs = new Set<'cli' | 'renderer' | 'filesystem' | 'runtime'>();
  for (const dep of declaration.environmentDependencies) {
    if (dep === 'local-cli-auth') needs.add('cli');
    else if (dep === 'desktop-renderer') needs.add('renderer');
    else if (dep === 'filesystem') needs.add('filesystem');
    else if (dep === 'runtime') needs.add('runtime');
  }
  if (declaration.protocol === 'cli') needs.add('cli');
  return Object.freeze({
    id: declaration.id,
    location: declaration.executionLocation,
    protocol: declaration.protocol,
    custody: declaration.credentialCustody,
    effect: declaration.effectKind,
    needs: Object.freeze([...needs]),
    recovery: declaration.recoveryKind,
  });
}

export const CRM_RENEWALS_DUE_ID = 'crm.renewals_due' as const;
export const CRM_RENEWALS_DUE_TOOLSET_ID = 'crm.renewals_due' as const;
export const CRM_RENEWALS_DUE_RESULT_CONTRACT = 'crm.renewals_due.v1' as const;

/**
 * Non-finance, brand-neutral CRM capability declaration shared across Personal
 * Host and Topology H SaaS Host.
 */
export const CRM_RENEWALS_DUE_DECLARATION: PortableCapabilityDeclaration = declarePortableCapability({
  id: CRM_RENEWALS_DUE_ID,
  domain: 'crm',
  description: 'List CRM customer contracts due for renewal within a lookahead window (read-only).',
  executionLocation: 'device',
  protocol: 'mcp',
  environmentDependencies: ['runtime', 'connection'],
  credentialCustody: 'service',
  effectKind: 'read',
  recoveryKind: 'retry',
  requiredDeviceCapabilities: [
    'agent-home-contract',
    'agent-egress-policy',
    'agent-egress-reliable-ack',
    'agent-egress-fresh-session',
    'toolset-selection',
  ],
  requiredToolsets: [CRM_RENEWALS_DUE_TOOLSET_ID],
  requiredHarnessCapabilities: { mcpToolsets: true },
});

/**
 * Evaluate ADR-0088 D6 orthogonal environment traits against a stateless
 * Topology H SaaS Host (no Personal Host on the device).
 */
export function evaluateTopologyHEnvironment(declaration: PortableCapabilityDeclaration): {
  readonly supported: boolean;
  readonly blockers: readonly TopologyHBlocker[];
} {
  const blockers: TopologyHBlocker[] = [];
  const deps = new Set(declaration.environmentDependencies);

  if (deps.has('desktop-renderer')) {
    blockers.push({
      code: 'environment_dependency_desktop_renderer_unsupported',
      dependency: 'desktop-renderer',
      resolver: 'owner',
      message: `Operation ${declaration.id} requires desktop-renderer, which is unavailable on a stateless Topology H SaaS Host.`,
    });
  }
  if (deps.has('local-cli-auth') || declaration.protocol === 'cli') {
    blockers.push({
      code: 'environment_dependency_local_cli_unsupported',
      dependency: 'local-cli-auth',
      resolver: 'owner',
      message: `Operation ${declaration.id} requires a device-local CLI login/session, which a stateless Topology H SaaS Host cannot hold or invoke.`,
    });
  }
  if (deps.has('filesystem')) {
    blockers.push({
      code: 'environment_dependency_filesystem_unsupported',
      dependency: 'filesystem',
      resolver: 'owner',
      message: `Operation ${declaration.id} requires local Personal Host filesystem custody, which Topology H does not assume.`,
    });
  }
  if (declaration.credentialCustody === 'device') {
    blockers.push({
      code: 'environment_dependency_device_custody_unsupported',
      dependency: 'local-cli-auth',
      resolver: 'owner',
      message: `Operation ${declaration.id} requires personal device credential custody, which Topology H SaaS Host cannot grant or execute.`,
    });
  }

  return Object.freeze({
    supported: blockers.length === 0,
    blockers: Object.freeze(blockers),
  });
}

export interface TenantCapabilityGrant {
  readonly tenantId: TenantId;
  readonly declarationId: string;
  readonly enabled: boolean;
  readonly allowedActors: readonly CapabilityActor[];
  readonly grantedAt: string;
}

export interface TenantConnectionInput {
  readonly connectionId: string;
  readonly declarationId: string;
  readonly accountLabel: string;
  readonly credentialRef: string;
  readonly status?: 'active' | 'disabled' | 'revoked';
}

export interface DesensitizedTenantConnection {
  readonly connectionId: string;
  readonly tenantId: TenantId;
  readonly declarationId: string;
  readonly accountLabel: string;
  readonly status: 'active' | 'disabled' | 'revoked';
}

export interface DesensitizedDeclarationInspection {
  readonly dryRun: true;
  readonly declaration: PortableCapabilityDeclaration;
  readonly topologyH: {
    readonly supported: boolean;
    readonly blockers: readonly TopologyHBlocker[];
  };
  readonly tenant?: {
    readonly tenantId: TenantId;
    readonly granted: boolean;
    readonly enabled: boolean;
    readonly allowedActors: readonly CapabilityActor[];
    readonly connections: readonly DesensitizedTenantConnection[];
  };
}

export interface TopologyHAdmissionRequest {
  readonly tenant: TenantId;
  readonly declarationId: string;
  readonly deviceId: string;
  readonly actor?: CapabilityActor;
  readonly connectionId?: string;
  readonly harnessId?: string;
  readonly extraRequiredDeviceCapabilities?: readonly string[];
  readonly extraRequiredToolsets?: readonly string[];
  readonly requirePresenceToolsetInventory?: boolean;
}

export type TopologyHAdmissionResult =
  | {
      readonly admitted: true;
      readonly tenant: TenantId;
      readonly declaration: PortableCapabilityDeclaration;
      readonly device: DeviceRecord;
      readonly presence?: PresenceHint;
      readonly connection?: DesensitizedTenantConnection;
      readonly target: ExecutionTarget;
    }
  | {
      readonly admitted: false;
      readonly tenant: TenantId;
      readonly declarationId: string;
      readonly code: TopologyHRefusalCode;
      readonly reason: string;
      readonly blockers: readonly TopologyHBlocker[];
      readonly missingCapabilities?: readonly string[];
      readonly missingToolsets?: readonly string[];
      readonly missingDependencies?: readonly EnvironmentDependency[];
    };

export interface TopologyHDispatchRequest extends TopologyHAdmissionRequest {
  readonly taskId?: string;
  readonly agentRef?: AgentRef;
  readonly instruction: string;
  readonly terminalProjection?: TerminalProjection;
}

export type TopologyHDispatchResult =
  | {
      readonly dispatched: true;
      readonly tenant: TenantId;
      readonly taskId: string;
      readonly offer: EnqueuedOffer;
      readonly connection?: DesensitizedTenantConnection;
    }
  | {
      readonly dispatched: false;
      readonly refusal: Extract<TopologyHAdmissionResult, { admitted: false }>;
    };

export interface TenantExecutionReceipt {
  readonly tenantId: TenantId;
  readonly taskId: string;
  readonly declarationId: string;
  readonly deviceId: string;
  readonly connectionId?: string;
  readonly status: 'offered' | 'complete' | 'failed' | 'cancelled';
  readonly result?: TerminalResult;
  readonly recordedAt: string;
}

export interface TopologyHSaasHostOptions {
  readonly egressPolicy?: EgressPolicy;
  readonly declarations?: readonly PortableCapabilityDeclaration[];
}

const DEFAULT_SAAS_EGRESS_POLICY: EgressPolicy = Object.freeze({
  policyRevision: 'default-v1',
  activity: Object.freeze({ delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 256 * 1024 }),
  reliable: Object.freeze({
    maxPendingEventsPerAgent: 256,
    maxPendingBytesPerAgent: 4 * 1024 * 1024,
    maxPendingBytesPerTenant: 16 * 1024 * 1024,
  }),
  transfers: Object.freeze({ workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' }),
});

/**
 * Stateless multi-tenant SaaS Host adapter over `@byok-sdk/cloud` (Topology H).
 * Shares immutable capability declarations across tenants while isolating grants,
 * connection bindings, credentials, device checks, task ownership, approvals,
 * and execution receipts strictly per `TenantId`.
 */
export class TopologyHSaasHost {
  readonly #declarations = new Map<string, PortableCapabilityDeclaration>();
  readonly #grants = new Map<TenantId, Map<string, TenantCapabilityGrant>>();
  readonly #connections = new Map<TenantId, Map<string, DesensitizedTenantConnection>>();
  readonly #connectionOwners = new Map<string, TenantId>();
  readonly #credentials = new Map<string, string>();
  readonly #taskOwners = new Map<string, TenantId>();
  readonly #receipts = new Map<TenantId, Map<string, TenantExecutionReceipt>>();
  readonly #egressPolicy: EgressPolicy;

  constructor(
    private readonly cloud: ByokCloud,
    options: TopologyHSaasHostOptions = {},
  ) {
    this.#egressPolicy = options.egressPolicy ?? DEFAULT_SAAS_EGRESS_POLICY;
    for (const declaration of options.declarations ?? []) {
      this.registerDeclaration(declaration);
    }
  }

  registerDeclaration(declaration: PortableCapabilityDeclaration): PortableCapabilityDeclaration {
    const validated = declarePortableCapability(declaration);
    this.#declarations.set(validated.id, validated);
    return validated;
  }

  getDeclaration(declarationId: string): PortableCapabilityDeclaration | undefined {
    return this.#declarations.get(declarationId);
  }

  grantTenantCapability(
    tenant: TenantId,
    declarationId: string,
    options: { readonly enabled?: boolean; readonly allowedActors?: readonly CapabilityActor[] } = {},
  ): TenantCapabilityGrant {
    this.#assertTenant(tenant);
    if (!this.#declarations.has(declarationId)) {
      throw new TopologyHRefusalError('invalid_capability_declaration', `Unknown declaration ${declarationId}`);
    }
    const grant: TenantCapabilityGrant = Object.freeze({
      tenantId: tenant,
      declarationId,
      enabled: options.enabled ?? true,
      allowedActors: Object.freeze([...(options.allowedActors ?? CAPABILITY_ACTORS)]),
      grantedAt: new Date().toISOString(),
    });
    let tenantMap = this.#grants.get(tenant);
    if (!tenantMap) {
      tenantMap = new Map();
      this.#grants.set(tenant, tenantMap);
    }
    tenantMap.set(declarationId, grant);
    return grant;
  }

  revokeTenantCapability(tenant: TenantId, declarationId: string): void {
    this.#assertTenant(tenant);
    this.#grants.get(tenant)?.delete(declarationId);
  }

  bindTenantConnection(tenant: TenantId, input: TenantConnectionInput): DesensitizedTenantConnection {
    this.#assertTenant(tenant);
    if (!this.#declarations.has(input.declarationId)) {
      throw new TopologyHRefusalError('invalid_capability_declaration', `Unknown declaration ${input.declarationId}`);
    }
    if (!isLogicalId(input.connectionId)) {
      throw new TopologyHRefusalError('invalid_capability_declaration', 'Connection id must be a logical identifier');
    }
    const existingOwner = this.#connectionOwners.get(input.connectionId);
    if (existingOwner !== undefined && existingOwner !== tenant) {
      throw new TopologyHRefusalError(
        'cross_tenant_access_denied',
        `Connection ${input.connectionId} is owned by another tenant.`,
      );
    }
    const record: DesensitizedTenantConnection = Object.freeze({
      connectionId: input.connectionId,
      tenantId: tenant,
      declarationId: input.declarationId,
      accountLabel: input.accountLabel,
      status: input.status ?? 'active',
    });
    let tenantMap = this.#connections.get(tenant);
    if (!tenantMap) {
      tenantMap = new Map();
      this.#connections.set(tenant, tenantMap);
    }
    tenantMap.set(record.connectionId, record);
    this.#connectionOwners.set(record.connectionId, tenant);
    this.#credentials.set(this.#credentialKey(tenant, record.connectionId), input.credentialRef);
    return record;
  }

  revokeTenantConnection(tenant: TenantId, connectionId: string): void {
    this.#assertTenant(tenant);
    const owner = this.#connectionOwners.get(connectionId);
    if (owner !== undefined && owner !== tenant) {
      throw new TopologyHRefusalError(
        'cross_tenant_access_denied',
        `Tenant ${tenant} cannot revoke another tenant's connection.`,
      );
    }
    const existing = this.#connections.get(tenant)?.get(connectionId);
    if (!existing) {
      throw new TopologyHRefusalError('tenant_connection_missing', `Connection ${connectionId} does not exist in tenant ${tenant}.`);
    }
    this.#connections.get(tenant)!.set(connectionId, Object.freeze({ ...existing, status: 'revoked' }));
    this.#credentials.delete(this.#credentialKey(tenant, connectionId));
  }

  listTenantConnections(tenant: TenantId): readonly DesensitizedTenantConnection[] {
    this.#assertTenant(tenant);
    return Object.freeze([...(this.#connections.get(tenant)?.values() ?? [])]);
  }

  /**
   * Resolve a tenant-scoped connection credential strictly for that tenant's
   * own authorized connector call; fails closed across tenants or when revoked.
   */
  resolveTenantConnectionCredential(tenant: TenantId, connectionId: string): string {
    this.#assertTenant(tenant);
    const owner = this.#connectionOwners.get(connectionId);
    if (owner !== undefined && owner !== tenant) {
      throw new TopologyHRefusalError(
        'cross_tenant_access_denied',
        `Tenant ${tenant} cannot access connection ${connectionId}.`,
      );
    }
    const record = this.#connections.get(tenant)?.get(connectionId);
    if (!record) {
      throw new TopologyHRefusalError('tenant_connection_missing', `Connection ${connectionId} is not bound in tenant ${tenant}.`);
    }
    if (record.status !== 'active') {
      throw new TopologyHRefusalError(
        'tenant_connection_unavailable',
        `Connection ${connectionId} in tenant ${tenant} is ${record.status}.`,
      );
    }
    const secret = this.#credentials.get(this.#credentialKey(tenant, connectionId));
    if (secret === undefined) {
      throw new TopologyHRefusalError('tenant_connection_unavailable', `Connection ${connectionId} has no active credential.`);
    }
    return secret;
  }

  /** Desensitized declaration inspection without starting tools or reading credentials. */
  inspectDeclaration(declarationId: string, tenant?: TenantId): DesensitizedDeclarationInspection {
    const declaration = this.#declarations.get(declarationId);
    if (!declaration) {
      throw new TopologyHRefusalError('invalid_capability_declaration', `Unknown declaration ${declarationId}`);
    }
    const topologyH = evaluateTopologyHEnvironment(declaration);
    if (tenant === undefined) {
      return Object.freeze({ dryRun: true as const, declaration, topologyH });
    }
    this.#assertTenant(tenant);
    const grant = this.#grants.get(tenant)?.get(declarationId);
    const connections = this.listTenantConnections(tenant).filter((c) => c.declarationId === declarationId);
    return Object.freeze({
      dryRun: true as const,
      declaration,
      topologyH,
      tenant: Object.freeze({
        tenantId: tenant,
        granted: grant !== undefined,
        enabled: grant?.enabled === true,
        allowedActors: grant?.allowedActors ?? Object.freeze([]),
        connections: Object.freeze(connections),
      }),
    });
  }

  async evaluateAdmission(request: TopologyHAdmissionRequest): Promise<TopologyHAdmissionResult> {
    this.#assertTenant(request.tenant);
    const actor = request.actor ?? 'person';
    const declaration = this.#declarations.get(request.declarationId);
    if (!declaration) {
      return this.#refuse(request.tenant, request.declarationId, 'invalid_capability_declaration', `Unknown capability declaration ${request.declarationId}.`);
    }

    // 1. ADR-0088 D6 stateless Topology H environment compatibility gate.
    const envCheck = evaluateTopologyHEnvironment(declaration);
    if (!envCheck.supported) {
      const primary = envCheck.blockers[0]!;
      return Object.freeze({
        admitted: false as const,
        tenant: request.tenant,
        declarationId: declaration.id,
        code: primary.code,
        reason: primary.message,
        blockers: envCheck.blockers,
        missingDependencies: Object.freeze([
          ...new Set(envCheck.blockers.flatMap((b) => (b.dependency === undefined ? [] : [b.dependency]))),
        ]),
      });
    }

    // 2. Tenant capability grant gate.
    const grant = this.#grants.get(request.tenant)?.get(declaration.id);
    if (!grant) {
      return this.#refuse(
        request.tenant,
        declaration.id,
        'tenant_capability_not_granted',
        `Tenant ${request.tenant} does not have a grant for capability ${declaration.id}.`,
      );
    }
    if (!grant.enabled) {
      return this.#refuse(
        request.tenant,
        declaration.id,
        'tenant_capability_disabled',
        `Capability ${declaration.id} is disabled for tenant ${request.tenant}.`,
      );
    }
    if (!grant.allowedActors.includes(actor)) {
      return this.#refuse(
        request.tenant,
        declaration.id,
        'tenant_capability_not_granted',
        `Actor ${actor} is not permitted for capability ${declaration.id} in tenant ${request.tenant}.`,
      );
    }

    // 3. Tenant-isolated connection binding gate.
    let connection: DesensitizedTenantConnection | undefined;
    if (declaration.environmentDependencies.includes('connection') || request.connectionId !== undefined) {
      if (request.connectionId !== undefined) {
        const owner = this.#connectionOwners.get(request.connectionId);
        if (owner !== undefined && owner !== request.tenant) {
          return this.#refuse(
            request.tenant,
            declaration.id,
            'cross_tenant_access_denied',
            `Connection ${request.connectionId} belongs to another tenant and cannot be used by ${request.tenant}.`,
          );
        }
        const bound = this.#connections.get(request.tenant)?.get(request.connectionId);
        if (!bound) {
          return this.#refuse(
            request.tenant,
            declaration.id,
            'tenant_connection_missing',
            `Connection ${request.connectionId} is not bound in tenant ${request.tenant}.`,
          );
        }
        if (bound.declarationId !== declaration.id) {
          return this.#refuse(
            request.tenant,
            declaration.id,
            'cross_tenant_access_denied',
            `Connection ${request.connectionId} is bound to ${bound.declarationId}, not ${declaration.id}.`,
          );
        }
        if (bound.status !== 'active') {
          return this.#refuse(
            request.tenant,
            declaration.id,
            'tenant_connection_unavailable',
            `Connection ${request.connectionId} in tenant ${request.tenant} is ${bound.status}.`,
          );
        }
        connection = bound;
      } else {
        const tenantConnections = this.listTenantConnections(request.tenant).filter(
          (item) => item.declarationId === declaration.id,
        );
        const active = tenantConnections.find((item) => item.status === 'active');
        if (!active) {
          return tenantConnections.length > 0
            ? this.#refuse(
                request.tenant,
                declaration.id,
                'tenant_connection_unavailable',
                `All connections for ${declaration.id} in tenant ${request.tenant} are unavailable.`,
              )
            : this.#refuse(
                request.tenant,
                declaration.id,
                'tenant_connection_missing',
                `Tenant ${request.tenant} has no active connection bound for ${declaration.id}.`,
              );
        }
        connection = active;
      }
    }

    // 4. Paired device directory & capability/toolset checks via real @byok-sdk/cloud.
    const devices = await this.cloud.listDevices(request.tenant);
    const device = devices.find((candidate) => candidate.deviceId === request.deviceId);
    if (!device) {
      return this.#refuse(
        request.tenant,
        declaration.id,
        'device_not_found_in_tenant',
        `Device ${request.deviceId} is not paired to tenant ${request.tenant}.`,
      );
    }
    if (device.revoked) {
      return this.#refuse(
        request.tenant,
        declaration.id,
        'device_revoked',
        `Device ${request.deviceId} in tenant ${request.tenant} is revoked.`,
      );
    }

    const requiredCaps = [
      ...new Set([...declaration.requiredDeviceCapabilities, ...(request.extraRequiredDeviceCapabilities ?? [])]),
    ];
    const advertisedCaps = device.capabilities ?? [];
    const missingCapabilities = requiredCaps.filter((flag) => !advertisedCaps.includes(flag));
    if (missingCapabilities.length > 0) {
      return Object.freeze({
        admitted: false as const,
        tenant: request.tenant,
        declarationId: declaration.id,
        code: 'device_capability_missing' as const,
        reason: `Device ${device.deviceId} in tenant ${request.tenant} lacks required capabilities (${missingCapabilities.join(', ')}).`,
        blockers: Object.freeze<readonly TopologyHBlocker[]>([
          {
            code: 'device_capability_missing',
            resolver: 'operator',
            message: `Missing device capabilities: ${missingCapabilities.join(', ')}`,
          },
        ]),
        missingCapabilities: Object.freeze(missingCapabilities),
      });
    }

    const harnesses = device.harnesses ?? [];
    if (declaration.environmentDependencies.includes('runtime') && harnesses.length === 0) {
      return Object.freeze({
        admitted: false as const,
        tenant: request.tenant,
        declarationId: declaration.id,
        code: 'environment_dependency_runtime_missing' as const,
        reason: `Device ${device.deviceId} in tenant ${request.tenant} has no advertised runtime harness.`,
        blockers: Object.freeze<readonly TopologyHBlocker[]>([
          {
            code: 'environment_dependency_runtime_missing',
            dependency: 'runtime',
            resolver: 'owner',
            message: 'No available runtime harness on paired device.',
          },
        ]),
        missingDependencies: Object.freeze<readonly EnvironmentDependency[]>(['runtime']),
      });
    }

    const matchingHarness = harnesses.find((harness) => {
      if (request.harnessId !== undefined && harness.id !== request.harnessId) return false;
      if (declaration.requiredHarnessCapabilities.mcpToolsets === true && harness.capabilities.mcpToolsets !== true) {
        return false;
      }
      if (
        declaration.requiredHarnessCapabilities.approvalInteractive === true &&
        harness.capabilities.approvalInteractive !== true
      ) {
        return false;
      }
      return harness.capabilities.selectionModes.includes('device-default');
    });
    if (!matchingHarness) {
      return this.#refuse(
        request.tenant,
        declaration.id,
        'device_harness_missing',
        `Device ${device.deviceId} has no harness matching capability requirements for ${declaration.id}.`,
      );
    }

    const requiredToolsets = [
      ...new Set([...declaration.requiredToolsets, ...(request.extraRequiredToolsets ?? [])]),
    ];
    const presence = (await this.cloud.listPresence(request.tenant)).find(
      (hint) => hint.deviceId === request.deviceId,
    );
    if (requiredToolsets.length > 0) {
      const configured = presence?.configuredToolsets;
      if (configured !== undefined) {
        const missingToolsets = requiredToolsets.filter((id) => !configured.includes(id));
        if (missingToolsets.length > 0) {
          return Object.freeze({
            admitted: false as const,
            tenant: request.tenant,
            declarationId: declaration.id,
            code: 'device_toolset_missing' as const,
            reason: `Device ${device.deviceId} lacks configured toolsets (${missingToolsets.join(', ')}).`,
            blockers: Object.freeze<readonly TopologyHBlocker[]>([
              {
                code: 'device_toolset_missing',
                resolver: 'owner',
                message: `Missing local MCP toolsets: ${missingToolsets.join(', ')}`,
              },
            ]),
            missingToolsets: Object.freeze(missingToolsets),
          });
        }
      } else if (request.requirePresenceToolsetInventory === true) {
        return Object.freeze({
          admitted: false as const,
          tenant: request.tenant,
          declarationId: declaration.id,
          code: 'device_toolset_missing' as const,
          reason: `Device ${device.deviceId} has not published toolset inventory for ${declaration.id}.`,
          blockers: Object.freeze<readonly TopologyHBlocker[]>([
            {
              code: 'device_toolset_missing',
              resolver: 'owner',
              message: `Unverified local MCP toolsets: ${requiredToolsets.join(', ')}`,
            },
          ]),
          missingToolsets: Object.freeze(requiredToolsets),
        });
      }
    }

    const target: ExecutionTarget =
      request.harnessId !== undefined
        ? { lane: 'harness', harnessId: request.harnessId, selection: { mode: 'device-default' } }
        : { lane: 'auto' };

    return Object.freeze({
      admitted: true as const,
      tenant: request.tenant,
      declaration,
      device,
      ...(presence === undefined ? {} : { presence }),
      ...(connection === undefined ? {} : { connection }),
      target,
    });
  }

  async dispatchOperation(request: TopologyHDispatchRequest): Promise<TopologyHDispatchResult> {
    const admission = await this.evaluateAdmission(request);
    if (!admission.admitted) {
      return Object.freeze({ dispatched: false as const, refusal: admission });
    }
    const taskId = request.taskId ?? `task_${randomUUID()}`;
    const existingOwner = this.#taskOwners.get(taskId);
    if (existingOwner !== undefined && existingOwner !== admission.tenant) {
      return Object.freeze({
        dispatched: false as const,
        refusal: this.#refuse(
          admission.tenant,
          admission.declaration.id,
          'cross_tenant_access_denied',
          `Task id ${taskId} belongs to another tenant.`,
        ),
      });
    }

    const requiredToolsets = [
      ...new Set([...admission.declaration.requiredToolsets, ...(request.extraRequiredToolsets ?? [])]),
    ];

    const payloadInput: AgentExecutionInput = AgentExecutionInputSchema.parse({
      taskId,
      deviceId: admission.device.deviceId,
      payload: {
        instruction: request.instruction,
        agentRef: request.agentRef ?? {
          agentId: `ext-${admission.declaration.domain}-${admission.declaration.id}`,
          profileRevision: 'rev-1',
        },
        session: { mode: 'fresh' },
        target: admission.target,
        ...(requiredToolsets.length > 0 ? { requiredToolsets } : {}),
        egressPolicy: this.#egressPolicy,
        terminalProjection: request.terminalProjection ?? { mode: 'none' },
      },
    });

    const offer = await this.cloud.submitAgentExecution(admission.tenant, payloadInput);
    this.#taskOwners.set(offer.taskId, admission.tenant);
    this.#putReceipt(admission.tenant, {
      tenantId: admission.tenant,
      taskId: offer.taskId,
      declarationId: admission.declaration.id,
      deviceId: admission.device.deviceId,
      ...(admission.connection === undefined ? {} : { connectionId: admission.connection.connectionId }),
      status: 'offered',
      recordedAt: new Date().toISOString(),
    });

    return Object.freeze({
      dispatched: true as const,
      tenant: admission.tenant,
      taskId: offer.taskId,
      offer,
      ...(admission.connection === undefined ? {} : { connection: admission.connection }),
    });
  }

  async approveTask(tenant: TenantId, taskId: string, opts?: ApproveTaskOptions): Promise<EnqueuedAgentControl> {
    this.#assertTaskOwner(tenant, taskId);
    return this.cloud.approveTask(tenant, taskId, opts);
  }

  async rejectTask(tenant: TenantId, taskId: string, opts?: RejectTaskOptions): Promise<EnqueuedAgentControl> {
    this.#assertTaskOwner(tenant, taskId);
    return this.cloud.rejectTask(tenant, taskId, opts);
  }

  async cancelTask(tenant: TenantId, taskId: string, reason?: string): Promise<TaskAttempt> {
    this.#assertTaskOwner(tenant, taskId);
    return this.cloud.cancelTask(tenant, taskId, reason);
  }

  async readTaskState(tenant: TenantId, taskId: string): Promise<{
    readonly attempt: TaskAttempt | undefined;
    readonly offer: TaskOfferReadback | undefined;
    readonly result: TerminalResult | undefined;
    readonly activity: ActivityTail | undefined;
    readonly approvals: ApprovalTimelineTail | undefined;
  }> {
    this.#assertTaskOwner(tenant, taskId);
    const [attempt, offer, result, activity, approvals] = await Promise.all([
      this.cloud.readTaskAttempt(tenant, taskId),
      this.cloud.readTaskOffer(tenant, taskId),
      this.cloud.readTaskResult(tenant, taskId),
      this.cloud.readActivity(tenant, taskId),
      this.cloud.readApprovalTimeline(tenant, taskId),
    ]);
    return Object.freeze({ attempt, offer, result, activity, approvals });
  }

  async syncTenantOutcome(tenant: TenantId, taskId: string): Promise<TenantExecutionReceipt> {
    this.#assertTaskOwner(tenant, taskId);
    const existing = this.#receipts.get(tenant)?.get(taskId);
    if (!existing) {
      throw new TopologyHRefusalError('cross_tenant_access_denied', `Task ${taskId} has no receipt in tenant ${tenant}.`);
    }
    const result = await this.cloud.readTaskResult(tenant, taskId);
    if (!result) return existing;
    const updated: TenantExecutionReceipt = Object.freeze({
      ...existing,
      status: result.state,
      result,
      recordedAt: result.recordedAt,
    });
    this.#putReceipt(tenant, updated);
    return updated;
  }

  listTenantReceipts(tenant: TenantId): readonly TenantExecutionReceipt[] {
    this.#assertTenant(tenant);
    return Object.freeze([...(this.#receipts.get(tenant)?.values() ?? [])]);
  }

  #assertTenant(tenant: TenantId): void {
    if (!isTenantId(tenant)) {
      throw new ByokCloudError('coordination_input_invalid', 'Expected a valid TenantId.');
    }
  }

  #assertTaskOwner(tenant: TenantId, taskId: string): void {
    this.#assertTenant(tenant);
    const owner = this.#taskOwners.get(taskId);
    if (owner !== tenant) {
      throw new TopologyHRefusalError(
        'cross_tenant_access_denied',
        `Tenant ${tenant} is not authorized to access task ${taskId}.`,
      );
    }
  }

  #credentialKey(tenant: TenantId, connectionId: string): string {
    return `${tenant}\0${connectionId}`;
  }

  #putReceipt(tenant: TenantId, receipt: TenantExecutionReceipt): void {
    let map = this.#receipts.get(tenant);
    if (!map) {
      map = new Map();
      this.#receipts.set(tenant, map);
    }
    map.set(receipt.taskId, receipt);
  }

  #refuse(
    tenant: TenantId,
    declarationId: string,
    code: TopologyHRefusalCode,
    reason: string,
  ): Extract<TopologyHAdmissionResult, { admitted: false }> {
    return Object.freeze({
      admitted: false as const,
      tenant,
      declarationId,
      code,
      reason,
      blockers: Object.freeze<readonly TopologyHBlocker[]>([{ code, resolver: 'operator', message: reason }]),
    });
  }
}
