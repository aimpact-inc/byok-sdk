import type { CredentialRedactor } from '../../runtime/credential-redactor.js';
import { redactJoinedText, type RedactionPath, type RedactionStructure } from '../../runtime/redact-text.js';
import { objectRecord as record, type OarMcpServerInput } from '../shared-rules.js';

const RESERVED_MCP_SERVER_NAMES = new Set(['__proto__', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__']);
const DSH_MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/u;

/** Same admission checks as npm OAR `dshMcpConfigs`, runnable synchronously before probing `dsh`. */
export function validateDshMcpServers(servers: readonly OarMcpServerInput[]): void {
  const seen = new Set<string>();
  for (const server of servers) {
    if (!('type' in server)) {
      for (const [key, value] of Object.entries(server.env ?? {})) {
        if (typeof value !== 'string') {
          throw new Error(`MCP server ${JSON.stringify(server.name)} env.${key} must be a string; null removal is only supported by SessionOptions.env`);
        }
      }
    }
    if (server.name.length === 0) throw new Error('mcpServers has an entry with an empty name');
    if (seen.has(server.name)) throw new Error(`mcpServers names ${JSON.stringify(server.name)} twice; names are unique within a session`);
    if (RESERVED_MCP_SERVER_NAMES.has(server.name)) {
      throw new Error(`mcpServers name ${JSON.stringify(server.name)} is reserved: some runtimes drop a server so named without a word`);
    }
    seen.add(server.name);
    if (!DSH_MCP_SERVER_NAME.test(server.name)) {
      throw new Error('DSH MCP server names must match [A-Za-z0-9_-]{1,32}; OAR does not rename them');
    }
  }
}

export interface RequestedDshOpen {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

const ENVELOPE_KEYS = new Set(['type', 'channel', 'sessionId', 'cause', 'event', 'frame', 'info', 'id', 'result', 'error', 'code', 'capability', 'protocol', 'services']);

function isDshToolKey(path: RedactionPath, key: string): boolean {
  return (path.length === 1 && path[0] === 'event' && (key === 'type' || key === 'data'))
    || (path.length === 2 && path[0] === 'event' && path[1] === 'data' && (key === 'callId' || key === 'name' || key === 'arguments'));
}

function isToolCallArguments(path: RedactionPath): boolean {
  return path.length === 3 && path[0] === 'event' && path[1] === 'data' && path[2] === 'arguments';
}

function isAssistantToolArguments(path: RedactionPath, event: Record<string, unknown>): boolean {
  if (path.length !== 6 || path[0] !== 'event' || path[1] !== 'data' || path[2] !== 'message'
    || path[3] !== 'content' || typeof path[4] !== 'number' || path[5] !== 'arguments') {
    return false;
  }
  const content = record(record(event.data)?.message)?.content;
  return Array.isArray(content) && record(content[path[4]])?.type === 'tool-call';
}

function withholdStreamFragment(frame: unknown, redactor: CredentialRedactor): unknown {
  const native = record(frame);
  if (native === undefined) return frame;
  const chunk = record(native.chunk);
  if (chunk === undefined || Object.getOwnPropertyNames(chunk).some(redactor.matches)) return frame;
  if (chunk.type === 'tool-call-delta') {
    const { argumentsDelta: _omitted, ...safeChunk } = chunk;
    return { ...native, chunk: safeChunk };
  }
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
    const { text: _omitted, ...safeChunk } = chunk;
    return { ...native, chunk: safeChunk };
  }
  return frame;
}

/** Join assistant text blocks before redacting so a credential split across adjacent blocks is caught. */
function redactAssistantText(event: Record<string, unknown>, redactor: CredentialRedactor): Record<string, unknown> {
  const data = record(event.data);
  const message = record(data?.message);
  if (data === undefined || message === undefined || !Array.isArray(message.content)) return event;
  const blocks = message.content.map(block => {
    const part = record(block);
    return part?.type === 'text' && !Object.getOwnPropertyNames(part).some(redactor.matches) ? part : undefined;
  });
  const text = blocks.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('');
  const clean = redactor.redact(text);
  if (clean === text) return event;
  let delivered = false;
  const content = message.content.map((block, index) => {
    const part = blocks[index];
    if (part?.type !== 'text' || typeof part.text !== 'string') return block;
    const result = { ...part, text: delivered ? '' : clean };
    delivered = true;
    return result;
  });
  return { ...event, data: { ...data, message: { ...message, content } } };
}

function baseStructure(
  extraString?: (path: RedactionPath, value: string) => boolean,
  extraKeys?: (path: RedactionPath, key: string) => boolean,
): RedactionStructure {
  return {
    string(path, value) {
      if (path.length === 1 && (path[0] === 'type' || path[0] === 'channel' || path[0] === 'code' || path[0] === 'capability')) return true;
      return extraString?.(path, value) === true;
    },
    keys(path, key) {
      if (path.length === 0 && ENVELOPE_KEYS.has(key)) return true;
      return extraKeys?.(path, key) === true;
    },
  };
}

/**
 * Protocol-aware sanitization and credential redaction for one DSH bridge line
 * before it enters npm OAR's fold and kernel retention.
 */
export function redactDshBridgeMessage(message: Record<string, unknown>, redactor: CredentialRedactor): Record<string, unknown> {
  if (!redactor.hasProtectedValues()) return message;
  if (message.type !== 'native') {
    return redactor.redactValue(message, undefined, baseStructure(
      undefined,
      (path, key) => path.length === 1 && path[0] === 'error' && (key === 'name' || key === 'message' || key === 'code' || key === 'capability'),
    ));
  }
  const channel = message.channel;
  if (channel === 'agent/assistant-stream') {
    const next = { ...message, frame: withholdStreamFragment(message.frame, redactor) };
    return redactor.redactValue(next, undefined, baseStructure());
  }
  if (channel !== 'session/event') {
    return redactor.redactValue(message, undefined, baseStructure());
  }
  const event = record(message.event);
  if (event === undefined) return redactor.redactValue(message, undefined, baseStructure());

  switch (event.type) {
    case 'assistant/attempt': {
      const data = record(event.data);
      const next = Array.isArray(data?.stream)
        ? { ...message, event: { ...event, data: { ...data, stream: data.stream.map(frame => withholdStreamFragment(frame, redactor)) } } }
        : message;
      return redactor.redactValue(next, undefined, baseStructure(path => path.length === 2 && path[0] === 'event' && path[1] === 'type'));
    }
    case 'assistant/message': {
      const assembled = redactAssistantText(event, redactor);
      const assembledText = assembled !== event;
      const next = assembledText ? { ...message, event: assembled } : message;
      return redactor.redactValue(
        next,
        path => isAssistantToolArguments(path, event),
        baseStructure(path => {
          if (path.length === 2 && path[0] === 'event' && path[1] === 'type') return true;
          if (!assembledText || path.length !== 6 || path[0] !== 'event' || path[1] !== 'data'
            || path[2] !== 'message' || path[3] !== 'content' || typeof path[4] !== 'number' || path[5] !== 'text') {
            return false;
          }
          const blocks = record(record(event.data)?.message)?.content;
          return Array.isArray(blocks) && record(blocks[path[4]])?.type === 'text';
        }),
      );
    }
    case 'tool/call':
      return redactor.redactValue(
        message,
        isToolCallArguments,
        baseStructure(
          path => path.length === 2 && path[0] === 'event' && path[1] === 'type',
          isDshToolKey,
        ),
      );
    case 'user/message': {
      const safe = redactor.redactValue(message, undefined, baseStructure(path => path.length === 2 && path[0] === 'event' && path[1] === 'type'));
      const originalContent = record(event.data)?.content;
      const safeEvent = record(safe.event);
      const safeData = record(safeEvent?.data);
      if (!Array.isArray(originalContent) || safeEvent === undefined || safeData === undefined) return safe;
      const { content } = redactJoinedText(originalContent, safeData.content, redactor.redact);
      return content === safeData.content ? safe : { ...safe, event: { ...safeEvent, data: { ...safeData, content } } };
    }
    case 'turn/start':
      return redactor.redactValue(message, undefined, baseStructure(
        path => path.length === 2 && path[0] === 'event' && path[1] === 'type',
        (path, key) => path.length === 1 && path[0] === 'event' && (key === 'type' || key === 'data'),
      ));
    case 'turn/end': {
      const safe = redactor.redactValue(message, undefined, baseStructure(
        path => (path.length === 2 && path[0] === 'event' && path[1] === 'type')
          || (path.length === 4 && path[0] === 'event' && path[1] === 'data' && path[2] === 'reason' && path[3] === 'kind')
          || (path.length === 5 && path[0] === 'event' && path[1] === 'data' && path[2] === 'reason' && path[3] === 'error' && path[4] === 'code'),
        (path, key) => (path.length === 1 && path[0] === 'event' && (key === 'type' || key === 'data'))
          || (path.length === 2 && path[0] === 'event' && path[1] === 'data' && key === 'reason')
          || (path.length === 3 && path[0] === 'event' && path[1] === 'data' && path[2] === 'reason' && (key === 'kind' || key === 'error')),
      ));
      // Preserve the structured failure code when an error object's property name triggered withholding.
      const originalError = record(record(record(event.data)?.reason)?.error);
      const safeEvent = record(safe.event);
      const safeData = record(safeEvent?.data);
      const safeReason = record(safeData?.reason);
      if (originalError !== undefined && safeEvent !== undefined && safeData !== undefined && safeReason !== undefined && safeReason.error === '[redacted]') {
        const code = typeof originalError.code === 'string' && !redactor.matches(originalError.code) ? originalError.code : undefined;
        const status = typeof originalError.status === 'number' ? originalError.status : undefined;
        return {
          ...safe,
          event: {
            ...safeEvent,
            data: {
              ...safeData,
              reason: {
                ...safeReason,
                error: { ...(code === undefined ? {} : { code }), ...(status === undefined ? {} : { status }), message: 'DSH reported a failed turn' },
              },
            },
          },
        };
      }
      return safe;
    }
    default:
      return redactor.redactValue(message, undefined, baseStructure(path => path.length === 2 && path[0] === 'event' && path[1] === 'type'));
  }
}

/**
 * Inspect an unredacted `open`/`resume` response before redaction so a resolved
 * key that coincides with the model name still confirms the route without
 * entering OAR's retained `dsh/opened` record.
 */
export function sanitizeDshOpenResponse(
  message: Record<string, unknown>,
  requested: RequestedDshOpen,
  redactor: CredentialRedactor,
): { readonly message: Record<string, unknown>; readonly effortMismatch?: true } {
  const result = record(message.result);
  const safe = redactDshBridgeMessage(message, redactor);
  if (result === undefined) return { message: safe };
  const reported = record(result.model);
  if (reported === undefined) return { message: safe };
  const safeResult = record(safe.result);
  if (safeResult === undefined) return { message: safe };
  // Redaction did not alter `result.model`; let OAR's own `refuseUnappliedRoute` validate it directly.
  if (safeResult.model === reported) return { message: safe };

  const routeMatches = reported.provider === requested.provider && reported.model === requested.model;
  if (!routeMatches) return { message: safe };

  if (requested.reasoningEffort !== undefined && reported.reasoningEffort !== requested.reasoningEffort) {
    return { message: safe, effortMismatch: true };
  }
  const { model: _withheld, ...withoutModel } = safeResult;
  return { message: { ...safe, result: withoutModel } };
}
