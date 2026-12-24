import type { AgentEvent } from '../runtime-contract/types.js';
import { BufferedToolUse } from './buffered-tool-use.js';
import { accumulateUsage, mcpCallToolResultOutput, objectRecord as record, projectProviderContext } from './shared-rules.js';

type Usage = Extract<AgentEvent, { type: 'usage' }>;
type Emit = (event: AgentEvent) => void;
type McpIdentity = { server: string; tool: string };

/** Convert OAR's normalized `ToolOutputPart[]` back to MCP `CallToolResult.content` items. */
function normalizeOarToolContent(content: unknown): unknown[] {
  if (!Array.isArray(content)) return [];
  return content.map((item) => {
    const part = record(item);
    if (part === undefined) return item;
    if (part.type === 'image' && typeof part.data === 'string' && typeof part.mediaType === 'string') {
      return { type: 'image', data: part.data, mimeType: part.mediaType };
    }
    if (part.type === 'other' && Object.hasOwn(part, 'value')) {
      return part.value;
    }
    return item;
  });
}

function unwrapAcpContentItems(items: readonly unknown[]): unknown[] {
  return items.map((item) => {
    const wrapper = record(item);
    return wrapper?.type === 'content' && record(wrapper.content) !== undefined ? wrapper.content : item;
  });
}

function unwrapGrokMcpRawOutput(
  rawOutput: Record<string, unknown> | undefined,
): { readonly content: unknown[]; readonly structuredContent?: unknown; readonly isError: boolean } | undefined {
  if (rawOutput?.type !== 'MCP') return undefined;
  const out = record(rawOutput.output);
  if (out === undefined) return undefined;
  if (Object.hasOwn(out, 'Error')) {
    const err = out.Error;
    const text = typeof err === 'string' ? err : JSON.stringify(err);
    return { content: text === undefined ? [] : [{ type: 'text', text }], isError: true };
  }
  if (!Object.hasOwn(out, 'OkayOutput')) return undefined;
  const ok = out.OkayOutput;
  const okRecord = record(ok);
  if (okRecord !== undefined && (Array.isArray(okRecord.content) || okRecord.structuredContent !== undefined)) {
    return {
      content: Array.isArray(okRecord.content) ? okRecord.content : [],
      ...(okRecord.structuredContent === undefined ? {} : { structuredContent: okRecord.structuredContent }),
      isError: okRecord.isError === true,
    };
  }
  if (Array.isArray(ok)) return { content: unwrapAcpContentItems(ok), isError: false };
  if (typeof ok === 'string') return { content: [{ type: 'text', text: ok }], isError: false };
  return { content: [{ type: 'text', text: JSON.stringify(ok) }], ...(okRecord === undefined ? {} : { structuredContent: okRecord }), isError: false };
}

function projectAcpToolResult(
  event: Record<string, unknown>,
  update: Record<string, unknown> | undefined,
  mcp: McpIdentity | undefined,
): { output: Record<string, unknown>; isError: boolean | undefined } {
  const rawOutput = record(update?.rawOutput);
  const { status } = update ?? {};
  const grokMcp = mcp === undefined ? undefined : unwrapGrokMcpRawOutput(rawOutput);
  const failed = event.result === 'failed' || status === 'failed' || status === 'cancelled' || rawOutput?.isError === true || grokMcp?.isError === true;
  const completed = event.result === 'ok' || status === 'completed' || grokMcp?.isError === false;
  const isError = failed ? true : completed ? false : undefined;
  if (mcp === undefined) {
    return {
      output: { ...(event.content === undefined ? {} : { content: event.content }), ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }) },
      isError,
    };
  }
  if (grokMcp !== undefined) {
    return { output: mcpCallToolResultOutput(grokMcp.content, grokMcp.structuredContent), isError };
  }

  const rawIsCallResult = rawOutput !== undefined
    && (Array.isArray(rawOutput.content) || rawOutput.structuredContent !== undefined);
  let content: unknown[];
  if (rawIsCallResult && Array.isArray(rawOutput.content)) {
    content = rawOutput.content;
  } else if (Array.isArray(update?.content)) {
    content = unwrapAcpContentItems(update.content);
  } else if (Array.isArray(update?.rawOutput)) {
    content = unwrapAcpContentItems(update.rawOutput);
  } else if (typeof update?.rawOutput === 'string') {
    content = [{ type: 'text', text: update.rawOutput }];
  } else {
    content = normalizeOarToolContent(event.content);
  }

  const structuredContent = rawIsCallResult ? rawOutput.structuredContent : undefined;
  return {
    output: mcpCallToolResultOutput(content, structuredContent),
    isError,
  };
}

export class AcpTurnBuffer {
  private text = '';
  private readonly tools = new Map<string, { tool: string; mcp?: McpIdentity }>();
  private readonly buffered = new BufferedToolUse();
  private billed?: Record<string, unknown>;
  private pending?: Usage;

  constructor(readonly agentPath: readonly string[] = []) {}

  consume(events: readonly unknown[], update: Record<string, unknown> | undefined, emit: Emit, options: {
    readonly input?: (tool: string, raw: Record<string, unknown>) => Record<string, unknown>;
    readonly mcp?: (tool: string, rawInput?: Record<string, unknown>) => McpIdentity | undefined;
    readonly normalizeToolCall?: (tool: string, rawInput: Record<string, unknown> | undefined) => { readonly mcp?: McpIdentity; readonly input?: Record<string, unknown> } | undefined;
    readonly draft?: (text: string) => void;
    readonly qualifyId?: (id: string) => string;
    readonly streamText?: boolean;
    readonly rawNonMcpResult?: boolean;
    readonly byokChildPath?: (childId: string) => readonly string[];
  } = {}): Record<string, unknown> | undefined {
    const at = this.attribution;
    const qualify = options.qualifyId ?? ((id: string) => at.agentPath === undefined ? id : JSON.stringify([at.agentPath, id]));
    const updateId = typeof update?.toolCallId === 'string' ? qualify(update.toolCallId) : undefined;
    const observe = () => {
      if (updateId === undefined) return;
      const raw = record(update?.rawInput);
      const tracked = this.tools.get(updateId);
      const tool = tracked?.tool;
      const normalized = tool === undefined ? undefined : options.normalizeToolCall?.(tool, raw);
      if (tracked !== undefined && tracked.mcp === undefined && normalized?.mcp !== undefined) tracked.mcp = normalized.mcp;
      const baseInput = normalized?.input ?? raw;
      const input = baseInput === undefined || tool === undefined || options.input === undefined ? baseInput : options.input(tool, baseInput);
      this.buffered.observe(updateId, input, update?.rawInput !== undefined, events.some(value => record(value)?.kind === 'tool_call_input') || ['in_progress', 'completed', 'failed', 'cancelled'].includes(String(update?.status)), emit);
    };
    if (!events.some(value => record(value)?.kind === 'tool_call_ended')) observe();
    let ended: Record<string, unknown> | undefined;
    for (const value of events) {
      const event = record(value);
      switch (event?.kind) {
        case 'text_delta':
          if (typeof event.text !== 'string') break;
          if (options.streamText) {
            if (event.text.length > 0) {
              const textAt = typeof event.byokChildId === 'string' && options.byokChildPath !== undefined
                ? { agentPath: [...options.byokChildPath(event.byokChildId)] }
                : at;
              emit({ type: 'progress', text: event.text, ...textAt });
            }
          } else {
            this.text += event.text;
            options.draft?.(event.text);
          }
          break;
        case 'tool_call_started': {
          if (typeof event.callId !== 'string' || typeof event.tool !== 'string') break;
          this.flushText(emit);
          const toolCallId = qualify(event.callId);
          const rawInput = updateId === toolCallId ? record(update?.rawInput) : undefined;
          const normalized = options.normalizeToolCall?.(event.tool, rawInput);
          const mcp = normalized?.mcp ?? options.mcp?.(event.tool, rawInput);
          this.tools.set(toolCallId, { tool: event.tool, ...(mcp === undefined ? {} : { mcp }) });
          this.buffered.start({ type: 'tool_use', tool: event.tool, toolCallId, ...at, ...(mcp === undefined ? {} : { mcp }) });
          observe();
          break;
        }
        case 'tool_call_ended': {
          if (typeof event.callId !== 'string') break;
          this.flushText(emit);
          observe();
          const toolCallId = qualify(event.callId);
          const tracked = this.tools.get(toolCallId);
          if (options.rawNonMcpResult && tracked === undefined) break;
          const tool = tracked?.tool ?? 'tool';
          this.buffered.finish(toolCallId, emit);
          this.tools.delete(toolCallId);
          const mcp = tracked?.mcp ?? options.mcp?.(tool);
          if (options.rawNonMcpResult && mcp === undefined) {
            emit({
              type: 'tool_result', tool, toolCallId, ...at, output: event.content,
              ...(event.result === 'failed' ? { isError: true } : {}),
            });
            break;
          }
          const { output, isError } = projectAcpToolResult(event, updateId === toolCallId ? update : undefined, mcp);
          emit({
            type: 'tool_result', tool, toolCallId, ...at, output,
            ...(mcp === undefined ? {} : { mcp }),
            ...(isError === undefined ? {} : { isError }),
          });
          break;
        }
        case 'usage':
          if (options.streamText) {
            const report = record(event.usage);
            const tokens = record(report?.tokens);
            const context = record(report?.context);
            const usage: Usage = {
              type: 'usage',
              ...(typeof tokens?.input === 'number' ? { inputTokens: tokens.input } : {}),
              ...(typeof tokens?.output === 'number' ? { outputTokens: tokens.output } : {}),
              ...(typeof context?.tokens === 'number' ? { contextTokens: context.tokens } : {}),
              ...(typeof context?.contextWindow === 'number' ? { contextWindow: context.contextWindow } : {}),
            };
            if (Object.keys(usage).length > 1) emit({ ...usage, ...at });
          } else {
            this.usage(record(event.usage));
          }
          break;
        case 'turn_ended':
          ended = record(event.outcome) ?? {};
          break;
      }
    }
    return ended;
  }

  flushText(emit: Emit): void {
    if (this.text.length === 0) return;
    emit({ type: 'progress', text: this.text, ...this.attribution });
    this.text = '';
  }

  end(emit: Emit, interrupted: boolean): void {
    this.flushText(emit);
    for (const [toolCallId, tracked] of this.tools) {
      this.buffered.finish(toolCallId, emit);
      if (tracked.mcp !== undefined) {
        emit({
          type: 'tool_result', tool: tracked.tool, toolCallId, ...this.attribution,
          mcp: tracked.mcp,
          isError: true,
          output: mcpCallToolResultOutput(undefined),
        });
        continue;
      }
      emit({
        type: 'tool_result', tool: tracked.tool, toolCallId, ...this.attribution,
        output: { status: interrupted ? 'interrupted' : 'ended', reason: 'closed at turn end; runtime did not report the call ended' },
      });
    }
    this.tools.clear();
  }

  takePendingUsage(): Usage | undefined {
    const usage = this.pending;
    this.pending = undefined;
    return usage;
  }

  flushUsage(emit: Emit): void {
    const usage = this.takePendingUsage();
    if (usage !== undefined) emit(usage);
  }

  private get attribution(): { agentPath?: string[] } {
    return this.agentPath.length === 0 ? {} : { agentPath: [...this.agentPath] };
  }

  /** A child completion reports this turn alone, independently of cumulative context updates. */
  addTurnTokens(tokens: Record<string, unknown>): void {
    const next: Usage = { ...(this.pending ?? { type: 'usage' }) };
    if (accumulateUsage(next, tokens, undefined)) this.pending = { ...next, ...this.attribution };
  }

  private usage(report: Record<string, unknown> | undefined): void {
    if (report === undefined) return;
    const next: Usage = { ...(this.pending ?? { type: 'usage' }) };
    projectProviderContext(next, record(report.context));
    const tokens = accumulateUsage(next, record(report.tokens), this.billed);
    if (tokens !== undefined) this.billed = tokens;
    if (Object.keys(next).length > 1) this.pending = { ...next, ...this.attribution };
  }
}

/** ACP puts separate conversations in sessionId, and verifies the parent in session_linked. */
export class AcpChildTurns {
  private readonly paths = new Map<string, readonly string[]>();
  private readonly turns = new Map<string, AcpTurnBuffer>();
  private readonly tasks = new Map<string, readonly string[]>();

  constructor(private rootId: string) {}

  route(sessionId: string, agentPath: readonly string[], events: readonly unknown[], root: unknown): readonly string[] | undefined {
    if (root === true) this.rootId = sessionId;
    this.link(events);
    if (root === false && agentPath.length === 0) return this.paths.get(sessionId);
    return this.path(sessionId, agentPath);
  }

  private path(sessionId: string, agentPath: readonly string[]): readonly string[] | undefined {
    if (agentPath.length > 0) return agentPath;
    return sessionId === this.rootId ? [] : this.paths.get(sessionId);
  }

  childPath(sessionId: string): readonly string[] {
    return this.paths.get(sessionId) ?? [sessionId];
  }

  buffer(sessionId: string, path: readonly string[]): AcpTurnBuffer {
    const key = JSON.stringify([sessionId, path]);
    let turn = this.turns.get(key);
    if (turn === undefined) {
      turn = new AcpTurnBuffer(path);
      this.turns.set(key, turn);
    }
    return turn;
  }

  private link(events: readonly unknown[]): void {
    for (const value of events) {
      const event = record(value);
      if (event?.kind !== 'session_linked' || typeof event.parent !== 'string' || typeof event.child !== 'string' || event.child === this.rootId) continue;
      const parent = this.path(event.parent, []);
      if (parent !== undefined && !parent.includes(event.child) && !this.paths.has(event.child)) {
        this.paths.set(event.child, [...parent, event.child]);
      }
    }
  }

  lifecycle(sessionId: string, path: readonly string[], events: readonly unknown[], emit: Emit): void {
    for (const value of events) {
      const event = record(value);
      if (typeof event?.taskId !== 'string' || event.taskId.length === 0) continue;
      const key = JSON.stringify([sessionId, path, event.taskId]);
      if (event.kind === 'task_started' && event.taskType === 'agent' && !this.tasks.has(key)) {
        const childPath = typeof event.childSessionId === 'string' ? this.paths.get(event.childSessionId) : undefined;
        const agentPath = childPath ?? [...path, typeof event.childSessionId === 'string' && event.childSessionId !== '' ? event.childSessionId : event.taskId];
        this.tasks.set(key, agentPath);
        emit({ type: 'subagent_start', agentPath: [...agentPath] });
      } else if (event.kind === 'task_ended') {
        const agentPath = this.tasks.get(key);
        if (agentPath === undefined) continue;
        this.tasks.delete(key);
        for (const turn of this.turns.values()) {
          if (turn.agentPath.length !== agentPath.length || !turn.agentPath.every((part, index) => part === agentPath[index])) continue;
          turn.end(emit, event.status === 'stopped');
          turn.flushUsage(emit);
        }
        emit({ type: 'subagent_end', agentPath: [...agentPath] });
      }
    }
  }

  flush(emit: Emit): void {
    for (const turn of this.turns.values()) {
      turn.flushText(emit);
      turn.flushUsage(emit);
    }
  }
}
