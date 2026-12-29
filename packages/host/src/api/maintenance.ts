import {
  ByokCoreError,
  type CollectExpiredCounts,
  CollectExpiredFailure,
  type CollectExpiredResult,
  assertCollectExpiredInput,
} from '@byok-sdk/kernel';
import { assertCanonicalTimestamp } from '@byok-sdk/kernel/internal';
import type { Clock, CoreStores, DeviceAssertionReplayAuthority } from '@byok-sdk/store';
import type { ByokCloud, ByokCloudOptions } from '../cloud.js';
import type { CloudCrypto } from '@byok-sdk/store';
import { ByokCloudError } from '@byok-sdk/store';
import {
  type MaintenanceInput,
  type MaintenanceReport,
  type MaintenanceStep,
  type MaintenanceStepReport,
} from '@byok-sdk/store';
import {
  DEFAULT_MAINTENANCE_LIMIT,
  DEFAULT_RETENTION_POLICY,
  MAINTENANCE_STEPS,
  type ResolvedProofReceiptRetention,
  type resolveProofReceiptRetention,
  resolveRetentionPolicy,
} from '@byok-sdk/store/internal';
import type { CloudStores } from '@byok-sdk/store';
import { archiveTerminalTasks } from './task-archive.js';

function assertCounts(result: CollectExpiredCounts, limit: number): void {
  if (result === null || typeof result !== 'object' || !Number.isSafeInteger(result.removed) || result.removed < 0
    || !Number.isSafeInteger(result.expired) || result.expired < 0
    || result.removed + result.expired > limit
    || typeof result.releasedBytes !== 'bigint' || result.releasedBytes < 0n) {
    throw new ByokCloudError('maintenance_result_invalid', 'collectExpired returned invalid counts or exceeded its batch limit.');
  }
}

function assertResult(result: CollectExpiredResult, limit: number): void {
  assertCounts(result, limit);
  if (typeof result.more !== 'boolean') {
    throw new ByokCloudError('maintenance_result_invalid', 'collectExpired must report whether eligible rows remain.');
  }
}

export async function runMaintenanceSteps(
  ports: {
    readonly core: CoreStores; readonly cloud: CloudStores; readonly clock: Clock;
    readonly crypto: Pick<CloudCrypto, 'sha256'>;
    readonly deviceAssertionReplay?: DeviceAssertionReplayAuthority;
    readonly proofReceiptRetention: ResolvedProofReceiptRetention;
  },
  input: MaintenanceInput,
  /** `App` has no mailbox, no tasks and no receipts of requests. */
  which: readonly MaintenanceStep[] = MAINTENANCE_STEPS,
): Promise<MaintenanceReport> {
  const limit = input.limit ?? DEFAULT_MAINTENANCE_LIMIT;
  const tenant = input.tenant;
  const now = input.now;
  const bounds = Object.freeze({ now, limit });
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000) throw new ByokCloudError('maintenance_invalid_input', 'Maintenance limit must be from 1 to 5000.');
  try { assertCollectExpiredInput(bounds); } catch (cause) { throw new ByokCloudError('maintenance_invalid_input', 'Maintenance bounds are invalid.', { cause }); }
  // Kernel callers provide a complete policy. Only the server options permit
  // partial policy overrides at construction.
  if (input.policy === null || typeof input.policy !== 'object' || Array.isArray(input.policy) || Object.keys(DEFAULT_RETENTION_POLICY).some(key => !(key in input.policy))) {
    throw new ByokCloudError('maintenance_invalid_input', 'runMaintenance requires a complete retention policy.');
  }
  const policy = resolveRetentionPolicy(input.policy);
  const cutoff = (ms: bigint): string => {
    const value = new Date(Date.parse(now) - Number(ms));
    if (!Number.isFinite(value.getTime())) throw new ByokCloudError('maintenance_invalid_input', 'Retention cutoff is outside the timestamp range.');
    const timestamp = value.toISOString();
    try { assertCanonicalTimestamp(timestamp, 'retentionCutoff'); } catch (cause) { throw new ByokCloudError('maintenance_invalid_input', 'Retention cutoff must stay in the canonical timestamp range.', { cause }); }
    return timestamp;
  };
  const ackedBefore = cutoff(policy.mailboxAckedRetentionMs);
  const expireUnackedBefore = cutoff(policy.mailboxUnackedRetentionMs);
  const reapDeadLettersBefore = cutoff(policy.mailboxUnackedRetentionMs + policy.mailboxDeadLetterRetentionMs);
  const requestBefore = cutoff(policy.requestReceiptRetentionMs);
  const orphanBefore = cutoff(policy.objectOrphanGraceMs);
  const archiveBefore = cutoff(policy.terminalTaskArchiveMs);
  const proofReceipts = ports.proofReceiptRetention;
  const recordedBefore = cutoff(proofReceipts.proofReceiptRetentionMs);
  const startedAt = ports.clock.now().toISOString();
  const operations: Record<Exclude<MaintenanceStep, 'tasks' | 'deviceAssertionReplay' | 'agentMessageDraft' | 'proofReceipts'>, () => Promise<CollectExpiredResult>> = {
    mailbox: () => ports.core.mailbox.collectExpired(tenant, { ...bounds, ackedBefore, expireUnackedBefore, reapDeadLettersBefore }),
    receipts: () => ports.cloud.receipts.collectExpired(tenant, { ...bounds, requestBefore }),
    nonces: () => ports.cloud.nonces.collectExpired(tenant, bounds),
    pairingCodes: () => ports.cloud.pairingCodes.collectExpired(tenant, bounds),
    presence: () => ports.core.presence.collectExpired(tenant, bounds),
    quota: () => ports.core.quota.collectExpired(tenant, { ...bounds, settledBefore: orphanBefore }),
    objects: () => ports.core.objects.collectExpired(tenant, { ...bounds, orphanBefore }),
  };
  const steps: MaintenanceStepReport[] = [];
  for (const step of which) {
    if (step === 'deviceAssertionReplay' && ports.deviceAssertionReplay === undefined) {
      steps.push({ step, status: 'not-configured' });
      continue;
    }
    try {
      if (step === 'tasks') {
        const counts = await archiveTerminalTasks(ports, tenant, { now, limit, archiveBefore });
        steps.push({ step, status: 'ok', ...counts });
        continue;
      }
      if (step === 'agentMessageDraft') {
        await ports.cloud.agentMessageDraft.sweepExpired(now);
        steps.push({ step, status: 'ok' });
        continue;
      }
      const result = step === 'deviceAssertionReplay'
        ? await ports.deviceAssertionReplay!.collectExpired(tenant, bounds)
        : step === 'proofReceipts'
          ? await proofReceipts.authority.collectExpired(tenant, { ...bounds, recordedBefore })
          : await operations[step]();
      assertResult(result, limit);
      steps.push({ step, status: 'ok', ...result });
    } catch (error) {
      const errorCode = error instanceof ByokCoreError || error instanceof ByokCloudError
        ? error.code : 'maintenance_step_failed';
      if (error instanceof CollectExpiredFailure) {
        try {
          assertCounts(error.committed, limit);
          if (!Number.isSafeInteger(error.failedRows) || error.failedRows < 0
            || error.failedRows + error.committed.removed + error.committed.expired > limit
            || (error.more !== undefined && typeof error.more !== 'boolean')) {
            throw new ByokCloudError('maintenance_result_invalid', 'Partial failure exceeds its distinct-row budget.');
          }
          steps.push({ step, status: 'failed', errorCode, failedRows: error.failedRows,
            committed: { ...error.committed }, ...(error.more === undefined ? {} : { more: error.more }) });
        } catch {
          steps.push({ step, status: 'failed', errorCode: 'maintenance_result_invalid', failedRows: 0 });
        }
      } else steps.push({ step, status: 'failed', errorCode, failedRows: 0 });
    }
  }
  return { tenantId: tenant, now, startedAt, finishedAt: ports.clock.now().toISOString(), steps };
}

interface Dependencies {
  options: ByokCloudOptions;
  proofReceiptRetention: ReturnType<typeof resolveProofReceiptRetention>;
}

export function createMaintenanceApi({ options, proofReceiptRetention }: Dependencies): Pick<ByokCloud,
  'runMaintenance'
> {
  return {
    async runMaintenance(input) {
      const report = await runMaintenanceSteps({ core: options.core, cloud: options.cloud, clock: options.clock, crypto: options.crypto,
        ...(options.deviceAssertionReplay === undefined ? {} : { deviceAssertionReplay: options.deviceAssertionReplay }),
        proofReceiptRetention }, input);
      try { options.observer?.onMaintenance?.(report); } catch { /* Observers cannot change committed maintenance. */ }
      return report;
    },
  };
}
