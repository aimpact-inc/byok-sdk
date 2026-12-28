/**
 * @experimental
 * Process-local {@link SaasHostStore} for single-process integration tests.
 *
 * State is strictly per-instance (no module-level mutable collections) and lives
 * in `stores/` so orchestration modules stay collection-free.
 * Resetting or replacing an instance drops all grants, ownership, and
 * receipts — durability and cross-instance recovery are outside this test entry.
 */
import { type TenantId, isTenantId } from '@byok-sdk/kernel';
import { tenantKey } from '@byok-sdk/kernel/internal';
import { ByokCloudError } from '../errors.js';
import type {
  SaasHostGrantRevocation,
  SaasHostReceiptSettleResult,
  SaasHostStore,
  SaasHostTaskIntent,
  SaasHostTaskOwnership,
  SaasHostTaskOwnershipClaim,
  SaasHostTaskOwnershipClaimInput,
  TenantCapabilityGrant,
  TenantExecutionReceipt,
} from './saas-host-port.js';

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

function receiptsEqual(left: TenantExecutionReceipt, right: TenantExecutionReceipt): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.taskId === right.taskId &&
    left.declarationId === right.declarationId &&
    left.deviceId === right.deviceId &&
    left.accountId === right.accountId &&
    left.accountLabel === right.accountLabel &&
    left.status === right.status &&
    left.recordedAt === right.recordedAt &&
    stableJsonEqual(left.result, right.result)
  );
}

function freezeReceipt(receipt: TenantExecutionReceipt): TenantExecutionReceipt {
  return Object.freeze({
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
}

/**
 * @experimental
 * Per-instance isolated implementation of {@link SaasHostStore}.
 * Test-only: not durable across process restarts or multiple instances.
 */
export class ProcessLocalSaasHostStore implements SaasHostStore {
  readonly #grants = new Map<string, TenantCapabilityGrant>();
  readonly #taskOwners = new Map<string, TenantId>();
  readonly #taskIntents = new Map<string, SaasHostTaskIntent>();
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
    await this.revokeGrant(tenant, declarationId, { cancelInFlight: false });
  }

  async revokeGrant(
    tenant: TenantId,
    declarationId: string,
    options?: {
      readonly cancelInFlight?: boolean;
      readonly reason?: string;
      readonly revokedAt?: string;
    },
  ): Promise<SaasHostGrantRevocation> {
    assertTenant(tenant);
    assertNonEmptyId(declarationId, 'declarationId');
    const revoked = this.#grants.delete(tenantKey(tenant, declarationId));
    if (options?.cancelInFlight !== true) {
      return Object.freeze({ revoked, inFlightTaskIds: Object.freeze([]) });
    }
    const revokedAt = options.revokedAt ?? new Date(0).toISOString();
    const inFlight = new Set<string>();
    for (const [key, intent] of this.#taskIntents.entries()) {
      if (intent.tenantId !== tenant || intent.declarationId !== declarationId) continue;
      const receipt = this.#receipts.get(key);
      if (receipt !== undefined && receipt.status !== 'offered') continue;
      inFlight.add(intent.taskId);
      if (intent.cancelRequestedAt === undefined) {
        this.#taskIntents.set(
          key,
          Object.freeze({
            ...intent,
            cancelRequestedAt: revokedAt,
            ...(options.reason === undefined ? {} : { cancelReason: options.reason }),
          }),
        );
      }
    }
    for (const receipt of this.#receipts.values()) {
      if (
        receipt.tenantId === tenant &&
        receipt.declarationId === declarationId &&
        receipt.status === 'offered'
      ) {
        inFlight.add(receipt.taskId);
      }
    }
    return Object.freeze({
      revoked,
      inFlightTaskIds: Object.freeze([...inFlight].sort()),
    });
  }

  async checkTaskOwnership(tenant: TenantId, taskId: string): Promise<SaasHostTaskOwnership> {
    assertTenant(tenant);
    assertNonEmptyId(taskId, 'taskId');
    const owner = this.#taskOwners.get(taskId);
    if (owner === undefined) return 'missing';
    return owner === tenant ? 'owned' : 'conflict';
  }

  async claimTaskOwnership(
    tenant: TenantId,
    taskId: string,
    input?: SaasHostTaskOwnershipClaimInput,
  ): Promise<SaasHostTaskOwnershipClaim> {
    assertTenant(tenant);
    assertNonEmptyId(taskId, 'taskId');
    if (input !== undefined) {
      assertNonEmptyId(input.declarationId, 'declarationId');
      assertNonEmptyId(input.deviceId, 'deviceId');
      assertNonEmptyId(input.claimedAt, 'claimedAt');
      const grant = this.#grants.get(tenantKey(tenant, input.declarationId));
      if (grant === undefined) return 'grant_missing';
      if (!grant.enabled) return 'grant_disabled';
      if (!grant.allowedActors.includes(input.actor)) return 'grant_missing';
    }
    const existing = this.#taskOwners.get(taskId);
    if (existing !== undefined) {
      return existing === tenant ? 'owned' : 'conflict';
    }
    this.#taskOwners.set(taskId, tenant);
    if (input !== undefined) {
      this.#taskIntents.set(
        tenantKey(tenant, taskId),
        Object.freeze({
          tenantId: tenant,
          taskId,
          declarationId: input.declarationId,
          deviceId: input.deviceId,
          ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
          ...(input.accountLabel === undefined ? {} : { accountLabel: input.accountLabel }),
          claimedAt: input.claimedAt,
        }),
      );
    }
    return 'claimed';
  }

  async getTaskIntent(tenant: TenantId, taskId: string): Promise<SaasHostTaskIntent | undefined> {
    assertTenant(tenant);
    assertNonEmptyId(taskId, 'taskId');
    return this.#taskIntents.get(tenantKey(tenant, taskId));
  }

  async releaseTaskOwnership(tenant: TenantId, taskId: string): Promise<void> {
    assertTenant(tenant);
    assertNonEmptyId(taskId, 'taskId');
    const scopedKey = tenantKey(tenant, taskId);
    if (this.#taskOwners.get(taskId) === tenant && !this.#receipts.has(scopedKey)) {
      this.#taskOwners.delete(taskId);
      this.#taskIntents.delete(scopedKey);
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
    if (receipt.status === 'offered' && receipt.result !== undefined) {
      throw new ByokCloudError('coordination_input_invalid', 'An offered receipt cannot carry a terminal result.');
    }
    const frozen = freezeReceipt(receipt);
    const scopedKey = tenantKey(tenant, receipt.taskId);
    const existing = this.#receipts.get(scopedKey);
    if (existing !== undefined && existing.status !== 'offered') {
      if (frozen.status === 'offered') {
        if (
          existing.tenantId === frozen.tenantId &&
          existing.taskId === frozen.taskId &&
          existing.declarationId === frozen.declarationId &&
          existing.deviceId === frozen.deviceId &&
          existing.accountId === frozen.accountId &&
          existing.accountLabel === frozen.accountLabel
        ) {
          return;
        }
        throw new ByokCloudError(
          'coordination_input_invalid',
          `Offered receipt for task ${receipt.taskId} conflicts with settled ${existing.status} receipt identity.`,
        );
      }
      if (receiptsEqual(existing, frozen)) return;
      throw new ByokCloudError(
        'coordination_input_invalid',
        `Receipt for task ${receipt.taskId} is already settled as ${existing.status}.`,
      );
    }
    this.#receipts.set(scopedKey, frozen);
  }

  async settleReceipt(tenant: TenantId, receipt: TenantExecutionReceipt): Promise<SaasHostReceiptSettleResult> {
    assertTenant(tenant);
    assertNonEmptyId(receipt.taskId, 'taskId');
    assertNonEmptyId(receipt.declarationId, 'declarationId');
    assertNonEmptyId(receipt.deviceId, 'deviceId');
    if (receipt.tenantId !== tenant) {
      throw new ByokCloudError('coordination_input_invalid', 'Receipt tenantId must match the scoped TenantId.');
    }
    if (receipt.status === 'offered') {
      throw new ByokCloudError('coordination_input_invalid', 'settleReceipt requires a terminal receipt status.');
    }
    const frozen = freezeReceipt(receipt);
    const scopedKey = tenantKey(tenant, receipt.taskId);
    const existing = this.#receipts.get(scopedKey);
    if (existing !== undefined && existing.status !== 'offered') {
      return receiptsEqual(existing, frozen)
        ? Object.freeze({ settled: true as const, receipt: existing })
        : Object.freeze({ settled: false as const, existing });
    }
    this.#receipts.set(scopedKey, frozen);
    return Object.freeze({ settled: true as const, receipt: frozen });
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
    out.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.taskId.localeCompare(b.taskId));
    return Object.freeze(out);
  }
}

/**
 * @experimental
 * Creates a fresh, isolated {@link ProcessLocalSaasHostStore} for integration testing.
 */
export function createProcessLocalSaasHostStore(): ProcessLocalSaasHostStore {
  return new ProcessLocalSaasHostStore();
}
