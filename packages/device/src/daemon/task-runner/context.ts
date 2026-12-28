import type { ActivityIngress, Envelope } from '@byok-sdk/wire';
import type { AgentRef } from '../../agent-home.js';
import type { McpLoopbackGateway } from '../../mcp/loopback-gateway.js';
import type { RuntimeTaskInput } from '@byok-sdk/runtime';
import type { AgentMemoryFilesystem } from '../agent-memory-filesystem.js';
import type { AgentMessageOutbox, AgentMessageOutboxRecord } from '../agent-message-outbox.js';
import { DEFAULT_MAX_INLINE_EVENT_BYTES } from '../event-spill.js';
import { StartupOwnership } from '../startup-ownership.js';
import type { TaskRunner } from '../task-runner.js';
import { DEFAULT_MAX_CONCURRENT_READER_ATTEMPTS_PER_AGENT_HOME, DEFAULT_MAX_CONCURRENT_TASKS, DEFAULT_MAX_TASK_OUTPUT_BYTES } from '@byok-sdk/kernel/internal';
import type { TaskRunnerDeps } from './deps.js';
import { hostFor, type TaskRunnerHost } from './host.js';
import type {
  ActiveTask,
  AgentResultContext,
  HomeHolder,
  HostToolsetContextEntry,
  PendingMessageTask,
} from './support.js';

export interface AgentMemoryContextEntry {
  readonly taskId: string;
  readonly agentRef: AgentRef;
  readonly mode: 'read' | 'read-write';
}

export interface MemoryStartWait {
  readonly started: Promise<void>;
  readonly settle: () => void;
}

/**
 * Explicit per-runner state and dependencies shared by every module under
 * `daemon/task-runner/`, so every field read and write is statically typed
 * without binding `this: TaskRunner` or private bracket indexing.
 */
export interface TaskRunnerContext {
  readonly deps: TaskRunnerDeps;
  readonly host: TaskRunnerHost;
  readonly tasks: Map<string, ActiveTask>;
  readonly pendingMessageTasks: Map<string, PendingMessageTask>;
  readonly messageOutboxesByHome: Map<string, Promise<AgentMessageOutbox>>;
  readonly messageContextByToken: Map<string, string>;
  readonly messageContextByTask: Map<string, string>;
  /** Per-task `submit_result` authority, minted at injection and revoked at `turn_end` or teardown. */
  readonly resultContextByToken: Map<string, AgentResultContext>;
  readonly resultContextByTask: Map<string, AgentResultContext>;
  readonly memoryContextByToken: Map<string, AgentMemoryContextEntry>;
  readonly memoryContextByTask: Map<string, string>;
  readonly memoryInFlightByTask: Map<string, Set<Promise<unknown>>>;
  /** Memory calls that arrived during their task's start window; see `./agent-memory.ts`. */
  readonly memoryStartWaits: Map<string, MemoryStartWait>;
  readonly memoryClosingTasks: Set<string>;
  readonly memoryFilesystemByTask: Map<string, Promise<AgentMemoryFilesystem>>;
  /** Host toolset nonce registry (contract §8.1): entries stay revoked until task cleanup. */
  readonly hostToolsetContextByToken: Map<string, HostToolsetContextEntry>;
  readonly hostToolsetContextTokensByTask: Map<string, Set<string>>;
  readonly mcpGatewaysByTask: Map<string, McpLoopbackGateway>;
  readonly recoveredMessageOutboxes: Map<string, AgentMessageOutbox>;
  readonly cancelledRecoveredMessages: Set<string>;
  readonly recoveredMessageRetryTimers: Map<string, ReturnType<typeof setTimeout>>;
  /** Retries resend one envelope id per record (#693); the cloud replays the disposition per arrival. */
  readonly agentMessageEnvelopes: WeakMap<AgentMessageOutboxRecord, Envelope>;
  /** `taskId` -> pinned preparation record id; released only at the Execution's terminal. */
  readonly preparationPinsByTask: Map<string, string>;
  /** Task IDs inside handleOffer, used to drop a second delivery of the same offer. */
  readonly inFlightOffers: Set<string>;
  /** Sealed offers being opened, so a redelivery during the open is not opened twice. */
  readonly sealedOpening: Set<string>;
  /** The adapter id each task claimed during its offer, so a terminal sent before the task is active echoes `executor`. */
  readonly claimedExecutorIds: Map<string, string>;
  /** Single Agent-home hold table from reservation through workspace release (T38). */
  readonly homeHolders: Map<string, HomeHolder>;
  /** Waiters woken whenever a holder's `expectRelease` or ownership changes (T38). */
  readonly homeWaiters: Array<() => void>;
  /** Offers admitted past the device-wide task cap that are not yet active; cleared when `handleOffer` returns. */
  readonly deviceTaskReservations: Set<string>;
  readonly startupOwnership: StartupOwnership;
  /** Blob I/O before an offer becomes an active task still belongs to that offer's cancellation authority. */
  readonly inFlightBlobAborts: Map<string, AbortController>;
  readonly finalizationAttempts: Map<string, Promise<boolean>>;
  /** In-flight `handleOffer` / `handleSealedOffer` promises awaited during shutdown. */
  readonly offerSettlements: Set<Promise<void>>;
  terminalEffectsInstalled: boolean;
  approvalEffectsInstalled: boolean;
  /** Derived from `host.runnerSnapshot().acceptingOffers`. */
  readonly stoppingOffers: boolean;
  readonly maxTaskOutputBytes: number;
  readonly ingressBudget: Readonly<ActivityIngress>;
  readonly maxInlineEventBytes: number;
  readonly maxConcurrentReaderAttemptsPerAgentHome: number;
  readonly maxConcurrentTasks: number;
}

export interface TaskRunnerContextCallbacks {
  readonly onStartupDisposed: (ctx: TaskRunnerContext, taskId: string) => void | Promise<void>;
  readonly revokeHostToolsetContexts: (ctx: TaskRunnerContext, taskId: string) => void;
}

const contexts = new WeakMap<TaskRunner, TaskRunnerContext>();

export function createTaskRunnerContext(
  runner: TaskRunner,
  deps: TaskRunnerDeps,
  callbacks: TaskRunnerContextCallbacks,
): TaskRunnerContext {
  const host = hostFor(runner);
  const inFlightOffers = new Set<string>();
  const ctx: TaskRunnerContext = {
    deps,
    host,
    tasks: new Map<string, ActiveTask>(),
    pendingMessageTasks: new Map<string, PendingMessageTask>(),
    messageOutboxesByHome: new Map<string, Promise<AgentMessageOutbox>>(),
    messageContextByToken: new Map<string, string>(),
    messageContextByTask: new Map<string, string>(),
    resultContextByToken: new Map<string, AgentResultContext>(),
    resultContextByTask: new Map<string, AgentResultContext>(),
    memoryContextByToken: new Map<string, AgentMemoryContextEntry>(),
    memoryContextByTask: new Map<string, string>(),
    memoryInFlightByTask: new Map<string, Set<Promise<unknown>>>(),
    memoryStartWaits: new Map<string, MemoryStartWait>(),
    memoryClosingTasks: new Set<string>(),
    memoryFilesystemByTask: new Map<string, Promise<AgentMemoryFilesystem>>(),
    hostToolsetContextByToken: new Map<string, HostToolsetContextEntry>(),
    hostToolsetContextTokensByTask: new Map<string, Set<string>>(),
    mcpGatewaysByTask: new Map<string, McpLoopbackGateway>(),
    recoveredMessageOutboxes: new Map<string, AgentMessageOutbox>(),
    cancelledRecoveredMessages: new Set<string>(),
    recoveredMessageRetryTimers: new Map<string, ReturnType<typeof setTimeout>>(),
    agentMessageEnvelopes: new WeakMap<AgentMessageOutboxRecord, Envelope>(),
    preparationPinsByTask: new Map<string, string>(),
    inFlightOffers,
    sealedOpening: new Set<string>(),
    claimedExecutorIds: new Map<string, string>(),
    homeHolders: new Map<string, HomeHolder>(),
    homeWaiters: [],
    deviceTaskReservations: new Set<string>(),
    startupOwnership: undefined as unknown as StartupOwnership,
    inFlightBlobAborts: new Map<string, AbortController>(),
    finalizationAttempts: new Map<string, Promise<boolean>>(),
    offerSettlements: new Set<Promise<void>>(),
    terminalEffectsInstalled: false,
    approvalEffectsInstalled: false,
    get stoppingOffers(): boolean {
      return !host.runnerSnapshot().acceptingOffers;
    },
    get maxTaskOutputBytes(): number {
      return deps.maxTaskOutputBytes ?? DEFAULT_MAX_TASK_OUTPUT_BYTES;
    },
    get ingressBudget(): Readonly<ActivityIngress> {
      return deps.getIngressBudget();
    },
    get maxInlineEventBytes(): number {
      return Math.min(
        deps.maxInlineEventBytes ?? DEFAULT_MAX_INLINE_EVENT_BYTES,
        deps.getIngressBudget().activityMaxBytes - 2,
      );
    },
    get maxConcurrentReaderAttemptsPerAgentHome(): number {
      return deps.maxConcurrentReaderAttemptsPerAgentHome
        ?? DEFAULT_MAX_CONCURRENT_READER_ATTEMPTS_PER_AGENT_HOME;
    },
    get maxConcurrentTasks(): number {
      return deps.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_TASKS;
    },
  };

  const startupOwnership = new StartupOwnership({
    isOfferInFlight: (taskId) => inFlightOffers.has(taskId),
    allowRetry: () => !ctx.stoppingOffers,
    awaitTerminalCommit: (taskId) => deps.awaitTerminalCommit?.(taskId),
    onRegistered: (taskId) => deps.runtimeOwnership?.runtimeHeld(taskId),
    onDisposed: (taskId) => callbacks.onStartupDisposed(ctx, taskId),
    onDisposalFailure: (taskId, runtimeId, failure) => {
      expectHomeRelease(ctx, taskId, false);
      deps.onRuntimeDisposalFailure?.({
        taskId,
        runtimeId,
        stage: failure.stage,
        reason: failure.message,
      });
    },
  });
  (ctx as { startupOwnership: StartupOwnership }).startupOwnership = startupOwnership;

  // Wire `persist` effect handler (Persist-first). Production daemon supplies
  // `deps.persistExecution` + `deps.requirePersist: true`; omitting both installs
  // an explicit sync in-memory persister for standalone unit harnesses, while
  // `requirePersist: true` without `persistExecution` fails closed.
  if (deps.persistExecution !== undefined) {
    const persist = deps.persistExecution;
    host.setPersistMode('async');
    host.registerHandler('persist', (_effect, context) => {
      if (context.execution === null) return undefined;
      const offer = host.offerContext(context.taskId);
      const cancelReason = context.meta.cancelReason ?? offer?.cancelReason;
      const declineCode = context.meta.declineCode ?? offer?.declineCode;
      const meta = cancelReason === context.meta.cancelReason && declineCode === context.meta.declineCode
        ? context.meta
        : Object.freeze({
            ...context.meta,
            ...(cancelReason === undefined ? {} : { cancelReason }),
            ...(declineCode === undefined ? {} : { declineCode }),
          });
      return persist({
        taskId: context.taskId,
        input: context.input,
        execution: context.execution,
        meta,
      });
    });
  } else if (deps.requirePersist !== true) {
    host.setPersistMode('sync');
    host.registerHandler('persist', () => undefined);
  }

  // Ensure `revoke_tools` always revokes host toolsets even before terminal effects install.
  host.registerHandler('revoke_tools', (_effect, context) => {
    callbacks.revokeHostToolsetContexts(ctx, context.taskId);
    expectHomeRelease(ctx, context.taskId, true);
  });

  contexts.set(runner, ctx);
  return ctx;
}

/** Wakes every offer waiting on an Agent-home release change (T38). */
export function notifyHomeChanged(ctx: TaskRunnerContext): void {
  const waiters = ctx.homeWaiters.splice(0);
  for (const wake of waiters) wake();
}

/** Waits for the next Agent-home holder state change or abort signal. */
export function waitHomeChange(ctx: TaskRunnerContext, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', done);
      const index = ctx.homeWaiters.indexOf(done);
      if (index !== -1) ctx.homeWaiters.splice(index, 1);
      resolve();
    };
    ctx.homeWaiters.push(done);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Single `expect_release` signal (T38): `true` once the execution's report is
 * fixed and releasing soon; `false` once disposal/commit fails (permanently
 * `false` so incoming offers decline busy immediately instead of waiting).
 */
export function expectHomeRelease(ctx: TaskRunnerContext, taskId: string, soon: boolean): void {
  const holder = ctx.homeHolders.get(taskId);
  if (holder === undefined) return;
  holder.expectRelease = soon && holder.expectRelease !== false;
  notifyHomeChanged(ctx);
}

/** Removes a task's Agent-home holder after its lease or reservation is released. */
export function releaseHomeHolder(ctx: TaskRunnerContext, taskId: string): void {
  const holder = ctx.homeHolders.get(taskId);
  if (holder === undefined) return;
  ctx.homeHolders.delete(taskId);
  holder.settle();
  notifyHomeChanged(ctx);
}

/** Returns the typed internal context owned by `runner` (for internal callers and unit tests). */
export function contextFor(runner: TaskRunner): TaskRunnerContext {
  const ctx = contexts.get(runner);
  if (ctx === undefined) throw new Error('TaskRunner has no registered TaskRunnerContext');
  return ctx;
}

export async function resolveInstruction(
  ctx: TaskRunnerContext,
  instruction: RuntimeTaskInput['instruction'],
  signal: AbortSignal,
): Promise<string> {
  if (typeof instruction === 'string') return instruction;
  return ctx.deps.blobClient.resolveInstruction(instruction.blobRef, { signal });
}

export function revokeAgentResultContext(ctx: TaskRunnerContext, taskId: string): void {
  const context = ctx.resultContextByTask.get(taskId);
  if (context !== undefined) ctx.resultContextByToken.delete(context.token);
  ctx.resultContextByTask.delete(taskId);
}

export function revokeAgentMessageContext(ctx: TaskRunnerContext, taskId: string): void {
  const token = ctx.messageContextByTask.get(taskId);
  if (token !== undefined) ctx.messageContextByToken.delete(token);
  ctx.messageContextByTask.delete(taskId);
}
