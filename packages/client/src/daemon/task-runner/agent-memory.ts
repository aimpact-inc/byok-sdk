// `TaskRunner` members for the Agent memory context and filesystem.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { RESIDENT_MEMORY_MAX_BYTES } from '@byok-sdk/protocol/constants';
import { AgentMemoryError } from '@byok-sdk/protocol/agent-memory';
import { AgentMemoryService, appendAgentMemoryHomeAudit, compareAndSwapAgentMemoryHomeFile, isAgentMemorySecureFilesystemAvailable, observeAgentMemoryHomeFile, type AgentMemoryAuditWarning, type AgentMemoryTaskContext } from '../agent-memory.js';
import type { AgentMemoryCommitHome } from '../agent-memory-commit.js';
import { outboundErrorMessage } from '../outbound-error.js';
import { bindAgentMemoryFilesystem, closeAgentMemoryFilesystem } from './agent-memory-fs.js';
import type { TaskRunnerContext } from './context.js';
import { errorMessage, taskFinalizing, type ActiveTask } from './support.js';

export { bindAgentMemoryFilesystem, closeAgentMemoryFilesystem } from './agent-memory-fs.js';

export function activeMemoryContext(ctx: TaskRunnerContext, contextToken: string): AgentMemoryTaskContext {
  const registered = ctx.memoryContextByToken.get(contextToken);
  if (registered === undefined || ctx.memoryContextByTask.get(registered.taskId) !== contextToken || ctx.memoryClosingTasks.has(registered.taskId)) {
    throw new Error('invalid, expired, or quiescing Agent memory task context');
  }
  const active = ctx.tasks.get(registered.taskId);
  if (
    active === undefined ||
    taskFinalizing(ctx, active.taskId) ||
    ctx.deps.tenantId === undefined ||
    active.agentRef.agentId !== registered.agentRef.agentId ||
    active.agentRef.profileRevision !== registered.agentRef.profileRevision ||
    active.agentBinding.resolution.agentRef.agentId !== registered.agentRef.agentId ||
    active.agentBinding.resolution.agentRef.profileRevision !== registered.agentRef.profileRevision ||
    active.agentHandoff.sessionRef !== active.session.sessionRef ||
    active.agentHandoff.runtimeId !== active.adapter.descriptor.id ||
    active.agentHandoff.cwd !== active.agentBinding.lease.cwd ||
    active.agentBinding.lease.canonicalHome !== active.agentBinding.resolution.canonicalHome
  ) {
    throw new Error('Agent memory context no longer matches its exact active task identity');
  }
  return Object.freeze({
    taskId: registered.taskId,
    tenantId: ctx.deps.tenantId,
    deviceId: ctx.deps.deviceId,
    agentRef: Object.freeze({ ...active.agentRef }),
    sessionRef: active.session.sessionRef,
    runtimeId: active.adapter.descriptor.id,
    canonicalHome: active.agentBinding.resolution.canonicalHome,
    leaseId: active.agentBinding.lease.leaseId,
    homeIdentity: active.agentBinding.lease.homeIdentity,
  });
}

/**
 * A runtime may call memory before its `start()` returns (#1861): the context
 * token is registered before the start, the task enters `tasks` only at
 * activation. A call for a valid token whose offer is still in flight waits
 * for that offer's own outcome, activation or the end of the offer, and then
 * meets the unchanged identity check. No timer: the offer's startup deadline
 * already bounds the window.
 */
async function awaitMemoryTaskStart(ctx: TaskRunnerContext, contextToken: string): Promise<void> {
  const registered = ctx.memoryContextByToken.get(contextToken);
  if (registered === undefined || ctx.memoryContextByTask.get(registered.taskId) !== contextToken) return;
  const { taskId } = registered;
  if (ctx.tasks.has(taskId) || !ctx.inFlightOffers.has(taskId)) return;
  let wait = ctx.memoryStartWaits.get(taskId);
  if (wait === undefined) {
    let settle!: () => void;
    const started = new Promise<void>((resolve) => { settle = resolve; });
    wait = { started, settle };
    ctx.memoryStartWaits.set(taskId, wait);
  }
  await wait.started;
}

/** Ends the start window of `taskId`: called where it enters `tasks` and where its offer leaves `inFlightOffers`. */
export function endMemoryStartWait(ctx: TaskRunnerContext, taskId: string): void {
  const wait = ctx.memoryStartWaits.get(taskId);
  if (wait === undefined) return;
  ctx.memoryStartWaits.delete(taskId);
  wait.settle();
}

export async function runMemoryOperation<T>(
  ctx: TaskRunnerContext,
  contextToken: string,
  required: 'read' | 'write',
  operation: (context: AgentMemoryTaskContext) => Promise<T>,
): Promise<T> {
  await awaitMemoryTaskStart(ctx, contextToken);
  let context = activeMemoryContext(ctx, contextToken);
  if (required === 'write' && ctx.memoryContextByToken.get(contextToken)?.mode !== 'read-write') {
    throw new AgentMemoryError('agent_memory_operation_denied: write denied by sealed capability');
  }
  context = await bindAgentMemoryFilesystem(ctx, context);
  // The helper handshake is asynchronous. Reconstruct the authority again so
  // a task that began closing during it cannot retain a stale context.
  const current = activeMemoryContext(ctx, contextToken);
  if (current.taskId !== context.taskId || current.leaseId !== context.leaseId) {
    throw new Error('Agent memory context changed during secure filesystem handshake');
  }
  context = Object.freeze({ ...current, ...(context.filesystem === undefined ? {} : { filesystem: context.filesystem }) });
  const pending = ctx.memoryInFlightByTask.get(context.taskId) ?? new Set<Promise<unknown>>();
  ctx.memoryInFlightByTask.set(context.taskId, pending);
  const result = operation(context);
  pending.add(result);
  try {
    return await result;
  } finally {
    pending.delete(result);
    if (pending.size === 0) ctx.memoryInFlightByTask.delete(context.taskId);
  }
}

export async function quiesceAgentMemory(ctx: TaskRunnerContext, active: ActiveTask): Promise<void> {
  if (!isAgentMemorySecureFilesystemAvailable(ctx.deps.resolveAgentMemoryFilesystemHelperBin !== undefined)) return;
  if (ctx.deps.tenantId === undefined) {
    console.error(`[byok/client] Agent memory quiescence skipped for ${active.taskId}: exact tenant context is unavailable`);
    return;
  }
  ctx.memoryClosingTasks.add(active.taskId);
  try {
    await Promise.allSettled([...ctx.memoryInFlightByTask.get(active.taskId) ?? []]);
    // After a failure the lease still goes, and the next one settles the copy.
    if (active.agentMemoryCommit === true) await settleAgentMemoryCommitCopy(ctx, active.taskId, active.agentBinding.lease);
    const context = await bindAgentMemoryFilesystem(ctx, {
      taskId: active.taskId,
      tenantId: ctx.deps.tenantId,
      deviceId: ctx.deps.deviceId,
      agentRef: active.agentRef,
      sessionRef: active.agentHandoff.sessionRef,
      runtimeId: active.agentHandoff.runtimeId,
      canonicalHome: active.agentBinding.resolution.canonicalHome,
      leaseId: active.agentBinding.lease.leaseId,
      homeIdentity: active.agentBinding.lease.homeIdentity,
    });
    await restoreResidentMemory(context, active.residentMemoryStart);
  } catch (error) {
    // Memory never becomes a second task-terminal authority: a failure is
    // observable locally and leaves the raw home as it is.
    console.error(`[byok/client] Agent memory quiescence failed for ${active.taskId}: ${errorMessage(error)}`);
  } finally {
    await closeAgentMemoryFilesystem(ctx, active.taskId);
  }
}

/**
 * The one memory write the SDK makes itself (#1439): a writer Attempt that left
 * `MEMORY.md` over the limit gets that file back as it started. The runtime has
 * stopped and in-flight memory operations have drained; the terminal already reported the written size.
 * `notes/` stay as they are. A failed compare-and-swap leaves the file for the
 * next fresh task to refuse, and is audited, not retried.
 */
async function restoreResidentMemory(context: AgentMemoryTaskContext, start: ActiveTask['residentMemoryStart']): Promise<void> {
  if (start === undefined) return;
  const stat = await fs.lstat(path.join(context.canonicalHome, 'MEMORY.md')).catch(() => undefined);
  if (stat?.isFile() !== true || stat.size <= RESIDENT_MEMORY_MAX_BYTES) return;
  const record = (values: Record<string, unknown>): Promise<void> => appendAgentMemoryHomeAudit(context, {
    kind: 'resident_memory_restore', taskId: context.taskId, agentRef: context.agentRef, path: 'MEMORY.md', byteCount: stat.size, ...values,
  }).catch((error: unknown) => {
    console.error(`[byok/client] Agent memory restore audit failed for ${context.taskId}: ${errorMessage(error)}`);
  });
  try {
    const current = await observeAgentMemoryHomeFile(context, 'MEMORY.md');
    await compareAndSwapAgentMemoryHomeFile(context, {
      path: 'MEMORY.md', operation: 'replace', expectedRevision: current.revision, content: start.content,
    });
  } catch (error) {
    console.error(`[byok/client] Agent memory restore failed for ${context.taskId}: ${errorMessage(error)}`);
    await record({ outcome: 'failed' });
    return;
  }
  await record({ outcome: 'restored', revision: start.revision });
}

/**
 * Settles before a lease release, which must still happen: it never throws. It
 * answers whether the copy is gone; one that remains waits for the next lease.
 */
export async function settleAgentMemoryCommitCopy(ctx: TaskRunnerContext, taskId: string, home: AgentMemoryCommitHome): Promise<boolean> {
  try {
    await ctx.deps.agentMemoryCommit!.settle(home);
    return true;
  } catch (error) {
    console.error(`[byok/client] Agent memory commit copy of ${taskId} was not settled: ${errorMessage(error)}`);
    return false;
  }
}

/**
 * The reason to fail a task that would otherwise complete, when it leaves a home
 * the next start of a commit Attempt would refuse (#1474). `task.fail` then rolls
 * its writes back. A check that cannot finish leaves the terminal as it was, for
 * that next start to decide.
 */
export async function agentMemoryCommitRefusalReason(ctx: TaskRunnerContext, active: ActiveTask): Promise<string | undefined> {
  if (active.agentMemoryCommit !== true) return undefined;
  try {
    const refusal = await ctx.deps.agentMemoryCommit!.refusal(active.agentBinding.lease, active.taskId);
    return refusal === undefined ? undefined : `agent_memory_commit_refused: ${outboundErrorMessage(refusal)}; the memory changes of this task are rolled back`;
  } catch (error) {
    console.error(`[byok/client] Agent memory commit check of ${active.taskId} did not finish: ${errorMessage(error)}`);
    return undefined;
  }
}

/** Authenticated control-socket entry used only by the SDK-owned memory MCP helper. */
export async function recallAgentMemory(
  ctx: TaskRunnerContext,
  input: { readonly contextToken: string; readonly path: string; readonly ifRevision?: string },
): Promise<{ path: string; revision: string; content: string; auditWarning?: AgentMemoryAuditWarning }> {
  return runMemoryOperation(ctx, input.contextToken, 'read', (context) => new AgentMemoryService(context).recall(input));
}

/** Authenticated control-socket entry used only by the SDK-owned memory MCP helper. */
export async function saveAgentMemory(
  ctx: TaskRunnerContext,
  input: { readonly contextToken: string; readonly op: 'replace' | 'delete'; readonly path: string; readonly expectedRevision: string; readonly content?: string },
): Promise<{ path: string; revision?: string; deleted: boolean }> {
  return runMemoryOperation(ctx, input.contextToken, 'write', (context) => new AgentMemoryService(context).save(input));
}

/** What `status().agentMemoryMcp` reports as `admitted`. */
export function agentMemoryMcpAdmitted(ctx: TaskRunnerContext): boolean {
  return ctx.deps.agentMemoryMcpBin !== undefined
    && isAgentMemorySecureFilesystemAvailable(ctx.deps.resolveAgentMemoryFilesystemHelperBin !== undefined);
}

export function revokeAgentMemoryContext(ctx: TaskRunnerContext, taskId: string): void {
  const token = ctx.memoryContextByTask.get(taskId);
  if (token !== undefined) ctx.memoryContextByToken.delete(token);
  ctx.memoryContextByTask.delete(taskId);
  ctx.memoryInFlightByTask.delete(taskId);
  ctx.memoryClosingTasks.delete(taskId);
  void closeAgentMemoryFilesystem(ctx, taskId);
}
