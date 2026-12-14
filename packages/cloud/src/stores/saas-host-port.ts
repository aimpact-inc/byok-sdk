/**
 * @experimental
 * State ports for `@byok-sdk/cloud/experimental/saas-host`.
 *
 * Single-process, test-only contracts for Topology H SaaS Host integration tests.
 * `SaasHostStore` stores only tenant capability grants, task ownership, and
 * execution receipts; account credentials remain strictly inside the Host behind
 * the desensitized {@link SaasHostAccountPort} query boundary.
 */
import type { TenantId } from '@byok-sdk/core';
import type { OperationEntry } from '@byok-sdk/protocol/extension-preview';
import type { TerminalResult } from '../terminal-result.js';

/** Host-authenticated caller role for a Topology H capability check or dispatch. */
export type CapabilityActor = OperationEntry;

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
  readonly result?: TerminalResult;
  readonly recordedAt: string;
}

/** Result of checking whether `tenant` owns `taskId` in {@link SaasHostStore}. */
export type SaasHostTaskOwnership = 'owned' | 'missing' | 'conflict';

/** Result of atomically claiming `taskId` ownership for `tenant` in {@link SaasHostStore}. */
export type SaasHostTaskOwnershipClaim = 'claimed' | 'owned' | 'conflict';

/**
 * @experimental
 * Minimal async, tenant-first state port for the experimental SaaS Host.
 * Holds only tenant grants, task ownership, and execution receipts — never
 * credentials or account secrets.
 */
export interface SaasHostStore {
  getGrant(tenant: TenantId, declarationId: string): Promise<TenantCapabilityGrant | undefined>;
  putGrant(tenant: TenantId, grant: TenantCapabilityGrant): Promise<void>;
  deleteGrant(tenant: TenantId, declarationId: string): Promise<void>;
  checkTaskOwnership(tenant: TenantId, taskId: string): Promise<SaasHostTaskOwnership>;
  claimTaskOwnership(tenant: TenantId, taskId: string): Promise<SaasHostTaskOwnershipClaim>;
  /**
   * Releases an uncommitted `taskId` ownership claim held by `tenant` when a
   * deterministic pre-commit offer refusal proves zero offer was appended.
   * Implementations must never release another tenant's ownership or an
   * already-dispatched task that holds a receipt.
   */
  releaseTaskOwnership?(tenant: TenantId, taskId: string): Promise<void>;
  putReceipt(tenant: TenantId, receipt: TenantExecutionReceipt): Promise<void>;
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
