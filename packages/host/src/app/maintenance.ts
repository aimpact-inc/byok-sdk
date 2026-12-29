/** Removes what a tenant no longer needs beside its runs. */
import {
  ByokCoreError,
  type CollectExpiredCounts,
  CollectExpiredFailure,
  type CollectExpiredResult,
  type TenantId,
  assertCollectExpiredInput,
} from '@byok-sdk/kernel';
import { assertCanonicalTimestamp } from '@byok-sdk/kernel/internal';
import {
  ByokCloudError,
  type Clock,
  type CloudStores,
  type CoreStores,
  type DeviceAssertionReplayAuthority,
  type MaintenanceReport,
  type MaintenanceStep,
  type MaintenanceStepReport,
} from '@byok-sdk/store';
import type { ResolvedProofReceiptRetention } from '@byok-sdk/store/internal';

const LIMIT = 500;
const MOST_ROWS = 5_000;
/** An upload needs some time to be named. */
const OBJECT_ORPHAN_GRACE_MS = 86_400_000n;

export interface MaintenanceInput {
  readonly tenant: TenantId;
  readonly now: string;
  /** How many rows of each kind go at most, 500 by default. */
  readonly limit?: number;
  /** How long bytes stay that nothing names, a day by default. */
  readonly objectOrphanGraceMs?: bigint;
}

export interface MaintenanceDeps {
  readonly core: CoreStores;
  readonly stores: CloudStores;
  readonly clock: Clock;
  readonly proofReceipts: ResolvedProofReceiptRetention;
  readonly deviceAssertionReplay?: DeviceAssertionReplayAuthority;
}

/** One kind that fails stops no other one. */
export async function runMaintenance(deps: MaintenanceDeps, input: MaintenanceInput): Promise<MaintenanceReport> {
  const { core, stores, clock, proofReceipts, deviceAssertionReplay } = deps;
  const { tenant, now, limit = LIMIT, objectOrphanGraceMs = OBJECT_ORPHAN_GRACE_MS } = input;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOST_ROWS) {
    throw invalid(`Maintenance limit must be from 1 to ${MOST_ROWS}.`);
  }
  if (typeof objectOrphanGraceMs !== 'bigint' || objectOrphanGraceMs <= 0n || objectOrphanGraceMs > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw invalid('objectOrphanGraceMs must be positive bigint milliseconds within the safe timestamp range.');
  }
  const bounds = Object.freeze({ now, limit });
  try {
    assertCollectExpiredInput(bounds);
  } catch (cause) {
    throw invalid('Maintenance bounds are invalid.', cause);
  }
  const orphanBefore = before(now, objectOrphanGraceMs);
  const recordedBefore = before(now, proofReceipts.proofReceiptRetentionMs);
  const collect: Readonly<Record<MaintenanceStep, (() => Promise<CollectExpiredResult | void>) | undefined>> = {
    nonces: () => stores.nonces.collectExpired(tenant, bounds),
    pairingCodes: () => stores.pairingCodes.collectExpired(tenant, bounds),
    presence: () => core.presence.collectExpired(tenant, bounds),
    agentMessageDraft: async () => { await stores.agentMessageDraft.sweepExpired(now); },
    deviceAssertionReplay: deviceAssertionReplay && (() => deviceAssertionReplay.collectExpired(tenant, bounds)),
    quota: () => core.quota.collectExpired(tenant, { ...bounds, settledBefore: orphanBefore }),
    objects: () => core.objects.collectExpired(tenant, { ...bounds, orphanBefore }),
    proofReceipts: () => proofReceipts.authority.collectExpired(tenant, { ...bounds, recordedBefore }),
  };
  const startedAt = clock.now().toISOString();
  const steps: MaintenanceStepReport[] = [];
  for (const [name, run] of Object.entries(collect)) {
    const step = name as MaintenanceStep;
    // Only the replay authority is optional, and only the drafts have no counts.
    steps.push(run === undefined ? { step: 'deviceAssertionReplay', status: 'not-configured' } : await take(step, run, limit));
  }
  return { tenantId: tenant, now, startedAt, finishedAt: clock.now().toISOString(), steps };
}

async function take(step: MaintenanceStep, run: () => Promise<CollectExpiredResult | void>, limit: number): Promise<MaintenanceStepReport> {
  try {
    const result = await run();
    if (result === undefined) return { step: 'agentMessageDraft', status: 'ok' };
    assertCounts(result, limit);
    if (typeof result.more !== 'boolean') throw badResult('collectExpired must report whether eligible rows remain.');
    return { step, status: 'ok', ...result };
  } catch (error) {
    const errorCode = error instanceof ByokCoreError || error instanceof ByokCloudError ? error.code : 'maintenance_step_failed';
    if (!(error instanceof CollectExpiredFailure)) return { step, status: 'failed', errorCode, failedRows: 0 };
    const { committed, failedRows, more } = error;
    try {
      assertCounts(committed, limit);
      if (!Number.isSafeInteger(failedRows) || failedRows < 0 || failedRows + committed.removed + committed.expired > limit
        || (more !== undefined && typeof more !== 'boolean')) {
        throw badResult('A partial failure exceeds its limit of rows.');
      }
    } catch {
      return { step, status: 'failed', errorCode: 'maintenance_result_invalid', failedRows: 0 };
    }
    return { step, status: 'failed', errorCode, failedRows, committed: { ...committed }, ...(more === undefined ? {} : { more }) };
  }
}

/** A product can give the authorities itself, so what they say is checked. */
function assertCounts(result: CollectExpiredCounts, limit: number): void {
  if (result === null || typeof result !== 'object' || !Number.isSafeInteger(result.removed) || result.removed < 0
    || !Number.isSafeInteger(result.expired) || result.expired < 0
    || result.removed + result.expired > limit
    || typeof result.releasedBytes !== 'bigint' || result.releasedBytes < 0n) {
    throw badResult('collectExpired returned invalid counts or exceeded its batch limit.');
  }
}

function before(now: string, ms: bigint): string {
  try {
    const at = new Date(Date.parse(now) - Number(ms)).toISOString();
    assertCanonicalTimestamp(at, 'retentionCutoff');
    return at;
  } catch (cause) {
    throw invalid('The time before which rows go is outside the timestamp range.', cause);
  }
}

const invalid = (message: string, cause?: unknown) => new ByokCloudError('maintenance_invalid_input', message, { cause });
const badResult = (message: string) => new ByokCloudError('maintenance_result_invalid', message);
