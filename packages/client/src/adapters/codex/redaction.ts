import type { CredentialRedactor, CredentialRedactionTail } from '../../runtime/credential-redactor.js';
import { asRecord, type JsonRecord } from '../../runtime/json-record.js';
import { redactJoinedText, redactText, type RedactionPath, type RedactionStructure } from '../../runtime/redact-text.js';
import type { CodexRecord } from './projection.js';

const REDACTED = '[redacted]';

const TOKEN_SHAPES = [
  /\bsk-[\w-]{16,}/gu,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+/gu,
];

/** Recognizable token shapes, including tokens absent from the host's explicit credentials. */
export function redactTokenShapes(text: string): string {
  return TOKEN_SHAPES.reduce((redacted, shape) => redacted.replace(shape, REDACTED), text);
}

const JSON_RPC_ERROR_KEYS = new Set(['code', 'message', 'data']);
const JSON_RPC_ERROR_STRUCTURE: RedactionStructure = {
  string: () => false,
  keys: (path, key) => path.length === 0 && JSON_RPC_ERROR_KEYS.has(key),
};

/** Apply explicit registered credentials and recognizable token shapes to one diagnostic string. */
export function redactDiagnosticText(redactor: CredentialRedactor, text: string): string {
  return redactTokenShapes(redactor.redact(text));
}

/** Apply explicit credentials and token shapes across strings, arrays, keys, nested data and Error causes. */
export function redactDiagnosticValue<T>(redactor: CredentialRedactor, value: T, structure?: RedactionStructure): T {
  const sanitized = redactText(value, text => redactDiagnosticText(redactor, text), undefined, structure);
  if (sanitized !== value && value !== null && typeof value === 'object' && sanitized !== null && typeof sanitized === 'object') {
    for (const symbol of Object.getOwnPropertySymbols(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, symbol);
      if (descriptor !== undefined) Object.defineProperty(sanitized, symbol, descriptor);
    }
  }
  return sanitized;
}

/** Scrub a decoded JSON-RPC error payload before any relay or OAR path retains or forwards it. */
export function redactJsonRpcError(redactor: CredentialRedactor, error: unknown): JsonRecord {
  const record = asRecord(error);
  if (record === null) {
    return { message: typeof error === 'string' ? redactDiagnosticText(redactor, error) : REDACTED };
  }
  const scrubbed = asRecord(redactDiagnosticValue(redactor, record, JSON_RPC_ERROR_STRUCTURE));
  if (scrubbed !== null) return scrubbed;
  return {
    ...(typeof record.code === 'number' ? { code: record.code } : {}),
    message: typeof record.message === 'string' ? redactDiagnosticText(redactor, record.message) : REDACTED,
  };
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

interface PendingUserInput {
  readonly secretById: Map<string, boolean>;
  hasSecret: boolean;
  awaitingEchoes: number;
}

function scrubOutputJson(raw: string, secretById: ReadonlyMap<string, boolean>): string | undefined {
  const answers = asRecord(asRecord(parseJson(raw))?.answers);
  if (answers === null) return undefined;
  const entries: [string, { answers: string[] }][] = [];
  for (const [id, entry] of Object.entries(answers)) {
    const secret = secretById.get(id);
    const values = asRecord(entry)?.answers;
    // An unrecognized ID could carry a secret under a different key.
    if (secret === undefined || !Array.isArray(values) || !values.every((value): value is string => typeof value === 'string')) return undefined;
    entries.push([id, { answers: secret ? values.map(() => REDACTED) : values }]);
  }
  return JSON.stringify({ answers: Object.fromEntries(entries) });
}

function scrubOutput(output: unknown, secretById: ReadonlyMap<string, boolean>): string | JsonRecord[] {
  if (typeof output === 'string') return scrubOutputJson(output, secretById) ?? REDACTED;
  if (!Array.isArray(output) || output.length === 0) return REDACTED;
  const parts: JsonRecord[] = [];
  for (const part of output) {
    const record = asRecord(part);
    if (record === null || (record.type !== 'input_text' && record.type !== 'output_text') || typeof record.text !== 'string') return REDACTED;
    const text = scrubOutputJson(record.text, secretById);
    if (text === undefined) return REDACTED;
    parts.push({ type: record.type, text });
  }
  return parts;
}

/**
 * Tracks secret `item/tool/requestUserInput` answers and structurally scrubs their
 * `rawResponseItem/completed` `function_call_output` echoes before frames leave the relay.
 * Secret classification wins when an itemId is shared across multiple requests.
 */
export function createCodexSecretAnswers(addCredential: (value: string) => void) {
  const pending = new Map<string, PendingUserInput>();
  return {
    recordAnswer(params: JsonRecord, freeTextAnswers?: ReadonlyMap<string, string>): void {
      const { itemId, questions } = params;
      if (typeof itemId !== 'string' || itemId === '' || !Array.isArray(questions)) return;
      const item = pending.get(itemId) ?? { secretById: new Map<string, boolean>(), hasSecret: false, awaitingEchoes: 0 };
      for (const question of questions) {
        const native = asRecord(question);
        if (typeof native?.id !== 'string' || typeof native.isSecret !== 'boolean') continue;
        item.secretById.set(native.id, native.isSecret || item.secretById.get(native.id) === true);
        if (!native.isSecret) continue;
        item.hasSecret = true;
        const freeText = freeTextAnswers?.get(native.id);
        if (freeText !== undefined && freeText !== '') addCredential(freeText);
      }
      item.awaitingEchoes += 1;
      pending.set(itemId, item);
    },
    scrubNotification(method: string, params: JsonRecord): JsonRecord {
      if (method !== 'rawResponseItem/completed' || pending.size === 0) return params;
      const item = asRecord(params.item);
      if (item?.type !== 'function_call_output' || typeof item.call_id !== 'string') return params;
      const request = pending.get(item.call_id);
      if (request === undefined) return params;
      request.awaitingEchoes -= 1;
      if (request.awaitingEchoes === 0) pending.delete(item.call_id);
      if (!request.hasSecret) return params;
      return { ...params, item: { ...item, output: scrubOutput(item.output, request.secretById) } };
    },
    clear(): void { pending.clear(); },
  };
}

const codexObservedMethods = new Set([
  'turn/started', 'turn/completed', 'thread/tokenUsage/updated', 'turn/plan/updated',
  'error', 'item/agentMessage/delta', 'item/started', 'item/completed', 'rawResponseItem/completed',
]);
const codexItemFields = new Map<string, readonly string[]>([
  ['agentMessage', ['text']],
  ['userMessage', ['content', 'clientId']],
  ['error', ['message']],
  ['commandExecution', ['command', 'status', 'aggregatedOutput', 'exitCode']],
  ['fileChange', ['changes', 'status']],
  ['mcpToolCall', ['server', 'tool', 'arguments', 'result', 'error', 'status']],
  ['collabAgentToolCall', ['tool', 'prompt', 'status', 'receiverThreadIds', 'agentsStates']],
  ['webSearch', ['query', 'results', 'status']],
  ['sleep', ['durationMs']],
]);
const codexTerminalFields = new Set(['id', 'status', 'error', 'items']);
const codexUsageFields = new Set(['last', 'total', 'modelContextWindow']);
const codexTokenFields = new Set([
  'inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens', 'totalTokens',
]);
const codexNotificationFields: Readonly<Record<string, readonly string[]>> = {
  'turn/started': ['turn'],
  'turn/completed': ['turn'],
  'turn/plan/updated': ['explanation', 'plan'],
  'item/started': ['item'],
  'item/completed': ['item'],
  'item/agentMessage/delta': ['itemId', 'delta'],
  'thread/tokenUsage/updated': ['tokenUsage'],
  'rawResponseItem/completed': ['item'],
  error: ['error', 'willRetry'],
};

const isCodexNotificationKey = (method: string, key: string): boolean =>
  codexObservedMethods.has(method)
  && (key === 'threadId' || key === 'turnId' || codexNotificationFields[method]?.includes(key) === true);

const isCodexItemKey = (fields: readonly string[] | undefined, key: string): boolean =>
  fields !== undefined && (key === 'id' || key === 'type' || fields.includes(key));

function itemFieldsFor(method: string, originalItem: JsonRecord | null): readonly string[] | undefined {
  const itemType = method === 'item/started' || method === 'item/completed' ? originalItem?.type : undefined;
  const isRawItem = method === 'rawResponseItem/completed';
  if (isRawItem && originalItem?.type === 'function_call') return ['arguments', 'call_id', 'name'];
  if (isRawItem && originalItem?.type === 'reasoning') return ['summary', 'content', 'encrypted_content'];
  if (isRawItem && originalItem?.type === 'message') return ['role', 'content', 'status', 'phase'];
  return typeof itemType === 'string' ? codexItemFields.get(itemType) : undefined;
}

function redactCodexTurnItems(
  source: JsonRecord | null,
  safe: JsonRecord | null,
  redact: CredentialRedactor['redactValue'],
): JsonRecord | null {
  const originalItems = source?.items;
  const retainedItems = safe?.items;
  if (!Array.isArray(originalItems) || !Array.isArray(retainedItems)) return safe;
  const items = retainedItems.map((item: unknown, index: number) => {
    const original = asRecord(originalItems[index]);
    const retained = asRecord(item);
    if (original?.type !== 'userMessage' || !Array.isArray(original.content) || retained === null) return item;
    const { content } = redactJoinedText(original.content, retained.content, redact);
    return content === retained.content ? item : { ...retained, content };
  });
  return items.every((item: unknown, index: number) => item === retainedItems[index]) ? safe : { ...safe, items };
}

function redactCodexSnapshot(
  source: JsonRecord | null,
  safe: JsonRecord | null,
  redact: CredentialRedactor['redactValue'],
): JsonRecord | null {
  if (source === null || safe === null) return safe;
  const turn = asRecord(safe.turn);
  const updated = redactCodexTurnItems(asRecord(source.turn), turn, redact);
  const originalTurns = asRecord(source.thread)?.turns;
  const thread = asRecord(safe.thread);
  const retainedTurns = thread?.turns;
  const reply = updated === turn ? safe : { ...safe, turn: updated };
  if (!Array.isArray(originalTurns) || !Array.isArray(retainedTurns)) return reply;
  const turns = retainedTurns.map((value: unknown, index: number) =>
    redactCodexTurnItems(asRecord(originalTurns[index]), asRecord(value), redact) ?? value);
  return turns.every((value: unknown, index: number) => value === retainedTurns[index])
    ? reply
    : { ...reply, thread: { ...thread, turns } };
}

function codexParamsStructure(method: string, originalParams: JsonRecord, normalizedDraft: boolean): {
  jsonField: (path: RedactionPath) => boolean;
  structure: RedactionStructure;
} {
  const originalItem = asRecord(originalParams.item);
  const itemFields = itemFieldsFor(method, originalItem);
  const rawFunction = method === 'rawResponseItem/completed' && originalItem?.type === 'function_call';
  return {
    jsonField: path => rawFunction && path.length === 2 && path[0] === 'item' && path[1] === 'arguments',
    structure: {
      string: (path, value) => {
        if (normalizedDraft && method === 'item/agentMessage/delta' && path.length === 1 && path[0] === 'delta') return true;
        if (path.length === 2 && path[0] === 'item' && path[1] === 'type') return itemFields !== undefined;
        return method === 'turn/completed' && path.length === 2 && path[0] === 'turn' && path[1] === 'status'
          && (value === 'completed' || value === 'interrupted' || value === 'failed');
      },
      keys: (path, key) => {
        if (!codexObservedMethods.has(method)) return false;
        return (path.length === 0 && isCodexNotificationKey(method, key))
          || (path.length === 1 && path[0] === 'turn' && (method === 'turn/completed' || method === 'turn/started') && codexTerminalFields.has(key))
          || (path.length === 1 && path[0] === 'item' && isCodexItemKey(itemFields, key))
          || (method === 'thread/tokenUsage/updated' && path[0] === 'tokenUsage'
            && ((path.length === 1 && codexUsageFields.has(key))
              || (path.length === 2 && (path[1] === 'last' || path[1] === 'total') && codexTokenFields.has(key))));
      },
    },
  };
}

/**
 * Protocol-aware redaction of one Codex notification's `params` before forwarding into npm OAR.
 * Preserves structural Codex protocol keys (such as `inputTokens`, `cacheWriteInputTokens`,
 * `turn.status`, and `item.type`) while redacting credentials inside values and payloads.
 */
export function redactCodexNotificationParams(
  method: string,
  originalParams: JsonRecord,
  redactor: CredentialRedactor,
  normalizedDraft = false,
): { readonly params: JsonRecord | string; readonly withheld: boolean } {
  if (!redactor.hasProtectedValues()) return { params: originalParams, withheld: false };
  const { jsonField, structure } = codexParamsStructure(method, originalParams, normalizedDraft);
  const safe = redactor.redactValue(originalParams, jsonField, structure);
  const safeRecord = asRecord(safe);
  if (safeRecord === null) return { params: REDACTED, withheld: true };

  const originalItem = asRecord(originalParams.item);
  const safeItem = asRecord(safeRecord.item);
  const itemType = method === 'item/started' || method === 'item/completed' ? originalItem?.type : undefined;
  const rawMessage = method === 'rawResponseItem/completed' && originalItem?.type === 'message';
  const rawReasoning = method === 'rawResponseItem/completed' && originalItem?.type === 'reasoning';

  if (method === 'turn/completed' || method === 'turn/started' || method === 'thread/started') {
    let resolved = redactCodexSnapshot(originalParams, safeRecord, redactor.redactValue) ?? safeRecord;
    if (method === 'turn/completed' && asRecord(resolved.turn) === null) {
      const originalTurn = asRecord(originalParams.turn);
      const status = originalTurn?.status;
      if (status === 'completed' || status === 'interrupted' || status === 'failed') {
        resolved = {
          ...resolved,
          turn: {
            status,
            ...(originalTurn?.error === undefined ? {} : { error: redactor.redactValue(originalTurn.error) }),
          },
        };
      }
    }
    return { params: resolved, withheld: false };
  }
  if ((itemType === 'userMessage' || rawMessage) && Array.isArray(originalItem?.content)) {
    const { content } = redactJoinedText(
      originalItem.content,
      safeItem?.content,
      redactor.redactValue,
      '',
      rawMessage ? block => block.type === 'input_text' || block.type === 'output_text' : undefined,
    );
    if (safeItem !== null && content !== safeItem.content) {
      return { params: { ...safeRecord, item: { ...safeItem, content } }, withheld: false };
    }
  }
  if (rawReasoning && originalItem !== null && safeItem !== null) {
    const originalSummary = Array.isArray(originalItem.summary) ? originalItem.summary : [];
    const originalContent = Array.isArray(originalItem.content) ? originalItem.content : [];
    const summary = Array.isArray(safeItem.summary) ? safeItem.summary : [];
    const blocks = Array.isArray(safeItem.content) ? safeItem.content : [];
    const retained = [...summary, ...blocks];
    const joined = redactJoinedText([...originalSummary, ...originalContent], retained, redactor.redactValue, '\n', () => true);
    if (Array.isArray(joined.content) && joined.content !== retained) {
      const item = {
        ...safeItem,
        ...(Array.isArray(safeItem.summary) ? { summary: joined.content.slice(0, summary.length) } : {}),
        ...(Array.isArray(safeItem.content) ? { content: joined.content.slice(summary.length) } : {}),
      };
      return { params: { ...safeRecord, item }, withheld: false };
    }
  }
  return { params: safeRecord, withheld: false };
}

/**
 * Redact one Codex record in the same protocol-aware manner (used by projection/redaction unit tests
 * and callers that retain records outside the relay).
 */
export function redactCodexRecord<T extends CodexRecord>(record: T, redactor: CredentialRedactor): T {
  const body = asRecord(record.body);
  if (record.kind !== 'frame' || body === null || typeof body.type !== 'string') return record;
  const native = asRecord(body.native);
  if (native === null) return record;
  const { params } = redactCodexNotificationParams(body.type, native, redactor);
  if (params === native) return record;
  return { ...record, body: { ...body, native: params } };
}

const STREAMED_OUTPUT_METHODS = new Set([
  'item/commandExecution/outputDelta',
  'item/fileChange/outputDelta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
]);

/**
 * Streaming chunk-boundary redactor for `item/agentMessage/delta` and output-delta withholding.
 * Prevents credentials split across deltas from leaking before the full secret arrives, and flushes
 * non-matching buffered suffixes when the message completes.
 */
export class CodexDraftRedactor {
  private readonly tails = new Map<string, Map<string | undefined, Map<string, CredentialRedactionTail>>>();

  private prune(session: string, turn: string | undefined, itemId: string): void {
    const threadTails = this.tails.get(session);
    const turnTails = threadTails?.get(turn);
    turnTails?.delete(itemId);
    if (turnTails?.size === 0) threadTails?.delete(turn);
    if (threadTails?.size === 0) this.tails.delete(session);
  }

  process(
    method: string,
    params: JsonRecord,
    context: {
      readonly session: string;
      readonly turnId: string | undefined;
      readonly isStaleTurn: boolean;
      readonly redactor: CredentialRedactor;
    },
  ): { readonly params: JsonRecord; readonly flushDelta?: string; readonly normalizedDraft: boolean } {
    const { session, turnId, isStaleTurn, redactor } = context;
    const threadTails = this.tails.get(session);
    const turnTails = threadTails?.get(turnId);
    if (method === 'turn/completed' || method === 'turn/started') {
      const endedTurn = method === 'turn/completed' ? turnId : undefined;
      threadTails?.delete(endedTurn);
      if (threadTails?.size === 0) this.tails.delete(session);
    }
    const item = method === 'item/started' || method === 'item/completed' ? asRecord(params.item) : null;
    const withheld = Object.getOwnPropertyNames(params).some(key => !isCodexNotificationKey(method, key) && redactor.matches(key));
    const itemFields = typeof item?.type === 'string' ? codexItemFields.get(item.type) : undefined;
    const withheldItem = item !== null && (withheld || Object.getOwnPropertyNames(item).some(key => !isCodexItemKey(itemFields, key) && redactor.matches(key)));

    let flushDelta: string | undefined;
    if (method === 'item/completed' && !isStaleTurn && typeof item?.id === 'string') {
      const pending = turnTails?.get(item.id);
      if (!withheldItem && pending !== undefined && item.type === 'agentMessage'
        && typeof item.text === 'string' && item.text.endsWith(pending.text)) {
        const tail = redactor.finishRedaction(pending);
        if (tail !== '') flushDelta = tail;
      }
      this.prune(session, turnId, item.id);
    }

    const itemId = typeof params.itemId === 'string' ? params.itemId : '';
    const isDraft = method === 'item/agentMessage/delta';
    if (withheld && isDraft) this.prune(session, turnId, itemId);
    if (!withheld && redactor.hasProtectedValues() && typeof params.delta === 'string'
      && (STREAMED_OUTPUT_METHODS.has(method) || (isDraft && isStaleTurn))) {
      const { delta: _omitted, ...rest } = params;
      return { params: rest, flushDelta, normalizedDraft: false };
    }
    if (!withheld && isDraft && typeof params.delta === 'string' && redactor.hasProtectedValues()) {
      const { ready, pending } = redactor.redactChunk(params.delta, turnTails?.get(itemId));
      if (pending === undefined) this.prune(session, turnId, itemId);
      else {
        const items = (turnTails ?? new Map()).set(itemId, pending);
        this.tails.set(session, (threadTails ?? new Map()).set(turnId, items));
      }
      return { params: { ...params, delta: ready }, flushDelta, normalizedDraft: true };
    }
    return { params, flushDelta, normalizedDraft: false };
  }

  clear(): void { this.tails.clear(); }
}
