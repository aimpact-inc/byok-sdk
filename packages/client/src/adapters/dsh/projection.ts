import { accumulateUsage, mcpCallToolResultOutput, objectRecord as record, projectProviderContext } from '../shared-rules.js';
import { AcpChildTurns } from '../acp-turn-buffer.js';
import { toAcpTurnOutcome, type AcpTurnOutcome } from '../acp-dialect.js';
import { BufferedToolUse } from '../buffered-tool-use.js';
import type { AgentEvent } from '../../runtime-contract/types.js';
import type { McpEventIdentities, McpEventIdentity } from '../../mcp/event-identity.js';
import { RuntimeExecutionFailure } from '../../runtime-failure.js';

/** Structural SPI: one complete kernel record of a DSH session. */
export interface DshRecord {
  readonly seq: number;
  readonly sessionId: string;
  readonly agentPath: readonly string[];
  readonly kind: string;
  readonly body: unknown;
}

type Usage = Extract<AgentEvent, { type: 'usage' }>;
type Tokens = { input?: unknown; output?: unknown; reasoning?: unknown; cacheRead?: unknown };
export type DshTurnOutcome = AcpTurnOutcome;

const authority = (reason: string) =>
  new RuntimeExecutionFailure({ phase: 'run', retry: 'non-retryable', reason });

function toolInput(native: unknown): Record<string, unknown> | undefined {
  const nativeData = record(native)?.data;
  if (native === '[redacted]' || nativeData === '[redacted]') return undefined;
  const text = record(nativeData)?.arguments;
  let parsed: unknown;
  try { parsed = typeof text === 'string' ? JSON.parse(text) : undefined; }
  catch { parsed = undefined; }
  if (parsed === '[redacted]') return undefined;
  const input = record(parsed);
  if (input === undefined) throw authority('dsh tool call arguments are not a JSON object');
  return input;
}

function messageText(native: unknown): string {
  const content = record(record(record(native)?.data)?.message)?.content;
  if (!Array.isArray(content)) return '';
  return content.flatMap((block) => {
    const part = record(block);
    return part?.type === 'text' && typeof part.text === 'string' ? [part.text] : [];
  }).join('');
}

/** Projects DSH session records to `AgentEvent`s. */
export class DshProjection {
  private readonly tools = new Map<string, { tool: string; mcp?: McpEventIdentity; agentPath?: string[] }>();
  private readonly buffered = new BufferedToolUse();
  private readonly billed = new Map<string, Tokens>();
  private pending?: Usage;
  private readonly children: AcpChildTurns;

  constructor(rootSessionId: string, private readonly identities?: McpEventIdentities) {
    this.children = new AcpChildTurns(rootSessionId);
  }

  consume(input: DshRecord, emit: (event: AgentEvent) => void, outcome: (turn: DshTurnOutcome) => void): void {
    if (input.kind !== 'frame') return;
    const body = record(input.body);
    const events = body?.events;
    if (!Array.isArray(events)) return;
    const path = this.children.route(input.sessionId, input.agentPath, events, body?.byokRoot);
    const root = path?.length === 0;
    const attribution = path === undefined || root ? {} : { agentPath: [...path] };
    const identify = (id: string) => root ? id : JSON.stringify([input.sessionId, path, id]);
    if (path !== undefined && body?.type === 'session/event:assistant/message') {
      const text = messageText(body.native);
      if (text.length > 0) emit({ type: 'progress', text, ...attribution });
    }
    let ended: Record<string, unknown> | undefined;
    for (const value of events) {
      const event = record(value);
      if (event?.kind === 'usage') {
        this.usage(record(event.usage), JSON.stringify([input.sessionId, path]), root, attribution.agentPath, emit);
        continue;
      }
      if (path === undefined) continue;
      switch (event?.kind) {
        case 'tool_call_started': {
          if (typeof event.callId !== 'string' || typeof event.tool !== 'string') break;
          const callId = identify(event.callId);
          const mcp = this.identities?.get(event.tool);
          this.tools.set(callId, { tool: event.tool, ...(mcp === undefined ? {} : { mcp }), ...attribution });
          const args = toolInput(body?.native);
          this.buffered.start({
            type: 'tool_use', tool: event.tool, toolCallId: callId,
            ...(mcp === undefined ? {} : { mcp }),
            ...(args === undefined ? {} : { input: args }), ...attribution,
          });
          this.buffered.observe(callId, undefined, false, true, emit);
          break;
        }
        case 'tool_call_ended': {
          if (typeof event.callId !== 'string') break;
          const callId = identify(event.callId);
          const tracked = this.tools.get(callId);
          const tool = tracked?.tool ?? 'tool';
          const mcp = tracked?.mcp ?? this.identities?.get(tool);
          this.buffered.finish(callId, emit);
          this.tools.delete(callId);
          const failed = event.result === 'failed';
          const completed = event.result === 'ok' || event.result === 'completed';
          const isError = failed ? true : mcp !== undefined && completed ? false : undefined;
          emit({
            type: 'tool_result', tool, toolCallId: callId, ...attribution,
            ...(mcp === undefined ? {} : { mcp }),
            output: mcp === undefined
              ? { ...(event.content === undefined ? {} : { content: event.content }) }
              : mcpCallToolResultOutput(Array.isArray(event.content) ? event.content : undefined),
            ...(isError === undefined ? {} : { isError }),
          });
          break;
        }
        case 'turn_ended':
          ended = record(event.outcome) ?? {};
          break;
      }
    }
    if (path !== undefined) this.children.lifecycle(input.sessionId, path, events, emit);
    if (root && ended !== undefined) this.endTurn(ended, emit, outcome);
  }

  takePendingUsage(): Usage | undefined {
    const usage = this.pending;
    this.pending = undefined;
    return usage;
  }

  private endTurn(turn: Record<string, unknown>, emit: (event: AgentEvent) => void, outcome: (turn: DshTurnOutcome) => void): void {
    for (const [toolCallId, tracked] of this.tools) {
      this.buffered.finish(toolCallId, emit);
      if (tracked.mcp !== undefined) {
        emit({ type: 'tool_result', ...tracked, toolCallId, isError: true, output: mcpCallToolResultOutput(undefined) });
        continue;
      }
      emit({ type: 'tool_result', ...tracked, toolCallId, output: { status: turn.kind === 'aborted' ? 'interrupted' : 'ended', reason: 'closed at turn end; runtime did not report the call ended' } });
    }
    this.tools.clear();
    const usage = this.takePendingUsage();
    if (usage !== undefined) emit(usage);
    outcome(toAcpTurnOutcome(turn, 'dsh'));
  }

  private usage(report: Record<string, unknown> | undefined, sessionId: string, root: boolean, agentPath: string[] | undefined, emit: (event: AgentEvent) => void): void {
    if (report === undefined) return;
    const next: Usage = { ...(this.pending ?? { type: 'usage' }) };
    projectProviderContext(next, root ? record(report.context) : undefined);
    const baseline = this.billed.get(sessionId);
    const tokens = accumulateUsage(next, record(report.tokens), baseline);
    if (tokens !== undefined) this.billed.set(sessionId, tokens);
    if (agentPath !== undefined) {
      const child: Usage = { type: 'usage' };
      projectProviderContext(child, record(report.context));
      accumulateUsage(child, tokens, baseline);
      if (Object.keys(child).length > 1) emit({ ...child, agentPath });
    }
    if (Object.keys(next).length > 1) this.pending = next;
  }
}
