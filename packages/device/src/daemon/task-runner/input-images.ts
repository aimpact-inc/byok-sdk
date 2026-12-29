import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type InputImageBlobRef } from '@byok-sdk/wire';
import { MOST_IMAGE_BYTES } from '@byok-sdk/wire/internal';
import type { RuntimeInputImage } from '@byok-sdk/runtime';
import { BlobIntegrityError, type BlobClient } from '../blob-client.js';
import type { ExecutionScratch } from '@byok-sdk/platform';

const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' } as const;

export async function materializeInputImages(
  images: readonly InputImageBlobRef[], blobClient: Pick<BlobClient, 'downloadBlob'>, scratch: ExecutionScratch, signal: AbortSignal,
): Promise<readonly RuntimeInputImage[]> {
  const files: RuntimeInputImage[] = [];
  // Codex can read a file after acknowledging input. Keep it for the execution.
  for (const { blob, mediaType } of images) {
    signal.throwIfAborted();
    if (blob.size <= 0 || blob.size > MOST_IMAGE_BYTES) {
      throw new BlobIntegrityError(`Input image must be between 1 and ${MOST_IMAGE_BYTES} bytes.`);
    }
    const bytes = await blobClient.downloadBlob(blob, { signal, maxBytes: blob.size });
    signal.throwIfAborted();
    const path = join(scratch.sdkDir, `${randomUUID()}.${extension[mediaType]}`);
    await writeFile(path, bytes, { mode: 0o600, flag: 'wx', signal });
    files.push({ path, mediaType });
  }
  signal.throwIfAborted();
  return files;
}
