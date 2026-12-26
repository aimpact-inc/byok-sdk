/**
 * The activity card view model (#1499 s1.8): the Host folds live `server.tasks.events`
 * progress in memory (ADR-0018) and projects durable ADR-0019 `HeadApproval` records from
 * `server.tasks.approval(taskId)`, sending the result to the renderer.
 */
import type { AgentEventSpill, HarnessTodoTool } from '@byok-sdk/wire';
import type { ServerTaskEvent } from '@byok-sdk/host';
import type { ByokServer } from '@byok-sdk/host/node';
import type { TaskApprovalRecord } from '@byok-sdk/store';
import type { InlineApproval, TaskOwner } from '../task-links.ts';

type TaskRecord = NonNullable<Awaited<ReturnType<ByokServer['tasks']['get']>>>;

/** Done/total step counts folded from live todo tool events. */
export interface TodoProgress {
  readonly done: number;
  readonly total: number;
}

export interface TimelineEventKey {
  readonly sourceEnvelopeId: string;
  readonly eventIndex: number;
}

export interface TimelineOrderKey {
  readonly taskId: string;
  readonly revision: number;
  readonly offset: number;
}

export type ToolTimelineState =
  | 'input-available'
  | 'output-available'
  | 'output-error'
  | 'output-unknown'
  | 'unpaired-use'
  | 'unpaired-result';

export interface TimelineGap {
  readonly kind: 'batch' | 'event';
  readonly after: TimelineOrderKey;
  readonly before: TimelineOrderKey;
  readonly missing: number;
}

export interface ToolTimelineItem {
  readonly kind: 'tool';
  readonly tool: string;
  readonly toolCallId?: string;
  readonly state: ToolTimelineState;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly inputSpill?: AgentEventSpill;
  readonly outputSpill?: AgentEventSpill;
  readonly eventKeys: readonly TimelineEventKey[];
  readonly orderKey: TimelineOrderKey;
}

export type TimelineItem =
  | {
      readonly kind: 'text-activity';
      readonly fragments: readonly { readonly eventKey: TimelineEventKey; readonly text: string }[];
      readonly eventKeys: readonly TimelineEventKey[];
      readonly orderKey: TimelineOrderKey;
    }
  | ToolTimelineItem
  | {
      readonly kind: 'artifact';
      readonly name: string;
      readonly contentType: string;
      readonly eventKeys: readonly TimelineEventKey[];
      readonly orderKey: TimelineOrderKey;
    }
  | {
      readonly kind: 'usage';
      readonly inputTokens?: number;
      readonly cachedInputTokens?: number;
      readonly outputTokens?: number;
      readonly reasoningTokens?: number;
      readonly totalTokens?: number;
      readonly eventKeys: readonly TimelineEventKey[];
      readonly orderKey: TimelineOrderKey;
    }
  | {
      readonly kind: 'error';
      readonly message: string;
      readonly eventKeys: readonly TimelineEventKey[];
      readonly orderKey: TimelineOrderKey;
    }
  | {
      readonly kind: 'boundary';
      readonly eventKeys: readonly TimelineEventKey[];
      readonly orderKey: TimelineOrderKey;
    }
  | {
      readonly kind: 'unknown';
      readonly eventType: string;
      readonly classification: 'unknown-event' | 'unsupported-known-event';
      readonly eventKeys: readonly TimelineEventKey[];
      readonly orderKey: TimelineOrderKey;
    };

export interface TaskTimelineSnapshot {
  readonly taskId: string;
  readonly items: readonly TimelineItem[];
  readonly gaps: readonly TimelineGap[];
  readonly dropped: number;
  readonly capacity?: number;
  readonly expiresAt?: string;
  readonly cursor?: {
    readonly version: 1;
    readonly tenantId: string;
    readonly taskId: string;
    readonly generation: string;
    readonly revision: number;
  };
}

export interface ApprovalProjectionItem {
  readonly kind: 'approval';
  readonly approvalId?: string;
  readonly lifecycle: 'approval-requested' | 'approval-responded';
  readonly status: 'pending' | 'approved' | 'rejected';
  readonly correlation: 'paired' | 'unpaired-request' | 'unpaired-resolution';
  readonly firstRevision: number;
  readonly sourceRevisions: readonly number[];
  readonly sourceEnvelopeIds: readonly string[];
  readonly summary?: string;
  readonly decision?: 'approve' | 'reject';
  readonly resolvedBy?: 'local' | 'host';
  readonly resolvedAt?: string;
}

export interface TaskApprovalSnapshot {
  readonly taskId: string;
  readonly items: readonly ApprovalProjectionItem[];
  readonly dropped: number;
  readonly capacity?: number;
  readonly expiresAt?: string;
  readonly cursor?: number;
}

/** The collapsed card line. */
export interface ActivitySummary {
  readonly tools: number;
  /** The latest tool still waiting for its result. */
  readonly activeTool?: string;
  /** Failed tool results and error items. */
  readonly failures: number;
  readonly pendingApprovals: number;
}

export interface ActivityCard {
  readonly taskId: string;
  /**
   * The Bot the task runs for, when K8 runs it (#2698 D2). `board.view` counts a Bot's `pendingApprovals` as the sum of
   * `summary.pendingApprovals` over exactly these cards.
   */
  readonly botId?: string;
  /** The K8 Turn the task runs, when it runs one. A Turn keeps its id; a new execution generation gets a new task id. */
  readonly turnId?: string;
  /** The K8 ledger's absolute ordinal for a threaded Turn. */
  readonly turnOrdinal?: number;
  /** When the server created the task, epoch ms; absent when the server no longer holds it (#2704). */
  readonly startedAt?: number;
  /** When the task reached its result, epoch ms; absent while it runs (#2704). */
  readonly endedAt?: number;
  /** `null` when the server retains no live activity for the task. */
  readonly timeline: TaskTimelineSnapshot | null;
  /** `null` when the server retains no head approval record for the task. */
  readonly approvals: TaskApprovalSnapshot | null;
  readonly summary: ActivitySummary;
}

const PI_TODO_STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed', 'deleted']);
const HARNESS_TODO_STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed']);
const INPUT_LIST_STATES: ReadonlySet<ToolTimelineState> = new Set(['output-available', 'output-unknown']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function countTodoEntries(entries: readonly unknown[], statuses: ReadonlySet<string>): TodoProgress | null | undefined {
  let done = 0;
  let total = 0;
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.status !== 'string' || !statuses.has(entry.status)) return undefined;
    if (entry.status === 'deleted') continue;
    total += 1;
    if (entry.status === 'completed') done += 1;
  }
  return total === 0 ? null : Object.freeze({ done, total });
}

function readTodoItem(item: ToolTimelineItem): TodoProgress | null | undefined {
  switch (item.tool as HarnessTodoTool) {
    case 'todo': {
      if (item.state !== 'output-available') return undefined;
      if (item.outputSpill !== undefined || !isRecord(item.output)) return undefined;
      const result = item.output.result;
      if (!isRecord(result) || !isRecord(result.details) || !Array.isArray(result.details.tasks)) return undefined;
      return countTodoEntries(result.details.tasks, PI_TODO_STATUSES);
    }
    case 'TodoWrite': {
      if (!INPUT_LIST_STATES.has(item.state)) return undefined;
      if (item.inputSpill !== undefined || !isRecord(item.input) || !Array.isArray(item.input.todos)) return undefined;
      return countTodoEntries(item.input.todos, HARNESS_TODO_STATUSES);
    }
    case 'update_plan': {
      if (!INPUT_LIST_STATES.has(item.state)) return undefined;
      if (item.inputSpill !== undefined || !isRecord(item.input) || !Array.isArray(item.input.plan)) return undefined;
      return countTodoEntries(item.input.plan, HARNESS_TODO_STATUSES);
    }
    default:
      return undefined;
  }
}

/** Folds a live task timeline into `{ done, total }` from the latest readable todo tool item. */
export function todoProgress(timeline: TaskTimelineSnapshot | readonly TimelineItem[]): TodoProgress | undefined {
  const items: readonly TimelineItem[] = Array.isArray(timeline) ? timeline : (timeline as TaskTimelineSnapshot).items;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind !== 'tool') continue;
    const progress = readTodoItem(item);
    if (progress === undefined) continue;
    return progress === null ? undefined : progress;
  }
  return undefined;
}

/** Projects a durable ADR-0019 `TaskApprovalRecord` into the desktop ActivityCard approval snapshot. */
export function projectHeadApprovalSnapshot(record: TaskApprovalRecord | undefined): TaskApprovalSnapshot | undefined {
  if (record === undefined) return undefined;
  const items: ApprovalProjectionItem[] = [];
  const seen = new Set<string>();
  const requestSummary = record.request !== undefined && 'summary' in record.request ? record.request.summary : undefined;
  const requestId = record.request?.approvalId;
  const requestEnvelope = record.request?.sourceEnvelopeId;

  for (let index = 0; index < record.verdicts.length; index += 1) {
    const entry = record.verdicts[index]!;
    seen.add(entry.approvalId);
    const summary = entry.summary ?? (requestId === entry.approvalId ? requestSummary : undefined);
    items.push({
      kind: 'approval',
      approvalId: entry.approvalId,
      lifecycle: 'approval-responded',
      status: entry.verdict.decision === 'approve' ? 'approved' : 'rejected',
      correlation: 'paired',
      firstRevision: index + 1,
      sourceRevisions: [index + 1],
      sourceEnvelopeIds: [entry.sourceEnvelopeId],
      ...(summary === undefined ? {} : { summary }),
      decision: entry.verdict.decision,
      resolvedBy: 'host',
      resolvedAt: entry.decidedAt,
    });
  }

  const head = record.head;
  if (head.state === 'waiting') {
    const summary = requestId === head.approvalId ? requestSummary : undefined;
    items.push({
      kind: 'approval',
      approvalId: head.approvalId,
      lifecycle: 'approval-requested',
      status: 'pending',
      correlation: 'unpaired-request',
      firstRevision: record.revision,
      sourceRevisions: [record.revision],
      sourceEnvelopeIds: requestEnvelope === undefined ? [] : [requestEnvelope],
      ...(summary === undefined ? {} : { summary }),
    });
  } else if (head.state === 'resolved' && !seen.has(head.approvalId)) {
    const summary = requestId === head.approvalId ? requestSummary : undefined;
    items.push({
      kind: 'approval',
      approvalId: head.approvalId,
      lifecycle: 'approval-responded',
      status: head.verdict.decision === 'approve' ? 'approved' : 'rejected',
      correlation: 'paired',
      firstRevision: record.revision,
      sourceRevisions: [record.revision],
      sourceEnvelopeIds: requestEnvelope === undefined ? [] : [requestEnvelope],
      ...(summary === undefined ? {} : { summary }),
      decision: head.verdict.decision,
      resolvedBy: 'local',
    });
  }

  return {
    taskId: record.taskId,
    dropped: 0,
    cursor: record.revision,
    items,
  };
}

const MAX_LIVE_TIMELINE_ITEMS = 256;

/** Bounded in-memory fold of one task's live `server.tasks.events` stream into `TaskTimelineSnapshot`. */
export class LiveTimelineFold {
  readonly #taskId: string;
  readonly #items: TimelineItem[] = [];
  readonly #openToolsByCallId = new Map<string, number>();
  #offset = 0;
  #dropped = 0;
  #hasActivity = false;

  constructor(taskId: string) {
    this.#taskId = taskId;
  }

  apply(cursor: string, event: ServerTaskEvent): void {
    if (event.kind === 'error') {
      this.#hasActivity = true;
      this.#pushItem({
        kind: 'error',
        message: event.reason,
        eventKeys: [{ sourceEnvelopeId: cursor, eventIndex: 0 }],
        orderKey: { taskId: this.#taskId, revision: 1, offset: this.#offset++ },
      });
      return;
    }
    if (event.kind === 'artifact') {
      this.#hasActivity = true;
      this.#pushItem({
        kind: 'artifact',
        name: event.artifact.name,
        contentType: event.artifact.contentType,
        eventKeys: [{ sourceEnvelopeId: cursor, eventIndex: 0 }],
        orderKey: { taskId: this.#taskId, revision: 1, offset: this.#offset++ },
      });
      return;
    }
    if (event.kind !== 'agent') return;
    const ev = event.event;
    const eventKey: TimelineEventKey = { sourceEnvelopeId: cursor, eventIndex: this.#offset };
    const orderKey: TimelineOrderKey = { taskId: this.#taskId, revision: 1, offset: this.#offset++ };
    if (ev.type === 'tool_use' && typeof ev.tool === 'string') {
      this.#hasActivity = true;
      const toolCallId = typeof ev.toolCallId === 'string' ? ev.toolCallId : undefined;
      const inputSpill = 'spill' in ev && ev.spill !== undefined ? (ev.spill as AgentEventSpill) : undefined;
      const item: ToolTimelineItem = {
        kind: 'tool',
        tool: ev.tool,
        ...(toolCallId === undefined ? {} : { toolCallId }),
        state: 'input-available',
        ...('input' in ev ? { input: ev.input } : {}),
        ...(inputSpill === undefined ? {} : { inputSpill }),
        eventKeys: [eventKey],
        orderKey,
      };
      const index = this.#pushItem(item);
      if (toolCallId !== undefined) this.#openToolsByCallId.set(toolCallId, index);
      return;
    }
    if (ev.type === 'tool_result' && typeof ev.tool === 'string') {
      this.#hasActivity = true;
      const toolCallId = typeof ev.toolCallId === 'string' ? ev.toolCallId : undefined;
      const outputSpill = 'spill' in ev && ev.spill !== undefined ? (ev.spill as AgentEventSpill) : undefined;
      const state: ToolTimelineState =
        ev.isError === true ? 'output-error' : ev.isError === false ? 'output-available' : 'output-unknown';
      const existingIndex = toolCallId === undefined ? undefined : this.#openToolsByCallId.get(toolCallId);
      const existing = existingIndex === undefined ? undefined : this.#items[existingIndex];
      if (existing !== undefined && existing.kind === 'tool' && existing.state === 'input-available') {
        this.#items[existingIndex!] = {
          ...existing,
          state,
          ...('output' in ev ? { output: ev.output } : {}),
          ...(outputSpill === undefined ? {} : { outputSpill }),
          eventKeys: [...existing.eventKeys, eventKey],
        };
        this.#openToolsByCallId.delete(toolCallId!);
      } else {
        this.#pushItem({
          kind: 'tool',
          tool: ev.tool,
          ...(toolCallId === undefined ? {} : { toolCallId }),
          state: 'unpaired-result',
          ...('output' in ev ? { output: ev.output } : {}),
          ...(outputSpill === undefined ? {} : { outputSpill }),
          eventKeys: [eventKey],
          orderKey,
        });
      }
      return;
    }
    if (ev.type === 'error' && typeof ev.message === 'string') {
      this.#hasActivity = true;
      this.#pushItem({
        kind: 'error',
        message: ev.message,
        eventKeys: [eventKey],
        orderKey,
      });
      return;
    }
    if (ev.type === 'events_truncated') {
      this.#dropped += 1;
    }
  }

  #pushItem(item: TimelineItem): number {
    if (this.#items.length >= MAX_LIVE_TIMELINE_ITEMS) {
      this.#items.shift();
      this.#dropped += 1;
      for (const [callId, idx] of this.#openToolsByCallId) {
        if (idx === 0) this.#openToolsByCallId.delete(callId);
        else this.#openToolsByCallId.set(callId, idx - 1);
      }
    }
    this.#items.push(item);
    return this.#items.length - 1;
  }

  snapshot(): TaskTimelineSnapshot | undefined {
    if (!this.#hasActivity) return undefined;
    return {
      taskId: this.#taskId,
      items: [...this.#items],
      gaps: [],
      dropped: this.#dropped,
      capacity: MAX_LIVE_TIMELINE_ITEMS,
    };
  }
}

/** Reads buffered live events of an already-terminal task from `server.tasks.events` into `TodoProgress`. */
export async function readTerminalTodoProgress(
  events: ByokServer['tasks']['events'] | undefined,
  taskId: string,
): Promise<TodoProgress | undefined> {
  if (!events) return undefined;
  const fold = new LiveTimelineFold(taskId);
  const abort = new AbortController();
  try {
    for await (const entry of events(taskId, { signal: abort.signal })) {
      fold.apply(entry.cursor, entry.event);
    }
  } catch {
    return undefined;
  }
  const snapshot = fold.snapshot();
  return snapshot === undefined ? undefined : todoProgress(snapshot);
}

/** The pending approvals of a folded timeline: the one rule the card summary and the per-Bot count share. */
export function pendingApprovals(approvals: TaskApprovalSnapshot | null | undefined): TaskApprovalSnapshot['items'] {
  return approvals?.items.filter(item => item.status === 'pending') ?? [];
}

/**
 * The pending approvals one can decide by id, for an inline approval card. `toolOf` names the Host MCP tool an approval
 * asks for; it is passed in so this view module imports nothing from the Host's permission code (nsh-app reads its types).
 */
export function inlineApprovals(
  approvals: TaskApprovalSnapshot | null | undefined,
  toolOf: (summary: string) => InlineApproval['tool'],
): InlineApproval[] {
  return pendingApprovals(approvals).flatMap(item => {
    if (item.approvalId === undefined) return [];
    const tool = item.summary === undefined ? undefined : toolOf(item.summary);
    return [{
      approvalId: item.approvalId,
      undoability: 'unknown',
      ...(item.summary === undefined ? {} : { summary: item.summary }),
      ...(tool === undefined ? {} : { tool }),
    }];
  });
}

/** The task's start and end times from its server record: the offer time and the write-once terminal time. */
export function taskTimes(task: Pick<TaskRecord, 'createdAt' | 'terminalAt'> | undefined): Pick<ActivityCard, 'startedAt' | 'endedAt'> {
  if (!task) return {};
  return { startedAt: Date.parse(task.createdAt), ...(task.terminalAt === undefined ? {} : { endedAt: Date.parse(task.terminalAt) }) };
}

export function activityCard(
  taskId: string,
  timelineSnapshot: TaskTimelineSnapshot | undefined,
  approvalsSnapshot: TaskApprovalSnapshot | undefined,
  owner?: TaskOwner,
  times: Pick<ActivityCard, 'startedAt' | 'endedAt'> = {},
): ActivityCard {
  const timeline = timelineSnapshot ?? null;
  const approvals = approvalsSnapshot ?? null;
  let tools = 0;
  let failures = 0;
  let activeTool: string | undefined;
  for (const item of timeline?.items ?? []) {
    if (item.kind === 'error') failures += 1;
    if (item.kind !== 'tool') continue;
    tools += 1;
    if (item.state === 'output-error') failures += 1;
    if (item.state === 'input-available') activeTool = item.tool;
  }
  return {
    taskId,
    ...owner,
    ...times,
    timeline,
    approvals,
    summary: {
      tools,
      ...(activeTool === undefined ? {} : { activeTool }),
      failures,
      pendingApprovals: pendingApprovals(approvals).length,
    },
  };
}
