/**
 * @experimental
 * State ports for `@byok-sdk/cloud/experimental/saas-host`.
 *
 * Single-process, test-only contracts for Topology H SaaS Host integration tests.
 * `SaasHostStore` stores only tenant capability grants, task ownership, and
 * execution receipts; account credentials remain strictly inside the Host behind
 * the desensitized {@link SaasHostAccountPort} query boundary.
 */
import type { TenantId } from '@byok-sdk/kernel';

/** Minimal store-layer view of a terminal result persisted in a {@link TenantExecutionReceipt}. */
export interface StoredTerminalResult {
  readonly taskId: string;
  readonly state: 'complete' | 'failed' | 'cancelled';
  readonly artifactRefs?: readonly { readonly contentHash: string; readonly contentType?: string }[];
  readonly document?: unknown;
  readonly summary?: string;
  readonly finalMessage?: string;
  readonly reason?: string;
  readonly terminalCause?: string;
  readonly retryable?: boolean;
  readonly recordedAt: string;
}

/** Host-authenticated caller role for a Topology H capability check or dispatch. */
export type CapabilityActor = 'person' | 'bot' | 'routine';

/** Tenant-scoped grant for one registered read-only capability declaration. */
export interface TenantCapabilityGrant {
  readonly tenantId: TenantId;
  readonly declarationId: string;
  readonly enabled: boolean;
  readonly allowedActors: readonly CapabilityActor[];
  readonly grantedAt: string;
}

/** Tenant-scoped execution receipt recorded on dispatch and reconciled on terminal outcome. */
export interface TenantExecutionReceipt {
  readonly tenantId: TenantId;
  readonly taskId: string;
  readonly declarationId: string;
  readonly deviceId: string;
  readonly accountId?: string;
  readonly accountLabel?: string;
  readonly status: 'offered' | 'complete' | 'failed' | 'cancelled';
  readonly result?: StoredTerminalResult;
  readonly recordedAt: string;
}

/** Result of checking whether `tenant` owns `taskId` in {@link SaasHostStore}. */
export type SaasHostTaskOwnership = 'owned' | 'missing' | 'conflict';

/**
 * Immutable pre-submit dispatch intent persisted atomically alongside task
 * ownership so another stateless instance can reconcile or cancel the task if
 * the submitting instance crashes between `submitAgentExecution` and `putReceipt`.
 */
export interface SaasHostTaskIntent {
  readonly tenantId: TenantId;
  readonly taskId: string;
  readonly declarationId: string;
  readonly deviceId: string;
  readonly accountId?: string;
  readonly accountLabel?: string;
  readonly claimedAt: string;
  readonly cancelRequestedAt?: string;
  readonly cancelReason?: string;
}

/** Optional atomic grant-verification and durable intent payload for {@link SaasHostStore.claimTaskOwnership}. */
export interface SaasHostTaskOwnershipClaimInput {
  readonly declarationId: string;
  readonly actor: CapabilityActor;
  readonly deviceId: string;
  readonly accountId?: string;
  readonly accountLabel?: string;
  readonly claimedAt: string;
}

/** Result of atomically claiming `taskId` ownership for `tenant` in {@link SaasHostStore}. */
export type SaasHostTaskOwnershipClaim =
  | 'claimed'
  | 'owned'
  | 'conflict'
  | 'grant_missing'
  | 'grant_disabled';

/** Result of atomically revoking a tenant capability grant and fencing in-flight tasks. */
export interface SaasHostGrantRevocation {
  readonly revoked: boolean;
  readonly inFlightTaskIds: readonly string[];
}

/** Result of atomically settling a terminal {@link TenantExecutionReceipt} with first-terminal-wins immutability. */
export type SaasHostReceiptSettleResult =
  | { readonly settled: true; readonly receipt: TenantExecutionReceipt }
  | { readonly settled: false; readonly existing: TenantExecutionReceipt };

/**
 * @experimental
 * Minimal async, tenant-first state port for the Topology H SaaS Host.
 * Holds only tenant grants, task ownership/intent, and execution receipts —
 * never credentials or account secrets.
 */
export interface SaasHostStore {
  getGrant(tenant: TenantId, declarationId: string): Promise<TenantCapabilityGrant | undefined>;
  putGrant(tenant: TenantId, grant: TenantCapabilityGrant): Promise<void>;
  deleteGrant(tenant: TenantId, declarationId: string): Promise<void>;
  /**
   * Atomically revokes `(tenant, declarationId)` under the same grant fence
   * checked by {@link claimTaskOwnership}. When `cancelInFlight` is `true`,
   * marks every unsettled task of `(tenant, declarationId)` with a durable
   * cancellation fence and returns their task ids for cloud cancellation.
   */
  revokeGrant?(
    tenant: TenantId,
    declarationId: string,
    options?: {
      readonly cancelInFlight?: boolean;
      readonly reason?: string;
      readonly revokedAt?: string;
    },
  ): Promise<SaasHostGrantRevocation>;
  checkTaskOwnership(tenant: TenantId, taskId: string): Promise<SaasHostTaskOwnership>;
  claimTaskOwnership(
    tenant: TenantId,
    taskId: string,
    input?: SaasHostTaskOwnershipClaimInput,
  ): Promise<SaasHostTaskOwnershipClaim>;
  /**
   * Reads durable pre-submit intent and any revocation cancellation fence for a
   * task owned by `tenant`. Returns `undefined` when absent or owned elsewhere.
   */
  getTaskIntent?(tenant: TenantId, taskId: string): Promise<SaasHostTaskIntent | undefined>;
  /**
   * Releases an uncommitted `taskId` ownership claim held by `tenant` when a
   * deterministic pre-commit offer refusal proves zero offer was appended.
   * Implementations must never release another tenant's ownership or an
   * already-dispatched task that holds a receipt.
   */
  releaseTaskOwnership?(tenant: TenantId, taskId: string): Promise<void>;
  putReceipt(tenant: TenantId, receipt: TenantExecutionReceipt): Promise<void>;
  /**
   * Atomically persists a terminal receipt (`complete`, `failed`, `cancelled`)
   * using first-terminal-wins semantics: transitions an absent or `offered`
   * receipt to terminal, returns `{ settled: true }` on identical replay, and
   * returns `{ settled: false, existing }` on conflicting terminal state.
   */
  settleReceipt?(tenant: TenantId, receipt: TenantExecutionReceipt): Promise<SaasHostReceiptSettleResult>;
  getReceipt(tenant: TenantId, taskId: string): Promise<TenantExecutionReceipt | undefined>;
  listReceipts(tenant: TenantId): Promise<readonly TenantExecutionReceipt[]>;
}

/** Availability state of a Host-owned tenant account binding. */
export type TenantAccountStatus = 'active' | 'disabled' | 'revoked';

/**
 * Desensitized projection of a tenant account binding supplied by the Host.
 * Carries no credentials, tokens, or secret references.
 */
export interface DesensitizedTenantAccount {
  readonly accountId: string;
  readonly tenantId: TenantId;
  readonly declarationId: string;
  readonly accountLabel: string;
  readonly status: TenantAccountStatus;
}

/** Result of querying one tenant account binding by `accountId`. */
export type SaasHostAccountLookup =
  | { readonly kind: 'found'; readonly account: DesensitizedTenantAccount }
  | { readonly kind: 'missing' }
  | { readonly kind: 'cross_tenant' };

/**
 * @experimental
 * Host-supplied desensitized read-only account availability query port.
 * Credentials remain in the Host and are never read or exposed by `@byok-sdk/cloud`.
 */
export interface SaasHostAccountPort {
  getAccount(tenant: TenantId, accountId: string): Promise<SaasHostAccountLookup>;
  listAccounts(tenant: TenantId, declarationId?: string): Promise<readonly DesensitizedTenantAccount[]>;
}
