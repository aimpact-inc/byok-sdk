import type { HostOfferPlainPayload, HostOfferSealedPayload } from '@byok-sdk/wire';
import type { ByokCloudOptions, EnqueuedAgentControl, EnqueuedOffer } from '../cloud.js';
import {
  type ContentHash,
  type ControlPlanePrincipal,
  type TenantId,
  attemptId,
  contentHash,
} from '@byok-sdk/kernel';
import { isProviderProfileModelId } from '@byok-sdk/kernel/internal';
import {
  AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY,
  type AgentContentReceiptPayload,
  AgentContentReceiptPayloadSchema,
  type AgentEgressAckPayload,
  AgentEgressAckPayloadSchema,
  type AgentMessageDispositionPayload,
  type AgentMessageServerContext,
  AgentMessageServerContextSchema,
  type AgentRef,
  type Envelope,
  type ExecutionTarget,
  NATIVE_SESSIONS_CAPABILITY,
  type SessionSelection,
  type TaskOfferPayload,
  createEnvelope,
  decodeEnvelope,
  encodeEnvelope,
  harnessSelectionNeedsModel,
  harnessSupportsTarget,
  requiredReceiverCapabilities,
  uuidFromSha256,
} from '@byok-sdk/wire';
import { sameAgentRef } from '../agent-message-disposition.js';
import { ByokCloudError, TaskOfferAppendRefusedError, isCloudError } from '@byok-sdk/store';
import { taskOfferMessageId } from '../offer-identity.js';
import {
  SEALED_TASK_REFERENCE_KIND,
  retainSealedCiphertext,
  sealedCiphertextCommitted,
  sealedCiphertextRef,
} from '../sealed-ciphertext.js';
import type { AgentEgressRecord, TaskAttemptStatus } from '@byok-sdk/store';
import { type CloudRootStores, type TenantStores, tenantStoresFor } from '@byok-sdk/store';

/**
 * Attempt statuses past which there is nothing left to approve or refuse. A
 * predicate rather than a `Set`: `constraints.test.ts` keeps every in-process
 * collection inside a store class, and this needs none.
 */
export function isTerminalAttemptStatus(status: TaskAttemptStatus): boolean {
  return status === 'complete' || status === 'failed' || status === 'cancelled';
}

/**
 * The wire requires UUID-shaped envelope ids, while retries need a stable
 * identity.  Reserve UUIDv8 for this opaque sha256-derived namespace rather
 * than pretending a fresh random UUID can identify the same logical action.
 */

/**
 * A plaintext lane refuses the sealed fields (#654), before any device read,
 * attempt, receipt or mailbox write. The message names the sealed lane when the
 * plaintext lane has one; a resume lane has no sealed counterpart.
 */
export function refuseSealedFields(payload: unknown, fields: readonly string[], sealedEntry?: string): void {
  if (payload === null || typeof payload !== 'object') return;
  const present = fields.filter((field) => field in payload);
  if (present.length > 0) {
    const message = sealedEntry === undefined
      ? `${present.join(', ')} belongs to a sealed lane; this lane has no sealed counterpart`
      : `${present.join(', ')} belongs to the sealed lane; use ${sealedEntry}`;
    throw new ByokCloudError('coordination_input_invalid', message);
  }
}

/** Give malformed overrides a typed enqueue refusal before parsing or persistence. */
export function assertProviderProfileModelOverride(payload: { readonly target?: ExecutionTarget } | undefined): void {
  const target = payload?.target;
  if (target?.lane === 'harness' && target.selection?.mode === 'byok-profile'
    && target.selection.modelId !== undefined && !isProviderProfileModelId(target.selection.modelId)) {
    throw new ByokCloudError('invalid_request', 'invalid provider profile model ID');
  }
}

export async function materializeEnvelope(body: string, crypto: ByokCloudOptions['crypto']) {
  const bytes = new TextEncoder().encode(body);
  return {
    body,
    bodyHash: contentHash(await crypto.sha256(bytes)),
    byteSize: BigInt(bytes.length),
  };
}

interface Dependencies {
  root: CloudRootStores;
  controlPlane: (tenant: TenantId) => ControlPlanePrincipal;
  options: ByokCloudOptions;
}

/**
 * The admission gates and mailbox appends shared by every Host enqueue lane
 * and by the device routes that acknowledge inbound messages.
 */
export function createEnqueuePaths({ root, controlPlane, options }: Dependencies) {
  /** Rejects an already-committed task id before capability admission; resolves conditional flags once against the device row. */
  async function resolveOfferPayload(
    tenant: TenantId,
    deviceId: string,
    payload: HostOfferPlainPayload | HostOfferSealedPayload,
    taskId?: string,
  ): Promise<TaskOfferPayload> {
    if (taskId !== undefined) {
      const existing = await tenantStoresFor(controlPlane(tenant), root).tasks.get(taskId);
      if (existing !== undefined) {
        if (existing.deviceId !== deviceId || !sameAgentRef(payload.agentRef, existing.agentRef)) {
          throw new ByokCloudError('agent_ref_mismatch', `Task ${taskId} already has a different durable target or Agent identity.`);
        }
        throw new ByokCloudError('agent_task_already_exists', `Task ${taskId} already has a durable attempt and cannot be enqueued again.`);
      }
    }
    const { agentMemoryCommit, nativeSessions, ...rest } = payload;
    const conditionalCommit = agentMemoryCommit === 'on-success-if-advertised';
    const conditionalSessions = nativeSessions?.ifAdvertised === true;
    const device = conditionalCommit || conditionalSessions
      ? await options.cloud.devices.get(tenant, deviceId)
      : undefined;
    const commit = conditionalCommit
      ? (device?.capabilities?.includes(AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY) ? 'on-success' : undefined)
      : agentMemoryCommit;
    const window = nativeSessions !== undefined && (!conditionalSessions
      || device?.capabilities?.includes(NATIVE_SESSIONS_CAPABILITY))
      ? { fromMs: nativeSessions.fromMs, toMs: nativeSessions.toMs }
      : undefined;
    const resolved = {
      ...rest,
      ...(commit === undefined ? {} : { agentMemoryCommit: commit }),
      ...(window === undefined ? {} : { nativeSessions: window }),
    };
    await assertAgentCapabilities(tenant, deviceId, requiredReceiverCapabilities('task.offer', resolved));
    const target = resolved.target;
    if (target.lane === 'harness') {
      const registered = device ?? await options.cloud.devices.get(tenant, deviceId);
      const harness = registered?.harnesses?.find(entry => entry.id === target.harnessId);
      if (harness !== undefined && harnessSelectionNeedsModel(target.selection, harness.capabilities.defaultModelModes)) {
        throw new ByokCloudError('invalid_request', 'the requested harness selection requires a model ID');
      }
      if (harness === undefined || !harnessSupportsTarget(harness, target)) {
        const optionLabel = target.serviceTier === undefined ? 'effort' : 'effort and service tier options';
        throw new ByokCloudError('agent_capability_missing', `the device does not advertise the requested harness, selection mode and ${optionLabel}`);
      }
    }
    return resolved;
  }

  async function enqueueTaskEnvelope(
    tenant: TenantId,
    deviceId: string,
    requestedTaskId: string | undefined,
    agentRef: AgentRef,
    buildEnvelope: (taskId: string, seq: number, messageId: string) => Envelope,
    agentMessageOfferBody?: string,
  ): Promise<EnqueuedOffer> {
    const stores = tenantStoresFor(controlPlane(tenant), root);
    // Before the first write: an ID that no later step takes must not get a task.
    const taskId = attemptId(requestedTaskId ?? `task_${options.crypto.randomUuid()}`);
    const messageId = await taskOfferMessageId(tenant, taskId, deviceId, agentRef, bytes => options.crypto.sha256(bytes));
    const proposed = buildEnvelope(taskId, 0, messageId);
    const sealedRef = sealedCiphertextRef(proposed.payload);
    const ciphertextRef = sealedRef === undefined
      ? undefined
      : {
          hash: sealedRef.contentHash as ContentHash,
          byteSize: BigInt(sealedRef.size),
          contentType: sealedRef.contentType,
          refKind: SEALED_TASK_REFERENCE_KIND,
        };
    const offerReceipt = {
      key: `task-offer:${messageId}`,
      body: JSON.stringify({
        deviceId,
        type: proposed.type,
        delivery: 'atomic',
        payload: proposed.payload,
      }),
    };
    const agentMessageOfferReceipt = agentMessageOfferBody === undefined
      ? undefined
      : { key: `agent-message-offer:${deviceId}:${taskId}`, body: agentMessageOfferBody };

    // Single-commit acceptance: attempt row, ciphertext pin, offer receipt(s),
    // and limited mailbox append commit or roll back in one transaction.
    // Transport or lost-response failures leave commit state indeterminate;
    // TaskOfferAppendRefusedError carries `taskId` for authoritative `readTaskOffer` readback.
    const accepted = await stores.tasks.acceptOffer({
      taskId,
      deviceId,
      agentRef,
      messageId,
      offerReceipt,
      ...(agentMessageOfferReceipt === undefined ? {} : { agentMessageOfferReceipt }),
      ...(ciphertextRef === undefined ? {} : { ciphertextRef }),
      materialize: async (seq) => {
        const envelope = buildEnvelope(taskId, seq, messageId);
        return materializeEnvelope(encodeEnvelope(envelope), options.crypto);
      },
    }).catch((refusal: unknown) => {
      if (isCloudError(refusal)) throw refusal;
      throw new TaskOfferAppendRefusedError(taskId, refusal);
    });
    if (accepted.outcome === 'invalid_ciphertext') {
      throw new ByokCloudError(
        'coordination_input_invalid',
        'A sealed ciphertextRef must name a committed object of this tenant with its size and content type.',
      );
    }
    if (accepted.outcome === 'conflict') {
      if (accepted.reason === 'agent_ref_mismatch') {
        throw new ByokCloudError('agent_ref_mismatch', `Task ${taskId} already has a different durable target or Agent identity.`);
      }
      throw new ByokCloudError(
        'agent_task_already_exists',
        `Task ${taskId} already has a durable Agent attempt and cannot be enqueued again.`,
      );
    }
    const { attempt, message } = accepted;
    const envelope = decodeEnvelope(message.body);
    if (envelope.seq !== message.seq) {
      throw new ByokCloudError(
        'mailbox_seq_mismatch',
        `Mailbox stored offer seq ${String(envelope.seq)} at row ${message.seq}; the daemon's redelivery cursor would be wrong.`,
      );
    }
    return { taskId, seq: message.seq, envelope, attempt };
  }

  /** A sealed member above the inline limit names its ciphertext blob (#654); see {@link sealedCiphertextCommitted}. */
  async function assertSealedCiphertext(tenant: TenantId, payload: Record<string, unknown>): Promise<void> {
    const ref = sealedCiphertextRef(payload);
    if (ref !== undefined && !(await sealedCiphertextCommitted(tenantStoresFor(controlPlane(tenant), root).objects, ref))) {
      throw new ByokCloudError('coordination_input_invalid', 'A sealed ciphertextRef must name a committed object of this tenant with its size and content type.');
    }
  }

  async function retainTaskCiphertext(tenant: TenantId, taskId: string, payload: Record<string, unknown>): Promise<void> {
    const ref = sealedCiphertextRef(payload);
    if (ref !== undefined) await retainSealedCiphertext(tenantStoresFor(controlPlane(tenant), root).objects, taskId, ref);
  }

  async function assertAgentCapabilities(
    tenant: TenantId,
    deviceId: string,
    required: readonly string[],
  ): Promise<void> {
    // This is deliberately a durable device-row read. Core presence is
    // lossy/TTL-bounded and is never consulted for an execution admission.
    const device = await options.cloud.devices.get(tenant, deviceId);
    if (
      device === undefined ||
      device.revoked ||
      !device.capabilities ||
      !required.every((capability) => device.capabilities!.includes(capability))
    ) {
      const missing = required.filter((capability) => !device?.capabilities?.includes(capability));
      throw new ByokCloudError(
        'agent_capability_missing',
        `Device ${deviceId} lacks durable Agent capabilities (${missing.join(', ')}); refusing before mailbox append.`,
      );
    }
  }

  async function enqueueAgentControlEnvelope(
    tenant: TenantId,
    deviceId: string,
    messageId: string,
    buildEnvelope: (seq: number) => Envelope,
  ): Promise<EnqueuedAgentControl> {
    const stores = tenantStoresFor(controlPlane(tenant), root);
    const message = await stores.mailbox.append({
      admission: 'limited',
      deviceId,
      messageId,
      materialize: async (seq) => {
        const body = encodeEnvelope(buildEnvelope(seq));
        return materializeEnvelope(body, options.crypto);
      },
    });
    const envelope = decodeEnvelope(message.body);
    if (envelope.seq !== message.seq) {
      throw new ByokCloudError(
        'mailbox_seq_mismatch',
        `Mailbox stored Agent control seq ${String(envelope.seq)} at row ${message.seq}.`,
      );
    }
    return { seq: message.seq, envelope };
  }

  async function agentControlEnvelopeId(
    domain: string,
    tenant: TenantId,
    deviceId: string,
    agentRef: AgentRef,
    logicalRequestId: string,
  ): Promise<string> {
    return uuidFromSha256(
      await options.crypto.sha256(
        new TextEncoder().encode(
          JSON.stringify({ domain, tenant, deviceId, agentRef, logicalRequestId }),
        ),
      ),
    );
  }

  async function enqueueReliableEgressAck(stores: TenantStores, record: AgentEgressRecord): Promise<void> {
    const payload: AgentEgressAckPayload = AgentEgressAckPayloadSchema.parse({
      agentRef: record.payload.agentRef,
      sessionRef: record.payload.sessionRef,
      policyRevision: record.payload.policyRevision,
      eventId: record.payload.eventId,
      cursor: record.payload.cursor,
      receiptId: record.receiptId,
    });
    const message = await stores.mailbox.append({
      admission: 'limited',
      deviceId: record.deviceId,
      messageId: record.receiptId,
      materialize: async (seq) => {
        const body = encodeEnvelope(createEnvelope('agent.egress.ack', payload, { id: record.receiptId, seq }));
        return materializeEnvelope(body, options.crypto);
      },
    });
    const decoded = decodeEnvelope(message.body);
    if (
      decoded.type !== 'agent.egress.ack' ||
      decoded.seq !== message.seq ||
      JSON.stringify(decoded.payload) !== JSON.stringify(payload)
    ) {
      throw new ByokCloudError(
        'mailbox_receipt_mismatch',
        `Mailbox receipt ${record.receiptId} does not exactly acknowledge Agent egress ${record.payload.eventId}.`,
      );
    }
  }

  /** Durable content receipt first; this exact mailbox acknowledgement is then replayable by request id. */
  async function enqueueContentReceiptAck(
    stores: TenantStores,
    deviceId: string,
    receipt: AgentContentReceiptPayload,
  ): Promise<void> {
    const exactReceipt = AgentContentReceiptPayloadSchema.parse(receipt);
    if (exactReceipt.eventId !== exactReceipt.requestId) {
      throw new ByokCloudError('mailbox_receipt_mismatch', 'Content receipt eventId must equal requestId.');
    }
    const payload: AgentEgressAckPayload = AgentEgressAckPayloadSchema.parse({
      agentRef: exactReceipt.agentRef,
      sessionRef: exactReceipt.sessionRef,
      policyRevision: exactReceipt.policyRevision,
      eventId: exactReceipt.eventId,
      cursor: exactReceipt.cursor,
      receiptId: exactReceipt.requestId,
    });
    const message = await stores.mailbox.append({
      admission: 'limited',
      deviceId,
      // The request itself already occupies its bare request id in this
      // mailbox. A namespaced producer key keeps the ack idempotent without
      // returning that control envelope on duplicate receipt delivery.
      messageId: `agent-content-ack:${exactReceipt.requestId}`,
      materialize: async (seq) => {
        const body = encodeEnvelope(createEnvelope('agent.egress.ack', payload, { id: exactReceipt.requestId, seq }));
        return materializeEnvelope(body, options.crypto);
      },
    });
    const decoded = decodeEnvelope(message.body);
    if (
      decoded.type !== 'agent.egress.ack' ||
      decoded.seq !== message.seq ||
      JSON.stringify(decoded.payload) !== JSON.stringify(payload)
    ) {
      throw new ByokCloudError(
        'mailbox_receipt_mismatch',
        `Mailbox content receipt ${exactReceipt.requestId} does not exactly acknowledge its durable content fact.`,
      );
    }
  }

  async function enqueueAgentMessageDisposition(
    stores: TenantStores,
    deviceId: string,
    taskId: string,
    payload: AgentMessageDispositionPayload,
  ): Promise<void> {
    const message = await stores.mailbox.append({
      admission: 'limited',
      deviceId,
      messageId: `agent-message-disposition:${payload.receiptId}`,
      materialize: async (seq) => {
        const body = encodeEnvelope(createEnvelope('agent.message.disposition', payload, {
          id: payload.receiptId,
          taskId,
          seq,
        }));
        return materializeEnvelope(body, options.crypto);
      },
    });
    const decoded = decodeEnvelope(message.body);
    if (decoded.type !== 'agent.message.disposition' || decoded.seq !== message.seq) {
      throw new ByokCloudError('mailbox_receipt_mismatch', 'Agent message disposition mailbox readback mismatched.');
    }
  }

  function resolveAgentMessageOfferBody(
    payload: {
      agentRef: AgentRef;
      session: SessionSelection;
      messageEgress?: TaskOfferPayload['messageEgress'];
      sealing?: TaskOfferPayload['sealing'];
    },
    context: AgentMessageServerContext | undefined,
  ): string | undefined {
    if (payload.messageEgress === undefined) {
      if (context !== undefined) throw new ByokCloudError('coordination_input_invalid', 'agentMessageContext requires messageEgress');
      return undefined;
    }
    if (payload.sealing?.categories.includes('agent-message') === true && typeof options.agentMessage?.consumeSealed !== 'function') {
      throw new ByokCloudError(
        'agent_message_sealed_consumer_missing',
        'A task that seals its Agent message requires agentMessage.consumeSealed.',
      );
    }
    const messageContext = AgentMessageServerContextSchema.parse(context);
    return JSON.stringify({
      agentRef: payload.agentRef,
      ...(payload.session.mode === 'resume' ? { sessionRef: payload.session.sessionRef } : {}),
      requirement: payload.messageEgress,
      context: messageContext,
    });
  }

  return {
    resolveOfferPayload,
    enqueueTaskEnvelope,
    assertSealedCiphertext,
    retainTaskCiphertext,
    assertAgentCapabilities,
    enqueueAgentControlEnvelope,
    agentControlEnvelopeId,
    enqueueReliableEgressAck,
    enqueueContentReceiptAck,
    enqueueAgentMessageDisposition,
    resolveAgentMessageOfferBody,
  };
}

export type EnqueuePaths = ReturnType<typeof createEnqueuePaths>;
