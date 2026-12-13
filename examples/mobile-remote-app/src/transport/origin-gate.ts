import {
  MOBILE_REMOTE_PAIR_PATH,
  MOBILE_REMOTE_WS_PATH,
  PHONE_REMOTE_METHODS,
  type PhoneRemoteMethod,
} from "@byok-sdk/example-desktop-bot-app/phone-contract";

export type TransportErrorCode =
  | "cleartext_forbidden"
  | "scheme_forbidden"
  | "origin_mismatch"
  | "invalid_host_url"
  | "method_forbidden"
  | "pairing_corrupted"
  | "pairing_inactive"
  | "pairing_expired"
  | "pairing_conflict"
  | "pairing_rejected"
  | "rate_limited"
  | "edge_auth_required"
  | "not_paired"
  | "not_connected"
  | "connection_lost"
  | "handshake_failed"
  | "revoked"
  | "protocol_error";

export class TransportError extends Error {
  readonly code: TransportErrorCode;
  readonly httpStatus?: number;

  constructor(code: TransportErrorCode, message: string, options?: { cause?: unknown; httpStatus?: number }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "TransportError";
    this.code = code;
    this.httpStatus = options?.httpStatus;
  }
}

export function isTransportError(error: unknown): error is TransportError {
  return error instanceof TransportError;
}

export interface ParsedSecureHost {
  /** Exact canonical `https://host[:port]` origin used as the outbound allowlist anchor. */
  readonly origin: string;
  /** Optional path prefix without a trailing slash (`""` for root hosts). */
  readonly basePath: string;
  /** Canonical normalized `https://...` Host URL. */
  readonly normalizedUrl: string;
  /** Exact HTTPS pairing endpoint URL. */
  readonly pairUrl: string;
  /** Exact WSS direct-channel endpoint URL. */
  readonly wsUrl: string;
}

const MAX_URL_LENGTH = 1024;
const CONTROL_OR_SPACE = /[\u0000-\u001f\u007f\s]/u;

/**
 * Parses and validates a paired Host URL. Refuses cleartext (`http://`, `ws://`),
 * non-HTTPS schemes, credentials, query strings, fragments, and control characters.
 */
export function parseSecureHostUrl(raw: string): ParsedSecureHost {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_URL_LENGTH || CONTROL_OR_SPACE.test(raw)) {
    throw new TransportError("invalid_host_url", "Host URL must be a valid https:// address");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (cause) {
    throw new TransportError("invalid_host_url", "Host URL is malformed", { cause });
  }
  if (parsed.protocol === "http:" || parsed.protocol === "ws:") {
    throw new TransportError("cleartext_forbidden", "Cleartext http:// and ws:// connections are forbidden");
  }
  if (parsed.protocol !== "https:" || parsed.hostname.length === 0) {
    throw new TransportError("scheme_forbidden", "Host URL must use https://");
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
    throw new TransportError("invalid_host_url", "Host URL must not contain credentials, query parameters, or fragments");
  }
  const basePath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/u, "");
  const origin = parsed.origin;
  const normalizedUrl = `${origin}${basePath}`;
  return {
    origin,
    basePath,
    normalizedUrl,
    pairUrl: `${origin}${basePath}${MOBILE_REMOTE_PAIR_PATH}`,
    wsUrl: `wss://${parsed.host}${basePath}${MOBILE_REMOTE_WS_PATH}`,
  };
}

/**
 * Single outbound origin gate (ADR-0079 D6): refuses any cleartext scheme, any scheme other
 * than `expectedScheme` (`https:` or `wss:`), embedded credentials, or any origin other than
 * the exact paired Host origin stored in Keychain/Keystore.
 */
export function assertPairedOrigin(
  targetUrl: string,
  allowedHttpsOrigin: string,
  expectedScheme: "https:" | "wss:",
): URL {
  if (typeof targetUrl !== "string" || targetUrl.length === 0 || CONTROL_OR_SPACE.test(targetUrl)) {
    throw new TransportError("invalid_host_url", "Target URL is invalid");
  }
  let target: URL;
  let allowed: URL;
  try {
    target = new URL(targetUrl);
    allowed = new URL(allowedHttpsOrigin);
  } catch (cause) {
    throw new TransportError("invalid_host_url", "Target or paired Host URL is invalid", { cause });
  }
  if (allowed.protocol !== "https:" || allowed.hostname.length === 0) {
    throw new TransportError("invalid_host_url", "Paired Host origin must use https://");
  }
  if (target.protocol === "http:" || target.protocol === "ws:") {
    throw new TransportError("cleartext_forbidden", `Refused cleartext ${target.protocol} request`);
  }
  if (target.protocol !== expectedScheme) {
    throw new TransportError("scheme_forbidden", `Expected ${expectedScheme} URL, got ${target.protocol}`);
  }
  if (target.username !== "" || target.password !== "" || target.hostname.length === 0) {
    throw new TransportError("origin_mismatch", "Outbound URL must not include credentials");
  }
  const targetComparableOrigin = new URL(`https://${target.host}`).origin;
  if (targetComparableOrigin !== allowed.origin) {
    throw new TransportError(
      "origin_mismatch",
      `Refused request to ${targetComparableOrigin}; paired Host origin is ${allowed.origin}`,
    );
  }
  return target;
}

const PHONE_METHOD_SET: ReadonlySet<string> = new Set<string>(PHONE_REMOTE_METHODS);

/** Enforces the single-source `PHONE_REMOTE_METHODS` subset and Ask-only `thread.act` rule. */
export function assertPhoneRemoteMethod(method: string, params?: unknown): PhoneRemoteMethod {
  if (!PHONE_METHOD_SET.has(method)) {
    throw new TransportError("method_forbidden", `Method ${method} is not allowed on mobile`);
  }
  if (method === "thread.act") {
    const obj = typeof params === "object" && params !== null && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : null;
    if (!obj || typeof obj.itemKey !== "string" || !obj.itemKey.startsWith("q") || obj.action !== "answer") {
      throw new TransportError("method_forbidden", "Mobile thread.act is restricted to Ask answers");
    }
  }
  return method as PhoneRemoteMethod;
}
