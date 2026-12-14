import { createHash } from 'node:crypto';
import type { ChannelPort } from '@byok-sdk/bot-collaboration/host-kit';
import type { CliResult } from '../cli-connectors/cli.ts';

/**
 * Deterministic `<= 50`-char Feishu `uuid` (`--idempotency-key`) for one logical delivery id.
 * Fixed per logical delivery so retries reuse the same key while distinct deliveries with identical text stay distinct.
 */
export function feishuIdempotencyKey(deliveryId: string): string {
  const trimmed = deliveryId.trim();
  if (!trimmed) throw new Error('Feishu deliveryId must not be empty');
  return `byok_${createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 40)}`;
}

/** Raised when Feishu delivery acceptance cannot be determined (timeout, code 2200, 5xx, incomplete receipt). */
export class FeishuSendUncertainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeishuSendUncertainError';
  }
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonRecord : {};
}

function parseJson(raw: string): JsonRecord | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as JsonRecord : undefined;
  } catch {
    return undefined;
  }
}

function parseRetryAfterMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value * 1_000);
  }
  if (typeof value === 'string') {
    const seconds = Number(value.trim());
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  }
  return undefined;
}

const FEISHU_MAYBE_DELIVERED_CODES = new Set(['2200']);
const FEISHU_RETRYABLE_CODES = new Set(['429', '99991400', '11232', 'rate_limited']);
const FEISHU_NON_RETRYABLE_SUBTYPES = new Set([
  'not_configured',
  'auth_required',
  'unauthorized',
  'forbidden',
  'permission_denied',
  'invalid_argument',
  'validation_error',
  'bad_request',
  'not_found',
]);

export type FeishuPortSendResult = Awaited<ReturnType<ChannelPort['send']>>;

/**
 * Classifies `lark-cli im +messages-send --as bot` output per `docs/host-im-adapter.md` R3.
 * Code `2200`, 5xx responses, and unparseable/incomplete receipts throw so the outbox records `unknown`.
 */
export function classifyFeishuSendResult(result: CliResult): FeishuPortSendResult {
  const payload = parseJson(result.stdout) ?? parseJson(result.stderr);
  if (result.ok) {
    if (payload?.ok === true) {
      const messageId = asRecord(payload.data).message_id;
      if (typeof messageId === 'string' && messageId.trim() !== '') {
        return { result: 'accepted', platformMessageId: messageId };
      }
    }
    throw new FeishuSendUncertainError('Feishu CLI exited without a message_id receipt');
  }

  if (payload === undefined) {
    throw new FeishuSendUncertainError('Feishu CLI failed without a structured error response');
  }

  const err = asRecord(payload.error);
  const rawCode = err.code ?? payload.code;
  const code = typeof rawCode === 'number' || (typeof rawCode === 'string' && rawCode.trim() !== '')
    ? String(rawCode).trim()
    : '';
  const subtype = typeof err.subtype === 'string' ? err.subtype.trim().toLowerCase() : '';
  const httpStatus = typeof err.http_status === 'number'
    ? err.http_status
    : typeof payload.http_status === 'number'
      ? payload.http_status
      : undefined;

  if (FEISHU_MAYBE_DELIVERED_CODES.has(code)) {
    throw new FeishuSendUncertainError('Feishu returned internal error 2200; delivery state is unknown');
  }
  if (httpStatus !== undefined && httpStatus >= 500) {
    throw new FeishuSendUncertainError(`Feishu returned server status ${httpStatus}; delivery state is unknown`);
  }

  const retryAfterMs = parseRetryAfterMs(err.retry_after ?? payload.retry_after);
  if (httpStatus === 429 || FEISHU_RETRYABLE_CODES.has(code) || FEISHU_RETRYABLE_CODES.has(subtype)) {
    return {
      result: 'rejected',
      code: code || subtype || '429',
      retryable: true,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  }

  const isAuthoritativeRejection = (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500)
    || FEISHU_NON_RETRYABLE_SUBTYPES.has(subtype)
    || (code !== '' && code !== '0');
  if (isAuthoritativeRejection) {
    return {
      result: 'rejected',
      code: code || subtype || `http_${httpStatus}`,
      retryable: false,
    };
  }

  throw new FeishuSendUncertainError('Feishu CLI returned an unclassifiable failure');
}

export interface FeishuCliSendInput {
  readonly userId: string;
  readonly idempotencyKey: string;
  readonly text: string;
}

export type FeishuCliSender = (input: FeishuCliSendInput, signal: AbortSignal) => Promise<CliResult>;

export function createFeishuPushPort(
  sendCli: FeishuCliSender,
  options?: { readonly readback?: ChannelPort['readback'] },
): ChannelPort {
  return {
    async send(input, signal) {
      if (input.route.kind !== 'push') {
        return { result: 'rejected', code: 'reply_route_unsupported', retryable: false };
      }
      const userId = input.route.target.trim();
      if (!userId) {
        return { result: 'rejected', code: 'invalid_target', retryable: false };
      }
      if (!input.body.trim() || input.body.includes('\0')) {
        return { result: 'rejected', code: 'invalid_body', retryable: false };
      }
      const idempotencyKey = feishuIdempotencyKey(input.deliveryId);
      const cliResult = await sendCli({ userId, idempotencyKey, text: input.body }, signal);
      return classifyFeishuSendResult(cliResult);
    },
    ...(options?.readback === undefined ? {} : { readback: options.readback }),
  };
}
