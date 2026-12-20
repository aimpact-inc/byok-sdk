import { AcpChildTurns, AcpTurnBuffer } from '../acp-turn-buffer.js';
import { toAcpTurnOutcome, type AcpTurnOutcome } from '../acp-dialect.js';
import { objectRecord as record } from '../shared-rules.js';
import type { AgentEvent } from '@byok-sdk/protocol';
import { mcpEventIdentities, resolveAdmittedMcpIdentity, type McpEventIdentities } from '../../mcp/event-identity.js';
import type { AcpRecord } from '../../runtime/acp-session-runtime.js';
import type { McpToolsetToolObservation, MessageDraftDelta } from '../../types.js';

type Usage = Extract<AgentEvent, { type: 'usage' }>;
export type GrokTurnOutcome = AcpTurnOutcome;

/** Projects each ACP conversation independently and tracks SDK/native turns only at the root. */
export class GrokProjection {
  private readonly root = new AcpTurnBuffer();
  private readonly childCompletions = new Set<string>();
  private readonly children: AcpChildTurns;
  private readonly identities: McpEventIdentities;
  private readonly observation?: McpToolsetToolObservation;
  private sdkTurn?: { readonly inputId: string; drained: boolean };
  private grokTurn = false;
  private closedGrokTurns = 0;
  private sdkPrompt?: { id: string; superseded: boolean };

  constructor(rootSessionId: string, observation?: McpToolsetToolObservation, servers?: Readonly<Record<string, unknown>>) {
    this.children = new AcpChildTurns(rootSessionId);
    this.observation = observation;
    this.identities = mcpEventIdentities(observation, servers, 'grok');
  }

  beginSdkTurn(inputId: string): void { this.sdkTurn = { inputId, drained: false }; this.sdkPrompt = undefined; }
  endSdkTurn(): void { this.sdkTurn = undefined; this.sdkPrompt = undefined; }
  get sdkPromptSuperseded(): boolean { return this.sdkPrompt?.superseded === true; }
  get grokTurnOpen(): boolean { return this.grokTurn; }
  get grokTurnsClosed(): number { return this.closedGrokTurns; }

  private normalizeToolCall = (tool: string, raw: Record<string, unknown> | undefined) => {
    if ((tool !== 'use_tool' && tool !== 'CallMcpTool') || raw === undefined) return undefined;
    const mcp = resolveAdmittedMcpIdentity(this.observation, raw.server ?? raw.server_name, raw.tool ?? raw.tool_name);
    if (mcp === undefined) return undefined;
    const args = record(raw.arguments);
    return { mcp, ...(args === undefined ? {} : { input: args }) };
  };

  consume(input: AcpRecord, emit: (event: AgentEvent | MessageDraftDelta) => void, outcome: (turn: GrokTurnOutcome) => void): void {
    const request = input.kind === 'request' ? record(input.body) : undefined;
    if (request?.kind === 'prompt' && Array.isArray(request.carries) && this.sdkTurn !== undefined && request.carries.includes(this.sdkTurn.inputId)) this.sdkTurn.drained = true;
    if (input.kind !== 'frame') return;
    const body = record(input.body);
    const events = body?.events;
    if (!Array.isArray(events)) return;
    const path = this.children.route(input.sessionId, input.agentPath, events, body?.byokRoot);
    if (path === undefined) return;
    const update = record(record(body?.native)?.update);
    const mcpOptions = { mcp: (tool: string) => this.identities.get(tool), normalizeToolCall: this.normalizeToolCall };
    if (path.length > 0) {
      const child = this.children.buffer(input.sessionId, path);
      const ended = child.consume(events, update, emit, mcpOptions);
      if (body?.type === '_x.ai/session_notification' && update?.sessionUpdate === 'turn_completed'
        && typeof update.prompt_id === 'string' && update.prompt_id) {
        const meta = record(record(body.native)?._meta);
        const usage = record(update.usage);
        // A resumed child may reuse its prompt id. Only the native event id identifies a delivery.
        if (usage && typeof meta?.eventId === 'string' && meta.eventId && meta.isReplay !== true) {
          const key = JSON.stringify([input.sessionId, meta.eventId]);
          if (!this.childCompletions.has(key)) {
            this.childCompletions.add(key);
            child.addTurnTokens({ input: usage.inputTokens, output: usage.outputTokens,
              cacheRead: usage.cachedReadTokens, reasoning: usage.reasoningTokens });
          }
        }
      }
      if (ended !== undefined) { child.end(emit, ended.kind === 'aborted'); child.flushUsage(emit); }
      this.children.lifecycle(input.sessionId, path, events, emit);
      return;
    }
    this.observeRunning(body, events);
    const ended = this.root.consume(events, update, emit, {
      ...mcpOptions,
      draft: text => emit({ type: 'message_draft_delta', text, startsMessage: false }),
    });
    this.children.lifecycle(input.sessionId, path, events, emit);
    let afterEnd = false;
    let grokTurnAfterEnd = false;
    for (const value of events) {
      const event = record(value);
      if (event?.kind === 'turn_ended') afterEnd = true;
      if (event?.kind !== 'turn_active' || event.inputId !== undefined) continue;
      if (afterEnd) grokTurnAfterEnd = true;
      else if (this.sdkTurn?.drained !== true) this.grokTurn = true;
    }
    if (ended !== undefined) this.endTurn(ended, emit, outcome);
    if (grokTurnAfterEnd) this.grokTurn = true;
  }

  private observeRunning(body: Record<string, unknown> | undefined, events: readonly unknown[]): void {
    if (this.sdkTurn === undefined || body?.type !== '_x.ai/queue/changed') return;
    if (record(record(body.native)?._meta)?.isReplay === true) return;
    const running = record(body.native)?.runningPromptId;
    const id = typeof running === 'string' ? running : '';
    const sdkStart = events.some((value) => {
      const event = record(value);
      return event?.kind === 'turn_active' && (event.inputId === this.sdkTurn!.inputId || (event.inputId === undefined && this.sdkTurn!.drained));
    });
    if (sdkStart && id !== '') this.sdkPrompt = { id, superseded: false };
    else if (this.sdkPrompt !== undefined && id !== this.sdkPrompt.id) this.sdkPrompt.superseded = true;
  }

  private endTurn(turn: Record<string, unknown>, emit: (event: AgentEvent) => void, outcome: (turn: GrokTurnOutcome) => void): void {
    this.root.end(emit, turn.kind === 'aborted');
    this.children.flush(emit);
    if (this.grokTurn) {
      this.grokTurn = false;
      this.closedGrokTurns += 1;
      return;
    }
    this.root.flushUsage(emit);
    outcome(toAcpTurnOutcome(turn, 'grok'));
  }

  takePendingUsage(): Usage | undefined { return this.root.takePendingUsage(); }
  flushChildren(emit: (event: AgentEvent) => void): void { this.children.flush(emit); }
}
