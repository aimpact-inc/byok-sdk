import {
  type AttemptId,
  type Change,
  type ContentHash,
  type InstallationId,
  type Run,
  type RunId,
  type TenantId,
} from '@byok-sdk/kernel';
import { type Attempt, type Command as AttemptCommand, withoutReasons } from '@byok-sdk/kernel/attempt';
import { runAttemptIds } from '@byok-sdk/kernel/internal';
import { type Command, MIN_RUN_KEEP_MS } from '@byok-sdk/kernel/run';
import {
  type Applied,
  type BlobHold,
  type DeviceDirectory,
  type Due,
  type Joined,
  RUN_ATTEMPT_EXTENSION_AREA,
  type RowChange,
  type RowCheck,
  RunRefusedError,
  type RunStore,
  type Step as StoredStep,
  applyRunStep,
  forgetRunStep,
} from '@byok-sdk/store';
import { requestDigest } from '@byok-sdk/store/internal';
import type { BlobRef, Envelope, TaskOfferPayload } from '@byok-sdk/wire';
import { sealedCiphertextRef } from '../sealed-ciphertext.js';
import type { DeviceTerminal } from '../terminal-result.js';
import { type AttemptFacts, factRows, readFacts } from './facts.js';
import { forgottenTerminalRow, isTerminal, readTerminal, terminalRow } from './terminal.js';
import { type ReadyWork, type Work, assertDeviceTakes, hasConditionalTerms, offerBlobs, readRequest, readyWork } from './work.js';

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
  readonly #follower: Follower | undefined;

  constructor(
    /** The product reads its own rows here. It changes runs only with the methods of this class. */
    readonly store: RunStore,
    options: { readonly devices: Pick<DeviceDirectory, 'get'>; readonly follower?: Follower },
  ) {
    this.#devices = options.devices;
    this.#follower = options.follower;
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
      await this.apply(tenant, { kind: 'execute', run, command: { type: 'retire', cause } }, now);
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
    if (request !== null) return readRequest(request).offer;
    if ((await this.store.loadRun(tenant, run))?.forgotten == null) throw new Error(`Attempt ${attempt} has no stored offer`);
    return null;
  }

  /** The message with which the device ended the attempt, with its result. {@link clean} removes it. */
  terminal(tenant: TenantId, attempt: AttemptId): Promise<DeviceTerminal | null> {
    return readTerminal(this.store, tenant, attempt);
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
    if (keepMs < MIN_RUN_KEEP_MS) throw new RangeError(`keepMs (${keepMs}) must be at least ${MIN_RUN_KEEP_MS} (7 days)`);
    const limit = options.limit ?? PAGE;
    const ended = await this.store.ended(now - keepMs, { ...options, limit });
    const failed: Failure[] = [];
    for (const due of ended) {
      try {
        await forgetRunStep(this.store, due.tenantId, due.runId, keepMs, now, (run) => this.#forgotten(due.tenantId, run));
      } catch (error) {
        failed.push({ due, error });
      }
    }
    return { next: ended.length === limit ? ended.at(-1) ?? null : null, failed };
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
    const { offer } = readRequest(request);
    return readyWork(work, () => offer.agentMemoryCommit !== undefined || offer.nativeSessions !== undefined);
  }

  #take(
    tenant: TenantId,
    step: StoredStep,
    now: bigint,
    { join, ready, said }: { readonly join?: Join | undefined; readonly ready?: ReadyWork; readonly said?: Envelope | undefined },
  ): Promise<Applied> {
    const at = new Date(Number(now)).toISOString();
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
          if (sealed !== undefined && attempt.run !== undefined) holds.push(hold(attempt.run, sealed));
        }
        const added = await join?.(change) ?? {};
        const followed = await this.#follower?.follow({
          store: this.store, tenant, step, ...(said === undefined ? {} : { said }), change, added, now,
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
      rows: (changes) => factRows(this.store, tenant, changes, said, at),
    });
  }

  /** What a new run holds. Refuses work that its device cannot take. */
  async #admit(tenant: TenantId, { submission, offer }: ReadyWork): Promise<readonly BlobHold[]> {
    assertDeviceTakes(submission.installation, await this.#devices.get(tenant, submission.installation), offer);
    return offerBlobs(offer).map((blob) => hold(submission.id, blob));
  }
}

function hold(run: RunId, blob: BlobRef): BlobHold {
  return { run, hash: blob.contentHash as ContentHash, byteSize: BigInt(blob.size), contentType: blob.contentType };
}

