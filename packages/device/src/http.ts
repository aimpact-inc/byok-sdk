import { classifyModelProviderHttpError } from '@byok-sdk/runtime/internal';
import { ByokKeysError } from '@byok-sdk/platform';
import { normalizeProviderUrl } from '@byok-sdk/runtime';

export { classifyModelProviderHttpError };
export { modelApiUrl } from '@byok-sdk/runtime/internal';

/** Injectable `fetch`. Defaults to `globalThis.fetch` at every call site. */
export type ProviderFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Whether a fetch failure represents an unreachable provider. */
export function isProviderTransportError(error: unknown): error is TypeError {
  return error instanceof TypeError;
}

/** Response body ceiling, ported from `providers.ts:106`. */
export const PROVIDER_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Default total request deadline, ported from `providers.ts:107`. Clients
 * accept `requestTimeoutMs` because long non-streaming generations exceed it.
 */
export const PROVIDER_TIMEOUT_MS = 15_000;

/** Largest delay `setTimeout` honors; a longer one fires immediately. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Validate a total request deadline: a whole number of milliseconds a timer can hold. */
export function providerRequestTimeoutMs(value: number = PROVIDER_TIMEOUT_MS): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_DELAY_MS) {
    throw new RangeError(`Provider request timeout must be an integer from 1 to ${MAX_TIMER_DELAY_MS} ms`);
  }
  return value;
}

/**
 * Issue a provider request under the source's guards
 * (`providers.ts:1711-1743`): the URL is re-validated immediately before the
 * call, the caller's abort signal is chained, and an internal timeout aborts
 * with a distinguishable reason so a timeout maps to
 * `PROVIDER_REQUEST_TIMEOUT` rather than a bare `AbortError`. `timeoutMs`
 * bounds the whole round trip, body reads included. The returned
 * response owns the guarded body: consume or cancel it to release the guard;
 * otherwise the original deadline cancels it. Neither headers nor body reads
 * depend on the injected transport honoring its abort signal.
 */
export async function fetchWithProviderGuards(
  fetchImpl: ProviderFetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  timeoutMs: number = PROVIDER_TIMEOUT_MS,
): Promise<Response> {
  const deadlineMs = providerRequestTimeoutMs(timeoutMs);
  normalizeProviderUrl(url);
  signal.throwIfAborted();
  const controller = new AbortController();
  let ownedResponse: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let finished = false;
  let cleanedUp = false;
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  // The header race may already be settled when body cancellation rejects this.
  void aborted.catch(() => {});
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearTimeout(timeout);
    signal.removeEventListener('abort', onAbort);
  };
  const disposeBody = (reason: unknown) => {
    // Transfer ownership out before cancellation: observer, abort and await
    // continuation may all try to dispose, but only one owns the resource.
    const ownedReader = reader;
    const response = ownedResponse;
    reader = undefined;
    ownedResponse = undefined;
    // An injected cancel hook may itself stall or reject. Never await it.
    if (ownedReader) {
      void ownedReader.cancel(reason).catch(() => {});
      ownedReader.releaseLock();
    } else if (response) {
      void response.body?.cancel(reason).catch(() => {});
    }
  };
  const abort = (reason: unknown) => {
    if (finished) return;
    finished = true;
    cleanup();
    rejectAbort(reason);
    bodyController?.error(reason);
    disposeBody(reason);
    controller.abort(reason);
  };
  const onAbort = () => abort(signal.reason);
  const timeout = setTimeout(() => abort(new ByokKeysError(
    'PROVIDER_REQUEST_TIMEOUT',
    'Provider request timed out',
  )), deadlineMs);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const pending = Promise.resolve(fetchImpl(url, { ...init, signal: controller.signal }));
    // Acquire ownership in the first response reaction, including when fetch
    // ignores abort. Keep it across the race's separate await continuation.
    void pending.then(response => {
      ownedResponse = response;
      if (finished) disposeBody(controller.signal.reason);
    }, () => {});
    const response = await Promise.race([pending, aborted]);
    if (finished) {
      disposeBody(controller.signal.reason);
      throw controller.signal.reason;
    }
    if (!response.body) {
      ownedResponse = undefined;
      finished = true;
      cleanup();
      return response;
    }
    reader = response.body.getReader();
    ownedResponse = undefined;
    // Keep reads demand-driven so bounded consumers can stop at the crossing
    // chunk without this wrapper prefetching another source chunk.
    const body = new ReadableStream<Uint8Array>({
      start(streamController) { bodyController = streamController; },
      async pull(streamController) {
        try {
          const chunk = await reader!.read();
          if (finished) return;
          if (chunk.done) {
            finished = true;
            cleanup();
            reader!.releaseLock();
            streamController.close();
          } else {
            streamController.enqueue(chunk.value);
          }
        } catch (error) {
          if (finished) return;
          finished = true;
          cleanup();
          reader!.releaseLock();
          streamController.error(error);
        }
      },
      cancel(reason) {
        if (finished) return;
        finished = true;
        cleanup();
        disposeBody(reason);
        controller.abort(reason);
      },
    }, { highWaterMark: 0 });
    const guarded = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    // Rewrapping transfers body ownership but must retain fetch metadata.
    for (const key of ['url', 'redirected', 'type'] as const) {
      Object.defineProperty(guarded, key, { value: response[key] });
    }
    return guarded;
  } catch (error) {
    finished = true;
    cleanup();
    disposeBody(error);
    throw error;
  }
}

/**
 * Read a JSON body with a size ceiling (`providers.ts:1825-1851`). The
 * `content-length` check is an early exit. Count actual transport body bytes
 * before decoding each chunk: headers may be absent, false, or compressed.
 * Cancel at the first chunk crossing the ceiling without waiting for EOF.
 */
export function parseBoundedJsonResponse(response: Response): Promise<unknown> {
  return parseBoundedJsonResponseWithReadError(response);
}

/** Apply a caller's transport error mapping only to reads from the response stream. */
export async function parseBoundedJsonResponseWithReadError(
  response: Response,
  mapReadError?: (error: unknown) => unknown,
): Promise<unknown> {
  const contentLength = Number(response.headers.get('content-length'));
  if (
    Number.isFinite(contentLength) &&
    contentLength > PROVIDER_RESPONSE_MAX_BYTES
  ) {
    void response.body?.cancel().catch(() => {});
    throw new ByokKeysError(
      'PROVIDER_RESPONSE_TOO_LARGE',
      'Provider response exceeds the local safety limit',
    );
  }
  if (response.bodyUsed) throw new TypeError('Response body is already consumed');
  let text = '';
  const reader = response.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder();
    let bytes = 0;
    try {
      for (;;) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch (error) {
          throw mapReadError?.(error) ?? error;
        }
        const { done, value } = chunk;
        if (done) break;
        // Fetch exposes decompressed bytes. Do not decode or retain a chunk
        // that exceeds the remaining budget, even if no EOF ever arrives.
        if (value.byteLength > PROVIDER_RESPONSE_MAX_BYTES - bytes) {
          throw new ByokKeysError(
            'PROVIDER_RESPONSE_TOO_LARGE',
            'Provider response exceeds the local safety limit',
          );
        }
        bytes += value.byteLength;
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } catch (error) {
      // Cancellation hooks are untrusted: release our lock and reject now.
      void reader.cancel(error).catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ByokKeysError(
      'PROVIDER_RESPONSE_INVALID',
      'Provider returned invalid JSON',
    );
  }
}

/**
 * Parse a model-provider response, mapping non-2xx to a classified error
 * (`providers.ts:1748-1769`). The source's `context` parameter only chose
 * between two error classes; this package has one, so the parameter is gone.
 */
export async function readModelProviderResponse(
  response: Response,
): Promise<unknown> {
  let payload: unknown;
  try {
    payload = await parseBoundedJsonResponse(response);
  } catch (error) {
    if (
      !response.ok &&
      error instanceof ByokKeysError &&
      error.code === 'PROVIDER_RESPONSE_INVALID'
    ) {
      throw modelProviderHttpError(response.status, undefined);
    }
    throw error;
  }
  if (!response.ok) {
    throw modelProviderHttpError(response.status, payload);
  }
  return payload;
}

function modelProviderHttpError(
  status: number,
  payload: unknown,
): ByokKeysError {
  return new ByokKeysError(
    classifyModelProviderHttpError(status, payload),
    `Model provider request failed with HTTP ${status}`,
    { httpStatus: status },
  );
}

/**
 * Flatten a message content field to text (`providers.ts:1955-1971`). Both
 * dialects return either a string or an array of typed blocks.
 */
export function modelMessageText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map(objectValue)
      .filter(
        (item): item is Record<string, unknown> =>
          item !== undefined && typeof item.text === 'string',
      )
      .map((item) => item.text as string)
      .join('');
  }
  throw new ByokKeysError(
    'MODEL_RESPONSE_INVALID',
    'Model response did not contain text',
  );
}

export function objectValue(
  value: unknown,
): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** `providers.ts:2301-2308` — an empty completion does not prove a live key. */
export function assertLiveModelResponse(value: string): void {
  if (value.trim().length === 0) {
    throw new ByokKeysError(
      'MODEL_RESPONSE_INVALID',
      'Model provider returned an empty completion during connection validation',
    );
  }
}
