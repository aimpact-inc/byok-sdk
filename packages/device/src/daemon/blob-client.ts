import { createHash, randomUUID } from 'node:crypto';
import { BYOK_BLOBS_PATH, byokBlobFinalizePath, byokBlobUrlPath } from '@byok-sdk/wire/internal';
import type { BlobRef } from '@byok-sdk/wire';
import type { AuthManager } from './auth-manager.js';
import { isDeviceNotRegistered } from './auth-manager.js';
import { BlobHttpError } from './blob-http-error.js';
import { authedFetch } from './http-client.js';
import { toHttpBase } from './url.js';

export type BlobRequestAbortReason = 'deadline' | 'cancelled';

/** A blob request/body read did not complete before its deadline or its owner cancelled it. */
export class BlobRequestAbortedError extends Error {
  constructor(readonly reason: BlobRequestAbortReason) {
    super(reason === 'deadline' ? 'blob request deadline elapsed' : 'blob request cancelled');
    this.name = 'BlobRequestAbortedError';
  }
}

export class BlobIntegrityError extends Error {}

export interface BlobClientOptions {
  /** Bound for each individual HTTP request and response-body read. Default: 15 seconds. */
  requestDeadlineMs?: number;
  /** Daemon lifecycle authority; aborting it stops all in-flight blob I/O. */
  signal?: AbortSignal;
}

export interface BlobRequestOptions {
  /** Task lifecycle authority; aborting it stops this transfer before finalization. */
  signal?: AbortSignal;
}

/** Seam `TaskRunner` depends on, so tests can substitute a fake without spinning up real HTTP endpoints. */
export interface BlobResolver {
  resolveInstruction(blobRef: BlobRef, options?: BlobRequestOptions): Promise<string>;
  uploadArtifact(
    content: string | Uint8Array,
    contentType: string,
    options?: BlobRequestOptions & { readonly idempotencyKey?: string },
  ): Promise<BlobRef>;
}

/**
 * HTTP-side blob transfer (protocol §7): resolving an instruction `blobRef`
 * into its actual content, and uploading an artifact too large to inline.
 * Both require a valid bearer token, handled via `authedFetch`.
 */
export class BlobClient implements BlobResolver {
  private readonly requestDeadlineMs: number;

  constructor(
    private readonly serverUrl: string,
    private readonly auth: AuthManager,
    private readonly options: BlobClientOptions = {},
  ) {
    const requestDeadlineMs = options.requestDeadlineMs ?? 15_000;
    if (!Number.isSafeInteger(requestDeadlineMs) || requestDeadlineMs <= 0) {
      throw new Error('BlobClient requestDeadlineMs must be a positive safe integer');
    }
    this.requestDeadlineMs = requestDeadlineMs;
  }

  /** `blobRef` -> `GET /byok/blobs/:id/url` -> fetch the presigned download URL -> text content. Always resolves fresh rather than trusting any inlined `BlobRef.url`, per docs/protocol.md §7. */
  async resolveInstruction(blobRef: BlobRef, options: BlobRequestOptions = {}): Promise<string> {
    return new TextDecoder().decode(await this.downloadBlob(blobRef, options));
  }

  /** The blob's bytes, after the declared SHA-256 and size check. */
  async downloadBlob(blobRef: BlobRef, options: BlobRequestOptions & { readonly maxBytes?: number } = {}): Promise<Uint8Array> {
    const base = toHttpBase(this.serverUrl);
    const urlRes = await this.#request(
      (signal) => authedFetch(new URL(byokBlobUrlPath(blobRef.blobId), base), { method: 'GET', signal }, this.auth),
      options.signal,
    );
    this.#throwIfAborted(options.signal, urlRes);
    if (!urlRes.ok) {
      throw new Error(`failed to resolve blob download url: HTTP ${urlRes.status} ${await this.#safeErrorText(urlRes, options.signal)}`.trimEnd());
    }
    const { downloadUrl } = await this.#readJson<{ downloadUrl?: unknown }>(urlRes, options.signal);
    if (typeof downloadUrl !== 'string' || downloadUrl.length === 0) {
      throw new Error('failed to resolve blob download url: response omitted downloadUrl');
    }

    // LocalDiskBlobStore returns a same-origin relative URL while object stores
    // return an absolute presigned URL; URL resolution is structural for both.
    const contentRes = await this.#request((signal) => fetch(new URL(downloadUrl, base), { signal }), options.signal);
    this.#throwIfAborted(options.signal, contentRes);
    if (!contentRes.ok) {
      throw new Error(`failed to download blob content: HTTP ${contentRes.status}`);
    }
    const bytes = await this.#readBody(contentRes, options.signal, options.maxBytes);
    const observedHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (observedHash !== blobRef.contentHash || bytes.length !== blobRef.size) {
      throw new BlobIntegrityError(
        `downloaded blob failed declared integrity: expected ${blobRef.contentHash}/${blobRef.size} bytes, observed ${observedHash}/${bytes.length} bytes`,
      );
    }
    return bytes;
  }

  /** `POST /byok/blobs` -> PUT the bytes to the presigned URL -> finalize into a `BlobRef`. */
  async uploadArtifact(
    content: string | Uint8Array,
    contentType: string,
    options: BlobRequestOptions & { readonly idempotencyKey?: string } = {},
  ): Promise<BlobRef> {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    const contentHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const base = toHttpBase(this.serverUrl);
    const reservationId = options.idempotencyKey ?? `blob_${randomUUID()}`;

    const createRes = await this.#request(
      (signal) => authedFetch(
        new URL(BYOK_BLOBS_PATH, base),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': reservationId },
          body: JSON.stringify({ size: bytes.length, contentType, contentHash }),
          signal,
        },
        this.auth,
      ),
      options.signal,
    );
    if (!createRes.ok) {
      throw await this.#refusal('failed to create blob', createRes, options.signal);
    }
    const { blobId, uploadUrl } = await this.#readJson<{ blobId?: unknown; uploadUrl?: unknown }>(createRes, options.signal);
    if (typeof blobId !== 'string' || blobId.length === 0 || typeof uploadUrl !== 'string' || uploadUrl.length === 0) {
      throw new Error('failed to create blob: response omitted blobId or uploadUrl');
    }
    const blobRef: BlobRef = { blobId, contentHash, size: bytes.length, contentType };

    if (options.idempotencyKey !== undefined && await this.#hasExactCommittedBlob(base, blobRef, options.signal)) {
      return blobRef;
    }

    const putRes = await this.#request(
      (signal) => fetch(new URL(uploadUrl, base), {
        method: 'PUT',
        headers: { 'content-type': contentType },
        body: bytes,
        signal,
      }),
      options.signal,
    );
    if (!putRes.ok) {
      throw new BlobHttpError(`failed to upload blob content: HTTP ${putRes.status}`, putRes.status, true);
    }

    this.#throwIfAborted(options.signal);
    await this.#finalize(base, blobId, reservationId, options.signal);
    return blobRef;
  }

  async #hasExactCommittedBlob(base: string, blobRef: BlobRef, signal: AbortSignal | undefined): Promise<boolean> {
    const urlRes = await this.#request(
      (requestSignal) => authedFetch(new URL(byokBlobUrlPath(blobRef.blobId), base), { method: 'GET', signal: requestSignal }, this.auth),
      signal,
    );
    if (urlRes.status === 404) return false;
    if (!urlRes.ok) {
      throw new Error(`failed to read back idempotent blob: HTTP ${urlRes.status} ${await this.#safeErrorText(urlRes, signal)}`.trimEnd());
    }
    const { downloadUrl } = await this.#readJson<{ downloadUrl?: unknown }>(urlRes, signal);
    if (typeof downloadUrl !== 'string' || downloadUrl.length === 0) {
      throw new Error('failed to read back idempotent blob: response omitted downloadUrl');
    }
    const contentRes = await this.#request((requestSignal) => fetch(new URL(downloadUrl, base), { signal: requestSignal }), signal);
    if (contentRes.status === 404) return false;
    if (!contentRes.ok) {
      throw new Error(`failed to read back idempotent blob content: HTTP ${contentRes.status}`);
    }
    const bytes = await this.#readBody(contentRes, signal);
    const observedHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (observedHash !== blobRef.contentHash || bytes.length !== blobRef.size) {
      throw new Error(
        `idempotent blob readback failed declared integrity: expected ${blobRef.contentHash}/${blobRef.size} bytes, observed ${observedHash}/${bytes.length} bytes`,
      );
    }
    return true;
  }

  async #finalize(base: string, blobId: string, reservationId: string, signal: AbortSignal | undefined): Promise<void> {
    let lastFailure: unknown;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      this.#throwIfAborted(signal);
      let response: Response;
      try {
        response = await this.#request(
          (requestSignal) => authedFetch(
            new URL(byokBlobFinalizePath(blobId), base),
            { method: 'POST', headers: { 'idempotency-key': reservationId }, signal: requestSignal },
            this.auth,
          ),
          signal,
        );
      } catch (error) {
        lastFailure = error;
        if (attempt === 2) throw error;
        continue;
      }
      if (response.ok) return;
      if (response.status < 500 || attempt === 2) {
        throw await this.#refusal('failed to finalize blob', response, signal);
      }
      lastFailure = new Error(`failed to finalize blob: HTTP ${response.status}`);
    }
    throw lastFailure;
  }

  async #refusal(what: string, res: Response, signal: AbortSignal | undefined): Promise<BlobHttpError> {
    const body = await this.#safeErrorText(res, signal);
    return new BlobHttpError(`${what}: HTTP ${res.status} ${body}`.trimEnd(), res.status, false, res.status === 401 && isDeviceNotRegistered(body));
  }

  async #readJson<T>(res: Response, signal: AbortSignal | undefined): Promise<T> {
    return JSON.parse(await this.#readText(res, signal)) as T;
  }

  async #safeErrorText(res: Response, signal: AbortSignal | undefined): Promise<string> {
    try {
      return await this.#readText(res, signal);
    } catch (error) {
      if (error instanceof BlobRequestAbortedError) throw error;
      return '';
    }
  }

  async #readText(res: Response, signal: AbortSignal | undefined): Promise<string> {
    return new TextDecoder().decode(await this.#readBody(res, signal));
  }

  /**
   * `Response.arrayBuffer()` only leaves cancellation observable through the
   * Fetch implementation. Read the body directly so our lifecycle/deadline
   * authority cancels the actual stream even when a fetch implementation has
   * already resolved at headers.
   */
  async #readBody(res: Response, signal: AbortSignal | undefined, maxBytes?: number): Promise<Uint8Array> {
    try {
      return await this.#request(async (requestSignal) => {
        if (res.body === null) return new Uint8Array();
        const reader = res.body.getReader();
        const cancelBody = (): void => {
          void reader.cancel().catch(() => undefined);
        };
        requestSignal.addEventListener('abort', cancelBody, { once: true });
        try {
          const chunks: Uint8Array[] = [];
          let length = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (maxBytes !== undefined && value.byteLength > maxBytes - length) {
              cancelBody();
              throw new BlobIntegrityError(`Downloaded blob exceeds its ${maxBytes}-byte read limit.`);
            }
            chunks.push(value);
            length += value.byteLength;
          }
          const bytes = new Uint8Array(length);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return bytes;
        } finally {
          requestSignal.removeEventListener('abort', cancelBody);
          reader.releaseLock();
        }
      }, signal);
    } catch (error) {
      // Cancellation may have landed after headers but before #request could
      // acquire a reader. A reader already owned by us cancels itself; an
      // unlocked Response still needs explicit nonblocking disposal here.
      if (error instanceof BlobRequestAbortedError && !res.body?.locked) {
        void res.body?.cancel().catch(() => undefined);
      }
      throw error;
    }
  }

  #throwIfAborted(signal: AbortSignal | undefined, response?: Response): void {
    if (this.options.signal?.aborted || signal?.aborted) {
      void response?.body?.cancel().catch(() => undefined);
      throw new BlobRequestAbortedError('cancelled');
    }
  }

  async #request<T>(request: (signal: AbortSignal) => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    this.#throwIfAborted(signal);
    const controller = new AbortController();
    let abortReason: BlobRequestAbortReason = 'cancelled';
    const abort = (reason: BlobRequestAbortReason): void => {
      if (controller.signal.aborted) return;
      abortReason = reason;
      controller.abort();
    };
    const inheritedSignals = [this.options.signal, signal].filter((value): value is AbortSignal => value !== undefined);
    const abortForCancellation = (): void => abort('cancelled');
    for (const inheritedSignal of inheritedSignals) {
      inheritedSignal.addEventListener('abort', abortForCancellation, { once: true });
    }
    const deadline = setTimeout(() => abort('deadline'), this.requestDeadlineMs);
    deadline.unref?.();
    // Keep a received Response owned until it is actually returned to the
    // caller. An abort can win between promise continuations, or fetch can
    // resolve late despite its signal. Neither may abandon an unread body.
    let response: Response | undefined;
    let responseDiscarded = false;
    const discardResponse = (): void => {
      if (response === undefined || responseDiscarded) return;
      responseDiscarded = true;
      void response.body?.cancel().catch(() => undefined);
    };
    let rejectAbort: (error: BlobRequestAbortedError) => void = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const rejectOnAbort = (): void => { discardResponse(); rejectAbort(new BlobRequestAbortedError(abortReason)); };
    controller.signal.addEventListener('abort', rejectOnAbort, { once: true });
    try {
      const operation = request(controller.signal).then(value => {
        if (value instanceof Response) response = value;
        if (controller.signal.aborted) {
          discardResponse();
          throw new BlobRequestAbortedError(abortReason);
        }
        return value;
      });
      const value = await Promise.race([operation, aborted]);
      if (controller.signal.aborted) { discardResponse(); throw new BlobRequestAbortedError(abortReason); }
      return value;
    } catch (error) {
      if (error instanceof BlobRequestAbortedError) throw error;
      if (controller.signal.aborted) throw new BlobRequestAbortedError(abortReason);
      throw error;
    } finally {
      clearTimeout(deadline);
      controller.signal.removeEventListener('abort', rejectOnAbort);
      for (const inheritedSignal of inheritedSignals) {
        inheritedSignal.removeEventListener('abort', abortForCancellation);
      }
    }
  }
}
