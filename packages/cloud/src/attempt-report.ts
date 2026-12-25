/**
 * Pure store-layer JSON extraction of `@byok-sdk/core` `AttemptReport` and
 * terminal cause from a stored canonical terminal envelope.
 *
 * Leaf module under `cloud.store` (imports only `@byok-sdk/core`, zero local
 * or `@byok-sdk/protocol` imports) so both `task-redaction.ts` and
 * `attempt-transition.ts` share one report identity definition without cycles.
 */
import type { AttemptReport } from '@byok-sdk/core';

/** Current wire major, pinned to `@byok-sdk/protocol`'s `PROTOCOL_VERSION` by unit tests. */
const SUPPORTED_WIRE_MAJOR = 9;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u;
const ISO_DATETIME_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

/** Parsed canonical terminal receipt evidence consumed by `decideStoredAttempt`. */
export interface ParsedTerminalReceipt {
  readonly report: AttemptReport;
  readonly terminalCause?: string;
}

/**
 * Wire-layer parser injected by `cloud.host` into store transitions so `store`
 * never imports `@byok-sdk/protocol` while still enforcing exact canonical
 * `decodeEnvelope`/`encodeEnvelope` receipt validity.
 */
export type TerminalReceiptParser = (
  taskId: string,
  body: string,
) => ParsedTerminalReceipt | undefined;

/** Receipt key a task's terminal is recorded under. */
export function terminalReceiptKey(taskId: string): string {
  return `task:${taskId}:terminal`;
}

/** Key-order-invariant JSON serialization for parsed JSON values (no wire import). */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

/** Canonical JSON representation of an `AttemptReport` for digesting in tombstones. */
export function canonicalReportJson(report: AttemptReport): string {
  return stableJson(report);
}

function sealedContentMac(sealed: unknown): string | undefined {
  if (sealed === null || typeof sealed !== 'object' || Array.isArray(sealed)) return undefined;
  const mac = (sealed as { readonly contentMac?: unknown }).contentMac;
  return typeof mac === 'string' && mac.length > 0 ? mac : undefined;
}

function hasExecutorId(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const id = (value as { readonly id?: unknown }).id;
  return typeof id === 'string' && id.length > 0;
}

function parseEnvelopeRecord(
  body: string,
  expectedTaskId?: string,
): { readonly type: string; readonly payload: Record<string, unknown> } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const envelope = parsed as {
    readonly v?: unknown;
    readonly id?: unknown;
    readonly ts?: unknown;
    readonly type?: unknown;
    readonly task_id?: unknown;
    readonly payload?: unknown;
  };
  if (envelope.v !== SUPPORTED_WIRE_MAJOR) return undefined;
  if (typeof envelope.id !== 'string' || !UUID_RE.test(envelope.id)) return undefined;
  if (
    typeof envelope.ts !== 'string' ||
    !ISO_DATETIME_OFFSET_RE.test(envelope.ts) ||
    Number.isNaN(Date.parse(envelope.ts))
  ) {
    return undefined;
  }
  if (body !== `${JSON.stringify(parsed)}\n`) return undefined;
  if (typeof envelope.type !== 'string') return undefined;
  if (typeof envelope.task_id !== 'string' || envelope.task_id.length === 0) return undefined;
  if (expectedTaskId !== undefined && envelope.task_id !== expectedTaskId) return undefined;
  if (envelope.payload === null || typeof envelope.payload !== 'object' || Array.isArray(envelope.payload)) {
    return undefined;
  }
  return { type: envelope.type, payload: envelope.payload as Record<string, unknown> };
}

/**
 * Extracts the kernel `AttemptReport` from the canonical JSON string of a
 * stored terminal envelope (`task.complete`, `task.fail`, `task.decline`,
 * `task.cancelled`). Enforces required envelope/payload structure without
 * importing `@byok-sdk/protocol`; callers in `cloud.host` additionally supply
 * canonical `decodeEnvelope`/`encodeEnvelope` verification.
 */
export function attemptReportFromEnvelopeJson(body: string, expectedTaskId?: string): AttemptReport | undefined {
  const envelope = parseEnvelopeRecord(body, expectedTaskId);
  if (envelope === undefined) return undefined;
  const { type, payload } = envelope;
  const sealedMac = sealedContentMac(payload.sealed);
  const hasSealed = payload.sealed !== undefined;
  if (hasSealed && sealedMac === undefined) return undefined;

  switch (type) {
    case 'task.complete': {
      if (!hasExecutorId(payload.executor) || typeof payload.sessionRef !== 'string') return undefined;
      if (hasSealed) {
        if (payload.summary !== undefined || payload.document !== undefined || payload.finalMessage !== undefined) {
          return undefined;
        }
        return { kind: 'completed', result: stableJson({ kind: 'sealed', contentMac: sealedMac! }) };
      }
      if (typeof payload.summary !== 'string') return undefined;
      if (payload.finalMessage !== undefined && typeof payload.finalMessage !== 'string') return undefined;
      return {
        kind: 'completed',
        result: stableJson({
          kind: 'plain',
          summary: payload.summary,
          ...(payload.finalMessage === undefined ? {} : { finalMessage: payload.finalMessage }),
          ...(payload.document === undefined ? {} : { document: payload.document }),
        }),
      };
    }
    case 'task.fail': {
      if (payload.recovery !== undefined) {
        if (hasSealed) return undefined;
        const recovery = payload.recovery as { readonly kind?: unknown; readonly offerId?: unknown };
        if (
          recovery === null ||
          typeof recovery !== 'object' ||
          Array.isArray(recovery) ||
          recovery.kind !== 'daemon_interrupted' ||
          typeof recovery.offerId !== 'string' ||
          payload.reason !== 'daemon_interrupted' ||
          payload.retryable !== false
        ) {
          return undefined;
        }
        return { kind: 'interrupted' };
      }
      if (hasSealed) {
        if (payload.reason !== undefined) return undefined;
        return {
          kind: 'failed',
          reason: sealedMac!,
          retryable: typeof payload.retryable === 'boolean' ? payload.retryable : true,
        };
      }
      if (typeof payload.reason !== 'string') return undefined;
      return {
        kind: 'failed',
        reason: payload.reason,
        retryable: typeof payload.retryable === 'boolean' ? payload.retryable : true,
      };
    }
    case 'task.decline': {
      if (hasSealed) {
        if (payload.reason !== undefined) return undefined;
        return {
          kind: 'declined',
          reason: typeof payload.code === 'string' ? payload.code : sealedMac!,
          retryable: typeof payload.retryable === 'boolean' ? payload.retryable : false,
        };
      }
      if (typeof payload.reason !== 'string') return undefined;
      return {
        kind: 'declined',
        reason: payload.reason,
        retryable: typeof payload.retryable === 'boolean' ? payload.retryable : false,
      };
    }
    case 'task.cancelled': {
      if (hasSealed) {
        if (payload.reason !== undefined) return undefined;
        return { kind: 'cancelled' };
      }
      if (payload.reason !== undefined && typeof payload.reason !== 'string') return undefined;
      return { kind: 'cancelled' };
    }
    default:
      return undefined;
  }
}

/**
 * Extracts the persisted `terminal_cause` column value from a stored terminal
 * envelope JSON string, matching `inbound.ts`'s `terminalCauseOf`.
 */
export function receiptTerminalCauseFromEnvelopeJson(
  body: string,
  expectedTaskId?: string,
): string | undefined {
  const envelope = parseEnvelopeRecord(body, expectedTaskId);
  if (envelope === undefined) return undefined;
  const { type, payload } = envelope;
  if (type === 'task.complete') return undefined;
  if (payload.sealed === undefined) {
    return typeof payload.reason === 'string' ? payload.reason : undefined;
  }
  return type === 'task.decline' && typeof payload.code === 'string' ? payload.code : undefined;
}

/** Store-layer fallback parser when a caller does not inject `parseCanonicalTerminalReceipt`. */
export function parseTerminalReceiptFallback(
  taskId: string,
  body: string,
): ParsedTerminalReceipt | undefined {
  const report = attemptReportFromEnvelopeJson(body, taskId);
  if (report === undefined) return undefined;
  const terminalCause = receiptTerminalCauseFromEnvelopeJson(body, taskId);
  return terminalCause === undefined ? { report } : { report, terminalCause };
}
