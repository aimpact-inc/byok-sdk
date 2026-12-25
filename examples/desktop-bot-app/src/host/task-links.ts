/**
 * The links between the k8 and activity domains (#2698 D2, #2697 D3). The k8 domain knows which Bot and Turn each server
 * task runs for; the activity domain is the one reader of task approval timelines. Each binds its side once in
 * `composeDomains`, so neither domain imports the other. Before a side is bound its read answers empty.
 */

import type { TodoProgress } from './activity/cards.ts';

/** The Bot and Turn a server task runs for. `turnId` is absent for a task K8 runs for no Turn of the Bot. */
export interface TaskOwner {
  readonly botId: string;
  readonly turnId?: string;
  readonly turnOrdinal?: number;
}

export type Undoability = 'undoable' | 'not-undoable' | 'unknown';

/** One pending approval the user can decide inline with `activity.approve(taskId, approvalId)` or `activity.reject`. */
export interface InlineApproval {
  readonly approvalId: string;
  /** Whether the Host knows an inverse for what approving runs. Runtime tool approvals are `unknown`. */
  readonly undoability: Undoability;
  /** The request's own summary, such as the command or tool it asks to run. Absent when the runtime gave none. */
  readonly summary?: string;
  /** Host MCP tool governed by Settings › Permissions when approving with `always: true` can write a per-tool allow rule. */
  readonly tool?: { readonly server: string; readonly tool: string };
}

/**
 * The pending approvals of the tracked tasks, folded from the same approval timelines and the same rule as the
 * activity cards: `byBot` is, per Bot, the sum of `summary.pendingApprovals` over the cards whose `botId` is that Bot.
 */
export interface PendingApprovals {
  readonly byBot: ReadonlyMap<string, number>;
  /** The actionable pending approvals by task id; a request without an approval id is counted but not listed. */
  readonly byTask: ReadonlyMap<string, readonly InlineApproval[]>;
}

/** One resolved tool approval reported by the activity domain to the k8 domain for `topic_decisions`. */
export interface ResolvedToolApproval {
  readonly taskId: string;
  readonly approvalId: string;
  readonly kind: 'approve' | 'decline';
  readonly question: string;
  readonly at: number;
}

const NO_APPROVALS: PendingApprovals = { byBot: new Map(), byTask: new Map() };

export class TaskLinks {
  #owners: (taskIds: Iterable<string>) => ReadonlyMap<string, TaskOwner> = () => new Map();
  #approvals: () => Promise<PendingApprovals> = async () => NO_APPROVALS;
  #approvalResolved: (decision: ResolvedToolApproval) => void = () => {};
  #todoProgress: (taskId: string) => TodoProgress | undefined = () => undefined;
  #ownersBound = false;
  #approvalsBound = false;
  #approvalResolvedBound = false;
  #todoProgressBound = false;

  /** The k8 domain: the owner of each requested task id from K8's live intents or persisted Turn records. */
  bindOwners(owners: (taskIds: Iterable<string>) => ReadonlyMap<string, TaskOwner>): void {
    if (this.#ownersBound) throw new Error('Task owners are already bound');
    this.#ownersBound = true;
    this.#owners = owners;
  }

  /** The activity domain: the pending approvals of its tracked tasks. */
  bindApprovals(approvals: () => Promise<PendingApprovals>): void {
    if (this.#approvalsBound) throw new Error('Task approvals are already bound');
    this.#approvalsBound = true;
    this.#approvals = approvals;
  }

  /** The k8 domain: records resolved tool approvals that belong to a topic. */
  bindApprovalResolved(handler: (decision: ResolvedToolApproval) => void): void {
    if (this.#approvalResolvedBound) throw new Error('Task approval decision handler is already bound');
    this.#approvalResolvedBound = true;
    this.#approvalResolved = handler;
  }

  /** The activity domain: live in-process todo progress for tracked tasks. */
  bindTodoProgress(reader: (taskId: string) => TodoProgress | undefined): void {
    if (this.#todoProgressBound) throw new Error('Task todo progress is already bound');
    this.#todoProgressBound = true;
    this.#todoProgress = reader;
  }

  owners(taskIds: Iterable<string>): ReadonlyMap<string, TaskOwner> {
    return this.#owners(taskIds);
  }

  approvals(): Promise<PendingApprovals> {
    return this.#approvals();
  }

  todoProgress(taskId: string): TodoProgress | undefined {
    return this.#todoProgress(taskId);
  }

  noteApprovalResolved(decision: ResolvedToolApproval): void {
    this.#approvalResolved(decision);
  }
}
