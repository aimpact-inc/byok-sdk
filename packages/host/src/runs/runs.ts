import {
  type AgentId,
  type AttemptId,
  type Change,
  type ContentHash,
  type InstallationId,
  type Run,
  type RunId,
  type TenantId,
  keep,
} from '@byok-sdk/kernel';
import type { Verdict } from '@byok-sdk/kernel/approval';
import { type Attempt, type Command as AttemptCommand, admits_output, withoutReasons } from '@byok-sdk/kernel/attempt';
import { runAttemptIds } from '@byok-sdk/kernel/internal';
import type { Command } from '@byok-sdk/kernel/run';
import {
  type AgentMessageDraftStore,
  type Applied,
  type BlobHold,
  type CoreStores,
  ByokCloudError,
  type DeviceDirectory,
  type Due,
  type Joined,
  type RowChange,
  type RowCheck,
  RunNotFoundError,
  RunRefusedError,
  type RunStore,
  type Step as StoredStep,
  applyRunStep,
} from '@byok-sdk/store';
import { forgetEndedRunStep, forgetRunStep, requestDigest, RUN_ATTEMPT_EXTENSION_AREA } from '@byok-sdk/store/internal';
import {
  type AgentContentReadPayload,
  type AgentContentReceiptPayload,
  type AgentEgressReliablePayload,
  type AgentHomeProjectionCompletionRequest,
  type AgentHomeProjectionReadback,
  type AgentInputPreparationPayload,
  AgentInputPreparationPayloadSchema,
  type AgentMessageDispositionPayload,
  type AgentMessagePublishPayload,
  type AgentRef,
  type BlobRef,
  type E2eeKeyPackageAvailablePayload,
  type Envelope,
  type InputPreparationCompletionRequest,
  type InputPreparationReadback,
  type TaskOfferPayload,
  requiredReceiverCapabilities,
} from '@byok-sdk/wire';
import { AgentContentReadPayloadSchema, E2eeKeyPackageAvailablePayloadSchema, TaskSteerPayloadSchema } from '@byok-sdk/wire/internal';
import { hashedId } from '../message-id.js';
import { AGENT_MESSAGES, type AgentMessage, type AgentMessageConsumers, AgentMessageRefusedError, loadAgentMessage, publishAgentMessage } from './agent-messages.js';
import { type ApprovalRequest, type WaitingApproval, awaitApproval, closedApprovals, decideApproval, resolveApproval, waitingApproval } from './approvals.js';
import { CONTENT_READS, type ContentRecord, type EgressRecord, completeContentRead, egress, loadReport, readContent, recordEgress } from './egress.js';
import { type AttemptFacts, factRows, readFacts, recordFirstOutput } from './facts.js';
import { type GivenHome, type Home, completeHomeProjection, forgetDeviceRows, giveHome } from './homes.js';
import { notifyKeyPackage } from './key-packages.js';
import { completeInputPreparation, inputPreparation, prepareInput, prunePreparations } from './preparations.js';
import { FORGOTTEN, agentKey, loadAttempt, untilWritten } from './rows.js';
import { type SteerPayload, type SteerRefusal, forgottenSteers, refuseSteer, sendSteer, steerRefusals } from './steers.js';
import { type DeviceTerminal, forgottenTerminalRow, isTerminal, readTerminal, terminalRow } from './terminal.js';
import { type ReadyWork, type Work, assertCapable, assertDeviceTakes, hasConditionalTerms, offerBlobs, readRequest, readyWork, sealedCiphertextRef } from './work.js';

const PAGE = 64;

/** What goes into the commit of a step beside its run. */
export interface Added {
  /** Rows that must be unchanged. None of them is in `rows`. */
  readonly checks?: readonly RowCheck[];
  readonly rows?: readonly RowChange[];
  /** New runs. No {@link Follower} is asked about them. */
  readonly work?: readonly Work[];
}

/**
 * What another aggregate adds to one step of its own. It sees what the step is about to write. A lost
 * race calls it again, so it reads its rows inside of this call. It is not called for a replay. It
 * refuses the step with a `JoinRefusedError`, and then nothing is written.
 */
export type Join = (change: Change) => Added | Promise<Added>;

/** A step that is about to be written. */
export interface Followed {
  readonly store: RunStore;
  readonly tenant: TenantId;
  readonly step: StoredStep;
  /** The message of the device that caused the step. */
  readonly said?: Envelope;
  readonly change: Change;
  /** What the {@link Join} of this step adds. */
  readonly added: Added;
  readonly now: bigint;
}

/** What else changes with a run, whoever changes it. */
export interface Follower {
  /**
   * Like a {@link Join}, but it cannot refuse. An error writes nothing, and whoever took the step
   * repeats it. So a follower that fails at the same step every time keeps this report, wake or
   * revocation from ever being written: it throws only for what can pass.
   */
  follow(step: Followed): Added | Promise<Added>;
  /**
   * Rows for the commit that stores what a device did with the text of {@link Runs.giveHome}. `home` has
   * the answer already. As in {@link follow}, a lost race calls it again, and it throws only for what
   * can pass.
   */
  home?(store: RunStore, tenant: TenantId, home: Home, now: bigint): readonly RowChange[] | Promise<readonly RowChange[]>;
  /**
   * Rows for the commit that stores what a device answered to {@link Runs.prepareInput}.
   * As in {@link follow}, a lost race calls it again, and it throws only for what can pass.
   */
  preparation?(
    store: RunStore,
    tenant: TenantId,
    installation: InstallationId,
    readback: InputPreparationReadback,
    now: bigint,
  ): readonly RowChange[] | Promise<readonly RowChange[]>;
}

/** A step that the product takes. */
export type Step =
  | { readonly kind: 'submit'; readonly work: Work }
  | { readonly kind: 'execute'; readonly run: RunId; readonly command: Command };

/** A page of {@link Runs.clean}. */
export interface Cleaned {
  /** Where the next page starts, or `null` after the last one. */
  readonly next: Due | null;
  readonly failed: readonly Failure[];
}

export interface Failure {
  readonly due: Due;
  readonly error: unknown;
}

/** The work of users for their devices. Every method that takes `now` takes milliseconds since 1970. */
export class Runs {
  readonly #devices: Pick<DeviceDirectory, 'get'>;
  /** What was given to hear of every step. */
  readonly follower: Follower | undefined;
  readonly #agentMessage: AgentMessageConsumers | undefined;
  readonly #drafts: Pick<AgentMessageDraftStore, 'delete'>;
  readonly #board: Pick<CoreStores['board'], 'remove'>;

  constructor(
    /** The product reads its own rows here. It changes runs only with the methods of this class. */
    readonly store: RunStore,
    options: {
      readonly devices: Pick<DeviceDirectory, 'get'>;
      readonly drafts: Pick<AgentMessageDraftStore, 'delete'>;
      /** An item with the id of a run leaves the board together with the content of the run. */
      readonly board: Pick<CoreStores['board'], 'remove'>;
      readonly follower?: Follower;
      /** Takes the message of the agent of a run. */
      readonly agentMessage?: AgentMessageConsumers;
    },
  ) {
    this.#devices = options.devices;
    this.#drafts = options.drafts;
    this.#board = options.board;
    this.follower = options.follower;
    this.#agentMessage = options.agentMessage;
  }

  /**
   * Accepts work. Every attempt of the run offers the same content, and holds the blobs that it names.
   * The same work under the same run id is `replayed`, also when the device could not take it any more.
   */
  submit(tenant: TenantId, work: Work, now: bigint): Promise<Applied> {
    return this.apply(tenant, { kind: 'submit', work }, now);
  }

  /** Takes one step together with what `join` adds. */
  async apply(tenant: TenantId, step: Step, now: bigint, join?: Join): Promise<Applied> {
    if (step.kind === 'execute') return this.#take(tenant, { kind: 'execute', runId: step.run, command: step.command }, now, { join });
    const ready = await this.#ready(tenant, step.work);
    return this.#take(tenant, { kind: 'submit', submission: ready.submission, request: ready.request }, now, { join, ready });
  }

  /** Applies what an installation says about an attempt. `said` is its message, if it sent one. */
  report(tenant: TenantId, attempt: AttemptId, command: AttemptCommand, now: bigint, said?: Envelope): Promise<Applied> {
    return this.#take(tenant, { kind: 'report', attemptId: attempt, command }, now, { said });
  }

  cancel(tenant: TenantId, run: RunId, reason: string, now: bigint): Promise<Applied> {
    return this.apply(tenant, { kind: 'execute', run, command: { type: 'cancel', reason } }, now);
  }

  /** Ends every open run of a revoked installation, which gets no new ones. After an error, a repetition continues. */
  async retire(tenant: TenantId, installation: InstallationId, cause: string, now: bigint): Promise<void> {
    let last: RunId | null = null;
    for (;;) {
      const run = await this.store.openRun(tenant, installation);
      if (run === null) return;
      if (run === last) throw new Error(`The store still lists run ${run} as open after its end`);
      const open = await this.get(tenant, run);
      // Before the end, because nothing finds the run after it. And after it, because a report can be under way.
      if (open !== null) await this.#deleteDrafts(tenant, open);
      await this.apply(tenant, { kind: 'execute', run, command: { type: 'retire', cause } }, now);
      if (open !== null) await this.#deleteDrafts(tenant, open);
      last = run;
    }
  }

  get(tenant: TenantId, run: RunId): Promise<Run | null> {
    return this.store.loadRun(tenant, run);
  }

  async attempt(tenant: TenantId, attempt: AttemptId): Promise<Attempt | null> {
    return (await this.store.loadAttempt(tenant, attempt))?.value ?? null;
  }

  /** What the Host records beside the state of an attempt. */
  facts(tenant: TenantId, attempt: AttemptId): Promise<AttemptFacts | null> {
    return readFacts(this.store, tenant, attempt);
  }

  /** What was offered as this attempt. `null` when there is no such attempt, or when {@link clean} removed it. */
  async offer(tenant: TenantId, attempt: AttemptId): Promise<TaskOfferPayload | null> {
    const run = (await this.attempt(tenant, attempt))?.run;
    if (run === undefined) return null;
    const request = await this.store.loadRequest(tenant, run);
    if (request !== null) return readRequest(request);
    if ((await this.store.loadRun(tenant, run))?.forgotten == null) throw new Error(`Attempt ${attempt} has no stored offer`);
    return null;
  }

  /** The message with which the device ended the attempt, with its result. {@link clean} removes it. */
  terminal(tenant: TenantId, attempt: AttemptId): Promise<DeviceTerminal | null> {
    return readTerminal(this.store, tenant, attempt);
  }

  /** The tool approval that the attempt waits for. */
  approval(tenant: TenantId, attempt: AttemptId): Promise<WaitingApproval | null> {
    return waitingApproval(this.store, tenant, attempt);
  }

  /** The device asks the user. An attempt waits for one approval at a time. */
  awaitApproval(tenant: TenantId, attempt: AttemptId, request: ApprovalRequest, now: bigint): Promise<Applied> {
    return awaitApproval(this.store, tenant, attempt, request, iso(now));
  }

  /** The user decided on the device. */
  resolveApproval(tenant: TenantId, attempt: AttemptId, approvalId: string, verdict: Verdict): Promise<Applied> {
    return resolveApproval(this.store, tenant, attempt, approvalId, verdict);
  }

  /** The user decided here, and the device hears of it. Throws an {@link ApprovalRefusedError} when nothing waits under this id. */
  decideApproval(tenant: TenantId, attempt: AttemptId, approvalId: string, verdict: Verdict, now: bigint): Promise<Applied> {
    return decideApproval(this.store, tenant, attempt, approvalId, verdict, iso(now));
  }

  /**
   * Sends text of the user to the turn that is under way, and returns the id of the message. Throws a
   * {@link SteerNotTakenError} when the attempt takes none. It is sealed when, and only when, the offer sealed
   * its input; anything else is `coordination_input_invalid`, and nothing is stored. Only a sealed steer has an id of its own, so
   * only its repetition is recognized.
   */
  async steer(tenant: TenantId, attempt: AttemptId, steer: SteerPayload, now: bigint): Promise<string> {
    const parsed = TaskSteerPayloadSchema.safeParse(steer);
    if (!parsed.success) throw new ByokCloudError('coordination_input_invalid', 'Invalid steer.');
    const payload = parsed.data;
    const message = payload.sealed === undefined
      ? crypto.randomUUID()
      : await hashedId({ domain: 'byok:task-steer-sealed', tenant, taskId: attempt, steerId: payload.steerId });
    await sendSteer(this.store, tenant, attempt, message, payload, {
      at: iso(now),
      holds: async ({ installation, run }) => {
        const isInputSealed = (await this.offer(tenant, attempt))?.sealing?.categories.includes('task-input') === true;
        if (isInputSealed !== (payload.sealed !== undefined)) {
          throw new ByokCloudError('coordination_input_invalid', isInputSealed ? 'A steer of this task has to be sealed.' : 'This task takes no sealed steer.');
        }
        assertCapable(installation, await this.#devices.get(tenant, installation), requiredReceiverCapabilities('task.steer', payload));
        const sealed = sealedCiphertextRef(payload);
        const blobs = [
          ...(sealed === undefined ? [] : [sealed]),
          ...(payload.sealed === undefined ? payload.images ?? [] : []).map(({ blob }) => blob),
        ];
        return run === undefined ? [] : blobs.map((blob) => hold(run, blob));
      },
    });
    return message;
  }

  /** Records that the device could not give a steer to its turn. `unknown` when none was sent under this id. */
  refuseSteer(tenant: TenantId, attempt: AttemptId, message: string, reason: string, now: bigint): Promise<Applied | 'unknown'> {
    return refuseSteer(this.store, tenant, attempt, message, reason, iso(now));
  }

  /** The refused steers of an attempt after a revision, in order. */
  steerRefusals(tenant: TenantId, attempt: AttemptId, after: number, limit: number): Promise<readonly SteerRefusal[]> {
    return steerRefusals(this.store, tenant, attempt, after, limit);
  }

  /** Gives the message of the agent to its consumer, once decided for good, and tells the device about the decision. */
  async publish(
    tenant: TenantId,
    attempt: Attempt,
    payload: AgentMessagePublishPayload,
    now: bigint,
  ): Promise<{ readonly applied: Applied; readonly outcome: AgentMessageDispositionPayload['outcome'] }> {
    const request = attempt.run === undefined ? null : await this.store.loadRequest(tenant, attempt.run);
    if (attempt.run === undefined || request === null) throw new AgentMessageRefusedError('agent_message_binding_mismatch');
    const offer = readRequest(request);
    const sealed = sealedCiphertextRef(payload);
    const holds = sealed === undefined ? [] : [hold(attempt.run, sealed)];
    return publishAgentMessage(this.store, this.#agentMessage, tenant, { attempt, offer, payload, holds, at: iso(now) });
  }

  /** The message of the agent, as the device sent it. {@link clean} removes it. */
  agentMessage(tenant: TenantId, attempt: AttemptId): Promise<AgentMessage | null> {
    return loadAgentMessage(this.store, tenant, attempt);
  }

  /** Keeps a committed blob that the attempt made for as long as the content of its run. */
  async hold(tenant: TenantId, id: AttemptId, blob: BlobRef): Promise<void> {
    await untilWritten(async () => {
      const { attempt, unchanged } = await loadAttempt(this.store, tenant, id);
      const admission = admits_output(attempt, attempt.installation);
      if (!admission.admitted) throw new RunRefusedError(admission.refusal);
      if (attempt.run === undefined) throw new Error(`Attempt ${id} has no run`);
      await this.store.commit(tenant, { runs: [], checks: [unchanged], rows: [], holds: [hold(attempt.run, blob)] });
    });
  }

  /** Records that the claimed work said something. */
  firstOutput(tenant: TenantId, attempt: AttemptId, now: bigint): Promise<void> {
    return recordFirstOutput(this.store, tenant, attempt, iso(now));
  }

  /**
   * Gives a device the text that it puts before every run of an agent. A newer one replaces it. It
   * changes nothing while the device has this text or owes the answer about it, so the caller may repeat
   * it. Offers of the agent name {@link Home.revision}. It throws `coordination_input_invalid` for a text
   * that no device takes, see {@link Home.fits}, and `agent_capability_missing` when the program of the
   * device is too old.
   */
  giveHome(tenant: TenantId, installation: InstallationId, agent: AgentId, text: string, now: bigint): Promise<GivenHome> {
    return giveHome(this.store, tenant, installation, agent, text, now, async (request) => {
      // Before its first hello, nobody knows what the device can do.
      if ((await this.#devices.get(tenant, installation))?.capabilities === undefined) return;
      await this.assertCapable(tenant, installation, requiredReceiverCapabilities('agent.home.projection', request));
    });
  }

  /** Records the answer of the device to {@link giveHome}. */
  completeHomeProjection(tenant: TenantId, installation: InstallationId, receipt: AgentHomeProjectionCompletionRequest, now: bigint): Promise<AgentHomeProjectionReadback> {
    return completeHomeProjection(this.store, tenant, installation, receipt, now, async (home) =>
      await this.follower?.home?.(this.store, tenant, home, now) ?? []);
  }

  /** Asks the device to count and freeze an input before a run is offered. */
  async prepareInput(tenant: TenantId, installation: InstallationId, preparation: AgentInputPreparationPayload, now: bigint): Promise<InputPreparationReadback> {
    const request = AgentInputPreparationPayloadSchema.parse(preparation);
    await this.assertCapable(tenant, installation, requiredReceiverCapabilities('agent.input.preparation', request));
    return prepareInput(this.store, tenant, installation, request, iso(now));
  }

  inputPreparation(tenant: TenantId, installation: InstallationId, agent: AgentRef, requestId: string): Promise<InputPreparationReadback | undefined> {
    return inputPreparation(this.store, tenant, installation, agent, requestId);
  }

  /**
   * Records the answer of the device to {@link prepareInput}. A device that lost the capability can still
   * answer what it was asked, because it takes no later message before.
   */
  completeInputPreparation(tenant: TenantId, installation: InstallationId, receipt: InputPreparationCompletionRequest, now: bigint): Promise<InputPreparationReadback> {
    return completeInputPreparation(this.store, tenant, installation, receipt, iso(now), async (readback) =>
      await this.follower?.preparation?.(this.store, tenant, installation, readback, now) ?? []);
  }

  /** Removes the content of the preparations that were asked or answered at least `keepMs` ago, in all tenants. */
  prunePreparations(keepMs: bigint, now: bigint): Promise<void> {
    return prunePreparations(this.store, now - keepMs);
  }

  /** Asks the device for one file, transcript or artifact of an agent. */
  async readContent(tenant: TenantId, installation: InstallationId, read: AgentContentReadPayload, now: bigint): Promise<Applied> {
    const request = AgentContentReadPayloadSchema.parse(read);
    await this.assertCapable(tenant, installation, requiredReceiverCapabilities('agent.content.read', request));
    return readContent(this.store, tenant, installation, request, await requestDigest(JSON.stringify(request)), iso(now));
  }

  /** Records the answer of the device to {@link readContent}, and tells the device so. */
  completeContentRead(
    tenant: TenantId, installation: InstallationId, receipt: AgentContentReceiptPayload, now: bigint,
  ): Promise<Applied | 'unknown' | 'mismatch' | 'conflict'> {
    return completeContentRead(this.store, tenant, installation, receipt, iso(now));
  }

  /** The answer of the device to {@link readContent}, once it is there. */
  async contentReceipt(tenant: TenantId, installation: InstallationId, agent: AgentRef, requestId: string): Promise<AgentContentReceiptPayload | null> {
    const record = await loadReport<ContentRecord>(this.store, tenant, CONTENT_READS, agentKey(installation, agent, requestId));
    return record?.receipt ?? null;
  }

  /** Stores a reliable event of an agent, and tells the device so. Another event under its id is a `conflict`. */
  recordEgress(tenant: TenantId, installation: InstallationId, event: AgentEgressReliablePayload, now: bigint): Promise<Applied | 'conflict'> {
    return recordEgress(this.store, tenant, installation, event, iso(now));
  }

  egress(tenant: TenantId, installation: InstallationId, agent: AgentRef, eventId: string): Promise<EgressRecord | null> {
    return egress(this.store, tenant, installation, agent, eventId);
  }

  /** Tells the device that it can fetch the key of a scope and epoch, once. */
  async notifyKeyPackage(tenant: TenantId, installation: InstallationId, notice: E2eeKeyPackageAvailablePayload, now: bigint): Promise<Applied> {
    const payload = E2eeKeyPackageAvailablePayloadSchema.parse(notice);
    await this.assertCapable(tenant, installation, requiredReceiverCapabilities('e2ee.key_package.available', payload));
    return notifyKeyPackage(this.store, tenant, installation, payload, iso(now));
  }

  /** Removes the texts that a revoked device was given for its agents. After an error, a repetition continues. */
  forgetDevice(tenant: TenantId, installation: InstallationId): Promise<void> {
    return forgetDeviceRows(this.store, tenant, installation);
  }

  /** The row of the device is the authority for what it can do, never its presence. */
  async assertCapable(tenant: TenantId, installation: InstallationId, required: readonly string[]): Promise<void> {
    assertCapable(installation, await this.#devices.get(tenant, installation), required);
  }

  /** Does what the time asks for, in all tenants. A run that fails stops no other one. */
  async advance(now: bigint): Promise<readonly Failure[]> {
    const failed: Failure[] = [];
    let after: Due | undefined;
    for (;;) {
      const page = await this.store.due(now, { ...(after === undefined ? {} : { after }), limit: PAGE });
      for (const due of page) {
        try {
          await this.apply(due.tenantId, { kind: 'execute', run: due.runId, command: { type: 'wake' } }, now);
        } catch (error) {
          failed.push({ due, error });
        }
      }
      after = page.at(-1);
      if (after === undefined) return failed;
    }
  }

  /** The first time at which {@link advance} has something to do. It can lie in the past. */
  nextWake(): Promise<bigint | null> {
    return this.store.nextWake();
  }

  /**
   * Removes the content of the runs that ended at least `keepMs` ago, in all tenants, `limit` at a time.
   * `keepMs` is at least seven days. Each run has a short commit of its own. After a crash, start again
   * from the beginning. Once a day is enough. No {@link Follower} is asked: it wrote what it needs of a
   * run in the step that ended it.
   */
  async clean(keepMs: bigint, now: bigint, options: { readonly after?: Due; readonly limit?: number } = {}): Promise<Cleaned> {
    const kept = keep(keepMs);
    const limit = options.limit ?? PAGE;
    const ended = await this.store.ended(now - kept, { ...options, limit });
    const failed: Failure[] = [];
    for (const due of ended) {
      try {
        // Before the run, because nothing finds the item after it.
        await this.#board.remove(due.tenantId, due.runId);
        await forgetRunStep(this.store, due.tenantId, due.runId, kept, now, (run) => this.#forgotten(due.tenantId, run));
      } catch (error) {
        failed.push({ due, error });
      }
    }
    return { next: ended.length === limit ? ended.at(-1) ?? null : null, failed };
  }

  /**
   * Removes at once what {@link clean} removes later, because a user asked for it. Returns whether
   * something was removed. A run that did not end keeps its content: cancel it first.
   */
  async redact(tenant: TenantId, id: RunId): Promise<boolean> {
    const run = await this.get(tenant, id);
    if (run === null) throw new RunNotFoundError(id);
    if (run.ended === null) throw new ByokCloudError('coordination_input_invalid', `Run ${id} has not ended.`);
    await this.#deleteDrafts(tenant, run);
    await this.#board.remove(tenant, id);
    return forgetEndedRunStep(this.store, tenant, id, (stored) => this.#forgotten(tenant, stored));
  }

  async #deleteDrafts(tenant: TenantId, run: Run): Promise<void> {
    for (const attempt of runAttemptIds(run)) await this.#drafts.delete(tenant, attempt);
  }

  /** The rows of a run without their content. */
  async #forgotten(tenant: TenantId, run: Run): Promise<readonly RowChange[]> {
    const rows: RowChange[] = [];
    for (const id of runAttemptIds(run)) {
      const attempt = await this.store.loadAttempt(tenant, id);
      if (attempt !== null) {
        rows.push({
          area: RUN_ATTEMPT_EXTENSION_AREA, key: id, expected: attempt.revision, body: JSON.stringify(withoutReasons(attempt.value)),
        });
      }
      const terminal = await forgottenTerminalRow(this.store, tenant, id);
      if (terminal !== null) rows.push(terminal);
      const message = await this.store.loadRow(tenant, AGENT_MESSAGES, id);
      if (message !== null) rows.push({ area: AGENT_MESSAGES, key: id, expected: message.revision, body: FORGOTTEN });
      rows.push(...await forgottenSteers(this.store, tenant, id));
    }
    return rows;
  }

  async #ready(tenant: TenantId, work: Work): Promise<ReadyWork> {
    if (!hasConditionalTerms(work)) return readyWork(work, () => false);
    const request = await this.store.loadRequest(tenant, work.run);
    if (request === null) {
      const forgotten = (await this.get(tenant, work.run))?.forgotten;
      if (forgotten != null) {
        // Only the digest says which terms the first call meant.
        const conditional = readyWork(work, () => true);
        return await requestDigest(conditional.request) === forgotten ? conditional : readyWork(work, () => false);
      }
      const device = await this.#devices.get(tenant, work.installation);
      return readyWork(work, (capability) => device?.capabilities?.includes(capability) === true);
    }
    // A repetition means what the first call meant, whatever the device advertises by now.
    const offer = readRequest(request);
    return readyWork(work, () => offer.agentMemoryCommit !== undefined || offer.nativeSessions !== undefined);
  }

  #take(
    tenant: TenantId,
    step: StoredStep,
    now: bigint,
    { join, ready, said }: { readonly join?: Join | undefined; readonly ready?: ReadyWork; readonly said?: Envelope | undefined },
  ): Promise<Applied> {
    const at = iso(now);
    return applyRunStep(this.store, tenant, step, now, {
      join: async (change) => {
        const holds = ready === undefined ? [] : [...await this.#admit(tenant, ready)];
        const rows: RowChange[] = [];
        const { attempt } = change;
        if (said !== undefined && attempt?.phase.phase === 'settled' && isTerminal(said)) {
          // `clean` can win the race against a late report, and its text would then stay for ever.
          if (attempt.run !== undefined && (await this.get(tenant, attempt.run))?.forgotten != null) {
            throw new RunRefusedError('AlreadySettled');
          }
          rows.push(terminalRow(attempt.id, { envelope: said, recordedAt: at }));
          const sealed = sealedCiphertextRef(said.payload);
          if (attempt.run !== undefined) {
            if (sealed !== undefined) holds.push(hold(attempt.run, sealed));
            // A file that the device did not upload was never its result, and the work counts without it.
            else for (const blob of artifactRefs(said)) holds.push({ ...hold(attempt.run, blob), ifHere: true });
          }
        }
        const added = await join?.(change) ?? {};
        const followed = await this.follower?.follow({
          // A copy, because the facts, and after a lost race the terminal, are read from the message after this.
          store: this.store, tenant, step, ...(said === undefined ? {} : { said: structuredClone(said) }), change, added, now,
        }) ?? {};
        const checks: RowCheck[] = [];
        const submissions: NonNullable<Joined['submissions']>[number][] = [];
        for (const { checks: more = [], rows: written = [], work = [] } of [added, followed]) {
          checks.push(...more);
          rows.push(...written);
          for (const next of work) {
            const chained = await this.#ready(tenant, next);
            holds.push(...await this.#admit(tenant, chained));
            submissions.push({ submission: chained.submission, request: chained.request });
          }
        }
        return { checks, rows, holds, submissions };
      },
      rows: async (changes) => {
        const rows = [...await factRows(this.store, tenant, changes, said, at)];
        for (const { attempt } of changes) {
          const closed = attempt === null ? null : await closedApprovals(this.store, tenant, attempt);
          if (closed !== null) rows.push(closed);
        }
        return rows;
      },
    });
  }

  /** What a new run holds. Refuses work that its device cannot take. */
  async #admit(tenant: TenantId, { submission, offer }: ReadyWork): Promise<readonly BlobHold[]> {
    if (offer.sealing?.categories.includes('agent-message') === true && this.#agentMessage?.consumeSealed === undefined) {
      throw new ByokCloudError('agent_message_sealed_consumer_missing', 'A task that seals its Agent message requires agentMessage.consumeSealed.');
    }
    assertDeviceTakes(submission.installation, await this.#devices.get(tenant, submission.installation), offer);
    return offerBlobs(offer).map((blob) => hold(submission.id, blob));
  }
}

function iso(now: bigint): string {
  return new Date(Number(now)).toISOString();
}

/** The files that a plain result names. */
function artifactRefs({ type, payload }: Envelope): readonly BlobRef[] {
  return type === 'task.complete' && 'artifactRefs' in payload ? payload.artifactRefs ?? [] : [];
}

function hold(run: RunId, blob: BlobRef): BlobHold {
  return { run, hash: blob.contentHash as ContentHash, byteSize: BigInt(blob.size), contentType: blob.contentType };
}

