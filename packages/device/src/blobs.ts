import { createHash } from 'node:crypto';
import type { BlobRef } from '@byok-sdk/wire';
import type { AuthManager } from './daemon/auth-manager.js';
import {
  BlobClient,
  BlobIntegrityError,
  BlobRequestAbortedError,
  type BlobClientOptions,
  type BlobRequestOptions,
} from './daemon/blob-client.js';

export type BlobErrorCode = 'missing' | 'mismatch' | 'too_long' | 'unavailable';

export class BlobError extends Error {
  readonly code: BlobErrorCode;
  readonly maxBytes?: number;

  constructor(
    code: BlobErrorCode,
    message: string,
    options?: ErrorOptions & { readonly maxBytes?: number },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'BlobError';
    this.code = code;
    if (options?.maxBytes !== undefined) this.maxBytes = options.maxBytes;
  }
}

/** Download port matching Rust `byok_device::blobs::Download`. */
export interface Download {
  fetch(blobRef: BlobRef, maxBytes: number, options?: BlobRequestOptions): Promise<Uint8Array>;
}

/** Upload port matching Rust `byok_device::blobs::Upload`. */
export interface Upload {
  upload(
    bytes: Uint8Array,
    contentType: string,
    options?: BlobRequestOptions & { readonly idempotencyKey?: string },
  ): Promise<BlobRef>;
}

function mapBlobError(error: unknown, maxBytes?: number): BlobError {
  if (error instanceof BlobError) return error;
  if (error instanceof BlobIntegrityError) {
    return new BlobError('mismatch', error.message, { cause: error });
  }
  if (error instanceof BlobRequestAbortedError) {
    return new BlobError('unavailable', error.message, { cause: error });
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/HTTP 404\b/u.test(message)) {
    return new BlobError('missing', message, { cause: error });
  }
  if (/exceeds|too large|maxBytes/iu.test(message)) {
    return new BlobError('too_long', message, { cause: error, maxBytes });
  }
  return new BlobError('unavailable', message, { cause: error });
}

/** Computes `sha256:<hex>` matching Rust `byok_device::blobs::digest`. */
export function blobDigest(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/**
 * Rust-aligned `Blobs` over the 0.57.1 `BlobClient`, preserving SHA-256 and size
 * verification and authenticated upload/download endpoints.
 */
export class Blobs implements Download, Upload {
  readonly #client: BlobClient;

  constructor(client: BlobClient) {
    this.#client = client;
  }

  static fromAuth(serverUrl: string, auth: AuthManager, options: BlobClientOptions = {}): Blobs {
    return new Blobs(new BlobClient(serverUrl, auth, options));
  }

  async fetch(blobRef: BlobRef, maxBytes: number, options: BlobRequestOptions = {}): Promise<Uint8Array> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new BlobError('too_long', 'maxBytes must be a non-negative safe integer', { maxBytes });
    }
    if (blobRef.size > maxBytes) {
      throw new BlobError('too_long', `blob size ${blobRef.size} exceeds ${maxBytes}`, { maxBytes });
    }
    try {
      const bytes = await this.#client.downloadBlob(blobRef, { ...options, maxBytes });
      if (bytes.byteLength > maxBytes) {
        throw new BlobError('too_long', `blob size ${bytes.byteLength} exceeds ${maxBytes}`, { maxBytes });
      }
      if (blobDigest(bytes) !== blobRef.contentHash) {
        throw new BlobError('mismatch', 'downloaded blob digest does not match BlobRef.contentHash');
      }
      return bytes;
    } catch (error) {
      throw mapBlobError(error, maxBytes);
    }
  }

  async upload(
    bytes: Uint8Array,
    contentType: string,
    options: BlobRequestOptions & { readonly idempotencyKey?: string } = {},
  ): Promise<BlobRef> {
    try {
      return await this.#client.uploadArtifact(bytes, contentType, options);
    } catch (error) {
      throw mapBlobError(error);
    }
  }
}
