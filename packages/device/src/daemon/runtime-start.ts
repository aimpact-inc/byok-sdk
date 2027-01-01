import type { BrainOperationStartInput } from '@byok-sdk/brain';
import type { BrainAdapterDescriptor, DriverSession as Session } from '@byok-sdk/brain/internal';
import { BrainStartupDisposalFailure, isBrainStartupDisposalFailure } from '@byok-sdk/brain';
import { isBrainExecutionFailure } from '@byok-sdk/brain/internal';
import { BrainDisposalFailure } from '@byok-sdk/platform';
import { bindDeclaredSessionMembers, type DeclaredSessionMembers } from './session-contract.js';

/**
 * After an abort, the adapter's start() still owns what it spawned. Codex
 * does not read the signal and settles only when its session opens. The
 * daemon waits this long after the abort for that settlement before it judges
 * the disposal.
 */
const ABORTED_START_SETTLE_GRACE_MS = 5_000;

/** An aborted start that may still be running. */
export interface AbortedStart {
  /** True until the start settles or the grace ends. */
  running(): boolean;
  /** Resolves when the start settles or the grace ends. */
  readonly settled: Promise<void>;
}

const abortedStarts = new WeakMap<object, AbortedStart>();

/** The aborted start behind an abort failure from {@link startOwnedBrain}, if it was still running. */
export function abortedStartOf(failure: unknown): AbortedStart | undefined {
  return typeof failure === 'object' && failure !== null ? abortedStarts.get(failure) : undefined;
}

/** A started session and the members its descriptor declares, bound once. */
export interface OwnedBrain {
  readonly session: Session;
  readonly members: DeclaredSessionMembers;
}

/**
 * A deadline withdraws admission; it never invents a quiescence receipt. A
 * started session that lacks a member its descriptor requires is closed, then
 * refused with `brain_session_incomplete`.
 */
export async function startOwnedBrain(
  start: (input: BrainOperationStartInput) => Promise<Session>,
  input: BrainOperationStartInput,
  descriptor: BrainAdapterDescriptor,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<OwnedBrain> {
  const session = await startSession(start, input, signal, timeoutMs);
  let members: DeclaredSessionMembers;
  try {
    members = bindDeclaredSessionMembers(descriptor, session);
  } catch (incomplete) {
    try {
      await session.close();
    } catch (cause) {
      throw new BrainStartupDisposalFailure(() => session.close(), { cause });
    }
    throw incomplete;
  }
  return { session, members };
}

async function startSession(
  start: (input: BrainOperationStartInput) => Promise<Session>,
  input: BrainOperationStartInput,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Session> {
  const controller = new AbortController();
  let session: Session | undefined;
  let failure: unknown;
  let settled = false;
  let startup: Promise<Session> | undefined;
  const retryDisposal = async (): Promise<void> => {
    if (session) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (input.memoryLane !== undefined) await session.interrupt();
        else await Promise.race([Promise.resolve().then(() => session!.interrupt()).catch(() => undefined),
          new Promise<void>(resolve => { timer = setTimeout(resolve, 1_000); timer.unref?.(); })]);
      } finally { if (timer) clearTimeout(timer); }
      return session.close();
    }
    if (isBrainStartupDisposalFailure(failure)) return failure.retryDisposal();
    if (settled && isBrainExecutionFailure(failure)) return;
    throw new BrainDisposalFailure({ stage: 'quiescence', reason: 'brain startup has not returned a cleanup receipt' });
  };
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  const abort = (): void => {
    controller.abort();
    const failure = new BrainStartupDisposalFailure(retryDisposal);
    if (startup !== undefined && !settled) {
      let graceEnded = false;
      abortedStarts.set(failure, {
        running: () => !settled && !graceEnded,
        settled: settleWithin(startup, ABORTED_START_SETTLE_GRACE_MS).then(() => { graceEnded = true; }),
      });
    }
    rejectAbort(failure);
  };
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  timer.unref?.();
  try {
    if (signal.aborted) {
      throw new BrainDisposalFailure({ stage: 'quiescence', reason: 'brain startup was cancelled before invocation' });
    }
    startup = Promise.resolve().then(() => start({ ...input, signal: controller.signal })).then(value => {
      session = value;
      settled = true;
      return value;
    }, error => {
      failure = error;
      settled = true;
      throw error;
    });
    return await Promise.race([startup, aborted]);
  } catch (error) {
    if (input.memoryLane !== undefined && controller.signal.aborted && startup !== undefined) {
      // This lane cannot publish a timeout while an unreturned session still writes.
      await startup.catch(() => undefined);
      try { await retryDisposal(); }
      catch (cause) { throw new BrainStartupDisposalFailure(retryDisposal, { cause }); }
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

/** Resolves when `pending` settles or `ms` elapse, whichever is first. */
async function settleWithin(pending: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([pending.then(() => undefined, () => undefined),
      new Promise<void>(resolve => { timer = setTimeout(resolve, ms); timer.unref?.(); })]);
  } finally { if (timer) clearTimeout(timer); }
}
