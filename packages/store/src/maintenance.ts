import type {
  CollectExpiredCounts,
  CollectExpiredInput,
  CollectExpiredResult,
  TenantId,
} from '@byok-sdk/kernel';
import { MAX_DEVICE_PROOF_CLOCK_SKEW_MS } from './crypto/device-proof-bounds.js';
import { ByokCloudError } from './errors.js';

export type MaintenanceStep =
  | 'nonces' | 'pairingCodes' | 'presence' | 'agentMessageDraft' | 'deviceAssertionReplay' | 'quota' | 'objects' | 'proofReceipts';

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
