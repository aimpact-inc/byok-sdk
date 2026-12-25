import {
  WATCH_SOURCE_MAX_BYTES_DEFAULT,
  type WatchCheckError,
  type WatchPullChannelDescriptor,
  type WatchPushChannelDescriptor,
  type WatchSourceDescriptor,
} from '../contract.js';
import { boundedBytes } from './http.js';
import type { WatchPushChannel } from './push.js';

/** One reading: a finite number and its data timestamp (epoch ms), shown as "data as of" in the hit Turn (ADR-059 D7). */
export interface WatchSourceReading { readonly value: number; readonly asOf: number }

/** What a source may use for one read. Nothing else reaches it: no storage, no other source's secrets. */
export interface WatchSourceIo {
  readonly fetch: typeof fetch;
  /** A secret the descriptor declares in `secrets`, from the Worker's secrets; undefined when not written yet. */
  secret(name: string): string | undefined;
  /** Aborted at {@link WATCH_SOURCE_TIMEOUT_MS}. */
  readonly signal: AbortSignal;
  /** The check time, epoch ms. */
  readonly now: number;
  /** The descriptor's response cap: a source stops reading past it with `source_too_large` (D5). */
  readonly maxBytes: number;
}

type PullDescriptor = WatchSourceDescriptor & { readonly channel: WatchPullChannelDescriptor };

/** One scheduled read. Throw {@link WatchCheckFailure} when the source produces no value. */
export interface WatchPullChannel {
  /** Checks that the channel can be registered with this descriptor. */
  validate?(descriptor: PullDescriptor): void;
  read(params: Readonly<Record<string, string | number>>, io: WatchSourceIo, descriptor: PullDescriptor): Promise<WatchSourceReading>;
}

/** One numeric source descriptor and the implementation of its declared ingress channel. */
export type WatchSourceBinding =
  | { readonly descriptor: PullDescriptor; readonly pull: WatchPullChannel; readonly push?: never }
  | { readonly descriptor: WatchSourceDescriptor & { readonly channel: WatchPushChannelDescriptor }; readonly push: WatchPushChannel; readonly pull?: never };

/** A check that produced no value. Recorded on the watch row as `lastError`, never a hit (D2). */
export class WatchCheckFailure extends Error {
  readonly code: WatchCheckError;
  constructor(code: WatchCheckError, message: string) {
    super(message);
    this.name = 'WatchCheckFailure';
    this.code = code;
  }
}

/** One read's wall-clock budget; past it the read is `source_timeout` and the check waits for its next slot. */
export const WATCH_SOURCE_TIMEOUT_MS = 5_000;

export type WatchReadOutcome =
  | { readonly ok: true; readonly reading: WatchSourceReading }
  | { readonly ok: false; readonly code: WatchCheckError; readonly message: string };

export const isEpoch = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

/**
 * Runs one read of `source` (D5): one attempt, no retry, bounded by
 * {@link WATCH_SOURCE_TIMEOUT_MS} even when the source ignores the signal, and
 * the reading checked (finite value, epoch-ms `asOf`). `secret` exposes only
 * the names the descriptor declares. Never throws.
 */
export async function readWatchSource(
  source: Extract<WatchSourceBinding, { pull: WatchPullChannel }>,
  params: Readonly<Record<string, string | number>>,
  env: Readonly<Record<string, unknown>>,
  fetcher: typeof fetch,
  now: number,
): Promise<WatchReadOutcome> {
  const { descriptor } = source;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new WatchCheckFailure('source_timeout', `source ${descriptor.id} did not answer within ${WATCH_SOURCE_TIMEOUT_MS} ms`));
    }, WATCH_SOURCE_TIMEOUT_MS);
  });
  const io: WatchSourceIo = {
    fetch: fetcher,
    secret: name => {
      if (!descriptor.secrets.includes(name)) return undefined;
      const value = env[name];
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    },
    signal: controller.signal,
    now,
    maxBytes: descriptor.maxBytes ?? WATCH_SOURCE_MAX_BYTES_DEFAULT,
  };
  try {
    const reading = await Promise.race([source.pull.read(params, io, descriptor), timeout]);
    if (typeof reading?.value !== 'number' || !Number.isFinite(reading.value)) return { ok: false, code: 'source_not_number', message: `source ${descriptor.id} returned no finite number` };
    if (!isEpoch(reading.asOf)) return { ok: false, code: 'source_failed', message: `source ${descriptor.id} returned an asOf that is not epoch ms` };
    return { ok: true, reading: { value: reading.value, asOf: reading.asOf } };
  } catch (error) {
    if (error instanceof WatchCheckFailure) return { ok: false, code: error.code, message: error.message };
    if (controller.signal.aborted) return { ok: false, code: 'source_timeout', message: `source ${descriptor.id} timed out` };
    return { ok: false, code: 'source_failed', message: `source ${descriptor.id} failed: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

// ---------------------------------------------------------------------------
// json-number: the SDK's only reference source (D5)
// ---------------------------------------------------------------------------

export interface JsonNumberPullChannelSpec {
  /**
   * The HTTPS URL, declared by the template builder. Watch configs never choose
   * it: their params only fill `{name}` placeholders, each `encodeURIComponent`-ed,
   * and no placeholder may sit in the origin, so a data secret is only ever sent
   * to the host written here.
   */
  readonly url: string;
  /** RFC 6901 JSON Pointer to the finite number. */
  readonly pointer: string;
  /** RFC 6901 JSON Pointer to the data timestamp; absent, `asOf` is the check time. */
  readonly asOfPointer?: string;
  /** Unit of the `asOfPointer` value: epoch ms, epoch seconds, or an ISO 8601 string. Default `ms`. */
  readonly asOfUnit?: 'ms' | 's' | 'iso';
  /** Sends one declared secret as one request header. */
  readonly secretHeader?: { readonly header: string; readonly secret: string };
}

const PLACEHOLDER = /\{([A-Za-z0-9]+)\}/g;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;

/** RFC 6901 reference tokens of a pointer; throws on syntax. */
function pointerTokens(pointer: string, what: string): string[] {
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) throw new TypeError(`${what} must be "" or start with "/"`);
  return pointer.slice(1).split('/').map(token => {
    if (/~(?![01])/.test(token)) throw new TypeError(`${what} has a bad escape in ${JSON.stringify(token)}`);
    return token.replace(/~1/g, '/').replace(/~0/g, '~');
  });
}

/** Resolves pointer tokens in a parsed JSON document; undefined when a token does not resolve. */
function resolvePointer(document: unknown, tokens: readonly string[]): unknown {
  let node = document;
  for (const token of tokens) {
    if (Array.isArray(node)) {
      if (!/^(0|[1-9]\d*)$/.test(token)) return undefined;
      node = node[Number(token)];
    } else if (node !== null && typeof node === 'object' && Object.hasOwn(node, token)) {
      node = (node as Record<string, unknown>)[token];
    } else return undefined;
  }
  return node;
}

/**
 * HTTPS GET of a builder-declared URL, one number at a JSON Pointer, optionally
 * one declared secret as a header. Registration checks that the placeholders
 * match the descriptor's params and the header uses a declared secret. Redirects
 * are refused so the secret header never leaves the declared host.
 */
export function jsonNumberPullChannel(spec: JsonNumberPullChannelSpec): WatchPullChannel {
  const where = 'jsonNumberPullChannel';
  const { url: templateUrl, pointer, asOfPointer } = spec;
  const names = [...templateUrl.matchAll(PLACEHOLDER)].map(m => m[1]!);
  const filled = templateUrl.replace(PLACEHOLDER, 'x');
  let parsed: URL;
  try { parsed = new URL(filled); } catch { throw new TypeError(`${where}: url is not a URL`); }
  if (parsed.protocol !== 'https:') throw new TypeError(`${where}: url must be https`);
  if (/[{}]/.test(filled)) throw new TypeError(`${where}: url placeholders must be {paramName}`);
  const origin = /^https:\/\/[^/?#]*/i.exec(templateUrl)?.[0];
  if (origin === undefined || origin.includes('{')) throw new TypeError(`${where}: url origin must not contain a placeholder`);
  const valueTokens = pointerTokens(pointer, `${where}: pointer`);
  const asOfTokens = asOfPointer === undefined ? undefined : pointerTokens(asOfPointer, `${where}: asOfPointer`);
  const asOfUnit = spec.asOfUnit ?? 'ms';
  if (spec.asOfUnit !== undefined && asOfTokens === undefined) throw new TypeError(`${where}: asOfUnit needs asOfPointer`);
  if (!['ms', 's', 'iso'].includes(asOfUnit)) throw new TypeError(`${where}: asOfUnit must be ms, s or iso`);
  const header = spec.secretHeader && { ...spec.secretHeader };
  if (header && !HEADER_NAME.test(header.header)) throw new TypeError(`${where}: secretHeader.header is not a header name`);

  return {
    validate(descriptor) {
      const declared = Object.keys(descriptor.params);
      for (const name of names) if (!declared.includes(name)) throw new TypeError(`${where}: url placeholder {${name}} is not a param`);
      for (const name of declared) if (!names.includes(name)) throw new TypeError(`${where}: param ${name} has no url placeholder`);
      if (header && !descriptor.secrets.includes(header.secret)) throw new TypeError(`${where}: secretHeader.secret ${header.secret} is not in descriptor.secrets`);
    },
    async read(params, io, { id }) {
      const url = templateUrl.replace(PLACEHOLDER, (_, name: string) => encodeURIComponent(String(params[name])));
      const headers: Record<string, string> = { accept: 'application/json' };
      if (header) {
        const secret = io.secret(header.secret);
        if (secret === undefined) throw new WatchCheckFailure('secret_missing', `source ${id} needs secret ${header.secret}`);
        headers[header.header] = secret;
      }
      let response: Response;
      try {
        response = await io.fetch(url, { method: 'GET', headers, redirect: 'manual', signal: io.signal });
      } catch (error) {
        if (io.signal.aborted) throw new WatchCheckFailure('source_timeout', `source ${id} timed out`);
        throw new WatchCheckFailure('source_failed', `source ${id} request failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (response.status < 200 || response.status > 299) {
        await response.body?.cancel();
        throw new WatchCheckFailure('source_http_error', `source ${id} answered HTTP ${response.status}`);
      }
      const bytes = await boundedBytes(response, io.maxBytes, () => new WatchCheckFailure('source_too_large', `source ${id} response exceeds ${io.maxBytes} bytes`));
      let document: unknown;
      try { document = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new WatchCheckFailure('source_not_json', `source ${id} answered with a body that is not JSON`); }
      const value = resolvePointer(document, valueTokens);
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new WatchCheckFailure('source_not_number', `source ${id}: ${pointer} is not a finite number`);
      if (asOfTokens === undefined) return { value, asOf: io.now };
      const raw = resolvePointer(document, asOfTokens);
      const asOf = asOfUnit === 'iso'
        ? (typeof raw === 'string' ? Date.parse(raw) : Number.NaN)
        : (typeof raw === 'number' ? Math.round(asOfUnit === 's' ? raw * 1000 : raw) : Number.NaN);
      if (!isEpoch(asOf)) throw new WatchCheckFailure('source_not_number', `source ${id}: ${asOfPointer} is not a ${asOfUnit} timestamp`);
      return { value, asOf };
    },
  };
}
