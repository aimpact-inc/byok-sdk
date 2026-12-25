/**
 * The inbox key's HTTP transport to a bound Worker (ADR-059 D6). Every request
 * carries `Authorization: Bearer <inboxKey>`; no error built here can carry
 * the key: messages are composed from route names, status codes and the
 * Worker's error code, and the Worker's own message is redacted of the key.
 */
import { WatchWireError, type WatchRouteErrorCode } from '../contract.js';
import { redact } from './keys.js';

/** Codes the reader raises itself, beside the Worker's own {@link WatchRouteErrorCode}s. */
export type WatchInboxLocalErrorCode =
  /** A page, or `/v1/status`, names another binding or generation than the Host's binding record (D5). */
  | 'watch_inbox_generation_mismatch'
  /** `templateDigest` differs from the Host's: only status, inbox and ack are allowed (D5). */
  | 'watch_upgrade_needed'
  /** The request never produced a response. */
  | 'watch_unreachable'
  /** A non-2xx response without a `{ error, message }` body. */
  | 'watch_http_error';
export type WatchInboxErrorCode = WatchRouteErrorCode | WatchInboxLocalErrorCode;

/** Every failure of the inbox reader except wire validation, which throws protocol's `WatchWireError`. */
export class WatchInboxError extends Error {
  readonly code: WatchInboxErrorCode;
  /** HTTP status when the Worker answered. */
  readonly status: number | undefined;
  constructor(code: WatchInboxErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'WatchInboxError';
    this.code = code;
    this.status = status;
  }
}

const ROUTE_ERROR = /^[a-z_]{1,64}$/;
const MESSAGE_MAX = 300;

export interface InboxTransport {
  get(path: string): Promise<unknown>;
  post(path: string, body: unknown): Promise<unknown>;
}

export function inboxTransport(origin: string, inboxKey: string, fetchImpl: typeof fetch): InboxTransport {
  async function request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const route = `${method} ${path.split('?')[0]}`;
    const headers: Record<string, string> = { authorization: `Bearer ${inboxKey}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response: Response;
    try {
      response = await fetchImpl(new URL(path, origin), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      // The cause is dropped on purpose: a custom fetch may describe its request, headers included.
      throw new WatchInboxError('watch_unreachable', `${route} is unreachable`);
    }
    const text = await response.text();
    let json: unknown;
    try { json = text === '' ? undefined : JSON.parse(text); } catch { json = undefined; }
    if (!response.ok) {
      if (isRouteError(json)) {
        const message = redact(json.message, [inboxKey]).slice(0, MESSAGE_MAX);
        throw new WatchInboxError(json.error as WatchRouteErrorCode, `${route} failed with ${response.status} ${json.error}: ${message}`, response.status);
      }
      throw new WatchInboxError('watch_http_error', `${route} failed with ${response.status}`, response.status);
    }
    if (json === undefined) throw new WatchWireError(`${route} did not return JSON`);
    return json;
  }
  return { get: (path) => request('GET', path), post: (path, body) => request('POST', path, body) };
}

function isRouteError(value: unknown): value is { error: string; message: string } {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.error === 'string' && ROUTE_ERROR.test(v.error) && typeof v.message === 'string';
}
