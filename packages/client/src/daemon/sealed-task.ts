/**
 * Sealed payload on the device (#654 E3c). A sealed task's offer carries
 * its frozen `sealing` in plaintext. This module opens the task's sealed
 * input (offer and steers) and seals its output (the sealed branch of the 7
 * daemon-to-server types of `SEALED_SPLIT_TABLE`) with the scope key and this
 * device's member signature, through the core functions, fail closed. The AAD
 * family is the wire type.
 *
 * A task that seals its output never sends plaintext content in those types:
 * each one is sealed, or it is one of the closed plaintext forms (decision
 * 12d), or it is not sent.
 */
import {
  openSealedContent,
  sealContent,
  type SealedBinding,
  type SealedCategory,
  type MemberKeyBundleV1,
  type SealedContentHeaderV2,
  type SealedContentOpenFailure,
} from '@byok-sdk/core/sealed-payload';
import {
  SEALED_INLINE_MAX_PADDED_LENGTH,
  SEALED_PAYLOAD_MAX_CONTENT_LENGTH,
  SEALED_SPLIT_TABLE,
  createEnvelope,
  InputImagesSchema,
  type InputImageBlobRef,
  isSealedPayload,
  isSealedTaskPlainOutput,
  sealedAgentMessageMaxContentLength,
  sealedMovedFields,
  type AgentMemoryProjectionSealedMutation,
  type AgentMessagePublishSealedPayload,
  type AgentRef,
  type BlobRef,
  type Envelope,
  type MessageType,
  type OutboundRefusalReason,
  type SealableMessageType,
  type SealedSplitEntry,
  type TaskSealing,
} from '@byok-sdk/protocol';
import { BlobHttpError } from './blob-http-error.js';
import { isFinalRefusal } from './http-client.js';
import type { AgentMemoryProjectionSealer } from './agent-memory.js';
import { routineTemplateBinding, routineTemplateExpired, type RoutineRef } from './sealed-routine-template.js';
import { DAEMON_TASK_FAILURE } from './task-failure.js';

type JsonObject = { [key: string]: unknown };

/** The scope key this device seals a task's output with, and its view of the member chain. */
export interface SealingKey {
  readonly scopeKey: Uint8Array;
  readonly epoch: number;
  /** This device's member signing key: it signs what the device seals. */
  readonly sender: Parameters<typeof sealContent>[0]['sender'];
  /** The member chain head this device verified. */
  readonly chainHead: { readonly seq: number; readonly hash: string };
}

/** The scope keys this device holds, and its view of the member chain (E2d-3: the device member keyring). */
export interface SealedScopeKeyring {
  /** The latest policy categories of a scope this device may use, or `undefined`. */
  scopeCategories(scopeId: string): Promise<readonly SealedCategory[] | undefined>;
  /** The key of one scope epoch, to open content sealed under it. */
  openingKey(scope: { readonly id: string; readonly epoch: number }): Promise<Uint8Array | undefined>;
  /**
   * The signing key of a received header's sender, from the verified chain,
   * when it passes the sender-view check. The header is not authenticated yet.
   */
  senderKey(header: SealedContentHeaderV2): Promise<MemberKeyBundleV1['signingPublicJwk'] | undefined>;
  /** Whether the authenticated header of opened content still passes the sender-view check; then its head counts for freshness. */
  acceptHeader(header: SealedContentHeaderV2): Promise<boolean>;
  /** The newest fresh key of the scope at `minEpoch` or later, to seal output. */
  sealingKey(scopeId: string, minEpoch: number): Promise<SealingKey | undefined>;
}

/** Ciphertext blobs: a padded frame above the inline maximum travels as a blob (§8.6). */
export interface SealedCiphertextBlobs {
  /** The blob's bytes after the SHA-256 and size check. */
  download(ref: BlobRef): Promise<Uint8Array>;
  upload(ciphertext: Uint8Array): Promise<BlobRef>;
}

export interface SealedTasksOptions {
  readonly keyring: SealedScopeKeyring;
  readonly tenantId: string;
  readonly deviceId: string;
  readonly blobs: SealedCiphertextBlobs;
}

export type SealedOfferOpenResult =
  | { readonly ok: true; readonly offer: Envelope }
  | { readonly ok: false; readonly code: SealedContentOpenFailure };

interface SealedTask {
  readonly sealing: TaskSealing;
  readonly agentRef: AgentRef | null;
  readonly steerIds: Set<string>;
  /** Keeps this task's outbound in send order while each one is sealed. It holds no envelope. */
  tail: Promise<void>;
}

/** The types with a `task-output` sealed branch. */
const SEALED_OUTPUT_TYPES: ReadonlySet<MessageType> = new Set(
  (Object.keys(SEALED_SPLIT_TABLE) as SealableMessageType[]).filter((type) => SEALED_SPLIT_TABLE[type].category === 'task-output'),
);

/**
 * The refusals of a terminal that no other terminal can answer: the task
 * belongs to another device, executor or Agent (`not_permitted`), it is
 * settled (`state_conflict`), or the Host reads nothing of this wire major.
 */
const FINAL_FOR_THE_TASK: ReadonlySet<string> = new Set<OutboundRefusalReason>(['not_permitted', 'state_conflict', 'protocol_version_unsupported']);

/** The terminal types; each must reach the wire in some form, or the task never settles. */
const TERMINAL_TYPES: ReadonlySet<MessageType> = new Set(['task.complete', 'task.fail', 'task.cancelled', 'task.decline']);

/**
 * A seal that may succeed later: its ciphertext upload failed short of a
 * final refusal. The caller seals again later.
 */
class SealedRetryError extends Error {}

/** A terminal's memory evidence: the fields the split table moves into its ciphertext only when the task seals `memory-projection`. */
function memoryEvidenceFields(type: SealableMessageType): readonly string[] {
  const own = sealedMovedFields(type, []);
  return sealedMovedFields(type, ['memory-projection']).filter((field) => !own.includes(field));
}

/** Fields a `task.fail` keeps when a task that cannot seal reports `sealed_key_unavailable`. */
const UNSEALABLE_FAIL_FIELDS = ['executor', 'usage', 'agentRef', 'agentHomeProjection', ...memoryEvidenceFields('task.fail')];

/** The fields a closed plaintext terminal keeps: a task that seals `memory-projection` keeps its memory evidence sealed only (#1045). */
function plainTerminalFields(fields: readonly string[], categories: readonly SealedCategory[]): readonly string[] {
  if (!categories.includes('memory-projection')) return fields;
  const evidence = memoryEvidenceFields('task.fail');
  return fields.filter((field) => !evidence.includes(field));
}

/** The family that binds a sealed Agent-memory projection; it is an HTTP write, not a wire type. */
const MEMORY_PROJECTION_FAMILY = 'agent.memory.projection';

/** The opened content of a memory projection is `{"redactedBytes":"…"}`, inline only: at most the inline frame less its 4-byte length prefix. */
const MEMORY_PROJECTION_MAX_CONTENT_LENGTH = SEALED_INLINE_MAX_PADDED_LENGTH - 4;

function pick(payload: JsonObject, fields: readonly string[]): JsonObject {
  return Object.fromEntries(fields.filter((field) => payload[field] !== undefined).map((field) => [field, payload[field]]));
}

function omit(payload: JsonObject, fields: readonly string[]): JsonObject {
  return Object.fromEntries(Object.entries(payload).filter(([field]) => !fields.includes(field)));
}

export class SealedTasks {
  readonly #tasks = new Map<string, SealedTask>();
  /** Sealed envelope id -> the plaintext envelope it replaced, for the local observer. */
  readonly #plainBySealedId = new Map<string, Envelope>();

  constructor(private readonly options: SealedTasksOptions) {}

  /** Whether this task's output is sealed. */
  sealsOutput(taskId: string | undefined): boolean {
    return taskId !== undefined && this.#tasks.get(taskId)?.sealing.categories.includes('task-output') === true;
  }

  /** Whether this task has a sealing policy at all. */
  isSealed(taskId: string | undefined): boolean {
    return taskId !== undefined && this.#tasks.has(taskId);
  }

  /** Whether this task seals its Agent messages (#1045 C2). */
  sealsMessages(taskId: string | undefined): boolean {
    return taskId !== undefined && this.#tasks.get(taskId)?.sealing.categories.includes('agent-message') === true;
  }

  /** Whether this task's input is sealed, so a plaintext steer is a downgrade (§6.2). */
  sealsInput(taskId: string | undefined): boolean {
    return taskId !== undefined && this.#tasks.get(taskId)?.sealing.categories.includes('task-input') === true;
  }

  /**
   * Whether this outbound goes through {@link sealOutbound}: every outbound
   * of a task that seals its output, so one task's sends keep their order.
   * Only its output types are sealed; `task.claim` and the rest pass as they
   * are. Checked synchronously at send time.
   */
  sealsOutbound(envelope: Envelope): boolean {
    return this.sealsOutput(envelope.task_id);
  }

  /**
   * Opens a sealed offer and returns the plaintext offer it seals, or the
   * closed decline code. The offer's categories must cover the scope
   * policy's (design §6.2), and a task that seals its output may send an
   * Agent message only sealed. A task that seals its output needs a sealing key
   * before it may run, also when its instruction is plaintext; that key is
   * asked for after the input opens, whose chain head can make the epoch
   * fresh. An offer with `routineRef` carries a routine template, which
   * opens under the template binding and only up to its `notAfter`.
   */
  async openOffer(envelope: Envelope): Promise<SealedOfferOpenResult> {
    if (envelope.type !== 'task.offer' || envelope.payload.sealing === undefined) return { ok: false, code: 'sealing_policy_mismatch' };
    const taskId = envelope.task_id;
    const entry = SEALED_SPLIT_TABLE['task.offer'];
    const { sealing, sealed, routineRef, ...plain } = envelope.payload as JsonObject & { sealing: TaskSealing; sealed?: JsonObject; routineRef?: RoutineRef };
    const agentRef = (plain.agentRef as AgentRef | undefined) ?? null;
    if (routineRef !== undefined && routineTemplateExpired(routineRef, Date.now())) return { ok: false, code: 'sealing_policy_mismatch' };
    const below = await this.#belowPolicy(sealing);
    if (below !== undefined) return { ok: false, code: below };
    // No member signs `messageEgress`: a Host could add it to read in the Agent's message what the output seals.
    if (plain.messageEgress !== undefined && sealing.categories.includes('task-output') && !sealing.categories.includes('agent-message')) {
      return { ok: false, code: 'sealing_policy_mismatch' };
    }
    let payload = plain;
    if (sealed !== undefined) {
      const binding = routineRef === undefined
        ? this.#binding('task.offer', 'server-to-daemon', { taskId }, sealing, agentRef)
        : routineTemplateBinding(this.options.tenantId, routineRef, agentRef, sealing);
      const opened = await this.#open(sealed, binding, sealing);
      if (!opened.ok) return { ok: false, code: opened.code };
      if (Object.keys(opened.plaintext).some((field) => !(entry.moved as readonly string[]).includes(field))) {
        return { ok: false, code: 'sealed_open_failed' };
      }
      // There is no sealing rule for blob bytes, so a sealed instruction is inline text.
      if (typeof opened.plaintext.instruction === 'object' && opened.plaintext.instruction !== null) {
        return { ok: false, code: 'sealing_policy_mismatch' };
      }
      payload = { ...plain, ...opened.plaintext };
    }
    if ((sealing.categories.includes('task-output') || sealing.categories.includes('agent-message')) && await this.#sealingKey(sealing) === undefined) {
      return { ok: false, code: 'sealed_key_unavailable' };
    }
    let offer: Envelope;
    try {
      offer = createEnvelope('task.offer', payload as never, { taskId, seq: envelope.seq });
    } catch {
      return { ok: false, code: 'sealed_open_failed' };
    }
    if (!this.#tasks.has(taskId)) this.#tasks.set(taskId, { sealing, agentRef, steerIds: new Set(), tail: Promise.resolve() });
    return { ok: true, offer };
  }

  /**
   * Opens a sealed steer of a sealed task and applies its text once per
   * `steerId` (decision 12a). The id is checked after the open, so it is the
   * authenticated one. A failed apply does not count, so a redelivery is
   * applied. Anything else is dropped with a log line.
   */
  async applySteer(envelope: Envelope, apply: (text: string, images?: readonly InputImageBlobRef[]) => Promise<void>): Promise<void> {
    const taskId = envelope.task_id;
    const task = taskId === undefined ? undefined : this.#tasks.get(taskId);
    const drop = (why: string): undefined => {
      console.error(`[byok/client] sealed task.steer for task ${taskId} dropped: ${why}`);
      return undefined;
    };
    if (taskId === undefined || task === undefined || !task.sealing.categories.includes('task-input')) return drop('the task does not seal task input');
    const { steerId, sealed } = envelope.payload as { steerId: string; sealed: JsonObject };
    const opened = await this.#open(sealed, this.#binding('task.steer', 'server-to-daemon', { taskId, steerId }, task.sealing, task.agentRef), task.sealing);
    if (!opened.ok) return drop(opened.code);
    const { text, images, ...rest } = opened.plaintext;
    const parsed = InputImagesSchema.optional().safeParse(images);
    if (typeof text !== 'string' || !parsed.success || Object.keys(rest).length > 0) return drop('sealed_open_failed');
    if (task.steerIds.has(steerId)) return drop(`steer ${steerId} was already applied`);
    task.steerIds.add(steerId);
    try {
      await apply(text, parsed.data);
    } catch (error) {
      task.steerIds.delete(steerId);
      throw error;
    }
  }

  /**
   * Seals one outbound envelope of a task that seals its output, in send
   * order. A closed plaintext form, or an envelope that is already sealed,
   * passes as it is and keeps its place. Without a sealing key a terminal
   * becomes its closed plaintext form, and any other type is not sent
   * (`undefined`).
   */
  sealOutbound(envelope: Envelope): Promise<Envelope | undefined> {
    const task = this.#tasks.get(envelope.task_id!)!;
    const sealed = task.tail.then(() => this.#sealOutbound(task, envelope));
    task.tail = sealed.then(() => undefined, () => undefined);
    return sealed;
  }

  async settled(): Promise<void> {
    await Promise.all([...this.#tasks.values()].map((task) => task.tail));
  }

  /**
   * A sealed task's artifact (decision 12b): inline content only, up to the
   * table's `inline` limit, named by a fresh `artifactId`. `undefined` when no
   * sealing key is available.
   */
  async sealArtifact(taskId: string, artifact: { readonly name: string; readonly contentType: string; readonly inline: string }): Promise<Envelope | undefined> {
    const sealed = await this.#seal(taskId, this.#tasks.get(taskId)!, 'task.artifact', { ...artifact, artifactId: crypto.randomUUID() });
    // Local view only: a plaintext artifact this large has no valid wire form.
    if (sealed !== undefined) this.#plainBySealedId.set(sealed.id, { ...sealed, type: 'task.artifact', payload: artifact } as Envelope);
    return sealed;
  }

  /**
   * A terminal the daemon builds from a journaled offer (recovery, or a
   * result over the journal bound), sealed with that offer's context when it
   * seals output. A closed plaintext form, such as `daemon_interrupted`,
   * stays plaintext. With `sealable` false (the keyring is another member's),
   * a terminal that seals output takes its closed plaintext form.
   */
  async sealRecovered(offer: Envelope, terminal: Envelope, sealable = true): Promise<Envelope> {
    const { sealing, agentRef } = offer.payload as { sealing?: TaskSealing; agentRef?: AgentRef };
    if (offer.type !== 'task.offer' || sealing === undefined || !sealing.categories.includes('task-output') || isSealedTaskPlainOutput(terminal.type, terminal.payload, sealing.categories)) {
      return terminal;
    }
    if (!sealable) return this.unsealable(terminal, sealing.categories)!;
    const task: SealedTask = { sealing, agentRef: agentRef ?? null, steerIds: new Set(), tail: Promise.resolve() };
    return (await this.#sealOutbound(task, terminal))!;
  }

  /** The plaintext envelope a sealed outbound replaced, so the local observer keeps reading plaintext. */
  plainOf(envelope: Envelope): Envelope {
    const plain = this.#plainBySealedId.get(envelope.id);
    this.#plainBySealedId.delete(envelope.id);
    return plain ?? envelope;
  }

  async #sealOutbound(task: SealedTask, envelope: Envelope): Promise<Envelope | undefined> {
    if (!SEALED_OUTPUT_TYPES.has(envelope.type) || isSealedPayload(envelope.type, envelope.payload)
      || isSealedTaskPlainOutput(envelope.type, envelope.payload, task.sealing.categories)) return envelope;
    const taskId = envelope.task_id!;
    const payload = envelope.payload as JsonObject;
    let sealed: Envelope | undefined;
    let plain = envelope;
    try {
      sealed = await this.#seal(taskId, task, envelope.type, payload);
    } catch (error) {
      if (error instanceof SealedRetryError || !TERMINAL_TYPES.has(envelope.type)) throw error;
      // A terminal that cannot be sealed as it is (over the plaintext limit,
      // over an inline-only frame, a ciphertext blob the server refused for good,
      // or not a valid sealed message) would hold the task's terminal commit
      // forever. Settle it with a small sealed failure instead, and show the
      // local observer that failure, not the terminal it replaced.
      console.error(`[byok/client] ${envelope.type} for sealed task ${taskId} replaced by a sealed failure: ${error instanceof Error ? error.message : String(error)}`);
      const failure = this.#unsealableFailure(payload);
      sealed = await this.#seal(taskId, task, 'task.fail', failure);
      plain = createEnvelope('task.fail', failure as never, { taskId });
    }
    if (sealed === undefined) return this.unsealable(envelope, task.sealing.categories);
    this.#plainBySealedId.set(sealed.id, plain);
    return sealed;
  }

  async #seal(taskId: string, task: SealedTask, type: MessageType, payload: JsonObject): Promise<Envelope | undefined> {
    if (!SEALED_OUTPUT_TYPES.has(type)) throw new Error(`${type} has no sealed output branch`);
    const entry: SealedSplitEntry = SEALED_SPLIT_TABLE[type as SealableMessageType];
    const present = entry.forbidden.filter((field) => payload[field] !== undefined);
    if (present.length > 0) throw new Error(`${type} of sealed task ${taskId} carries ${present.join(', ')}, which its sealed branch does not carry`);
    const key = await this.#sealingKey(task.sealing);
    if (key === undefined) return undefined;
    const moved = sealedMovedFields(type as SealableMessageType, task.sealing.categories);
    const kept = omit(payload, moved);
    const identity = { taskId, ...pick(kept, entry.identity) } as SealedBinding['identity'];
    const { header, ciphertext } = await sealContent({
      scopeKey: key.scopeKey,
      scope: { id: task.sealing.scopeId, epoch: key.epoch },
      chainHead: key.chainHead,
      sender: key.sender,
      category: 'task-output',
      binding: this.#binding(type, 'daemon-to-server', identity, task.sealing, task.agentRef),
      plaintext: pick(payload, moved) as never,
      maxContentLength: SEALED_PAYLOAD_MAX_CONTENT_LENGTH,
    });
    if (header.paddedLength <= SEALED_INLINE_MAX_PADDED_LENGTH) {
      return createEnvelope(type, { ...kept, sealed: { ...header, ciphertext: Buffer.from(ciphertext).toString('base64url') } } as never, { taskId });
    }
    // Above the inline frame, the output names its ciphertext blob, which the
    // server holds for the life of the task (§2.5), except for an inline-only type.
    if (entry.inlineOnly === true) {
      throw new Error(`${type} of sealed task ${taskId} seals to ${header.paddedLength} bytes, over the inline maximum`);
    }
    const ciphertextRef = omit(await this.#upload(ciphertext) as unknown as JsonObject, ['url']);
    return createEnvelope(type, { ...kept, sealed: { ...header, ciphertextRef } } as never, { taskId });
  }

  /**
   * Seals the body of a task's Agent message once (#1045 C2). The message
   * outbox keeps the sealed member, so every retry sends the same bytes.
   * Throws when the task has no sealing key or the ciphertext blob upload
   * fails: the message is not sent, and never in plaintext.
   */
  async sealPublish(taskId: string, draft: { readonly messageId: string; readonly cursor: number; readonly body: string; readonly maxBytes: number }): Promise<AgentMessagePublishSealedPayload['sealed']> {
    const task = this.#tasks.get(taskId);
    if (task === undefined || !task.sealing.categories.includes('agent-message')) throw new Error(`task ${taskId} does not seal Agent messages`);
    const key = await this.#sealingKey(task.sealing);
    if (key === undefined) throw new Error(`no sealing key for the Agent message of sealed task ${taskId}`);
    const { header, ciphertext } = await sealContent({
      scopeKey: key.scopeKey,
      scope: { id: task.sealing.scopeId, epoch: key.epoch },
      chainHead: key.chainHead,
      sender: key.sender,
      category: 'agent-message',
      binding: this.#binding('agent.message.publish', 'daemon-to-server', { taskId, messageId: draft.messageId, cursor: draft.cursor }, task.sealing, task.agentRef),
      plaintext: { body: draft.body },
      maxContentLength: sealedAgentMessageMaxContentLength(draft.maxBytes),
    });
    type Member = AgentMessagePublishSealedPayload['sealed'];
    if (header.paddedLength <= SEALED_INLINE_MAX_PADDED_LENGTH) return { ...header, ciphertext: Buffer.from(ciphertext).toString('base64url') } as Member;
    return { ...header, ciphertextRef: omit(await this.#upload(ciphertext) as unknown as JsonObject, ['url']) } as Member;
  }

  /**
   * Seals one Agent-memory projection snapshot under the grant's Agent scope
   * (#1045 C4), inline only. The scope policy must name `memory-projection`
   * and nothing else (a policy floor, as for an offer). `undefined` when the
   * scope or its key is not usable; the caller then sends nothing.
   */
  async sealMemoryProjection(input: Parameters<AgentMemoryProjectionSealer['sealMemoryProjection']>[0]): Promise<AgentMemoryProjectionSealedMutation['sealed'] | undefined> {
    const policy = await this.#keyring(() => this.options.keyring.scopeCategories(input.sealing.scopeId));
    if (policy === undefined || !policy.includes('memory-projection') || policy.some((category) => category !== 'memory-projection')) return undefined;
    const key = await this.#keyring(() => this.options.keyring.sealingKey(input.sealing.scopeId, input.sealing.epoch));
    if (key === undefined) return undefined;
    const { agentId, writerEpoch, sourceSeq, mutationId } = input.identity;
    const { header, ciphertext } = await sealContent({
      scopeKey: key.scopeKey,
      scope: { id: input.sealing.scopeId, epoch: key.epoch },
      chainHead: key.chainHead,
      sender: key.sender,
      category: 'memory-projection',
      binding: {
        tenantId: this.options.tenantId,
        family: MEMORY_PROJECTION_FAMILY,
        direction: 'daemon-to-server',
        identity: { agentId, writerEpoch, sourceSeq, mutationId },
        deviceId: this.options.deviceId,
        agentRef: { agentId: input.agentRef.agentId, profileRevision: input.agentRef.profileRevision },
        categories: ['memory-projection'],
        notAfter: null,
      },
      plaintext: { redactedBytes: input.redactedBytes },
      maxContentLength: MEMORY_PROJECTION_MAX_CONTENT_LENGTH,
    });
    return { ...header, ciphertext: Buffer.from(ciphertext).toString('base64url') } as AgentMemoryProjectionSealedMutation['sealed'];
  }

  async #upload(ciphertext: Uint8Array): Promise<BlobRef> {
    try {
      return await this.options.blobs.upload(ciphertext);
    } catch (error) {
      const message = `ciphertext upload failed: ${error instanceof Error ? error.message : String(error)}`;
      // A 4xx other than a timeout or a rate limit (a quota, the blob size
      // limit, a bad request) refuses every later reservation the same way.
      // A 401 is final only as the typed revocation: a proxy, or the signed
      // content URL whose `sig`/`exp` pair expired (`docs/protocol.md` §7.1),
      // answers the same status. An external presigned store answers 403 to
      // an expired URL. The next attempt reserves a new one.
      if (error instanceof BlobHttpError && (isFinalRefusal(error.status) || error.deviceNotRegistered) && !(error.signedUrl && error.status === 403)) {
        throw new Error(message);
      }
      throw new SealedRetryError(message);
    }
  }

  /** The decline code when the scope is not usable, or the offer's categories do not cover its policy (design §6.2). */
  async #belowPolicy(sealing: TaskSealing): Promise<'sealed_key_unavailable' | 'sealing_policy_mismatch' | undefined> {
    const policy = await this.#keyring(() => this.options.keyring.scopeCategories(sealing.scopeId));
    if (policy === undefined) return 'sealed_key_unavailable';
    return policy.some((category) => !(sealing.categories as readonly SealedCategory[]).includes(category)) ? 'sealing_policy_mismatch' : undefined;
  }

  #sealingKey(sealing: TaskSealing): Promise<SealingKey | undefined> {
    return this.#keyring(() => this.options.keyring.sealingKey(sealing.scopeId, sealing.epoch));
  }

  /** A keyring that fails holds no usable key: the caller fails closed as for a missing key. */
  async #keyring<T>(read: () => Promise<T | undefined>): Promise<T | undefined> {
    try {
      return await read();
    } catch (error) {
      console.error(`[byok/client] scope keyring failed: ${error instanceof Error ? error.name : typeof error}`);
      return undefined;
    }
  }

  /** The failure of a terminal that cannot be sealed as it is. */
  #unsealableFailure(payload: JsonObject): JsonObject {
    return { reason: 'terminal_result_unsealable', retryable: false, failure: DAEMON_TASK_FAILURE, ...pick(payload, UNSEALABLE_FAIL_FIELDS) };
  }

  /**
   * The terminal without content that replaces one the Host refused for
   * `reason` (§77b), or `undefined` when none can. A decline and a cancel keep
   * their type, because the Host takes no `task.fail` before a claim. The Host
   * does not say which field it refused, so only the identity stays; of a
   * terminal sent by `ciphertextRef` it is the blob, and the rest stays too.
   */
  refusedReplacement(refused: Envelope, reason: string | undefined): Envelope | undefined {
    if (!TERMINAL_TYPES.has(refused.type) || (reason !== undefined && FINAL_FOR_THE_TASK.has(reason))) return undefined;
    const { sealed, ...kept } = refused.payload as JsonObject & { sealed?: { ciphertextRef?: unknown } };
    const taskId = refused.task_id!;
    const identity = pick(kept, ['executor', 'agentRef']);
    if (refused.type === 'task.cancelled') return createEnvelope('task.cancelled', identity as never, { taskId });
    const bare = { reason: 'terminal_refused_by_host', retryable: kept.retryable === true, ...identity };
    if (refused.type === 'task.decline') return createEnvelope('task.decline', bare as never, { taskId });
    const failure = sealed?.ciphertextRef === undefined ? { ...bare, failure: DAEMON_TASK_FAILURE } : this.#unsealableFailure(kept);
    return createEnvelope('task.fail', failure as never, { taskId });
  }

  /** The closed plaintext form of a terminal that has no sealing key (decision 12d), under the task's frozen categories. */
  unsealable(envelope: Envelope, categories: readonly SealedCategory[]): Envelope | undefined {
    const taskId = envelope.task_id!;
    const payload = envelope.payload as JsonObject;
    const code = 'sealed_key_unavailable';
    switch (envelope.type) {
      case 'task.complete':
      case 'task.fail':
        return createEnvelope('task.fail', { reason: code, retryable: false, failure: DAEMON_TASK_FAILURE, ...pick(payload, plainTerminalFields(UNSEALABLE_FAIL_FIELDS, categories)) } as never, { taskId });
      case 'task.cancelled':
        return createEnvelope('task.cancelled', omit(payload, ['reason', ...(categories.includes('memory-projection') ? memoryEvidenceFields('task.cancelled') : [])]) as never, { taskId });
      case 'task.decline':
        return createEnvelope('task.decline', { reason: code, code, retryable: false, ...pick(payload, ['agentRef', 'admission']) } as never, { taskId });
      default:
        console.error(`[byok/client] ${envelope.type} for sealed task ${taskId} not sent: no sealing key`);
        return undefined;
    }
  }

  #binding(
    family: MessageType,
    direction: SealedBinding['direction'],
    identity: SealedBinding['identity'],
    sealing: TaskSealing,
    agentRef: AgentRef | null,
  ): SealedBinding {
    return {
      tenantId: this.options.tenantId,
      family,
      direction,
      identity,
      deviceId: this.options.deviceId,
      agentRef: agentRef === null ? null : { agentId: agentRef.agentId, profileRevision: agentRef.profileRevision },
      categories: sealing.categories,
      notAfter: null,
    };
  }

  async #open(
    sealed: JsonObject,
    binding: SealedBinding,
    sealing: TaskSealing,
  ): Promise<{ ok: true; plaintext: JsonObject } | { ok: false; code: SealedContentOpenFailure }> {
    const { ciphertext, ciphertextRef, ...outer } = sealed as JsonObject & { ciphertext?: string; ciphertextRef?: BlobRef };
    const header = outer as unknown as SealedContentHeaderV2;
    const sender = await this.#keyring(async () => ({ key: await this.options.keyring.senderKey(header) }));
    if (sender === undefined) return { ok: false, code: 'sealed_key_unavailable' };
    // A sender this device does not accept opens nothing (E2d-e4).
    if (sender.key === undefined) return { ok: false, code: 'sealed_open_failed' };
    let bytes: Uint8Array;
    try {
      bytes = ciphertext !== undefined ? Buffer.from(ciphertext, 'base64url') : await this.options.blobs.download(ciphertextRef!);
    } catch {
      return { ok: false, code: 'sealed_open_failed' };
    }
    const opened = await openSealedContent({
      header, ciphertext: bytes, binding,
      senderSigningPublicJwk: sender.key,
      // Asked for only once the signature verified, so only a member's content makes the device read a key.
      scopeKey: () => this.#keyring(() => this.options.keyring.openingKey({ id: header.scope.id, epoch: header.scope.epoch })),
      sealing: { scopeId: sealing.scopeId, epoch: sealing.epoch },
      maxContentLength: SEALED_PAYLOAD_MAX_CONTENT_LENGTH,
    });
    if (!opened.ok) return { ok: false, code: opened.reason };
    // The key read can move the chain view forward, so the sender is checked again.
    if (await this.#keyring(() => this.options.keyring.acceptHeader(opened.header)) !== true) return { ok: false, code: 'sealed_open_failed' };
    // The sender-view check can move the chain view forward; the floor holds against the view the task runs under.
    const moved = await this.#belowPolicy(sealing);
    if (moved !== undefined) return { ok: false, code: moved };
    return { ok: true, plaintext: opened.plaintext };
  }
}
