/**
 * Pure store-layer definitions for terminal receipt identity and canonical
 * `AttemptReport` digesting.
 *
 * Leaf module under `cloud.store` (imports only `@byok-sdk/core`, zero local
 * or `@byok-sdk/protocol` imports). Wire envelope decoding lives solely in
 * `terminal-result.ts` (`cloud.host`) and is injected via
 * {@link TerminalReceiptParser} — no shadow JSON parser exists in `store`.
 */
import type { AttemptReport } from '@byok-sdk/core';

/** Parsed canonical terminal receipt evidence consumed by `decideStoredAttempt`. */
export interface ParsedTerminalReceipt {
  readonly report: AttemptReport;
  readonly executor: string | null;
  readonly terminalCause?: string;
}

/**
 * Authoritative wire-layer parser injected by `cloud.host` into store
 * transitions so `store` never imports `@byok-sdk/protocol` while still
 * enforcing exact canonical `decodeEnvelope`/`encodeEnvelope` receipt validity.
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
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

/** Canonical JSON representation of an `AttemptReport` for digesting and equality checks. */
export function canonicalReportJson(report: AttemptReport): string {
  return stableJson(report);
}
