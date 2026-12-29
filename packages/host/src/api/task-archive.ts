/**
 * Host orchestration for terminal task archiving (#1120).
 *
 * Derives receipt keys and sealed object references from Host conventions and
 * drives {@link TaskArchiveStore} plus board cleanup.
 */
import type { TenantId } from '@byok-sdk/kernel';
import type { Clock, CoreStores } from '@byok-sdk/store';
import type { AgentRef } from '@byok-sdk/wire';
import type { CloudCrypto } from '@byok-sdk/store';
import { terminalReceiptKey } from '../inbound.js';
import { taskOfferMessageId } from '../offer-identity.js';
import { SEALED_TASK_REFERENCE_KIND } from '../sealed-ciphertext.js';
import type { CloudStores } from '@byok-sdk/store';
import type {
  TaskArchiveListInput,
  TaskArchiveStepCounts,
  TaskArchiveStoreInput,
} from '@byok-sdk/store';
import { taskRedactionCodec } from '@byok-sdk/store/internal';
import { parseCanonicalTerminalReceipt } from '../terminal-result.js';

/**
 * The archive input for one task: every receipt key holding its content and its
 * sealed object reference.
 */
export async function taskArchiveInput(
  crypto: Pick<CloudCrypto, 'sha256'>,
  tenant: TenantId,
  unit: { readonly taskId: string; readonly deviceId: string; readonly agentRef: AgentRef },
  archivedAt: string,
): Promise<TaskArchiveStoreInput> {
  const messageId = await taskOfferMessageId(tenant, unit.taskId, unit.deviceId, unit.agentRef, bytes => crypto.sha256(bytes));
  return {
    taskId: unit.taskId,
    receiptKeys: [`task-offer:${messageId}`, terminalReceiptKey(unit.taskId), `agent-message-offer:${unit.deviceId}:${unit.taskId}`],
    terminalReceiptKey: terminalReceiptKey(unit.taskId),
    releaseObjectReferences: [{ refKind: SEALED_TASK_REFERENCE_KIND, refId: unit.taskId }],
    archivedAt,
    codec: taskRedactionCodec(crypto, parseCanonicalTerminalReceipt),
  };
}

export async function archiveTerminalTasks(
  ports: { readonly core: CoreStores; readonly cloud: CloudStores; readonly clock: Clock; readonly crypto: Pick<CloudCrypto, 'sha256'> },
  tenant: TenantId,
  input: TaskArchiveListInput & { readonly now: string },
): Promise<TaskArchiveStepCounts> {
  const work = await ports.cloud.taskArchive.listWork(tenant, input);
  let archived = 0;
  let settled = 0;
  let refused = 0;
  for (const unit of work) {
    if (unit.phase === 'archive') {
      const result = await ports.cloud.taskArchive.archive(tenant, await taskArchiveInput(ports.crypto, tenant, unit, input.now));
      if (result.outcome === 'refused') { refused += 1; continue; }
      if (result.outcome === 'not_found') continue;
      if (result.outcome === 'archived') archived += 1;
    }
    // The board item is a projection of a live task. It goes only after the
    // archive committed, so a crash before this point leaves an archived task
    // that the next run lists as `settle`.
    await ports.core.board.remove(tenant, unit.taskId);
    await ports.cloud.taskArchive.settle(tenant, unit.taskId, input.now);
    settled += 1;
  }
  return { archived, settled, refused, more: work.length === input.limit };
}
