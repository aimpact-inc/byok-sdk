/**
 * What the window and the phone show of a running agent: its steps, its to-do list and the tools it asks for. The window
 * imports this file, so it reads no row and knows nothing of the Bots; `live.ts` watches the runs.
 */
import type { LiveOutput } from '@byok-sdk/host';
import type { AgentEventOrUnknown, AgentEventSpill, HarnessTodoTool } from '@byok-sdk/wire';
import type { ToolApprovalView } from '../conversation/card-types.ts';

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
  /** The attempt of the run. The device calls it a task. */
  readonly taskId: string;
  readonly botId?: string;
  /** The turn that the task works for. A turn that runs again gets a new task. */
  readonly turnId?: string;
  /** The position of the turn in its thread, from 1 on. */
  readonly turnOrdinal?: number;
  /** When the device got the task, epoch ms. Absent when the Host has forgotten it. */
  readonly startedAt?: number;
  /** Absent while it runs. */
  readonly endedAt?: number;
  /** `null` when it did nothing yet, and for a task that ended before the app started. */
  readonly timeline: TaskTimelineSnapshot | null;
  /** `null` when it asked for nothing since the app started. */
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

/** A tool that a running agent asked for. */
export interface AskedTool {
  readonly approvalId: string;
  /** Absent when the runtime says nothing about it. */
  readonly summary?: string;
  /** What the owner said here, or `null` while he is asked. */
  readonly answer: { readonly decision: 'approve' | 'reject'; readonly at: number } | null;
}

/** The tools that a task asked for, the oldest first. */
export function approvalSnapshot(taskId: string, asked: readonly AskedTool[]): TaskApprovalSnapshot {
  return {
    taskId,
    dropped: 0,
    items: asked.map(({ approvalId, summary, answer }, index) => ({
      kind: 'approval',
      approvalId,
      firstRevision: index + 1,
      sourceRevisions: [index + 1],
      sourceEnvelopeIds: [],
      ...(summary === undefined ? {} : { summary }),
      ...(answer === null
        ? { lifecycle: 'approval-requested', status: 'pending', correlation: 'unpaired-request' }
        : {
            lifecycle: 'approval-responded',
            status: answer.decision === 'approve' ? 'approved' : 'rejected',
            correlation: 'paired',
            decision: answer.decision,
            resolvedBy: 'host',
            resolvedAt: new Date(answer.at).toISOString(),
          }),
    })),
  };
}

const MAX_LIVE_TIMELINE_ITEMS = 256;

/** The steps of one task, from the output that its device sends while it works. Only the newest ones stay. */
export class LiveTimelineFold {
  readonly #taskId: string;
  readonly #items: TimelineItem[] = [];
  readonly #openToolsByCallId = new Map<string, number>();
  #offset = 0;
  #dropped = 0;

  constructor(taskId: string) {
    this.#taskId = taskId;
  }

  /** Whether a step is new or has changed. Nothing is read of a sealed output. */
  apply(output: LiveOutput): boolean {
    if (output.payload.sealed !== undefined) return false;
    if (output.type === 'task.artifact') {
      const { name, contentType } = output.payload;
      this.#pushItem({ kind: 'artifact', name, contentType, ...this.#keysOf(output.id, 0) });
      return true;
    }
    return output.payload.events.map((event, index) => this.#event(event, output.id, index)).includes(true);
  }

  /** So many outputs were lost, because the app came late or was slow. */
  missed(count: number): void {
    this.#dropped += count;
  }

  #event(event: AgentEventOrUnknown, envelope: string, index: number): boolean {
    if (event.type === 'tool_use' && typeof event.tool === 'string') {
      const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : undefined;
      const position = this.#pushItem({
        kind: 'tool',
        tool: event.tool,
        ...(toolCallId === undefined ? {} : { toolCallId }),
        state: 'input-available',
        ...('input' in event ? { input: event.input } : {}),
        ...(event.spill === undefined ? {} : { inputSpill: event.spill as AgentEventSpill }),
        ...this.#keysOf(envelope, index),
      });
      if (toolCallId !== undefined) this.#openToolsByCallId.set(toolCallId, position);
      return true;
    }
    if (event.type === 'tool_result' && typeof event.tool === 'string') {
      const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : undefined;
      const result = {
        ...('output' in event ? { output: event.output } : {}),
        ...(event.spill === undefined ? {} : { outputSpill: event.spill as AgentEventSpill }),
      };
      const keys = this.#keysOf(envelope, index);
      const position = toolCallId === undefined ? undefined : this.#openToolsByCallId.get(toolCallId);
      const opened = position === undefined ? undefined : this.#items[position];
      if (toolCallId !== undefined && position !== undefined && opened?.kind === 'tool') {
        this.#openToolsByCallId.delete(toolCallId);
        this.#items[position] = {
          ...opened,
          ...result,
          state: event.isError === true ? 'output-error' : event.isError === false ? 'output-available' : 'output-unknown',
          eventKeys: [...opened.eventKeys, ...keys.eventKeys],
        };
      } else {
        this.#pushItem({
          kind: 'tool', tool: event.tool, ...(toolCallId === undefined ? {} : { toolCallId }), state: 'unpaired-result', ...result, ...keys,
        });
      }
      return true;
    }
    if (event.type === 'error' && typeof event.message === 'string') {
      this.#pushItem({ kind: 'error', message: event.message, ...this.#keysOf(envelope, index) });
      return true;
    }
    return false;
  }

  #keysOf(envelope: string, eventIndex: number): Pick<TimelineItem, 'eventKeys' | 'orderKey'> {
    this.#offset += 1;
    return {
      eventKeys: [{ sourceEnvelopeId: envelope, eventIndex }],
      orderKey: { taskId: this.#taskId, revision: 1, offset: this.#offset },
    };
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
    if (this.#items.length === 0 && this.#dropped === 0) return undefined;
    return {
      taskId: this.#taskId,
      items: [...this.#items],
      gaps: [],
      dropped: this.#dropped,
      capacity: MAX_LIVE_TIMELINE_ITEMS,
    };
  }
}

/**
 * A tool that waits for the owner, as a thread shows it. `toolOf` finds the tool that Settings, Permissions knows; the
 * caller gives it, because the window imports this file.
 */
export function toolApproval({ approvalId, summary }: AskedTool, toolOf: (summary: string) => ToolApprovalView['tool']): ToolApprovalView {
  const tool = summary === undefined ? undefined : toolOf(summary);
  return {
    approvalId,
    undoability: 'unknown',
    ...(summary === undefined ? {} : { summary }),
    ...(tool === undefined ? {} : { tool }),
  };
}

/** What {@link activityCard} puts together. Everything but the id can be unknown. */
export interface ActivityFacts extends Pick<ActivityCard, 'taskId' | 'botId' | 'turnId' | 'turnOrdinal' | 'startedAt' | 'endedAt'> {
  readonly timeline?: TaskTimelineSnapshot | undefined;
  readonly approvals?: TaskApprovalSnapshot | undefined;
}

export function activityCard({ timeline, approvals, ...facts }: ActivityFacts): ActivityCard {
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
    ...facts,
    timeline: timeline ?? null,
    approvals: approvals ?? null,
    summary: {
      tools,
      ...(activeTool === undefined ? {} : { activeTool }),
      failures,
      pendingApprovals: approvals?.items.filter(item => item.status === 'pending').length ?? 0,
    },
  };
}
