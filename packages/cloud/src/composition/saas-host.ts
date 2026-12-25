/**
 * `@byok-sdk/cloud/experimental/saas-host`
 *
 * @experimental
 * Single-process, default process-local Topology H SaaS Host entry for integration
 * testing only. Not a production runtime and not covered by minor-version API
 * stability guarantees. Provides no report UI and no desktop file-save behavior.
 *
 * Pure inspection and orchestration live here without Node built-ins, module-level
 * mutable state, or in-process collections; mutable test state is isolated inside
 * {@link SaasHostStore} (defaulting to {@link ProcessLocalSaasHostStore}), and account
 * credentials stay strictly inside the Host behind {@link SaasHostAccountPort}.
 */
import { isCoreError, isTenantId, type Clock, type PresenceHint, type TenantId } from '@byok-sdk/core';
import { sha256 as coreSha256 } from '@byok-sdk/core/crypto';
import {
  TerminalProjectionSelectionSchema,
  requiredReceiverCapabilities,
  type AgentRef,
} from '@byok-sdk/protocol';
import {
  inspectOperation,
  logicalId,
  readOperation,
  type Operation,
  type OperationDependency,
} from '@byok-sdk/protocol/extension-preview';
import type { ActivityTail } from '../activity.js';
import { AgentExecutionInputSchema, type AgentExecutionInput } from '../agent-execution.js';
import type { ApprovalTimelineTail } from '../approval-timeline.js';
import type {
  ApproveTaskOptions,
  ByokCloud,
  EnqueuedAgentControl,
  EnqueuedOffer,
  RejectTaskOptions,
  TaskOfferReadback,
} from '../cloud.js';
import { ByokCloudError, isCloudError } from '../errors.js';
import { ProcessLocalSaasHostStore, createProcessLocalSaasHostStore } from '../stores/process-local-saas-host.js';
import type { DeviceRecord, TaskAttempt } from '../stores/ports.js';
import type { TerminalResult } from '../terminal-result.js';
import type {
  CapabilityActor,
  DesensitizedTenantAccount,
  SaasHostAccountLookup,
  SaasHostAccountPort,
  SaasHostGrantRevocation,
  SaasHostReceiptSettleResult,
  SaasHostStore,
  SaasHostTaskIntent,
  SaasHostTaskOwnership,
  SaasHostTaskOwnershipClaim,
  SaasHostTaskOwnershipClaimInput,
  TenantAccountStatus,
  TenantCapabilityGrant,
  TenantExecutionReceipt,
} from '../stores/saas-host-port.js';

export { ProcessLocalSaasHostStore, createProcessLocalSaasHostStore };
export type {
  CapabilityActor,
  DesensitizedTenantAccount,
  SaasHostAccountLookup,
  SaasHostAccountPort,
  SaasHostGrantRevocation,
  SaasHostReceiptSettleResult,
  SaasHostStore,
  SaasHostTaskIntent,
  SaasHostTaskOwnership,
  SaasHostTaskOwnershipClaim,
  SaasHostTaskOwnershipClaimInput,
  TenantAccountStatus,
  TenantCapabilityGrant,
  TenantExecutionReceipt,
};

type ExecutionTarget = AgentExecutionInput['payload']['target'];
type EgressPolicy = AgentExecutionInput['payload']['egressPolicy'];
type TerminalProjection = AgentExecutionInput['payload']['terminalProjection'];

export type EnvironmentDependency = OperationDependency;

const CAPABILITY_ACTORS: readonly CapabilityActor[] = Object.freeze(['person', 'bot', 'routine']);
const ACCOUNT_STATUSES: readonly TenantAccountStatus[] = Object.freeze(['active', 'disabled', 'revoked']);
const TERMINAL_ATTEMPT_STATUSES: readonly TaskAttempt['status'][] = Object.freeze(['complete', 'failed', 'cancelled']);
const HEX_DIGITS = '0123456789abcdef';

/** Harness capability flags a Topology H declaration may require on a paired device. */
export interface HarnessCapabilityRequirements {
  readonly mcpToolsets?: boolean;
  readonly approvalInteractive?: boolean;
}

/**
 * Host-specific requirements added around a shared `@byok-sdk/protocol/extension-preview`
 * operation. Another Host composes the same operation with its own requirements.
 */
export interface SaasHostRequirements {
  /** Dispatch requires an active tenant account binding resolved via {@link SaasHostAccountPort}. Credentials remain in the Host. */
  readonly account?: boolean;
  readonly deviceCapabilities?: readonly string[];
  readonly harnessCapabilities?: HarnessCapabilityRequirements;
}

/** A shared operation paired with this Host's Topology H requirements. */
export interface SaasHostCapability {
  readonly operation: Operation;
  readonly requirements?: SaasHostRequirements;
}

/** Frozen, validated declaration registered on an {@link ExperimentalSaasHost}. */
export interface RegisteredSaasCapability {
  readonly id: string;
  readonly operation: Operation;
  readonly requirements: {
    readonly account: boolean;
    readonly deviceCapabilities: readonly string[];
    readonly harnessCapabilities: HarnessCapabilityRequirements;
  };
}

/** Canonical operation key `<extensionId>/<id>`. Logical ids never contain a slash. */
export function operationKey(operation: Pick<Operation, 'extensionId' | 'id'>): string {
  return `${operation.extensionId}/${operation.id}`;
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    out += HEX_DIGITS[(byte >> 4) & 0xf];
    out += HEX_DIGITS[byte & 0xf];
  }
  return out;
}

/**
 * Deterministic SHA-256 digest of a canonicalized `@byok-sdk/protocol/extension-preview`
 * {@link Operation}, allowing Personal and SaaS Hosts to confirm identical declarations.
 */
export async function operationDigest(operation: Operation): Promise<string> {
  const validated = readOperation(operation);
  const canonical = JSON.stringify({
    extensionId: validated.extensionId,
    id: validated.id,
    location: validated.location,
    protocol: validated.protocol,
    custody: validated.custody,
    effect: validated.effect,
    needs: [...validated.needs].sort(),
    recovery: validated.recovery,
  });
  const digest = await coreSha256(new TextEncoder().encode(canonical));
  return `sha256:${toHex(digest)}`;
}

/** Machine-readable refusal codes for `@byok-sdk/cloud/experimental/saas-host`. */
export type SaasHostRefusalCode =
  | 'invalid_capability_declaration'
  | 'invalid_request'
  | 'write_operation_unsupported'
  | 'tenant_capability_not_granted'
  | 'tenant_capability_disabled'
  | 'tenant_account_missing'
  | 'tenant_account_unavailable'
  | 'tenant_account_unverified'
  | 'tenant_account_mismatch'
  | 'cross_tenant_access_denied'
  | 'task_not_found'
  | 'task_outcome_missing'
  | 'task_outcome_conflict'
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

/** Structured blocker describing why an operation is refused on Topology H. */
export interface SaasHostBlocker {
  readonly code: SaasHostRefusalCode;
  readonly dependency?: EnvironmentDependency;
  readonly resolver: 'owner' | 'operator';
  readonly message: string;
}

/** Error raised on fail-closed Topology H SaaS Host operations (ownership, sync, or declaration violations). */
export class SaasHostRefusalError extends Error {
  constructor(
    readonly code: SaasHostRefusalCode,
    message: string,
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'SaasHostRefusalError';
  }
}

/** Result of evaluating an {@link Operation} against stateless read-only Topology H facts. */
export interface SaasHostEnvironmentEvaluation {
  readonly supported: boolean;
  readonly blockers: readonly SaasHostBlocker[];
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
} as const satisfies Partial<Record<EnvironmentDependency, { code: SaasHostRefusalCode; message: string }>>;

/**
 * Pure ADR-0088 D6 compatibility gate for the experimental read-only Topology H
 * SaaS Host. Rejects desktop-only dependencies, device credential custody, and
 * write operations before any tenant grant or device check runs.
 */
export function evaluateSaasHostEnvironment(operation: Operation): SaasHostEnvironmentEvaluation {
  const { needs, recovery: _recovery, ...binding } = readOperation(operation);
  const key = operationKey(binding);
  const report = inspectOperation(operation, {
    ...binding,
    source: 'tenant',
    available: true,
    enabled: true,
    environment: ['runtime'],
    grants: {},
  });
  const blockers: SaasHostBlocker[] = report.blockers.flatMap(({ reason, resolver }) => {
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
  if (binding.effect !== 'read') {
    blockers.push({
      code: 'write_operation_unsupported',
      resolver: 'operator',
      message: `Operation ${key} has effect "${binding.effect}"; @byok-sdk/cloud/experimental/saas-host admits read-only operations only.`,
    });
  }
  return Object.freeze({ supported: blockers.length === 0, blockers: Object.freeze(blockers) });
}

/** Desensitized, read-only declaration inspection result. */
export interface DesensitizedDeclarationInspection {
  readonly dryRun: true;
  readonly declaration: RegisteredSaasCapability;
  readonly digest: string;
  readonly environment: SaasHostEnvironmentEvaluation;
  readonly tenant?: {
    readonly tenantId: TenantId;
    readonly granted: boolean;
    readonly enabled: boolean;
    readonly allowedActors: readonly CapabilityActor[];
    readonly accounts: readonly DesensitizedTenantAccount[];
  };
}

/** Input to {@link ExperimentalSaasHost.dryRunOperation}. Explicit Host-verified tenant and actor are required. */
export interface SaasHostAdmissionRequest {
  readonly tenant: TenantId;
  readonly actor: CapabilityActor;
  readonly declarationId: string;
  readonly deviceId: string;
  readonly accountId?: string;
  readonly harnessId?: string;
  readonly extraRequiredDeviceCapabilities?: readonly string[];
  readonly extraRequiredToolsets?: readonly string[];
  readonly terminalProjection?: TerminalProjection;
}

/** Refused dry-run or pre-dispatch admission outcome. */
export interface SaasHostAdmissionRefusal {
  readonly admitted: false;
  readonly dryRun: true;
  readonly tenant: TenantId;
  readonly declarationId: string;
  readonly code: SaasHostRefusalCode;
  readonly reason: string;
  readonly blockers: readonly SaasHostBlocker[];
  readonly missingCapabilities?: readonly string[];
  readonly missingToolsets?: readonly string[];
  readonly missingDependencies?: readonly EnvironmentDependency[];
}

/** Admitted dry-run outcome (advisory only; dispatch always re-checks freshly). */
export interface SaasHostAdmissionAccepted {
  readonly admitted: true;
  readonly dryRun: true;
  readonly tenant: TenantId;
  readonly actor: CapabilityActor;
  readonly declaration: RegisteredSaasCapability;
  readonly digest: string;
  readonly device: DeviceRecord;
  readonly presence?: PresenceHint;
  readonly account?: DesensitizedTenantAccount;
  readonly target: ExecutionTarget;
  readonly requiredToolsets: readonly string[];
}

export type SaasHostAdmissionResult = SaasHostAdmissionAccepted | SaasHostAdmissionRefusal;

/** Input to {@link ExperimentalSaasHost.dispatchOperation}. */
export interface SaasHostDispatchRequest extends SaasHostAdmissionRequest {
  readonly taskId?: string;
  readonly agentRef?: AgentRef;
  readonly instruction: string;
}

/** Outcome of {@link ExperimentalSaasHost.dispatchOperation}. */
export type SaasHostDispatchResult =
  | {
      readonly dispatched: true;
      readonly tenant: TenantId;
      readonly actor: CapabilityActor;
      readonly taskId: string;
      readonly offer: EnqueuedOffer;
      readonly account?: DesensitizedTenantAccount;
    }
  | {
      readonly dispatched: false;
      readonly refusal: SaasHostAdmissionRefusal;
    };

/** Aggregated task readback scoped strictly to the owning tenant. */
export interface SaasHostTaskState {
  readonly attempt: TaskAttempt | undefined;
  readonly offer: TaskOfferReadback | undefined;
  readonly result: TerminalResult | undefined;
  readonly activity: ActivityTail | undefined;
  readonly approvals: ApprovalTimelineTail | undefined;
}

/** Options for {@link createExperimentalSaasHost}. */
export interface ExperimentalSaasHostOptions {
  readonly cloud: ByokCloud;
  readonly store?: SaasHostStore;
  readonly accounts?: SaasHostAccountPort;
  readonly declarations?: readonly SaasHostCapability[];
  readonly egressPolicy?: EgressPolicy;
  readonly clock?: Clock;
  readonly nextTaskId?: () => string;
}

/** Options for {@link ExperimentalSaasHost.revokeTenantCapability}. */
export interface RevokeTenantCapabilityOptions {
  /**
   * When `true`, atomically fences and requests cancellation in `@byok-sdk/cloud`
   * for every unsettled task of `(tenant, declarationId)` across all stateless
   * workers sharing `SaasHostStore`. Already-settled receipts are preserved.
   *
   * Defaults to `false`: revoking a grant stops future admission immediately
   * without silently cancelling already-admitted executions (ADR-0088 D5).
   */
  readonly cancelInFlight?: boolean;
  /** Optional cancellation reason recorded when `cancelInFlight` is `true`. */
  readonly reason?: string;
}

/** Outcome of {@link ExperimentalSaasHost.revokeTenantCapability}. */
export interface RevokeTenantCapabilityResult {
  readonly tenantId: TenantId;
  readonly declarationId: string;
  readonly revoked: boolean;
  readonly cancelInFlight: boolean;
  readonly cancelledTaskIds: readonly string[];
  readonly alreadyTerminalTaskIds: readonly string[];
  readonly pendingCancelTaskIds: readonly string[];
}

/**
 * @experimental
 * Stateless read-only Topology H SaaS Host orchestrator over `@byok-sdk/cloud`.
 */
export interface ExperimentalSaasHost {
  registerDeclaration(capability: SaasHostCapability): RegisteredSaasCapability;
  getDeclaration(declarationId: string): RegisteredSaasCapability | undefined;
  grantTenantCapability(
    tenant: TenantId,
    declarationId: string,
    options?: { readonly enabled?: boolean; readonly allowedActors?: readonly CapabilityActor[] },
  ): Promise<TenantCapabilityGrant>;
  revokeTenantCapability(
    tenant: TenantId,
    declarationId: string,
    options?: RevokeTenantCapabilityOptions,
  ): Promise<RevokeTenantCapabilityResult>;
  inspectDeclaration(declarationId: string, tenant?: TenantId): Promise<DesensitizedDeclarationInspection>;
  dryRunOperation(request: SaasHostAdmissionRequest): Promise<SaasHostAdmissionResult>;
  dispatchOperation(request: SaasHostDispatchRequest): Promise<SaasHostDispatchResult>;
  approveTask(tenant: TenantId, taskId: string, opts?: ApproveTaskOptions): Promise<EnqueuedAgentControl>;
  rejectTask(tenant: TenantId, taskId: string, opts?: RejectTaskOptions): Promise<EnqueuedAgentControl>;
  cancelTask(tenant: TenantId, taskId: string, reason?: string): Promise<TaskAttempt>;
  readTaskState(tenant: TenantId, taskId: string): Promise<SaasHostTaskState>;
  syncTenantOutcome(tenant: TenantId, taskId: string): Promise<TenantExecutionReceipt>;
  listTenantReceipts(tenant: TenantId): Promise<readonly TenantExecutionReceipt[]>;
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

const EMPTY_ACCOUNT_PORT: SaasHostAccountPort = Object.freeze({
  async getAccount(): Promise<SaasHostAccountLookup> {
    return { kind: 'missing' };
  },
  async listAccounts(): Promise<readonly DesensitizedTenantAccount[]> {
    return Object.freeze([]);
  },
});

function systemClock(): Clock {
  return { now: () => new Date() };
}

function defaultNextTaskId(): string {
  return `task_${globalThis.crypto.randomUUID()}`;
}

function uniqueStrings<T extends string>(items: readonly T[]): readonly T[] {
  const out: T[] = [];
  for (const item of items) {
    if (!out.includes(item)) out.push(item);
  }
  return Object.freeze(out);
}

function isNonEmptyTrimmed(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim();
}

function isCapabilityActor(value: unknown): value is CapabilityActor {
  return typeof value === 'string' && (CAPABILITY_ACTORS as readonly string[]).includes(value);
}

function isAccountStatus(value: unknown): value is TenantAccountStatus {
  return typeof value === 'string' && (ACCOUNT_STATUSES as readonly string[]).includes(value);
}

function operationToolsets(operation: Operation): readonly string[] {
  return operation.protocol === 'mcp' ? Object.freeze([operation.extensionId]) : Object.freeze([]);
}

function readExecutedAccountLabel(document: unknown): string | undefined {
  if (document === null || typeof document !== 'object' || Array.isArray(document)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(document, 'accountLabel');
  if (!descriptor || !('value' in descriptor) || !isNonEmptyTrimmed(descriptor.value)) return undefined;
  return descriptor.value;
}

function assertTenant(tenant: TenantId): void {
  if (!isTenantId(tenant)) {
    throw new ByokCloudError('coordination_input_invalid', 'Expected a valid TenantId.');
  }
}

/**
 * Identifies `ByokCloud.submitAgentExecution` failures that deterministically
 * prove zero offer was appended to the device mailbox.
 *
 * Unknown/transport errors (including `TaskOfferAppendRefusedError` with a
 * non-admission cause), `DeviceRetiredError` (device retired; offer rolled back
 * with zero task committed), and post-append or conflict errors return false so
 * freshly claimed task ownership stays fail-closed.
 */
function isDeterministicPreCommitOfferRefusal(error: unknown): boolean {
  if (!isCloudError(error)) return false;
  if (error.code === 'task_offer_append_refused') {
    return (
      isCoreError(error.cause, 'storage_entitlement_missing') ||
      isCoreError(error.cause, 'storage_quota_exceeded') ||
      isCoreError(error.cause, 'storage_write_suspended')
    );
  }
  return (
    error.code === 'agent_capability_missing' ||
    error.code === 'invalid_request' ||
    error.code === 'agent_message_consumer_missing' ||
    error.code === 'agent_message_sealed_consumer_missing'
  );
}

function refuse(
  tenant: TenantId,
  declarationId: string,
  code: SaasHostRefusalCode,
  reason: string,
  resolver: 'owner' | 'operator' = 'operator',
): SaasHostAdmissionRefusal {
  return Object.freeze({
    admitted: false as const,
    dryRun: true as const,
    tenant,
    declarationId,
    code,
    reason,
    blockers: Object.freeze<readonly SaasHostBlocker[]>([{ code, resolver, message: reason }]),
  });
}

function sanitizeAccount(
  expectedTenant: TenantId,
  raw: DesensitizedTenantAccount,
): { readonly ok: true; readonly account: DesensitizedTenantAccount } | { readonly ok: false; readonly code: SaasHostRefusalCode; readonly reason: string } {
  if (raw === null || typeof raw !== 'object') {
    return { ok: false, code: 'tenant_account_unavailable', reason: 'Host account port returned a malformed account record.' };
  }
  if (raw.tenantId !== expectedTenant) {
    return {
      ok: false,
      code: 'cross_tenant_access_denied',
      reason: `Account ${String(raw.accountId)} belongs to another tenant and cannot be used by ${expectedTenant}.`,
    };
  }
  if (!logicalId(raw.accountId) || !isNonEmptyTrimmed(raw.declarationId) || !isNonEmptyTrimmed(raw.accountLabel) || !isAccountStatus(raw.status)) {
    return {
      ok: false,
      code: 'tenant_account_unavailable',
      reason: `Account ${String(raw.accountId)} in tenant ${expectedTenant} has invalid desensitized metadata.`,
    };
  }
  return {
    ok: true,
    account: Object.freeze({
      accountId: raw.accountId,
      tenantId: raw.tenantId,
      declarationId: raw.declarationId,
      accountLabel: raw.accountLabel,
      status: raw.status,
    }),
  };
}

function stableJsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!stableJsonEqual(left[i], right[i])) return false;
    }
    return true;
  }
  const leftKeys = Object.keys(left as Record<string, unknown>).sort();
  const rightKeys = Object.keys(right as Record<string, unknown>).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  for (let i = 0; i < leftKeys.length; i += 1) {
    const key = leftKeys[i]!;
    if (key !== rightKeys[i]) return false;
    if (!stableJsonEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key])) return false;
  }
  return true;
}

/**
 * @experimental
 * Creates a single-process Topology H SaaS Host over `@byok-sdk/cloud`.
 *
 * State is injected via `store` (defaulting to a fresh per-instance
 * {@link ProcessLocalSaasHostStore}), and account availability is queried via the
 * desensitized `accounts` port so credentials never enter `@byok-sdk/cloud`.
 */
export function createExperimentalSaasHost(options: ExperimentalSaasHostOptions): ExperimentalSaasHost {
  const cloud = options.cloud;
  const store = options.store ?? createProcessLocalSaasHostStore();
  const accountsPort = options.accounts ?? EMPTY_ACCOUNT_PORT;
  const egressPolicy = options.egressPolicy ?? DEFAULT_SAAS_EGRESS_POLICY;
  const clock = options.clock ?? systemClock();
  const nextTaskId = options.nextTaskId ?? defaultNextTaskId;

  // Immutable per-instance declaration registry keyed by `<extensionId>/<id>`.
  const declarationRegistry: Record<string, RegisteredSaasCapability> = Object.create(null);

  function registerDeclaration({ operation, requirements = {} }: SaasHostCapability): RegisteredSaasCapability {
    const validated = readOperation(operation);
    const rawCaps = requirements.deviceCapabilities ?? [];
    if (!Array.isArray(rawCaps) || rawCaps.some((cap) => !isNonEmptyTrimmed(cap))) {
      throw new SaasHostRefusalError(
        'invalid_capability_declaration',
        'Declaration deviceCapabilities must be an array of non-empty trimmed strings.',
      );
    }
    const registered: RegisteredSaasCapability = Object.freeze({
      id: operationKey(validated),
      operation: validated,
      // Own every nested value so caller edits cannot alter any tenant's admission.
      requirements: Object.freeze({
        account: requirements.account === true,
        deviceCapabilities: uniqueStrings(rawCaps),
        harnessCapabilities: Object.freeze({
          ...(requirements.harnessCapabilities?.mcpToolsets === undefined
            ? {}
            : { mcpToolsets: requirements.harnessCapabilities.mcpToolsets === true }),
          ...(requirements.harnessCapabilities?.approvalInteractive === undefined
            ? {}
            : { approvalInteractive: requirements.harnessCapabilities.approvalInteractive === true }),
        }),
      }),
    });
    declarationRegistry[registered.id] = registered;
    return registered;
  }

  function getDeclaration(declarationId: string): RegisteredSaasCapability | undefined {
    return Object.hasOwn(declarationRegistry, declarationId) ? declarationRegistry[declarationId] : undefined;
  }

  for (const declaration of options.declarations ?? []) {
    registerDeclaration(declaration);
  }

  async function assertTaskOwner(tenant: TenantId, taskId: string): Promise<void> {
    assertTenant(tenant);
    if (!isNonEmptyTrimmed(taskId)) {
      throw new SaasHostRefusalError('invalid_request', 'Task id must be a non-empty trimmed string.');
    }
    const ownership = await store.checkTaskOwnership(tenant, taskId);
    if (ownership === 'conflict') {
      throw new SaasHostRefusalError(
        'cross_tenant_access_denied',
        `Tenant ${tenant} is not authorized to access task ${taskId}.`,
      );
    }
    if (ownership === 'missing') {
      throw new SaasHostRefusalError(
        'task_not_found',
        `Task ${taskId} has no ownership record in tenant ${tenant}.`,
      );
    }
  }

  async function grantTenantCapability(
    tenant: TenantId,
    declarationId: string,
    grantOptions: { readonly enabled?: boolean; readonly allowedActors?: readonly CapabilityActor[] } = {},
  ): Promise<TenantCapabilityGrant> {
    assertTenant(tenant);
    if (getDeclaration(declarationId) === undefined) {
      throw new SaasHostRefusalError('invalid_capability_declaration', `Unknown declaration ${declarationId}.`);
    }
    const actors = grantOptions.allowedActors ?? CAPABILITY_ACTORS;
    if (!Array.isArray(actors) || actors.length === 0 || actors.some((actor) => !isCapabilityActor(actor))) {
      throw new SaasHostRefusalError('invalid_request', 'Grant allowedActors must be a non-empty list of valid actors.');
    }
    const grant: TenantCapabilityGrant = Object.freeze({
      tenantId: tenant,
      declarationId,
      enabled: grantOptions.enabled ?? true,
      allowedActors: uniqueStrings(actors),
      grantedAt: clock.now().toISOString(),
    });
    await store.putGrant(tenant, grant);
    return grant;
  }

  async function revokeTenantCapability(
    tenant: TenantId,
    declarationId: string,
    revokeOptions?: RevokeTenantCapabilityOptions,
  ): Promise<RevokeTenantCapabilityResult> {
    assertTenant(tenant);
    if (!isNonEmptyTrimmed(declarationId)) {
      throw new SaasHostRefusalError('invalid_request', 'Declaration id must be a non-empty trimmed string.');
    }
    const cancelInFlight = revokeOptions?.cancelInFlight === true;
    const reason = revokeOptions?.reason;
    if (reason !== undefined && !isNonEmptyTrimmed(reason)) {
      throw new SaasHostRefusalError('invalid_request', 'Revocation cancellation reason must be a non-empty trimmed string.');
    }

    let revoked: boolean;
    let inFlightTaskIds: readonly string[];
    if (store.revokeGrant !== undefined) {
      const outcome = await store.revokeGrant(tenant, declarationId, {
        cancelInFlight,
        ...(reason === undefined ? {} : { reason }),
        revokedAt: clock.now().toISOString(),
      });
      revoked = outcome.revoked;
      inFlightTaskIds = outcome.inFlightTaskIds;
    } else {
      revoked = (await store.getGrant(tenant, declarationId)) !== undefined;
      await store.deleteGrant(tenant, declarationId);
      if (cancelInFlight) {
        const receipts = await store.listReceipts(tenant);
        inFlightTaskIds = uniqueStrings(
          receipts
            .filter((receipt) => receipt.declarationId === declarationId && receipt.status === 'offered')
            .map((receipt) => receipt.taskId)
            .sort(),
        );
      } else {
        inFlightTaskIds = Object.freeze([]);
      }
    }

    const cancelledTaskIds: string[] = [];
    const alreadyTerminalTaskIds: string[] = [];
    const pendingCancelTaskIds: string[] = [];

    if (cancelInFlight) {
      for (const taskId of inFlightTaskIds) {
        try {
          const attempt = await cloud.cancelTask(tenant, taskId, reason);
          if (attempt.cancellation !== undefined) {
            cancelledTaskIds.push(taskId);
          } else {
            alreadyTerminalTaskIds.push(taskId);
          }
        } catch (error) {
          if (isCloudError(error, 'task_not_found')) {
            pendingCancelTaskIds.push(taskId);
            continue;
          }
          if (isCloudError(error, 'task_already_settled')) {
            alreadyTerminalTaskIds.push(taskId);
            continue;
          }
          throw error;
        }
      }
    }

    return Object.freeze({
      tenantId: tenant,
      declarationId,
      revoked,
      cancelInFlight,
      cancelledTaskIds: Object.freeze(cancelledTaskIds),
      alreadyTerminalTaskIds: Object.freeze(alreadyTerminalTaskIds),
      pendingCancelTaskIds: Object.freeze(pendingCancelTaskIds),
    });
  }

  async function inspectDeclaration(
    declarationId: string,
    tenant?: TenantId,
  ): Promise<DesensitizedDeclarationInspection> {
    const declaration = getDeclaration(declarationId);
    if (declaration === undefined) {
      throw new SaasHostRefusalError('invalid_capability_declaration', `Unknown declaration ${declarationId}.`);
    }
    const [digest, environment] = await Promise.all([
      operationDigest(declaration.operation),
      Promise.resolve(evaluateSaasHostEnvironment(declaration.operation)),
    ]);
    if (tenant === undefined) {
      return Object.freeze({ dryRun: true as const, declaration, digest, environment });
    }
    assertTenant(tenant);
    const [grant, rawAccounts] = await Promise.all([
      store.getGrant(tenant, declarationId),
      accountsPort.listAccounts(tenant, declarationId),
    ]);
    const sanitizedAccounts: DesensitizedTenantAccount[] = [];
    for (const raw of rawAccounts) {
      const checked = sanitizeAccount(tenant, raw);
      if (!checked.ok) {
        throw new SaasHostRefusalError(checked.code, checked.reason);
      }
      if (checked.account.declarationId === declarationId) {
        sanitizedAccounts.push(checked.account);
      }
    }
    return Object.freeze({
      dryRun: true as const,
      declaration,
      digest,
      environment,
      tenant: Object.freeze({
        tenantId: tenant,
        granted: grant !== undefined,
        enabled: grant?.enabled === true,
        allowedActors: grant?.allowedActors ?? Object.freeze([]),
        accounts: Object.freeze(sanitizedAccounts),
      }),
    });
  }

  async function dryRunOperation(request: SaasHostAdmissionRequest): Promise<SaasHostAdmissionResult> {
    assertTenant(request.tenant);
    const declarationId = typeof request.declarationId === 'string' ? request.declarationId : '';
    if (!isCapabilityActor(request.actor)) {
      return refuse(request.tenant, declarationId, 'invalid_request', 'Explicit Host-authenticated actor (person, bot, or routine) is required.');
    }
    if (!isNonEmptyTrimmed(request.declarationId)) {
      return refuse(request.tenant, declarationId, 'invalid_capability_declaration', 'Declaration id must be a non-empty trimmed string.');
    }
    if (!isNonEmptyTrimmed(request.deviceId)) {
      return refuse(request.tenant, request.declarationId, 'invalid_request', 'Device id must be a non-empty trimmed string.');
    }
    if (request.accountId !== undefined && !logicalId(request.accountId)) {
      return refuse(request.tenant, request.declarationId, 'invalid_request', 'Account id must be a logical identifier.');
    }
    if (request.harnessId !== undefined && !isNonEmptyTrimmed(request.harnessId)) {
      return refuse(request.tenant, request.declarationId, 'invalid_request', 'Harness id must be a non-empty trimmed string.');
    }
    if (
      request.extraRequiredDeviceCapabilities !== undefined &&
      (!Array.isArray(request.extraRequiredDeviceCapabilities) ||
        request.extraRequiredDeviceCapabilities.some((cap) => !isNonEmptyTrimmed(cap)))
    ) {
      return refuse(request.tenant, request.declarationId, 'invalid_request', 'extraRequiredDeviceCapabilities must contain non-empty trimmed strings.');
    }
    if (
      request.extraRequiredToolsets !== undefined &&
      (!Array.isArray(request.extraRequiredToolsets) ||
        request.extraRequiredToolsets.some((toolset) => !logicalId(toolset)))
    ) {
      return refuse(request.tenant, request.declarationId, 'invalid_request', 'extraRequiredToolsets must contain valid logical identifiers.');
    }
    if (request.terminalProjection !== undefined) {
      const parsedProjection = TerminalProjectionSelectionSchema.safeParse(request.terminalProjection);
      if (!parsedProjection.success) {
        return refuse(
          request.tenant,
          request.declarationId,
          'invalid_request',
          `Invalid terminalProjection: ${parsedProjection.error.issues[0]?.message ?? 'schema validation failed'}.`,
        );
      }
    }

    const declaration = getDeclaration(request.declarationId);
    if (declaration === undefined) {
      return refuse(
        request.tenant,
        request.declarationId,
        'invalid_capability_declaration',
        `Unknown capability declaration ${request.declarationId}.`,
      );
    }

    // 1. ADR-0088 D6 stateless read-only Topology H environment compatibility gate.
    const envCheck = evaluateSaasHostEnvironment(declaration.operation);
    if (!envCheck.supported) {
      const primary = envCheck.blockers[0]!;
      const missingDependencies = uniqueStrings(
        envCheck.blockers.flatMap((b) => (b.dependency === undefined ? [] : [b.dependency])),
      );
      return Object.freeze({
        admitted: false as const,
        dryRun: true as const,
        tenant: request.tenant,
        declarationId: declaration.id,
        code: primary.code,
        reason: primary.message,
        blockers: envCheck.blockers,
        ...(missingDependencies.length > 0 ? { missingDependencies } : {}),
      });
    }

    // 2. Tenant capability grant gate (freshly read from SaasHostStore).
    const grant = await store.getGrant(request.tenant, declaration.id);
    if (grant === undefined) {
      return refuse(
        request.tenant,
        declaration.id,
        'tenant_capability_not_granted',
        `Tenant ${request.tenant} does not have a grant for capability ${declaration.id}.`,
      );
    }
    if (!grant.enabled) {
      return refuse(
        request.tenant,
        declaration.id,
        'tenant_capability_disabled',
        `Capability ${declaration.id} is disabled for tenant ${request.tenant}.`,
      );
    }
    if (!grant.allowedActors.includes(request.actor)) {
      return refuse(
        request.tenant,
        declaration.id,
        'tenant_capability_not_granted',
        `Actor ${request.actor} is not permitted for capability ${declaration.id} in tenant ${request.tenant}.`,
      );
    }

    // 3. Desensitized tenant account availability gate (freshly queried from Host port; credentials never leave Host).
    let account: DesensitizedTenantAccount | undefined;
    if (declaration.requirements.account || request.accountId !== undefined) {
      if (request.accountId !== undefined) {
        const lookup = await accountsPort.getAccount(request.tenant, request.accountId);
        if (lookup.kind === 'cross_tenant') {
          return refuse(
            request.tenant,
            declaration.id,
            'cross_tenant_access_denied',
            `Account ${request.accountId} belongs to another tenant and cannot be used by ${request.tenant}.`,
          );
        }
        if (lookup.kind === 'missing') {
          return refuse(
            request.tenant,
            declaration.id,
            'tenant_account_missing',
            `Account ${request.accountId} is not bound in tenant ${request.tenant}.`,
          );
        }
        const checked = sanitizeAccount(request.tenant, lookup.account);
        if (!checked.ok) {
          return refuse(request.tenant, declaration.id, checked.code, checked.reason);
        }
        if (checked.account.declarationId !== declaration.id) {
          return refuse(
            request.tenant,
            declaration.id,
            'cross_tenant_access_denied',
            `Account ${request.accountId} is bound to ${checked.account.declarationId}, not ${declaration.id}.`,
          );
        }
        if (checked.account.status !== 'active') {
          return refuse(
            request.tenant,
            declaration.id,
            'tenant_account_unavailable',
            `Account ${request.accountId} in tenant ${request.tenant} is ${checked.account.status}.`,
          );
        }
        account = checked.account;
      } else {
        const rawList = await accountsPort.listAccounts(request.tenant, declaration.id);
        const matching: DesensitizedTenantAccount[] = [];
        for (const raw of rawList) {
          const checked = sanitizeAccount(request.tenant, raw);
          if (!checked.ok) {
            return refuse(request.tenant, declaration.id, checked.code, checked.reason);
          }
          if (checked.account.declarationId === declaration.id) {
            matching.push(checked.account);
          }
        }
        const active = matching.find((item) => item.status === 'active');
        if (active === undefined) {
          return matching.length > 0
            ? refuse(
                request.tenant,
                declaration.id,
                'tenant_account_unavailable',
                `All accounts for ${declaration.id} in tenant ${request.tenant} are unavailable.`,
              )
            : refuse(
                request.tenant,
                declaration.id,
                'tenant_account_missing',
                `Tenant ${request.tenant} has no active account bound for ${declaration.id}.`,
              );
        }
        account = active;
      }
    }

    // 4. Paired device directory, capabilities, harness, and toolset inventory checks via @byok-sdk/cloud.
    const devices = await cloud.listDevices(request.tenant);
    const device = devices.find((candidate) => candidate.deviceId === request.deviceId);
    if (device === undefined) {
      return refuse(
        request.tenant,
        declaration.id,
        'device_not_found_in_tenant',
        `Device ${request.deviceId} is not paired to tenant ${request.tenant}.`,
      );
    }
    if (device.revoked) {
      return refuse(
        request.tenant,
        declaration.id,
        'device_revoked',
        `Device ${request.deviceId} in tenant ${request.tenant} is revoked.`,
      );
    }

    const requiredToolsets = uniqueStrings([
      ...operationToolsets(declaration.operation),
      ...(request.extraRequiredToolsets ?? []),
    ]);
    const target: ExecutionTarget =
      request.harnessId !== undefined
        ? { lane: 'harness', harnessId: request.harnessId, selection: { mode: 'device-default' } }
        : { lane: 'auto' };
    // Derive baseline device capabilities from the exact protocol gate authority
    // used by ByokCloud.submitAgentExecution so dry-run and dispatch never drift.
    const baselineCapabilities = requiredReceiverCapabilities('task.offer', {
      session: { mode: 'fresh' },
      target,
      ...(requiredToolsets.length > 0 ? { requiredToolsets } : {}),
      egressPolicy,
      terminalProjection: request.terminalProjection ?? { mode: 'none' },
    });
    const requiredCaps = uniqueStrings([
      ...baselineCapabilities,
      ...declaration.requirements.deviceCapabilities,
      ...(request.extraRequiredDeviceCapabilities ?? []),
    ]);
    const advertisedCaps = device.capabilities ?? [];
    const missingCapabilities = requiredCaps.filter((flag) => !advertisedCaps.includes(flag));
    if (missingCapabilities.length > 0) {
      return Object.freeze({
        admitted: false as const,
        dryRun: true as const,
        tenant: request.tenant,
        declarationId: declaration.id,
        code: 'device_capability_missing' as const,
        reason: `Device ${device.deviceId} in tenant ${request.tenant} lacks required capabilities (${missingCapabilities.join(', ')}).`,
        blockers: Object.freeze<readonly SaasHostBlocker[]>([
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
        dryRun: true as const,
        tenant: request.tenant,
        declarationId: declaration.id,
        code: 'environment_dependency_runtime_missing' as const,
        reason: `Device ${device.deviceId} in tenant ${request.tenant} has no advertised runtime harness.`,
        blockers: Object.freeze<readonly SaasHostBlocker[]>([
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
    if (matchingHarness === undefined) {
      return refuse(
        request.tenant,
        declaration.id,
        'device_harness_missing',
        `Device ${device.deviceId} has no harness matching capability requirements for ${declaration.id}.`,
      );
    }

    const presence = (await cloud.listPresence(request.tenant)).find((hint) => hint.deviceId === request.deviceId);
    if (requiredToolsets.length > 0) {
      const configured = presence?.configuredToolsets;
      if (configured === undefined) {
        return Object.freeze({
          admitted: false as const,
          dryRun: true as const,
          tenant: request.tenant,
          declarationId: declaration.id,
          code: 'device_toolset_missing' as const,
          reason: `Device ${device.deviceId} has not published toolset inventory for ${declaration.id}.`,
          blockers: Object.freeze<readonly SaasHostBlocker[]>([
            {
              code: 'device_toolset_missing',
              resolver: 'owner',
              message: `Unverified local MCP toolsets: ${requiredToolsets.join(', ')}`,
            },
          ]),
          missingToolsets: requiredToolsets,
        });
      }
      const missingToolsets = requiredToolsets.filter((id) => !configured.includes(id));
      if (missingToolsets.length > 0) {
        return Object.freeze({
          admitted: false as const,
          dryRun: true as const,
          tenant: request.tenant,
          declarationId: declaration.id,
          code: 'device_toolset_missing' as const,
          reason: `Device ${device.deviceId} lacks configured toolsets (${missingToolsets.join(', ')}).`,
          blockers: Object.freeze<readonly SaasHostBlocker[]>([
            {
              code: 'device_toolset_missing',
              resolver: 'owner',
              message: `Missing local MCP toolsets: ${missingToolsets.join(', ')}`,
            },
          ]),
          missingToolsets: Object.freeze(missingToolsets),
        });
      }
    }

    // 5. Account-bound operations require a result-document projection so syncTenantOutcome can verify result.document.accountLabel.
    if (account !== undefined && request.terminalProjection?.mode !== 'result-document') {
      return refuse(
        request.tenant,
        declaration.id,
        'tenant_account_unverified',
        `Account-bound operation ${declaration.id} requires a result-document terminalProjection to verify account ${account.accountLabel}.`,
      );
    }

    const digest = await operationDigest(declaration.operation);

    return Object.freeze({
      admitted: true as const,
      dryRun: true as const,
      tenant: request.tenant,
      actor: request.actor,
      declaration,
      digest,
      device,
      ...(presence === undefined ? {} : { presence }),
      ...(account === undefined ? {} : { account }),
      target,
      requiredToolsets,
    });
  }

  async function dispatchOperation(request: SaasHostDispatchRequest): Promise<SaasHostDispatchResult> {
    assertTenant(request.tenant);
    const declarationId = typeof request.declarationId === 'string' ? request.declarationId : '';
    if (!isNonEmptyTrimmed(request.instruction)) {
      return Object.freeze({
        dispatched: false as const,
        refusal: refuse(request.tenant, declarationId, 'invalid_request', 'Instruction must be a non-empty trimmed string.'),
      });
    }
    if (request.taskId !== undefined && !isNonEmptyTrimmed(request.taskId)) {
      return Object.freeze({
        dispatched: false as const,
        refusal: refuse(request.tenant, declarationId, 'invalid_request', 'Task id must be a non-empty trimmed string.'),
      });
    }

    // Always re-run the complete admission check freshly before any dispatch.
    const admission = await dryRunOperation(request);
    if (!admission.admitted) {
      return Object.freeze({ dispatched: false as const, refusal: admission });
    }

    const taskId = request.taskId ?? nextTaskId();
    if (!isNonEmptyTrimmed(taskId)) {
      return Object.freeze({
        dispatched: false as const,
        refusal: refuse(admission.tenant, admission.declaration.id, 'invalid_request', 'Generated task id must be a non-empty trimmed string.'),
      });
    }

    const existingOwnership = await store.checkTaskOwnership(admission.tenant, taskId);
    if (existingOwnership === 'conflict') {
      return Object.freeze({
        dispatched: false as const,
        refusal: refuse(
          admission.tenant,
          admission.declaration.id,
          'cross_tenant_access_denied',
          `Task id ${taskId} belongs to another tenant.`,
        ),
      });
    }
    if (existingOwnership === 'owned') {
      return Object.freeze({
        dispatched: false as const,
        refusal: refuse(
          admission.tenant,
          admission.declaration.id,
          'task_outcome_conflict',
          `Task id ${taskId} was already dispatched in tenant ${admission.tenant}; refusing duplicate dispatch.`,
        ),
      });
    }

    const parsedInput = AgentExecutionInputSchema.safeParse({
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
        ...(admission.requiredToolsets.length > 0 ? { requiredToolsets: [...admission.requiredToolsets] } : {}),
        egressPolicy,
        terminalProjection: request.terminalProjection ?? { mode: 'none' },
      },
    });
    if (!parsedInput.success) {
      return Object.freeze({
        dispatched: false as const,
        refusal: refuse(
          admission.tenant,
          admission.declaration.id,
          'invalid_request',
          `Invalid agent execution payload: ${parsedInput.error.issues[0]?.message ?? 'schema validation failed'}.`,
        ),
      });
    }

    const claimedAt = clock.now().toISOString();
    const claim = await store.claimTaskOwnership(admission.tenant, taskId, {
      declarationId: admission.declaration.id,
      actor: admission.actor,
      deviceId: admission.device.deviceId,
      ...(admission.account === undefined
        ? {}
        : {
            accountId: admission.account.accountId,
            accountLabel: admission.account.accountLabel,
          }),
      claimedAt,
    });
    if (claim === 'grant_missing') {
      return Object.freeze({
        dispatched: false as const,
        refusal: refuse(
          admission.tenant,
          admission.declaration.id,
          'tenant_capability_not_granted',
          `Tenant ${admission.tenant} no longer has an active grant for capability ${admission.declaration.id}.`,
        ),
      });
    }
    if (claim === 'grant_disabled') {
      return Object.freeze({
        dispatched: false as const,
        refusal: refuse(
          admission.tenant,
          admission.declaration.id,
          'tenant_capability_disabled',
          `Capability ${admission.declaration.id} is disabled for tenant ${admission.tenant}.`,
        ),
      });
    }
    if (claim === 'conflict') {
      return Object.freeze({
        dispatched: false as const,
        refusal: refuse(
          admission.tenant,
          admission.declaration.id,
          'cross_tenant_access_denied',
          `Task id ${taskId} belongs to another tenant.`,
        ),
      });
    }
    if (claim === 'owned') {
      return Object.freeze({
        dispatched: false as const,
        refusal: refuse(
          admission.tenant,
          admission.declaration.id,
          'task_outcome_conflict',
          `Task id ${taskId} was already dispatched in tenant ${admission.tenant}; refusing duplicate dispatch.`,
        ),
      });
    }

    // If a concurrent revokeTenantCapability({ cancelInFlight: true }) fenced
    // this ownership claim before submitAgentExecution started, abort cleanly
    // with zero offer appended.
    const preIntent = await store.getTaskIntent?.(admission.tenant, taskId);
    if (preIntent?.cancelRequestedAt !== undefined) {
      await store.releaseTaskOwnership?.(admission.tenant, taskId);
      return Object.freeze({
        dispatched: false as const,
        refusal: refuse(
          admission.tenant,
          admission.declaration.id,
          'tenant_capability_not_granted',
          `Capability ${admission.declaration.id} was revoked before task ${taskId} could be submitted.`,
        ),
      });
    }

    let offer: EnqueuedOffer;
    try {
      offer = await cloud.submitAgentExecution(admission.tenant, parsedInput.data);
    } catch (error) {
      if (isDeterministicPreCommitOfferRefusal(error)) {
        await store.releaseTaskOwnership?.(admission.tenant, taskId);
      }
      throw error;
    }
    await store.putReceipt(admission.tenant, {
      tenantId: admission.tenant,
      taskId: offer.taskId,
      declarationId: admission.declaration.id,
      deviceId: admission.device.deviceId,
      ...(admission.account === undefined
        ? {}
        : {
            accountId: admission.account.accountId,
            accountLabel: admission.account.accountLabel,
          }),
      status: 'offered',
      recordedAt: clock.now().toISOString(),
    });

    // Converge any concurrent revokeTenantCapability({ cancelInFlight: true })
    // that fenced this task while submitAgentExecution was in flight.
    const postIntent = await store.getTaskIntent?.(admission.tenant, offer.taskId);
    if (postIntent?.cancelRequestedAt !== undefined) {
      await cloud.cancelTask(admission.tenant, offer.taskId, postIntent.cancelReason).catch((error) => {
        if (!isCloudError(error, 'task_already_settled')) throw error;
      });
    }

    return Object.freeze({
      dispatched: true as const,
      tenant: admission.tenant,
      actor: admission.actor,
      taskId: offer.taskId,
      offer,
      ...(admission.account === undefined ? {} : { account: admission.account }),
    });
  }

  async function approveTask(tenant: TenantId, taskId: string, opts?: ApproveTaskOptions): Promise<EnqueuedAgentControl> {
    await assertTaskOwner(tenant, taskId);
    return cloud.approveTask(tenant, taskId, opts);
  }

  async function rejectTask(tenant: TenantId, taskId: string, opts?: RejectTaskOptions): Promise<EnqueuedAgentControl> {
    await assertTaskOwner(tenant, taskId);
    return cloud.rejectTask(tenant, taskId, opts);
  }

  async function cancelTask(tenant: TenantId, taskId: string, reason?: string): Promise<TaskAttempt> {
    await assertTaskOwner(tenant, taskId);
    return cloud.cancelTask(tenant, taskId, reason);
  }

  async function readTaskState(tenant: TenantId, taskId: string): Promise<SaasHostTaskState> {
    await assertTaskOwner(tenant, taskId);
    const [attempt, offer, result, activity, approvals] = await Promise.all([
      cloud.readTaskAttempt(tenant, taskId),
      cloud.readTaskOffer(tenant, taskId),
      cloud.readTaskResult(tenant, taskId),
      cloud.readActivity(tenant, taskId),
      cloud.readApprovalTimeline(tenant, taskId),
    ]);
    return Object.freeze({ attempt, offer, result, activity, approvals });
  }

  async function syncTenantOutcome(tenant: TenantId, taskId: string): Promise<TenantExecutionReceipt> {
    await assertTaskOwner(tenant, taskId);
    const [existingReceipt, intent] = await Promise.all([
      store.getReceipt(tenant, taskId),
      store.getTaskIntent !== undefined ? store.getTaskIntent(tenant, taskId) : Promise.resolve(undefined),
    ]);
    if (existingReceipt === undefined && intent === undefined) {
      throw new SaasHostRefusalError('task_not_found', `Task ${taskId} has no receipt in tenant ${tenant}.`);
    }

    let [attempt, result] = await Promise.all([
      cloud.readTaskAttempt(tenant, taskId),
      cloud.readTaskResult(tenant, taskId),
    ]);

    // Recover a task whose submitting worker crashed after submitAgentExecution
    // committed in @byok-sdk/cloud and before putReceipt ran.
    let existing: TenantExecutionReceipt;
    let recoveredFromIntent = false;
    if (existingReceipt !== undefined) {
      existing = existingReceipt;
    } else {
      if (attempt === undefined && result === undefined) {
        throw new SaasHostRefusalError(
          'task_outcome_missing',
          `Task ${taskId} has no attempt or terminal result in @byok-sdk/cloud; refusing to assume recovery or re-dispatch.`,
          Object.freeze({ taskId }),
        );
      }
      existing = Object.freeze({
        tenantId: tenant,
        taskId,
        declarationId: intent!.declarationId,
        deviceId: intent!.deviceId,
        ...(intent!.accountId === undefined ? {} : { accountId: intent!.accountId }),
        ...(intent!.accountLabel === undefined ? {} : { accountLabel: intent!.accountLabel }),
        status: 'offered' as const,
        recordedAt: attempt?.offeredAt ?? intent!.claimedAt,
      });
      recoveredFromIntent = true;
    }

    // Converge any durable revocation cancel fence left by a mid-dispatch race
    // or crashed worker before reconciling the terminal result.
    if (
      intent?.cancelRequestedAt !== undefined &&
      attempt !== undefined &&
      attempt.cancellation === undefined &&
      !TERMINAL_ATTEMPT_STATUSES.includes(attempt.status)
    ) {
      await cloud.cancelTask(tenant, taskId, intent.cancelReason).catch((error) => {
        if (!isCloudError(error, 'task_already_settled')) throw error;
      });
      [attempt, result] = await Promise.all([
        cloud.readTaskAttempt(tenant, taskId),
        cloud.readTaskResult(tenant, taskId),
      ]);
    }

    if (attempt !== undefined) {
      if (attempt.tenantId !== tenant || attempt.taskId !== taskId || attempt.deviceId !== existing.deviceId) {
        throw new SaasHostRefusalError(
          'task_outcome_conflict',
          `Cloud task attempt for ${taskId} conflicts with the recorded tenant, task, or device receipt.`,
          Object.freeze({
            taskId,
            expectedDeviceId: existing.deviceId,
            actualDeviceId: attempt.deviceId,
          }),
        );
      }
    }

    if (result === undefined) {
      if (existing.status !== 'offered') {
        throw new SaasHostRefusalError(
          'task_outcome_missing',
          `Previously settled task ${taskId} is missing its terminal result in @byok-sdk/cloud.`,
          Object.freeze({ taskId, recordedStatus: existing.status }),
        );
      }
      if (attempt === undefined) {
        throw new SaasHostRefusalError(
          'task_outcome_missing',
          `Task ${taskId} has no attempt or terminal result in @byok-sdk/cloud; refusing to assume recovery or re-dispatch.`,
          Object.freeze({ taskId }),
        );
      }
      if (TERMINAL_ATTEMPT_STATUSES.includes(attempt.status)) {
        throw new SaasHostRefusalError(
          'task_outcome_missing',
          `Task ${taskId} reached terminal attempt status ${attempt.status} without a terminal result receipt.`,
          Object.freeze({ taskId, attemptStatus: attempt.status }),
        );
      }
      if (recoveredFromIntent) {
        await store.putReceipt(tenant, existing);
        return (await store.getReceipt(tenant, taskId)) ?? existing;
      }
      return existing;
    }

    if (result.taskId !== taskId) {
      throw new SaasHostRefusalError(
        'task_outcome_conflict',
        `Terminal result taskId ${result.taskId} does not match expected taskId ${taskId}.`,
        Object.freeze({ taskId, actualTaskId: result.taskId }),
      );
    }
    if (attempt !== undefined && TERMINAL_ATTEMPT_STATUSES.includes(attempt.status) && attempt.status !== result.state) {
      throw new SaasHostRefusalError(
        'task_outcome_conflict',
        `Cloud attempt status ${attempt.status} disagrees with terminal result state ${result.state} for task ${taskId}.`,
        Object.freeze({ taskId, attemptStatus: attempt.status, resultState: result.state }),
      );
    }

    if (existing.status !== 'offered') {
      if (
        existing.status === result.state &&
        existing.result !== undefined &&
        existing.recordedAt === result.recordedAt &&
        stableJsonEqual(existing.result, result)
      ) {
        // Replay the identical terminal rather than returning early: a durable
        // store re-pins the references this terminal needs, which repairs a
        // receipt settled before its artifact pins committed (#3325).
        if (store.settleReceipt !== undefined) {
          const replayed = await store.settleReceipt(tenant, existing);
          if (!replayed.settled) {
            throw new SaasHostRefusalError(
              'task_outcome_conflict',
              `Task ${taskId} already settled as ${replayed.existing.status} and conflicts with cloud terminal result ${result.state}.`,
              Object.freeze({ taskId, recordedStatus: replayed.existing.status, resultState: result.state }),
            );
          }
        }
        return existing;
      }
      throw new SaasHostRefusalError(
        'task_outcome_conflict',
        `Task ${taskId} already settled as ${existing.status} and conflicts with cloud terminal result ${result.state}.`,
        Object.freeze({ taskId, recordedStatus: existing.status, resultState: result.state }),
      );
    }

    if (result.state === 'complete' && existing.accountLabel !== undefined) {
      const actualAccount = readExecutedAccountLabel(result.document);
      if (actualAccount === undefined) {
        throw new SaasHostRefusalError(
          'tenant_account_unverified',
          `Completed task ${taskId} did not return a valid accountLabel in result.document for account ${existing.accountId}.`,
          Object.freeze({
            taskId,
            accountId: existing.accountId,
            expectedAccount: existing.accountLabel,
          }),
        );
      }
      if (actualAccount !== existing.accountLabel) {
        throw new SaasHostRefusalError(
          'tenant_account_mismatch',
          `Completed task ${taskId} executed under account ${actualAccount}, expected ${existing.accountLabel} for account ${existing.accountId}.`,
          Object.freeze({
            taskId,
            accountId: existing.accountId,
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
    if (store.settleReceipt !== undefined) {
      const settled = await store.settleReceipt(tenant, updated);
      if (!settled.settled) {
        throw new SaasHostRefusalError(
          'task_outcome_conflict',
          `Task ${taskId} already settled as ${settled.existing.status} and conflicts with cloud terminal result ${result.state}.`,
          Object.freeze({ taskId, recordedStatus: settled.existing.status, resultState: result.state }),
        );
      }
      return settled.receipt;
    }
    await store.putReceipt(tenant, updated);
    return updated;
  }

  async function listTenantReceipts(tenant: TenantId): Promise<readonly TenantExecutionReceipt[]> {
    assertTenant(tenant);
    return store.listReceipts(tenant);
  }

  return Object.freeze({
    registerDeclaration,
    getDeclaration,
    grantTenantCapability,
    revokeTenantCapability,
    inspectDeclaration,
    dryRunOperation,
    dispatchOperation,
    approveTask,
    rejectTask,
    cancelTask,
    readTaskState,
    syncTenantOutcome,
    listTenantReceipts,
  });
}
