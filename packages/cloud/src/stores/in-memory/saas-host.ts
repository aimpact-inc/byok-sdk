/**
 * @experimental
 * In-memory {@link SaasHostStore} reference for single-process integration tests.
 *
 * State is strictly per-instance (no module-level mutable collections) and lives
 * inside `stores/in-memory/` so orchestration modules stay collection-free.
 * Resetting or replacing an instance drops all in-memory grants, ownership, and
 * receipts — durability and cross-instance recovery are outside this test entry.
 */
import { isTenantId, tenantKey, type TenantId } from '@byok-sdk/core';
import { ByokCloudError } from '../../errors.js';
import type {
  SaasHostStore,
  SaasHostTaskOwnership,
  SaasHostTaskOwnershipClaim,
  TenantCapabilityGrant,
  TenantExecutionReceipt,
} from '../saas-host-port.js';

function assertTenant(tenant: TenantId): void {
  if (!isTenantId(tenant)) {
    throw new ByokCloudError('coordination_input_invalid', 'Expected a valid TenantId.');
  }
}

function assertNonEmptyId(value: string, field: string): void {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    throw new ByokCloudError('coordination_input_invalid', `Expected a non-empty trimmed ${field}.`);
  }
}

/**
 * @experimental
 * Per-instance isolated in-memory implementation of {@link SaasHostStore}.
 * Test-only: not durable across process restarts or multiple instances.
 */
export class InMemorySaasHostStore implements SaasHostStore {
  readonly #grants = new Map<string, TenantCapabilityGrant>();
  readonly #taskOwners = new Map<string, TenantId>();
  readonly #receipts = new Map<string, TenantExecutionReceipt>();

  async getGrant(tenant: TenantId, declarationId: string): Promise<TenantCapabilityGrant | undefined> {
    assertTenant(tenant);
    assertNonEmptyId(declarationId, 'declarationId');
    return this.#grants.get(tenantKey(tenant, declarationId));
  }

  async putGrant(tenant: TenantId, grant: TenantCapabilityGrant): Promise<void> {
    assertTenant(tenant);
    assertNonEmptyId(grant.declarationId, 'declarationId');
    if (grant.tenantId !== tenant) {
      throw new ByokCloudError('coordination_input_invalid', 'Grant tenantId must match the scoped TenantId.');
    }
    const frozen: TenantCapabilityGrant = Object.freeze({
      tenantId: grant.tenantId,
      declarationId: grant.declarationId,
      enabled: grant.enabled === true,
      allowedActors: Object.freeze([...grant.allowedActors]),
      grantedAt: grant.grantedAt,
    });
    this.#grants.set(tenantKey(tenant, grant.declarationId), frozen);
  }

  async deleteGrant(tenant: TenantId, declarationId: string): Promise<void> {
    assertTenant(tenant);
    assertNonEmptyId(declarationId, 'declarationId');
    this.#grants.delete(tenantKey(tenant, declarationId));
  }

  async checkTaskOwnership(tenant: TenantId, taskId: string): Promise<SaasHostTaskOwnership> {
    assertTenant(tenant);
    assertNonEmptyId(taskId, 'taskId');
    const owner = this.#taskOwners.get(taskId);
    if (owner === undefined) return 'missing';
    return owner === tenant ? 'owned' : 'conflict';
  }

  async claimTaskOwnership(tenant: TenantId, taskId: string): Promise<SaasHostTaskOwnershipClaim> {
    assertTenant(tenant);
    assertNonEmptyId(taskId, 'taskId');
    const existing = this.#taskOwners.get(taskId);
    if (existing !== undefined) {
      return existing === tenant ? 'owned' : 'conflict';
    }
    this.#taskOwners.set(taskId, tenant);
    return 'claimed';
  }

  async releaseTaskOwnership(tenant: TenantId, taskId: string): Promise<void> {
    assertTenant(tenant);
    assertNonEmptyId(taskId, 'taskId');
    if (this.#taskOwners.get(taskId) === tenant && !this.#receipts.has(tenantKey(tenant, taskId))) {
      this.#taskOwners.delete(taskId);
    }
  }

  async putReceipt(tenant: TenantId, receipt: TenantExecutionReceipt): Promise<void> {
    assertTenant(tenant);
    assertNonEmptyId(receipt.taskId, 'taskId');
    assertNonEmptyId(receipt.declarationId, 'declarationId');
    assertNonEmptyId(receipt.deviceId, 'deviceId');
    if (receipt.tenantId !== tenant) {
      throw new ByokCloudError('coordination_input_invalid', 'Receipt tenantId must match the scoped TenantId.');
    }
    const frozen: TenantExecutionReceipt = Object.freeze({
      tenantId: receipt.tenantId,
      taskId: receipt.taskId,
      declarationId: receipt.declarationId,
      deviceId: receipt.deviceId,
      ...(receipt.accountId === undefined ? {} : { accountId: receipt.accountId }),
      ...(receipt.accountLabel === undefined ? {} : { accountLabel: receipt.accountLabel }),
      status: receipt.status,
      ...(receipt.result === undefined ? {} : { result: receipt.result }),
      recordedAt: receipt.recordedAt,
    });
    this.#receipts.set(tenantKey(tenant, receipt.taskId), frozen);
  }

  async getReceipt(tenant: TenantId, taskId: string): Promise<TenantExecutionReceipt | undefined> {
    assertTenant(tenant);
    assertNonEmptyId(taskId, 'taskId');
    return this.#receipts.get(tenantKey(tenant, taskId));
  }

  async listReceipts(tenant: TenantId): Promise<readonly TenantExecutionReceipt[]> {
    assertTenant(tenant);
    const out: TenantExecutionReceipt[] = [];
    for (const receipt of this.#receipts.values()) {
      if (receipt.tenantId === tenant) out.push(receipt);
    }
    return Object.freeze(out);
  }
}

/**
 * @experimental
 * Creates a fresh, isolated {@link InMemorySaasHostStore} for integration testing.
 */
export function createInMemorySaasHostStore(): InMemorySaasHostStore {
  return new InMemorySaasHostStore();
}
