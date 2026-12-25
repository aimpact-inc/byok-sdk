/** The Host side of the activity bridge domain (`src/bridge/domains/activity.ts`). Owned by A4 #1808. */
import { setTimeout as sleep } from 'node:timers/promises';
import { BridgeError } from '../../bridge/protocol.ts';
import type { ActivityMethods } from '../../bridge/domains/activity.ts';
import { runLocalCommitUnderPhoneFence } from '../connect/commit-fence.ts';
import type { HostDomain, HostContext } from '../domains.ts';
import { approvalToolTarget } from '../permissions/tool-rules.ts';
import type { InlineApproval, PendingApprovals, ResolvedToolApproval } from '../task-links.ts';
import {
  activityCard,
  inlineApprovals,
  LiveTimelineFold,
  pendingApprovals,
  projectHeadApprovalSnapshot,
  taskTimes,
  todoProgress,
} from './cards.ts';

/** How many tasks `activity.cards` lists; the oldest leaves the list, and stops being followed, first. */
const TRACKED_LIMIT = 50;

const isId = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** The renderer's params are the untrusted boundary: validate once here and pass the typed value on. */
function approveParams(params: unknown): { taskId: string; approvalId: string; always: boolean } {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    throw new BridgeError('invalid_params', 'activity.approve needs { taskId: string, approvalId: string, always?: boolean }');
  }
  const value = params as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (key !== 'taskId' && key !== 'approvalId' && key !== 'always') {
      throw new BridgeError('invalid_params', 'activity.approve needs { taskId: string, approvalId: string, always?: boolean }');
    }
  }
  if (!isId(value.taskId) || !isId(value.approvalId) || (value.always !== undefined && typeof value.always !== 'boolean')) {
    throw new BridgeError('invalid_params', 'activity.approve needs { taskId: string, approvalId: string, always?: boolean }');
  }
  return { taskId: value.taskId, approvalId: value.approvalId, always: value.always === true };
}

function rejectParams(params: unknown): { taskId: string; approvalId: string; reason?: string } {
  const value = params as { taskId?: unknown; approvalId?: unknown; reason?: unknown } | null;
  if (!isId(value?.taskId) || !isId(value.approvalId) || (value.reason !== undefined && typeof value.reason !== 'string')) {
    throw new BridgeError('invalid_params', 'activity.reject needs { taskId: string, approvalId: string, reason?: string }');
  }
  return { taskId: value.taskId, approvalId: value.approvalId, ...(typeof value.reason === 'string' ? { reason: value.reason } : {}) };
}

/**
 * Tracks every task the embedded server creates and follows each one's event feed until it ends at the task's terminal
 * state. Every feed entry is a change of that task's card, so the domain signals `changed` and the renderer pulls the
 * cards again; no card content travels in the hint. A feed that fails stops `activity.cards` with its error.
 */
export async function createActivityDomain(context: HostContext): Promise<HostDomain<ActivityMethods>> {
  const { server, changed, tasks } = context;
  const tracked = new Map<string, AbortController>();
  const timelines = new Map<string, LiveTimelineFold>();
  const following = new Set<Promise<void>>();
  let broken: unknown;
  const fail = (error: unknown) => {
    broken ??= error;
    changed();
  };

  const follow = (taskId: string, abort: AbortController) => {
    const fold = timelines.get(taskId) ?? new LiveTimelineFold(taskId);
    timelines.set(taskId, fold);
    const feed = (async () => {
      for await (const entry of server.tasks.events(taskId, { signal: abort.signal })) {
        fold.apply(entry.cursor, entry.event);
        changed();
      }
    })().catch(error => { if (!abort.signal.aborted) fail(error); });
    following.add(feed);
    void feed.finally(() => following.delete(feed));
  };
  const track = (taskId: string) => {
    if (tracked.has(taskId)) return;
    const abort = new AbortController();
    tracked.set(taskId, abort);
    timelines.set(taskId, new LiveTimelineFold(taskId));
    for (const [oldest, oldestAbort] of tracked) {
      if (tracked.size <= TRACKED_LIMIT) break;
      oldestAbort.abort();
      tracked.delete(oldest);
      timelines.delete(oldest);
    }
    follow(taskId, abort);
    changed();
  };

  tasks.bindTodoProgress(taskId => {
    const snapshot = timelines.get(taskId)?.snapshot();
    return snapshot === undefined ? undefined : todoProgress(snapshot);
  });

  // The server's event queue replays what it retains, so tasks created before this subscription are tracked too.
  const events = server.events.subscribe()[Symbol.asyncIterator]();
  const pump = (async () => {
    for (let next = await events.next(); !next.done; next = await events.next()) {
      if (next.value.kind === 'task.created') track(next.value.taskId);
    }
  })().catch(fail);

  const readApprovals = async (taskId: string) => projectHeadApprovalSnapshot(await server.tasks.approval(taskId));

  const card = async (taskId: string, owners = tasks.owners([taskId])) => {
    const [approvals, record] = await Promise.all([
      readApprovals(taskId), server.tasks.get(taskId),
    ]);
    return activityCard(taskId, timelines.get(taskId)?.snapshot(), approvals, owners.get(taskId), taskTimes(record));
  };
  // The per-Bot counts read the tracked tasks, the same set `activity.cards` lists, and apply the cards' rule.
  tasks.bindApprovals(async (): Promise<PendingApprovals> => {
    const taskIds = [...tracked.keys()];
    const owners = tasks.owners(taskIds);
    const byBot = new Map<string, number>();
    const byTask = new Map<string, readonly InlineApproval[]>();
    await Promise.all(taskIds.map(async taskId => {
      const owner = owners.get(taskId);
      if (owner === undefined) return;
      const approvals = (await readApprovals(taskId)) ?? null;
      const count = pendingApprovals(approvals).length;
      if (count === 0) return;
      byBot.set(owner.botId, (byBot.get(owner.botId) ?? 0) + count);
      byTask.set(taskId, inlineApprovals(approvals, summary => approvalToolTarget(summary, context.productToolsets, context.mcpToolsets.connectedServers())));
    }));
    return { byBot, byTask };
  });
  // The server decision is final before this projection starts. Retry only the read/write,
  // retaining the resolved snapshot across store failures and deduplicating by task + approval.
  const projecting = new Map<string, Promise<void>>();
  const stopping = new AbortController();
  const recordApprovalDecision = (taskId: string, approvalId: string, kind: ResolvedToolApproval['kind']) => {
    const key = JSON.stringify([taskId, approvalId]);
    if (projecting.has(key)) return;
    const committedAt = Date.now();
    const project = async () => {
      let decision: ResolvedToolApproval | undefined;
      // Stop after ~1 minute if the task has been retired or the store remains unavailable.
      for (let delay = 1_000; ; delay *= 2) {
        try {
          if (!decision) {
            const approvals = await readApprovals(taskId);
            const item = approvals?.items.find(entry => entry.approvalId === approvalId);
            if (!item) throw new Error('Approval snapshot unavailable');
            decision = {
              taskId, approvalId, kind, question: item.summary ?? '',
              at: item.resolvedAt === undefined ? committedAt : Date.parse(item.resolvedAt),
            };
          }
          tasks.noteApprovalResolved(decision);
          return;
        } catch {
          if (stopping.signal.aborted || delay >= 60_000) {
            console.warn('Tool decision committed, topic record could not be saved', { taskId, approvalId });
            return;
          }
          if (delay === 1_000) console.warn('Tool decision committed, topic record pending', { taskId, approvalId });
          // Shutdown wakes the retry for one last attempt while K8 and the store are still open.
          await sleep(delay, undefined, { signal: stopping.signal, ref: false }).catch(() => {});
        }
      }
    };
    projecting.set(key, project().finally(() => projecting.delete(key)));
  };
  return {
    handlers: {
      'activity.cards': async () => {
        if (broken !== undefined) throw broken;
        const taskIds = [...tracked.keys()];
        const owners = tasks.owners(taskIds);
        return Promise.all(taskIds.reverse().map(taskId => card(taskId, owners)));
      },
      'activity.card': async params => {
        const taskId = (params as { taskId?: unknown } | null)?.taskId;
        if (!isId(taskId)) throw new BridgeError('invalid_params', 'activity.card needs { taskId: string }');
        return card(taskId);
      },
      'activity.approve': async params => {
        const { taskId, approvalId, always } = approveParams(params);
        if (!always) {
          await runLocalCommitUnderPhoneFence(() => server.tasks.approve(taskId, { approvalId }));
          recordApprovalDecision(taskId, approvalId, 'approve');
          return null;
        }
        const approvals = await readApprovals(taskId);
        const item = pendingApprovals(approvals).find(entry => entry.approvalId === approvalId);
        const target = item?.summary === undefined ? undefined : approvalToolTarget(item.summary, context.productToolsets, context.mcpToolsets.connectedServers());
        if (!target) {
          throw new BridgeError('invalid_params', 'always is only supported for pending Host MCP tool approvals');
        }
        await runLocalCommitUnderPhoneFence(() => server.tasks.approve(taskId, { approvalId }));
        recordApprovalDecision(taskId, approvalId, 'approve');
        const saved = await context.permissionsController.allowTool(target.server, target.tool);
        if (!saved.ok) throw new Error(saved.message);
        return null;
      },
      'activity.reject': async params => {
        const { taskId, approvalId, reason } = rejectParams(params);
        await runLocalCommitUnderPhoneFence(() => server.tasks.reject(taskId, reason, { approvalId }));
        recordApprovalDecision(taskId, approvalId, 'decline');
        return null;
      },
    },
    close: async () => {
      stopping.abort();
      await Promise.all(projecting.values());
      await events.return?.();
      for (const abort of tracked.values()) abort.abort();
      await Promise.all([pump, ...following]);
    },
  };
}
