import type { CredentialRedactor, CredentialRedactionTail } from '../../runtime/credential-redactor.js';
import { asRecord, type JsonRecord } from '../../runtime/json-record.js';
import { redactJoinedText } from '../../runtime/redact-text.js';

const STREAM_MESSAGE_TYPES = new Set([
  'command_lifecycle', 'assistant', 'stream_event', 'user', 'result', 'system',
  'control_response', 'control_request', 'control_cancel_request', 'rate_limit_event',
]);
const STREAM_CONTENT_TYPES = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use', 'tool_result']);
const STREAM_EVENT_TYPES = new Set(['message_start', 'message_stop', 'content_block_start', 'content_block_stop', 'content_block_delta']);
const STREAM_DELTA_TYPES = new Set(['text_delta', 'thinking_delta', 'input_json_delta']);
const STREAM_RESULT_TYPES = new Set(['success', 'error_during_execution', 'error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries']);
const STREAM_ABORT_REASONS = new Set(['aborted_streaming', 'aborted_tools']);
const STREAM_DRAFT_ENVELOPE = new Set(['type', 'event', 'session_id', 'parent_tool_use_id', 'api_message_id', 'uuid']);
const STREAM_ASSISTANT_ENVELOPE = new Set(['type', 'message', 'session_id', 'parent_tool_use_id', 'uuid', 'error', 'isReplay', 'tool_use_result']);
const STREAM_MESSAGE_FIELDS = new Set(['id', 'role', 'content', 'model', 'usage']);
const STREAM_TOOL_RESULT_FIELDS = new Set(['type', 'tool_use_id', 'is_error', 'content']);
const STREAM_USAGE_FIELDS = new Set(['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens', 'server_tool_use', 'cache_creation']);
const STREAM_RESULT_FIELDS = new Set([
  'type', 'subtype', 'session_id', 'parent_tool_use_id', 'is_error', 'terminal_reason', 'result', 'usage',
  'modelUsage', 'stop_reason', 'api_error_status', 'permission_denials', 'num_turns', 'duration_ms',
  'duration_api_ms', 'total_cost_usd', 'fast_mode_state', 'structured_output', 'errors',
]);

export interface ClaudeTextTail {
  readonly text: string;
  readonly continues: boolean;
}

export interface RedactedClaudeFrame {
  readonly message: JsonRecord;
  readonly textTail?: ClaudeTextTail;
}

function redactTextPart(
  tails: Map<string, CredentialRedactionTail>,
  lane: string,
  text: string,
  credentials: CredentialRedactor,
): string {
  const { ready, pending } = credentials.redactChunk(text, tails.get(lane));
  if (pending === undefined) tails.delete(lane);
  else tails.set(lane, pending);
  return ready;
}

/**
 * Protocol-aware stream-json redactor at the BYOK relay boundary: every frame
 * leaving the owned `claude` process is sanitized before it enters npm OAR, so
 * explicit credentials never reach OAR's record log or diagnostics while
 * protocol structure keys (`is_error`, `type`, `subtype`, …) stay intact.
 */
export class ClaudeStreamRedactor {
  private readonly drafts = new Map<string, CredentialRedactionTail>();
  private readonly assistant = new Map<string, CredentialRedactionTail>();
  private readonly messages = new Map<string, { id: unknown; published: boolean }>();

  constructor(private readonly credentials: CredentialRedactor) {}

  redactFrame(message: JsonRecord, agentPath: readonly string[]): RedactedClaudeFrame {
    if (!this.credentials.hasProtectedValues()) return { message };
    const lane = JSON.stringify(agentPath);
    let safe: JsonRecord = message;
    let terminalText: ClaudeTextTail | undefined;
    let sanitizedText = false;
    let sanitizedFragment: 'content_block' | 'delta' | undefined;
    const hasOpaqueCredentialKey = (object: JsonRecord | null, fields?: ReadonlySet<string>): boolean => object !== null
      && Object.getOwnPropertyNames(object).some(key => fields?.has(key) !== true && this.credentials.matches(key));

    if (message.type === 'assistant') {
      const inner = asRecord(message.message);
      if (Array.isArray(inner?.content)) {
        const current = this.messages.get(lane);
        const continues = current?.id === inner.id;
        let published = continues && current?.published === true;
        if (!continues) {
          const previous = this.assistant.get(lane);
          const text = this.credentials.finishRedaction(previous);
          if (text !== '') terminalText = { text, continues: current?.published === true };
          this.assistant.delete(lane);
        }
        const withoutSnapshot = hasOpaqueCredentialKey(message, STREAM_ASSISTANT_ENVELOPE) || hasOpaqueCredentialKey(inner, STREAM_MESSAGE_FIELDS);
        const content = inner.content.map((block: unknown) => {
          const part = asRecord(block);
          if (part?.type === 'thinking') {
            const { thinking: _omitted, ...rest } = part;
            return rest;
          }
          if (part?.type !== 'text' || typeof part.text !== 'string') return block;
          if (withoutSnapshot || hasOpaqueCredentialKey(part)) return block;
          const ready = redactTextPart(this.assistant, lane, part.text, this.credentials);
          published ||= ready.trim() !== '';
          return ready === part.text ? block : { ...part, text: ready };
        });
        this.messages.set(lane, { id: inner.id, published });
        sanitizedText = true;
        safe = { ...message, message: { ...inner, content } };
      }
    }

    if (message.type === 'stream_event') {
      const event = asRecord(message.event);
      const isStart = event?.type === 'content_block_start';
      const delta = asRecord(isStart ? event.content_block : event?.delta);
      const textField = delta?.type === 'text' || delta?.type === 'text_delta' ? 'text' : undefined;
      const fragmentField = isStart ? 'content_block' : 'delta';
      if (event?.type === 'message_start' || event?.type === 'message_stop') this.drafts.delete(lane);
      if ((isStart || event?.type === 'content_block_delta') && typeof event.index === 'number'
        && textField !== undefined && typeof delta?.text === 'string') {
        const withheldText = hasOpaqueCredentialKey(message, STREAM_DRAFT_ENVELOPE) || hasOpaqueCredentialKey(event) || hasOpaqueCredentialKey(delta);
        const ready = withheldText ? '' : redactTextPart(this.drafts, lane, delta.text, this.credentials);
        sanitizedText = true;
        sanitizedFragment = fragmentField;
        safe = { ...message, event: { ...event, [fragmentField]: { ...delta, text: ready } } };
      } else if ((isStart && delta?.type === 'thinking') || (event?.type === 'content_block_delta' && delta?.type === 'thinking_delta')) {
        const { thinking: _omitted, ...rest } = delta;
        safe = { ...message, event: { ...event, [fragmentField]: rest } };
      } else if (event?.type === 'content_block_delta' && delta?.type === 'input_json_delta') {
        const { partial_json: _omitted, ...rest } = delta;
        safe = { ...message, event: { ...event, delta: rest } };
      }
    }

    let redacted: unknown = this.redactObject(safe, message, sanitizedText, sanitizedFragment);

    if (message.type === 'user') {
      const original = asRecord(message.message)?.content;
      const packet = asRecord(redacted);
      const inner = asRecord(packet?.message);
      const sanitized = inner?.content;
      if (Array.isArray(original) && packet !== null && inner !== null) {
        const { content } = redactJoinedText(original, sanitized, this.credentials.redact);
        if (content !== sanitized) redacted = { ...packet, message: { ...inner, content } };
      }
    }

    if (message.type === 'result' && asRecord(redacted) === null) {
      // Keep terminal result evidence even if an opaque credential-bearing key withheld the raw envelope.
      const fields = Object.fromEntries(Object.entries(message).filter(([key]) => STREAM_RESULT_FIELDS.has(key)));
      redacted = this.redactObject(fields, fields, false, undefined);
    }

    if (message.type === 'result') {
      this.drafts.delete(lane);
      const tail = this.credentials.finishRedaction(this.assistant.get(lane));
      const prior = this.messages.get(lane);
      this.assistant.delete(lane);
      this.messages.delete(lane);
      if (tail !== '') terminalText = { text: tail, continues: prior?.published === true };
    }

    const finalRecord = asRecord(redacted) ?? { type: typeof message.type === 'string' ? message.type : 'unknown', redacted: true };
    return terminalText === undefined ? { message: finalRecord } : { message: finalRecord, textTail: terminalText };
  }

  private redactObject(
    safe: JsonRecord,
    original: JsonRecord,
    sanitizedText: boolean,
    sanitizedFragment: 'content_block' | 'delta' | undefined,
  ): unknown {
    return this.credentials.redactValue(safe, undefined, {
      string: (path, value) => {
        const [field, group, block, member] = path;
        if (sanitizedFragment !== undefined && field === 'event' && path.length === 3 && group === sanitizedFragment && block === 'text') return true;
        if (sanitizedText && original.type === 'assistant' && field === 'message' && group === 'content'
          && typeof block === 'number' && member === 'text' && path.length === 4) {
          const content = asRecord(original.message)?.content;
          if (Array.isArray(content) && asRecord(content[block])?.type === 'text') return true;
        }
        if (path.length === 1) {
          if (field === 'type') return STREAM_MESSAGE_TYPES.has(value);
          if (original.type === 'result') {
            if (field === 'subtype') return STREAM_RESULT_TYPES.has(value);
            if (field === 'terminal_reason') return STREAM_ABORT_REASONS.has(value);
          }
        }
        if (original.type === 'stream_event') {
          if (path.length === 2 && field === 'event' && group === 'type') return STREAM_EVENT_TYPES.has(value);
          if (path.length === 3 && field === 'event' && group === 'delta' && block === 'type') {
            return asRecord(original.event)?.type === 'content_block_delta' && STREAM_DELTA_TYPES.has(value);
          }
        }
        return (original.type === 'assistant' || original.type === 'user') && path.length === 4 && field === 'message'
          && group === 'content' && typeof block === 'number' && member === 'type' && STREAM_CONTENT_TYPES.has(value);
      },
      keys: (path, key) => {
        const [section, entry, index] = path;
        if (original.type === 'stream_event' && path.length === 0 && STREAM_DRAFT_ENVELOPE.has(key)) return true;
        if (original.type === 'assistant' || original.type === 'user') {
          if (path.length === 0 && STREAM_ASSISTANT_ENVELOPE.has(key)) return true;
          if (path.length === 1 && section === 'message' && STREAM_MESSAGE_FIELDS.has(key)) return true;
        }
        if (original.type === 'user' && path.length === 3 && section === 'message' && entry === 'content' && typeof index === 'number') {
          const blocks = asRecord(original.message)?.content;
          return Array.isArray(blocks) && asRecord(blocks[index])?.type === 'tool_result' && STREAM_TOOL_RESULT_FIELDS.has(key);
        }
        if (original.type !== 'result') return false;
        return (path.length === 0 && STREAM_RESULT_FIELDS.has(key))
          || (path.length === 1 && section === 'usage' && STREAM_USAGE_FIELDS.has(key))
          || (path.length === 2 && section === 'modelUsage' && key === 'contextWindow');
      },
    });
  }
}
