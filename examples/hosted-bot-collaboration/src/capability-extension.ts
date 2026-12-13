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
// The desktop template ships this file to forks, so it owns the declaration both Hosts load.
import { inspectOperation, logicalId, readOperation, type HostEvidence, type Operation } from '../../desktop-bot-app/extensions/preview';

type PresenceHint = Awaited<ReturnType<ByokCloud['listPresence']>>[number];
type ExecutionTarget = AgentExecutionInput['payload']['target'];
type EgressPolicy = AgentExecutionInput['payload']['egressPolicy'];
type TerminalProjection = AgentExecutionInput['payload']['terminalProjection'];

export type CapabilityActor = keyof HostEvidence['grants'];
export type EnvironmentDependency = Operation['needs'][number];

const CAPABILITY_ACTORS: readonly CapabilityActor[] = ['person', 'bot', 'routine'];

export interface HarnessCapabilityRequirements {
  readonly mcpToolsets?: boolean;
  readonly approvalInteractive?: boolean;
}

/** What this Host requires in addition to the shared operation. Another Host composes the same operation its own way. */
export interface TopologyHRequirements {
  /** Dispatch needs an active connection of the tenant. The device keeps its own credential. */
  readonly connection?: boolean;
  readonly deviceCapabilities?: readonly string[];
  readonly harnessCapabilities?: HarnessCapabilityRequirements;
}

export interface TopologyHCapability {
  readonly operation: Operation;
  readonly requirements?: TopologyHRequirements;
}

export interface RegisteredCapability {
  readonly id: string;
  readonly operation: Operation;
  readonly requirements: Required<TopologyHRequirements>;
}

/** An operation id is unique only within its extension. Logical ids never contain a slash. */
export function operationKey(operation: Pick<Operation, 'extensionId' | 'id'>): string {
  return `${operation.extensionId}/${operation.id}`;
}

export type TopologyHRefusalCode =
  | 'invalid_capability_declaration'
  | 'tenant_capability_not_granted'
  | 'tenant_capability_disabled'
  | 'tenant_connection_missing'
  | 'tenant_connection_unavailable'
  | 'tenant_connection_account_unverified'
  | 'tenant_connection_account_mismatch'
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

/** An MCP operation runs in the toolset that carries its extension id, on either Host. */
function operationToolsets(operation: Operation): readonly string[] {
  return operation.protocol === 'mcp' ? [operation.extensionId] : [];
}

function isValidAccountLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim();
}

function readExecutedAccountLabel(document: unknown): string | undefined {
  if (document === null || typeof document !== 'object' || Array.isArray(document)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(document, 'accountLabel');
  if (!descriptor || !('value' in descriptor) || !isValidAccountLabel(descriptor.value)) return undefined;
  return descriptor.value;
}

const UNSUPPORTED_DEPENDENCIES = {
  renderer: {
    code: 'environment_dependency_desktop_renderer_unsupported',
    message: 'requires the desktop renderer, which a stateless Topology H SaaS Host does not have.',
  },
  cli: {
    code: 'environment_dependency_local_cli_unsupported',
    message: 'requires a device-local CLI login, which a stateless Topology H SaaS Host cannot hold or invoke.',
  },
  filesystem: {
    code: 'environment_dependency_filesystem_unsupported',
    message: 'requires Personal Host filesystem custody, which Topology H does not assume.',
  },
} as const satisfies Partial<Record<EnvironmentDependency, { code: TopologyHRefusalCode; message: string }>>;

/**
 * Run the shared inspector with the facts of a stateless Topology H SaaS Host (ADR-0088 D6).
 * A paired device can supply a runtime. No Personal Host runs there.
 */
export function evaluateTopologyHEnvironment(operation: Operation): {
  readonly supported: boolean;
  readonly blockers: readonly TopologyHBlocker[];
} {
  const { needs, recovery: _recovery, ...binding } = readOperation(operation);
  const key = operationKey(binding);
  const report = inspectOperation(operation, {
    ...binding, source: 'tenant', available: true, enabled: true, environment: ['runtime'], grants: {},
  });
  const blockers: TopologyHBlocker[] = report.blockers.flatMap(({ reason, resolver }) => {
    const dependency = needs.find((need) => reason === `missing-${need}`);
    if (dependency === undefined || dependency === 'runtime') return [];
    const { code, message } = UNSUPPORTED_DEPENDENCIES[dependency];
    return [{ code, dependency, resolver, message: `Operation ${key} ${message}` }];
  });
  if (binding.custody === 'device') {
    blockers.push({
      code: 'environment_dependency_device_custody_unsupported',
      resolver: 'owner',
      message: `Operation ${key} requires personal device credential custody, which a Topology H SaaS Host cannot grant.`,
    });
  }
  return Object.freeze({ supported: blockers.length === 0, blockers: Object.freeze(blockers) });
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
  readonly declaration: RegisteredCapability;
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
      readonly declaration: RegisteredCapability;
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
  readonly accountLabel?: string;
  readonly status: 'offered' | 'complete' | 'failed' | 'cancelled';
  readonly result?: TerminalResult;
  readonly recordedAt: string;
}

export interface TopologyHSaasHostOptions {
  readonly egressPolicy?: EgressPolicy;
  readonly declarations?: readonly TopologyHCapability[];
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
  readonly #declarations = new Map<string, RegisteredCapability>();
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

  registerDeclaration({ operation, requirements = {} }: TopologyHCapability): RegisteredCapability {
    const validated = readOperation(operation);
    const registered = Object.freeze({
      id: operationKey(validated),
      operation: validated,
      // Own every nested value: a later edit of the caller's object must not change the admission of any tenant.
      requirements: Object.freeze({
        connection: requirements.connection === true,
        deviceCapabilities: Object.freeze([...(requirements.deviceCapabilities ?? [])]),
        harnessCapabilities: Object.freeze({ ...requirements.harnessCapabilities }),
      }),
    });
    this.#declarations.set(registered.id, registered);
    return registered;
  }

  getDeclaration(declarationId: string): RegisteredCapability | undefined {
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
    if (!logicalId(input.connectionId)) {
      throw new TopologyHRefusalError('invalid_capability_declaration', 'Connection id must be a logical identifier');
    }
    if (!isValidAccountLabel(input.accountLabel)) {
      throw new TopologyHRefusalError(
        'invalid_capability_declaration',
        'Connection accountLabel must be a non-empty trimmed string.',
      );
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
    const topologyH = evaluateTopologyHEnvironment(declaration.operation);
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
    const envCheck = evaluateTopologyHEnvironment(declaration.operation);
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
    if (declaration.requirements.connection || request.connectionId !== undefined) {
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
      ...new Set([...declaration.requirements.deviceCapabilities, ...(request.extraRequiredDeviceCapabilities ?? [])]),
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
    if (declaration.operation.needs.includes('runtime') && harnesses.length === 0) {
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
      if (declaration.requirements.harnessCapabilities.mcpToolsets === true && harness.capabilities.mcpToolsets !== true) {
        return false;
      }
      if (
        declaration.requirements.harnessCapabilities.approvalInteractive === true &&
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
      ...new Set([...operationToolsets(declaration.operation), ...(request.extraRequiredToolsets ?? [])]),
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

    if (admission.connection !== undefined && request.terminalProjection?.mode !== 'result-document') {
      return Object.freeze({
        dispatched: false as const,
        refusal: this.#refuse(
          admission.tenant,
          admission.declaration.id,
          'tenant_connection_account_unverified',
          `Connection-bound operation ${admission.declaration.id} requires a result-document terminalProjection to verify account ${admission.connection.accountLabel}.`,
        ),
      });
    }

    const requiredToolsets = [
      ...new Set([...operationToolsets(admission.declaration.operation), ...(request.extraRequiredToolsets ?? [])]),
    ];

    const payloadInput: AgentExecutionInput = AgentExecutionInputSchema.parse({
      taskId,
      deviceId: admission.device.deviceId,
      payload: {
        instruction: request.instruction,
        agentRef: request.agentRef ?? {
          agentId: `ext-${admission.declaration.operation.extensionId}-${admission.declaration.operation.id}`,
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
      ...(admission.connection === undefined
        ? {}
        : {
            connectionId: admission.connection.connectionId,
            accountLabel: admission.connection.accountLabel,
          }),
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
    if (result.state === 'complete' && existing.accountLabel !== undefined) {
      const actualAccount = readExecutedAccountLabel(result.document);
      if (actualAccount === undefined) {
        throw new TopologyHRefusalError(
          'tenant_connection_account_unverified',
          `Completed task ${taskId} did not return a valid accountLabel in result.document for connection ${existing.connectionId}.`,
          Object.freeze({
            taskId,
            connectionId: existing.connectionId,
            expectedAccount: existing.accountLabel,
          }),
        );
      }
      if (actualAccount !== existing.accountLabel) {
        throw new TopologyHRefusalError(
          'tenant_connection_account_mismatch',
          `Completed task ${taskId} executed under account ${actualAccount}, expected ${existing.accountLabel} for connection ${existing.connectionId}.`,
          Object.freeze({
            taskId,
            connectionId: existing.connectionId,
            expectedAccount: existing.accountLabel,
            actualAccount,
          }),
        );
      }
    }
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
