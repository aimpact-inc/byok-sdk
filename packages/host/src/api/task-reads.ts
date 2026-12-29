import type { ByokCloud, ByokCloudOptions } from '../cloud.js';
import { type AgentMessageDraftCursor, type AgentMessageDraftReadback } from '@byok-sdk/store';
import { agentMessageDraftSuffix } from '@byok-sdk/store/internal';
import { readTaskAgentMessage, readTaskAgentMessageBinding } from '../task-agent-message.js';
import { taskOfferMessageId } from '../offer-identity.js';
import type { ControlPlanePrincipal, TenantId } from '@byok-sdk/kernel';
import { AgentMessagePublishPayloadSchema, type AgentRef, AgentRefSchema } from '@byok-sdk/wire';
import { TaskOfferPayloadSchema } from '@byok-sdk/wire/internal';
import { sameAgentRef } from '../agent-message-disposition.js';
import { ByokCloudError } from '@byok-sdk/store';
import { readAgentMessageDisposition, terminalReceiptKey } from '../inbound.js';
import { projectTerminalResult, readDeviceTerminalReceipt } from '../terminal-result.js';
import { assertTaskContentPresent } from '@byok-sdk/store/internal';
import { isTaskAbandonCause } from '@byok-sdk/store/internal';
import { type CloudRootStores, type TenantStores, tenantStoresFor } from '@byok-sdk/store';

async function readTaskAgentMessageDraft(
  stores: TenantStores, deviceId: string, taskId: string, expectedRef: AgentRef, cursor?: AgentMessageDraftCursor,
): Promise<AgentMessageDraftReadback | undefined> {
  const agentRef = AgentRefSchema.parse(expectedRef);
  const binding = await readTaskAgentMessageBinding(stores, deviceId, taskId, agentRef);
  if (binding === undefined) return undefined;
  const terminal = await stores.receipts.get(terminalReceiptKey(taskId));
  if (terminal !== undefined) readDeviceTerminalReceipt(taskId, terminal);
  const message = await readTaskAgentMessage(stores, deviceId, taskId, agentRef);
  // Read text after the state authorities so an ending state cannot use an older snapshot.
  const row = await stores.agentMessageDraft.read(taskId);
  if (row !== undefined && (row.taskId !== taskId || row.deviceId !== deviceId
    || row.agentRef.agentId !== agentRef.agentId || row.agentRef.profileRevision !== agentRef.profileRevision)) {
    throw new Error('Invalid persisted task Agent message draft.');
  }
  // A refusal is not a published message. Pending, held and accepted admissions
  // have already ended the draft lane; only their product disposition differs.
  const state = message !== undefined && message.disposition?.outcome !== 'refused' ? 'ended'
    : message?.disposition?.outcome === 'refused' || terminal !== undefined ? 'discarded'
    : row?.state ?? 'open';
  if (state === 'discarded') {
    return { revision: 0, offset: 0, text: '', byteCount: 0, state: 'discarded' };
  }
  const revision = row?.revision ?? 0;
  return { revision, ...agentMessageDraftSuffix(row?.text ?? '', row === undefined ? undefined : cursor, revision), byteCount: row?.byteCount ?? 0, state };
}

interface Dependencies {
  root: CloudRootStores;
  controlPlane: (tenant: TenantId) => ControlPlanePrincipal;
  options: ByokCloudOptions;
}

export function createTaskReadsApi({ root, controlPlane, options }: Dependencies): Pick<ByokCloud,
  | 'readTaskOffer'
  | 'readTaskAttempt'
  | 'listTaskAttempts'
  | 'countTaskAttempts'
  | 'readTerminalReceipt'
  | 'readDeviceTerminal'
  | 'readTaskAgentMessageDraft'
  | 'readTaskAgentMessage'
  | 'readAgentMessageDisposition'
  | 'readAgentEgress'
  | 'readTaskResult'
  | 'readApproval'
> {
  return {
    async readTaskOffer(tenant, taskId) {
      const stores = tenantStoresFor(controlPlane(tenant), root);
      const attempt = await stores.tasks.get(taskId);
      if (attempt === undefined) return undefined;
      const messageId = await taskOfferMessageId(tenant, taskId, attempt.deviceId, attempt.agentRef, bytes => options.crypto.sha256(bytes));
      const receipt = await stores.receipts.get(`task-offer:${messageId}`);
      if (receipt === undefined) return undefined;
      assertTaskContentPresent(taskId, receipt.body);
      const invalid = () => new ByokCloudError('coordination_input_invalid', `Task ${taskId} has an unreadable or mismatched immutable offer receipt.`);
      let stored: { deviceId?: unknown; type?: unknown; delivery?: unknown; payload?: unknown };
      try { stored = JSON.parse(receipt.body); } catch { throw invalid(); }
      if (stored === null || typeof stored !== 'object' || stored.deviceId !== attempt.deviceId ||
          stored.type !== 'task.offer') throw invalid();
      const parsed = TaskOfferPayloadSchema.safeParse(stored.payload);
      if (!parsed.success || JSON.stringify(parsed.data) !== JSON.stringify(stored.payload)) throw invalid();
      if (!sameAgentRef(parsed.data.agentRef, attempt.agentRef)) throw invalid();
      if (stored.delivery === undefined) {
        throw new ByokCloudError(
          'task_offer_receipt_legacy_unsupported',
          `Task ${taskId} has a legacy pre-single-commit offer receipt whose mailbox delivery cannot be proven; drain or reset legacy pre-single-commit offers before upgrading.`,
        );
      }
      if (stored.delivery !== 'atomic') throw invalid();
      return {
        taskId,
        deviceId: attempt.deviceId,
        messageId,
        type: 'task.offer',
        payload: parsed.data,
        recordedAt: receipt.recordedAt,
        delivered: true,
      };
    },

    readTaskAttempt(tenant, taskId) {
      return tenantStoresFor(controlPlane(tenant), root).tasks.get(taskId);
    },

    listTaskAttempts(tenant, query) {
      return tenantStoresFor(controlPlane(tenant), root).tasks.list(query);
    },

    countTaskAttempts(tenant) {
      return tenantStoresFor(controlPlane(tenant), root).tasks.countByStatus();
    },

    async readTerminalReceipt(tenant, taskId) {
      const receipt = await tenantStoresFor(controlPlane(tenant), root).receipts.get(terminalReceiptKey(taskId));
      if (receipt !== undefined) assertTaskContentPresent(taskId, receipt.body);
      return receipt;
    },

    async readDeviceTerminal(tenant, taskId) {
      const receipt = await tenantStoresFor(controlPlane(tenant), root).receipts.get(terminalReceiptKey(taskId));
      return receipt === undefined ? undefined : readDeviceTerminalReceipt(taskId, receipt);
    },

    readTaskAgentMessageDraft(tenant, deviceId, taskId, agentRef, cursor) {
      return readTaskAgentMessageDraft(tenantStoresFor(controlPlane(tenant), root), deviceId, taskId, agentRef, cursor);
    },

    readTaskAgentMessage(tenant, deviceId, taskId, agentRef) {
      return readTaskAgentMessage(tenantStoresFor(controlPlane(tenant), root), deviceId, taskId, agentRef);
    },

    async readAgentMessageDisposition(tenant, deviceId, taskId, payload) {
      const parsed = AgentMessagePublishPayloadSchema.parse(payload);
      const stores = tenantStoresFor(controlPlane(tenant), root);
      const disposition = await readAgentMessageDisposition(stores, deviceId, taskId, parsed);
      if (disposition !== undefined) return disposition;
      const admission = await stores.tasks.readTaskAgentMessage({ taskId, deviceId });
      if (admission !== undefined) assertTaskContentPresent(taskId, admission.payloadBody);
      return undefined;
    },

    readAgentEgress(tenant, deviceId, agentRef, eventId) {
      return tenantStoresFor(controlPlane(tenant), root).egress.get(deviceId, agentRef, eventId);
    },

    async readTaskResult(tenant, taskId) {
      const stores = tenantStoresFor(controlPlane(tenant), root);
      const attempt = await stores.tasks.get(taskId);
      if (attempt?.cancellation !== undefined) {
        // Tagged Host cancellation (`Settlement::Host` / `Phase::Cancelling`):
        // carries only the Host cancel `reason`, never copying it into
        // `terminalCause` and never mutating when `closed_by` becomes
        // `Retirement` (T55 / #3516 / #3530).
        return {
          taskId,
          state: 'cancelled',
          agentRef: attempt.agentRef,
          ...(attempt.cancellation.reason === undefined
            ? {}
            : { reason: attempt.cancellation.reason }),
          recordedAt: attempt.cancellation.requestedAt,
        };
      }
      const receipt = await stores.receipts.get(
        terminalReceiptKey(taskId),
      );
      if (receipt !== undefined) return projectTerminalResult(taskId, receipt, attempt?.claimedExecutor);
      // Cloud settled the attempt itself (`Settlement::Retired`, via device
      // retirement or abandonTask): the attempt row is the only terminal fact,
      // and no device receipt is invented.
      if (
        attempt?.status === 'cancelled' &&
        isTaskAbandonCause(attempt.terminalCause) &&
        attempt.terminalAt !== undefined
      ) {
        return {
          taskId,
          state: 'cancelled',
          terminalCause: attempt.terminalCause,
          agentRef: attempt.agentRef,
          recordedAt: attempt.terminalAt,
        };
      }
      return undefined;
    },

    readApproval(tenant, taskId) {
      return tenantStoresFor(controlPlane(tenant), root).approvals.read(taskId);
    },
  };
}
