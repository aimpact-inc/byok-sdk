import { classifyModelProviderHttpError } from '@byok-sdk/core/provider-model';
import type { McpEventIdentities } from '../../mcp/event-identity.js';
import { PREPARED_GATE_REFUSAL_CODES } from './prepared-prompt-frame.js';
import type { AgentEvent } from '../../runtime-contract/types.js';
import { RuntimeExecutionFailure } from '../../runtime-failure.js';
import type { PiRpcMessage } from './rpc-client.js';
import { servedModelName } from '../served-model.js';
import { mcpCallToolResultOutput, objectRecord } from '../shared-rules.js';

function projectPiMcpToolResult(
  msgResult: unknown,
  msgIsError: boolean,
): { output: Record<string, unknown>; isError: boolean } {
  const result = objectRecord(msgResult);
  const details = objectRecord(result?.details);
  let rawContent: unknown[] | undefined;
  if (Array.isArray(details?.rawContent)) rawContent = details.rawContent;
  else if (Array.isArray(result?.content)) rawContent = result.content;
  const rawStructured = result?.structuredContent !== undefined
    ? result.structuredContent
    : details?.structuredContent;
  const structuredContent = rawStructured === null ? undefined : rawStructured;
  const hasPayload = rawContent !== undefined || structuredContent !== undefined;
  const isError = msgIsError || result?.isError === true || details?.isError === true || !hasPayload;
  return {
    output: mcpCallToolResultOutput(rawContent, structuredContent),
    isError,
  };
}

function requireToolCallId(msg: PiRpcMessage): string {
  if (typeof msg.toolCallId === 'string' && msg.toolCallId.trim().length > 0) return msg.toolCallId;
  throw new RuntimeExecutionFailure({
    phase: 'run',
    retry: 'non-retryable',
    reason: `pi ${msg.type} frame had no authoritative tool call id`,
  });
}

function requireToolResultOutcome(msg: PiRpcMessage): boolean {
  if (typeof msg.isError === 'boolean') return msg.isError;
  throw new RuntimeExecutionFailure({
    phase: 'run',
    retry: 'non-retryable',
    reason: 'pi tool_execution_end frame had no authoritative isError outcome',
  });
}

/** A non-negative safe integer, or `undefined` for anything else. */
function usageCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Project one assistant `message_end`'s native `usage` onto the runtime-neutral
 * `usage` event. Every assistant `message_end` produces exactly one event;
 * every other `message_end` (user, tool result, system) produces none.
 *
 * One assistant `message_end` is one provider call, so each event is ONE
 * call's observation — never a running total — and a call is never skipped:
 * a consumer that counts calls (the prepared lane's "initial = first call")
 * must see every one of them, readable or not.
 *
 * `inputTokens` is the provider's WHOLE prompt: `input + cacheRead +
 * cacheWrite`. pi-ai's `usage.input` already has both cache figures
 * subtracted (`parseChunkUsage`: `input = prompt_tokens - cacheRead -
 * cacheWrite`), so reporting `input` alone would make a prompt shrink the
 * moment a prefix cache hit, and a prepared Execution's post-hoc check against
 * its byte bound could then never fire. `cachedInputTokens` is `cacheRead`.
 *
 * `inputTokens` is present only when all three prompt figures are
 * non-negative safe integers; a prompt summed over a missing or malformed
 * figure would be a number nobody reported. When the usage block is absent or
 * unreadable the event still goes out, WITHOUT `inputTokens` (and without any
 * other figure that is unreadable), which is exactly what the prepared lane
 * classifies as `usage_unavailable`.
 */
function mapPiAssistantUsage(msg: PiRpcMessage): Extract<AgentEvent, { type: 'usage' }> | undefined {
  const message = msg.message as { role?: unknown; usage?: unknown; responseModel?: unknown } | undefined;
  if (message === null || typeof message !== 'object' || message.role !== 'assistant') return undefined;
  const usage = (message.usage !== null && typeof message.usage === 'object' ? message.usage : {}) as Record<string, unknown>;
  const input = usageCount(usage.input);
  const cacheRead = usageCount(usage.cacheRead);
  const cacheWrite = usageCount(usage.cacheWrite);
  const summed = input === undefined || cacheRead === undefined || cacheWrite === undefined
    ? undefined
    : input + cacheRead + cacheWrite;
  const inputTokens = summed !== undefined && Number.isSafeInteger(summed) ? summed : undefined;
  const outputTokens = usageCount(usage.output);
  const reasoningTokens = usageCount(usage.reasoning);
  const totalTokens = usageCount(usage.totalTokens);
  // pi-ai's `model` is the requested id; only `responseModel` came from the provider.
  const model = servedModelName(message.responseModel);
  return {
    type: 'usage',
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(inputTokens === undefined || cacheRead === undefined ? {} : { cachedInputTokens: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWriteInputTokens: cacheWrite }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(model === undefined ? {} : { model }),
  };
}

export const PI_MODEL_UNAVAILABLE_REASON = 'requested Pi model is unavailable';

/** Pi's provider streams expose the native error envelope as text. */
export function isPiModelUnavailable(error: unknown): boolean {
  if (typeof error !== 'string') return false;
  const status = /^(?:[^\s]+ API error \()?([1-5]\d{2})\b/u.exec(error)?.[1];
  return classifyModelProviderHttpError(Number(status), error) === 'MODEL_PROVIDER_MODEL_NOT_FOUND';
}

/** Provider failure evidence belongs to the same assistant message as usage. */
export function piAssistantError(msg: PiRpcMessage): string | undefined {
  if (msg.type !== 'message_end') return undefined;
  const message = msg.message as { role?: unknown; stopReason?: unknown; errorMessage?: unknown } | undefined;
  if (message?.role !== 'assistant' || message.stopReason !== 'error') return undefined;
  return typeof message.errorMessage === 'string' && message.errorMessage.length > 0
    ? message.errorMessage : 'pi provider error';
}

/**
 * Map official Pi RPC frames into BYOK's runtime-neutral event contract.
 *
 * `agent_settled` is the only whole-task completion authority. `agent_end`
 * ends one low-level agent run, but pi may still perform retry/compaction or
 * consume queued work before it emits `agent_settled`. Pi's own `turn_end`
 * is even narrower: a tool-using prompt can emit several of them. Mapping
 * either earlier boundary to BYOK `turn_end` would acknowledge the task
 * before the runtime is actually idle.
 *
 * `message_update` is delta-only in this contract. The mapper forwards text
 * deltas and never reads the removed cumulative `message`/`partial` fields.
 *
 * `message_end` of an ASSISTANT message projects that provider call's native
 * usage onto `usage` (see {@link mapPiAssistantUsage}); every other
 * `message_end` is routine bookkeeping. The ordinary lane and the prepared
 * host (`bin/pi-prepared-host.ts`, which runs the same `runRpcMode` loop) both
 * reach this one mapper through `PiSession`.
 */
export function mapPiMessageToAgentEvent(msg: PiRpcMessage, identities?: McpEventIdentities): AgentEvent | undefined {
  switch (msg.type) {
    case 'prepared_run_refused': {
      const valid = typeof msg.code === 'string'
        && PREPARED_GATE_REFUSAL_CODES.some(code => code === msg.code)
        && typeof msg.sequence === 'number' && Number.isSafeInteger(msg.sequence) && msg.sequence >= 2;
      throw new RuntimeExecutionFailure({
        phase: 'run', retry: 'non-retryable',
        reason: valid ? msg.code as string : 'invalid prepared continuation refusal frame',
      });
    }

    // Routine unless it carries a text delta: every other assistant stream
    // step (text/thinking/toolcall start, delta and end) has no event of its
    // own, so it stays in `ROUTINE_PI_EVENT_TYPES` like `message_end`.
    case 'message_update': {
      const delta = msg.assistantMessageEvent as { type?: string; delta?: string } | undefined;
      if (delta?.type === 'text_delta' && typeof delta.delta === 'string') {
        return { type: 'progress', text: delta.delta };
      }
      return undefined;
    }

    case 'tool_execution_start': {
      const toolCallId = requireToolCallId(msg);
      if (typeof msg.toolName !== 'string') return undefined;
      const mcp = identities?.get(msg.toolName);
      return { type: 'tool_use', ...(mcp === undefined ? {} : { mcp }), tool: msg.toolName, input: msg.args, toolCallId };
    }

    case 'tool_execution_end': {
      const toolCallId = requireToolCallId(msg);
      const isError = requireToolResultOutcome(msg);
      if (typeof msg.toolName !== 'string') return undefined;
      const mcp = identities?.get(msg.toolName);
      if (mcp === undefined) {
        return {
          type: 'tool_result',
          tool: msg.toolName,
          output: { result: msg.result },
          toolCallId,
          isError,
        };
      }
      const projected = projectPiMcpToolResult(msg.result, isError);
      return {
        type: 'tool_result',
        mcp,
        tool: msg.toolName,
        output: projected.output,
        toolCallId,
        isError: projected.isError,
      };
    }

    case 'agent_settled':
      if (msg.aborted === true) throw new RuntimeExecutionFailure({
        phase: 'run', retry: 'non-retryable',
        reason: 'pi run aborted before completion',
      });
      return { type: 'turn_end' };

    // Routine unless it ends an assistant message (one provider call); it
    // stays in `ROUTINE_PI_EVENT_TYPES` so a user/tool-result `message_end` is
    // not flagged as unexpected traffic.
    case 'message_end':
      return mapPiAssistantUsage(msg);

    /**
     * `artifact` is NOT a real pi RPC message — pi's own `write` tool only
     * ever surfaces as `tool_execution_start`/`tool_execution_end` (see
     * `docs/tools/write.js` in the installed package), and neither carries
     * enough on its own at the `_end` message (no `path`) for this stateless,
     * one-message-at-a-time mapper to correlate back to a written file
     * without introducing per-toolCallId state. This case exists purely so
     * the `fake-pi.mjs` test/e2e fixture (M1-4 blob-path acceptance run) has
     * a way to simulate "the runtime wrote a file and is reporting it as an
     * artifact" — real pi emits nothing today that reaches this branch, so
     * production traffic through this adapter never takes it. Revisit if a
     * future pi release adds a native artifact-producing message, or if this
     * needs correlating to a real `write` tool call.
     */
    case 'artifact': {
      if (typeof msg.name !== 'string' || typeof msg.contentType !== 'string') return undefined;
      return { type: 'artifact', name: msg.name, contentType: msg.contentType };
    }

    case 'extension_error':
      return { type: 'error', message: typeof msg.error === 'string' ? msg.error : 'pi extension error' };

    // Routine unless the native retry policy is exhausted; a successful retry
    // stays in `ROUTINE_PI_EVENT_TYPES` like `message_end`.
    case 'auto_retry_end':
      if (msg.success === false) {
        return {
          type: 'error',
          message: typeof msg.finalError === 'string' ? msg.finalError : 'pi auto-retry exhausted',
        };
      }
      return undefined;

    // Routine pi session/turn/streaming bookkeeping with no `AgentEvent`
    // equivalent — see `ROUTINE_PI_EVENT_TYPES` below, which mirrors this
    // list so `PiSession`'s unmapped-frame accounting (rpc-client.ts's
    // `recordUnmappedFrame`) can tell "known, expected, silently ignored"
    // apart from "genuinely never seen before" (falls to `default` below).
    case 'agent_start':
    case 'agent_end': // one low-level run; `agent_settled` is BYOK completion
    case 'turn_start':
    case 'turn_end': // pi's own per-LLM-turn boundary, not ours
    case 'message_start':
    case 'bash_execution_update':
    case 'tool_execution_update':
    case 'queue_update':
    case 'compaction_start':
    case 'compaction_end':
    case 'auto_retry_start':
    case 'summarization_retry_scheduled':
    case 'summarization_retry_attempt_start':
    case 'summarization_retry_finished':
    case 'session_info_changed':
    case 'thinking_level_changed':
    case 'entry_appended': // a session-tree entry was persisted
      return undefined;

    default:
      return undefined;
  }
}

/**
 * Pi RPC message types that are routine, expected, and deliberately have no
 * `AgentEvent` equivalent (kept in sync with the switch cases above sharing
 * this comment). Used only for observability: `PiSession`'s event iterator
 * (pi-adapter.ts) calls `PiRpcClient.recordUnmappedFrame` for any message
 * type that maps to `undefined` AND isn't in this set — i.e. traffic nobody
 * has ever told this adapter to expect. That distinction is what makes a
 * regression like a changed completion event
 * self-diagnosing: a warning fires the first time the new/renamed settle
 * event shows up, instead of the daemon just quietly hanging. `default`-only
 * unknowns (a type not listed in the switch at all) are equally "not
 * routine" and get flagged the same way — this set exists so *routine*
 * traffic doesn't also trip that alarm on every single task.
 */
export const ROUTINE_PI_EVENT_TYPES: ReadonlySet<string> = new Set([
  'byok_host_ready',
  'byok_host_diagnostic',
  'agent_start',
  'agent_end',
  'turn_start',
  'turn_end',
  'message_start',
  'message_update',
  'message_end',
  'bash_execution_update',
  'tool_execution_update',
  'queue_update',
  'compaction_start',
  'compaction_end',
  'auto_retry_start',
  'auto_retry_end',
  'summarization_retry_scheduled',
  'summarization_retry_attempt_start',
  'summarization_retry_finished',
  'session_info_changed',
  'thinking_level_changed',
  'entry_appended',
]);

/** Official get_session_stats observation; no provider counters are inferred. */
export function mapPiContextUsage(data: unknown, hostContextWindow?: number): Extract<AgentEvent, { type: 'usage' }> {
  const stats = data !== null && typeof data === 'object' ? data as Record<string, unknown> : {};
  const raw = stats.contextUsage;
  const context = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const contextTokens = usageCount(context.tokens);
  const window = usageCount(hostContextWindow ?? context.contextWindow);
  return {
    type: 'usage', contextSource: 'estimate',
    ...(contextTokens === undefined ? {} : { contextTokens }),
    ...(window === undefined || window === 0 ? {} : { contextWindow: window }),
  };
}
