import type {
  CollectExpiredCounts, CollectExpiredInput, CollectExpiredResult, TenantId,
} from '@byok-sdk/core';
import { MAX_DEVICE_PROOF_CLOCK_SKEW_MS } from './crypto/device-proof-bounds.js';
import { ByokCloudError } from './errors.js';
import type { TaskArchiveStepCounts } from './task-archive.js';

export interface RetentionPolicy {
  readonly mailboxAckedRetentionMs: bigint;
  readonly mailboxUnackedRetentionMs: bigint;
  /**
   * How long a dead letter stays queryable after it expired. The reap cutoff is
   * `now - mailboxUnackedRetentionMs - mailboxDeadLetterRetentionMs` on
   * `appended_at`; each device's highest-seq dead letter is kept regardless,
   * as the `recoverableFrom` floor.
   */
  readonly mailboxDeadLetterRetentionMs: bigint;
  readonly requestReceiptRetentionMs: bigint;
  readonly objectOrphanGraceMs: bigint;
  /**
   * How long a terminal task keeps its bodies (#1120). A task whose
   * `archive_after` (its terminal instant) is older is archived: its bodies
   * become tombstones and its board item goes, while the task row and the
   * tombstoned receipts stay as its identity fence. At least
   * `mailboxUnackedRetentionMs + mailboxDeadLetterRetentionMs`, so no archived
   * task still has a delivery the mailbox would replay.
   */
  readonly terminalTaskArchiveMs: bigint;
}
export const DEFAULT_RETENTION_POLICY: RetentionPolicy = Object.freeze({
  mailboxAckedRetentionMs: 86_400_000n,
  mailboxUnackedRetentionMs: 7n * 86_400_000n,
  mailboxDeadLetterRetentionMs: 30n * 86_400_000n,
  requestReceiptRetentionMs: 86_400_000n,
  objectOrphanGraceMs: 86_400_000n,
  terminalTaskArchiveMs: 90n * 86_400_000n,
});
export const DEFAULT_MAINTENANCE_LIMIT = 500;
export const MAINTENANCE_STEPS = Object.freeze([
  'mailbox', 'tasks', 'receipts', 'nonces', 'pairingCodes', 'presence',
  'activity', 'approvals', 'agentMessageDraft', 'deviceAssertionReplay', 'quota', 'objects', 'proofReceipts',
] as const);
/** Receipts of used device-proof request ids recorded before `recordedBefore` are removed. */
export interface ProofReceiptCollectExpiredInput extends CollectExpiredInput {
  readonly recordedBefore: string;
}
/** The one owner of a deployment's used device-proof request ids (`proof_request_receipt`). */
export interface ProofReceiptRetentionAuthority {
  collectExpired(tenant: TenantId, input: ProofReceiptCollectExpiredInput): Promise<CollectExpiredResult>;
}
export interface ProofReceiptRetentionOptions {
  readonly authority: ProofReceiptRetentionAuthority;
  /** How long a used `requestId` stays single-use. Default 24 hours; at least {@link PROOF_RECEIPT_RETENTION_FLOOR_MS}. */
  readonly proofReceiptRetentionMs?: bigint;
}
/**
 * A receipt recorded at R binds a proof issued no later than R + skew, which
 * authenticates no later than R + 2 x skew at the largest allowed skew. Five
 * more minutes cover clock differences between Host nodes. After that, a
 * replay of the same proof gets 401 before any receipt is read.
 */
export const PROOF_RECEIPT_RETENTION_FLOOR_MS = BigInt(2 * MAX_DEVICE_PROOF_CLOCK_SKEW_MS + 5 * 60_000);
export const DEFAULT_PROOF_RECEIPT_RETENTION_MS = 86_400_000n;
export interface ResolvedProofReceiptRetention {
  readonly authority: ProofReceiptRetentionAuthority;
  readonly proofReceiptRetentionMs: bigint;
}
export function resolveProofReceiptRetention(input: ProofReceiptRetentionOptions): ResolvedProofReceiptRetention {
  if (input === null || typeof input !== 'object' || typeof input.authority?.collectExpired !== 'function') {
    throw new ByokCloudError('maintenance_invalid_input', 'proofReceiptRetention needs an authority with collectExpired.');
  }
  const proofReceiptRetentionMs = input.proofReceiptRetentionMs ?? DEFAULT_PROOF_RECEIPT_RETENTION_MS;
  if (typeof proofReceiptRetentionMs !== 'bigint' || proofReceiptRetentionMs < PROOF_RECEIPT_RETENTION_FLOOR_MS
    || proofReceiptRetentionMs > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ByokCloudError('maintenance_invalid_input', `proofReceiptRetentionMs must be bigint milliseconds of at least ${PROOF_RECEIPT_RETENTION_FLOOR_MS}.`);
  }
  return Object.freeze({ authority: input.authority, proofReceiptRetentionMs });
}
export type MaintenanceStep = typeof MAINTENANCE_STEPS[number];
export type MaintenanceStepReport =
  | ({ readonly step: MaintenanceStep; readonly status: 'ok' } & CollectExpiredResult)
  | {
      readonly step: MaintenanceStep;
      readonly status: 'failed';
      readonly errorCode: string;
      readonly failedRows: number;
      /** Confirmed commits only; absent when the port could not report them. */
      readonly committed?: CollectExpiredCounts;
      /** Absent when a failed remainder probe left this unknown. */
      readonly more?: boolean;
    }
  | ({ readonly step: 'tasks'; readonly status: 'ok' } & TaskArchiveStepCounts)
  | { readonly step: 'deviceAssertionReplay'; readonly status: 'not-configured' }
  | { readonly step: 'agentMessageDraft'; readonly status: 'ok' };
export interface MaintenanceReport {
  readonly tenantId: TenantId;
  /** Caller-owned cutoff clock; never replaced by the report's execution clock. */
  readonly now: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly steps: readonly MaintenanceStepReport[];
}
export interface MaintenanceInput {
  readonly tenant: TenantId;
  readonly now: string;
  readonly policy: RetentionPolicy;
  readonly limit?: number;
}
export function resolveRetentionPolicy(input: Partial<RetentionPolicy> = {}): RetentionPolicy {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ByokCloudError('maintenance_invalid_input', 'Retention policy must be an object.');
  }
  const policy = { ...DEFAULT_RETENTION_POLICY, ...input };
  for (const key of Object.keys(DEFAULT_RETENTION_POLICY) as (keyof RetentionPolicy)[]) {
    if (typeof policy[key] !== 'bigint' || policy[key] <= 0n || policy[key] > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ByokCloudError('maintenance_invalid_input', key + ' must be positive bigint milliseconds within the safe timestamp range.');
    }
  }
  if (policy.terminalTaskArchiveMs < policy.mailboxUnackedRetentionMs + policy.mailboxDeadLetterRetentionMs) {
    throw new ByokCloudError('maintenance_invalid_input',
      'terminalTaskArchiveMs must be at least mailboxUnackedRetentionMs + mailboxDeadLetterRetentionMs.');
  }
  return Object.freeze(policy);
}
