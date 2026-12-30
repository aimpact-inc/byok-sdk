import { BASE_CONTENT_TYPES as contentTypes, mcpCallToolResultOutput, objectRecord as record, projectedServiceTier } from '../shared-rules.js';
import path from 'node:path';
import type { AgentEvent } from '@byok-sdk/runtime';
import type { HarnessTodoTool } from '@byok-sdk/runtime/internal';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import type { MessageDraftDelta } from '@byok-sdk/runtime';

/** Structural SPI: complete kernel records enter here from the published npm OAR Codex session. */
export interface CodexRecord {
  readonly seq: number;
  readonly sessionId: string;
  readonly agentPath: readonly string[];
  readonly kind: string;
  readonly body: unknown;
}
type CodexEvent = AgentEvent | MessageDraftDelta;
interface StreamState {
  /** Highest seq projected; a record at or below it is delivered only from `unfinished`. */
  projected: number;
  /**
   * Projected records whose events are not all delivered, by seq: a failed consumer resumes at `next`.
   * Bounded in practice: a consumer failure halts the adapter (`CodexSession.record`), so no later record arrives to add an entry.
   */
  readonly unfinished: Map<number, { readonly events: readonly CodexEvent[]; next: number }>;
  readonly active: Map<string, { tool: string; toolCallId: string; agentPath?: string[]; mcp?: { server: string; tool: string } }>;
  lastUsage?: Extract<AgentEvent, { type: 'usage' }>;
  activeTurnId?: string;
  baseline: Record<string, unknown> | null;
  zeroBaseline: boolean;
  latestTotals?: Record<string, unknown>;
  /** The agentMessage item whose non-blank delta last started a draft. */
  draftItem?: unknown;
}
const failure = (reason: string) =>
  new RuntimeExecutionFailure({
    phase: 'run',
    retry: 'non-retryable',
    reason,
  });
const UPDATE_PLAN_TOOL: HarnessTodoTool = 'update_plan';

function projectPlanStepStatus(status: unknown): 'pending' | 'in_progress' | 'completed' | undefined {
  switch (status) {
    case 'pending': return 'pending';
    case 'inProgress': return 'in_progress';
    case 'completed': return 'completed';
    default: return undefined;
  }
}

/**
 * Codex app-server v2 reports accepted `update_plan` calls via `turn/plan/updated` with camelCase step statuses
 * (`TurnPlanStepStatus`). Translate to `update_plan`'s snake_case tool-input shape for `todoProgress`.
 */
function projectTurnPlan(
  params: Record<string, unknown>,
): { readonly explanation?: string; readonly plan: readonly { readonly step: string; readonly status: 'pending' | 'in_progress' | 'completed' }[] } | undefined {
  if (!Array.isArray(params.plan)) return undefined;
  const plan: Array<{ readonly step: string; readonly status: 'pending' | 'in_progress' | 'completed' }> = [];
  for (const entry of params.plan) {
    const row = record(entry);
    const status = projectPlanStepStatus(row?.status);
    if (typeof row?.step !== 'string' || status === undefined) return undefined;
    plan.push({ step: row.step, status });
  }
  return typeof params.explanation === 'string'
    ? { explanation: params.explanation, plan }
    : { plan };
}

const idOf = (item: Record<string, unknown>): string => {
  if (typeof item.id !== 'string' || item.id.trim().length === 0)
    throw failure('codex tool item had no authoritative tool call id');
  return item.id;
};

/** Each stream object is a separate record identity; seq and derived ordinal are local to it. */
export class CodexProjection {
  private readonly streams = new WeakMap<object, StreamState>();
  constructor(
    private readonly workspaceDir: string,
    private readonly rootThreadId: string,
    private readonly fresh = true,
  ) {}

  consume(
    stream: object,
    input: CodexRecord,
    emit: (event: CodexEvent) => void,
  ): void {
    let state = this.streams.get(stream);
    if (!state) {
      state = {
        projected: -1,
        unfinished: new Map(),
        active: new Map(),
        baseline: this.fresh ? {} : null,
        zeroBaseline: this.fresh,
      };
      this.streams.set(stream, state);
    }
    // Records arrive in seq order, so a seq at or below `projected` was projected;
    // only records a failed consumer left unfinished keep their events.
    let pending = state.unfinished.get(input.seq);
    if (pending === undefined) {
      if (input.seq <= state.projected) return;
      pending = { events: this.project(state, input), next: 0 };
      state.projected = input.seq;
      state.unfinished.set(input.seq, pending);
    }
    for (; pending.next < pending.events.length; pending.next += 1) {
      emit(pending.events[pending.next]!); // a failed required consumer propagates; already-delivered ordinals are not replayed.
    }
    state.unfinished.delete(input.seq);
  }

  /** A transport close cannot invent a turn outcome, but must retain observed metering. */
  takePendingUsage(stream: object): Extract<AgentEvent, { type: 'usage' }> | undefined {
    const state = this.streams.get(stream);
    const usage = state?.lastUsage;
    if (state) delete state.lastUsage;
    return usage;
  }

  private project(
    state: StreamState,
    input: CodexRecord,
  ): readonly CodexEvent[] {
    const body = record(input.body);
    if (input.kind !== 'frame' || body === undefined) return [];
    const params = record(body.native) ?? {};
    const method = body.type;
    const sessionId =
      typeof params.threadId === 'string' ? params.threadId : input.sessionId;
    const isRoot = input.agentPath.length === 0 && sessionId === this.rootThreadId;
    if (
      method === 'thread/start'
      || method === 'thread/resume'
      || method === 'thread/fork'
      || method === 'thread/settings/updated'
    ) {
      const tier = isRoot ? projectedServiceTier(body.events) : undefined;
      return tier === undefined ? [] : [tier];
    }
    // Child terminal/usage/plan belong to the child thread, not the parent task; child tool identities are qualified below.
    if (
      !isRoot &&
      (method === 'turn/completed' ||
        method === 'thread/tokenUsage/updated' ||
        method === 'turn/plan/updated' ||
        method === 'error')
    )
      return [];
    if (method === 'turn/started' && isRoot) {
      const turnId = record(params.turn)?.id;
      if (typeof turnId === 'string') state.activeTurnId = turnId;
      return [];
    }
    if (isRoot && typeof params.turnId === 'string' && state.activeTurnId !== undefined && params.turnId !== state.activeTurnId) return [];
    const attribution = input.agentPath.length > 0 ? { agentPath: [...input.agentPath] } : !isRoot ? { agentPath: [sessionId] } : {};
    if (method === 'item/agentMessage/delta') {
      if (!isRoot || typeof params.delta !== 'string') return [];
      const startsMessage = params.itemId !== state.draftItem && params.delta.trim() !== '';
      if (startsMessage) state.draftItem = params.itemId;
      return [{ type: 'message_draft_delta', text: params.delta, startsMessage }];
    }
    if (method === 'turn/plan/updated') {
      const planInput = projectTurnPlan(params);
      if (planInput === undefined) return [];
      const toolCallId = `codex:${UPDATE_PLAN_TOOL}:${input.seq}`;
      return [
        { type: 'tool_use', tool: UPDATE_PLAN_TOOL, toolCallId, input: planInput },
        { type: 'tool_result', tool: UPDATE_PLAN_TOOL, toolCallId, isError: false, output: { status: 'completed' } },
      ];
    }
    if (method === 'thread/tokenUsage/updated') {
      // total is thread-cumulative; a boundary delta includes every model call in this turn.
      // Fresh threads have a known zero baseline; resume needs an observed baseline, never a fabricated zero.
      const tokenUsage = record(params.tokenUsage);
      const contextTokens = record(tokenUsage?.last)?.totalTokens;
      const contextWindow = tokenUsage?.modelContextWindow;
      const context: Extract<AgentEvent, { type: 'usage' }> = { type: 'usage' };
      if (typeof contextTokens === 'number' && Number.isSafeInteger(contextTokens) && contextTokens >= 0) context.contextTokens = contextTokens;
      if (typeof contextWindow === 'number' && Number.isSafeInteger(contextWindow) && contextWindow > 0) context.contextWindow = contextWindow;
      if (context.contextTokens !== undefined || context.contextWindow !== undefined || state.lastUsage?.contextSource !== undefined) context.contextSource = 'provider';
      const usage = record(tokenUsage?.total);
      if (!usage) {
        if (state.activeTurnId !== undefined && context.contextSource !== undefined) {
          const { contextTokens: _tokens, contextWindow: _window, contextSource: _source, ...cost } = state.lastUsage ?? { type: 'usage' as const };
          state.lastUsage = { ...cost, ...context };
        }
        return [];
      }
      state.latestTotals = usage;
      if (state.activeTurnId === undefined) {
        state.baseline = usage;
        state.zeroBaseline = false;
        return [];
      }
      const out: Extract<AgentEvent, { type: 'usage' }> = { ...context };
      for (const [native, key] of [
        ['inputTokens', 'inputTokens'],
        ['cachedInputTokens', 'cachedInputTokens'],
        ['outputTokens', 'outputTokens'],
        ['reasoningOutputTokens', 'reasoningTokens'],
      ] as const) {
        const value = usage[native];
        const prior =
          state.baseline?.[native] ?? (state.zeroBaseline ? 0 : undefined);
        if (
          typeof value === 'number' &&
          Number.isInteger(value) &&
          typeof prior === 'number' &&
          Number.isInteger(prior) &&
          value >= prior &&
          prior >= 0
        )
          out[key] = value - prior;
      }
      if (Object.keys(out).length > 1) state.lastUsage = out;
      return []; // the consumer stops at turn_end, so flush the latest usage immediately before it.
    }
    if (method === 'error') {
      // Codex is reconnecting and the turn continues; a real failure arrives without willRetry.
      if (params.willRetry === true) return [];
      const err = record(params.error);
      return [
        {
          type: 'error',
          message:
            typeof err?.message === 'string'
              ? err.message
              : 'codex reported an error',
        },
      ];
    }
    if (method === 'turn/completed') {
      const turn = record(params.turn);
      const status = turn?.status;
      const events: AgentEvent[] = [];
      if (status === 'interrupted') {
        for (const active of state.active.values())
          events.push(
            active.mcp !== undefined || active.tool === 'mcp_tool_call'
              ? {
                  type: 'tool_result',
                  ...active,
                  isError: true,
                  output: mcpCallToolResultOutput(undefined),
                }
              : {
                  type: 'tool_result',
                  ...active,
                  output: {
                    status: 'interrupted',
                    reason:
                      'closed after turn interruption; runtime did not report item completion',
                  },
                },
          );
      }
      state.active.clear();
      if (state.lastUsage) events.push(state.lastUsage);
      delete state.lastUsage;
      if (state.latestTotals) {
        state.baseline = state.latestTotals;
        state.zeroBaseline = false;
      }
      if (status === 'failed') {
        const error = record(turn?.error);
        events.push({
          type: 'error',
          message:
            typeof error?.message === 'string'
              ? error.message
              : 'codex turn failed',
        });
        return events;
      }
      if (status !== 'completed' && status !== 'interrupted')
        throw failure('codex turn ended without an authoritative status');
      events.push({ type: 'turn_end' });
      return events;
    }
    if (method !== 'item/started' && method !== 'item/completed') return [];
    const item = record(params.item);
    if (!item) return [];
    const started = method === 'item/started';
    if (item.type === 'agentMessage')
      return !started && typeof item.text === 'string'
        ? [{ type: 'progress', text: item.text, ...attribution }]
        : [];
    if (item.type === 'error')
      return typeof item.message === 'string'
        ? [{ type: 'error', message: item.message, ...attribution }]
        : [];
    const names: Record<string, string> = {
      commandExecution: 'command_execution',
      fileChange: 'file_change',
      mcpToolCall: 'mcp_tool_call',
      webSearch: 'web_search',
    };
    const tool = typeof item.type === 'string' ? names[item.type] : undefined;
    if (!tool) return [];
    const localId = idOf(item);
    const toolCallId = isRoot
      ? localId
      : JSON.stringify([sessionId, input.agentPath, localId]);
    const activeKey = JSON.stringify([sessionId, input.agentPath, toolCallId]);
    const changes = Array.isArray(item.changes)
      ? item.changes.map((value) => {
          const row = record(value);
          if (!row) return value;
          const nativeKind = record(row.kind);
          return {
            ...row,
            kind: typeof row.kind === 'string' ? row.kind : nativeKind?.type,
            ...(typeof nativeKind?.movePath === 'string'
              ? { movePath: nativeKind.movePath }
              : {}),
          };
        })
      : [];
    const inputValue =
      item.type === 'commandExecution'
        ? { command: item.command }
        : item.type === 'fileChange'
          ? { changes }
          : item.type === 'mcpToolCall'
            ? item.arguments
            : { query: item.query };
    const mcp = item.type === 'mcpToolCall' && typeof item.server === 'string' && item.server.length > 0
      && typeof item.tool === 'string' && item.tool.length > 0 ? { server: item.server, tool: item.tool } : undefined;
    const identity = { ...attribution, ...(mcp === undefined ? {} : { mcp }) };
    if (started) {
      state.active.set(activeKey, { tool, toolCallId, ...identity });
      return [{ type: 'tool_use', tool, toolCallId, ...(inputValue === undefined ? {} : { input: inputValue }), ...identity }];
    }
    state.active.delete(activeKey);
    if (item.type === 'mcpToolCall') {
      const result = record(item.result);
      const content = Array.isArray(result?.content) ? result.content : undefined;
      const structuredContent =
        result?.structuredContent !== undefined && result.structuredContent !== null
          ? result.structuredContent
          : undefined;
      const hasPayload = content !== undefined || structuredContent !== undefined;
      const isError = item.status !== 'completed'
        || (item.error !== undefined && item.error !== null)
        || result?.isError === true
        || !hasPayload;
      return [{
        type: 'tool_result',
        tool,
        toolCallId,
        output: mcpCallToolResultOutput(content, structuredContent),
        isError,
        ...identity,
      }];
    }
    const output =
      item.type === 'commandExecution'
        ? {
            command: item.command,
            aggregatedOutput: item.aggregatedOutput,
            exitCode: item.exitCode,
            status: item.status,
          }
        : item.type === 'fileChange'
          ? { changes, status: item.status }
          : { query: item.query, status: item.status };
    // Codex says that a call was refused, so nothing ran and no file changed. Any other result keeps an unknown outcome.
    const declined = item.status === 'declined';
    const events: AgentEvent[] = [
      { type: 'tool_result', tool, toolCallId, output, ...(declined ? { isError: true } : {}), ...identity },
    ];
    if (item.type === 'fileChange' && !declined)
      for (const change of changes) {
        const row = record(change);
        if (typeof row?.path !== 'string' || row.kind === 'delete') continue;
        const target =
          typeof row.movePath === 'string' ? row.movePath : row.path;
        const name = path.relative(this.workspaceDir, target);
        if (!name || name.startsWith('..') || path.isAbsolute(name)) continue;
        events.push({
          type: 'artifact',
          name,
          contentType:
            contentTypes[path.extname(name).toLowerCase()] ??
            'application/octet-stream',
        });
      }
    return events;
  }
}
