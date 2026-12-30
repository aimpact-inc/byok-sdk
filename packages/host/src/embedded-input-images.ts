import { ByokCloudError } from '@byok-sdk/store';
import { ByokCoreError, type TenantId, isCoreError } from '@byok-sdk/kernel';
import { type InputImageBlobRef } from '@byok-sdk/wire';
import { InputImageBlobRefSchema } from '@byok-sdk/wire/internal';
import type { FacadeStoreComposition } from '@byok-sdk/store/sqlite';

export interface UploadInputImage {
  readonly bytes: Uint8Array;
  readonly contentType: InputImageBlobRef['mediaType'];
}

export function createImageUploads(composition: FacadeStoreComposition, tenant: TenantId, maxBytes: number) {
  let uploader: Promise<ReturnType<typeof import('./input-image-upload.js').createImageUploader>> | undefined;
  return async (input: UploadInputImage): Promise<InputImageBlobRef> => {
    if (input === null || typeof input !== 'object') {
      throw new ByokCloudError('coordination_input_invalid', 'An input image needs bytes and a content type.');
    }
    const { bytes, contentType } = input;
    if (!(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer) || bytes.byteLength === 0 ||
      !InputImageBlobRefSchema.shape.mediaType.safeParse(contentType).success) {
      throw new ByokCloudError('coordination_input_invalid', 'An input image needs nonempty bytes and a supported content type.');
    }
    if (bytes.byteLength > maxBytes) {
      throw new ByokCoreError('storage_object_too_large', `An input image may contain at most ${maxBytes} bytes.`);
    }
    const snapshot = new Uint8Array(bytes);
    try {
      uploader ??= import('./input-image-upload.js')
        .then(module => module.createImageUploader(composition, tenant))
        .catch(cause => {
          uploader = undefined;
          throw cause;
        });
      return await (await uploader)(snapshot, contentType);
    } catch (cause) {
      if (isCoreError(cause)) throw cause;
      throw new InputImageUploadError({ cause });
    }
  };
}

export class InputImageUploadError extends Error {
  readonly code = 'blob_upload_failed';

  constructor(options?: ErrorOptions) {
    super('The Host could not store the input image.', options);
    this.name = 'InputImageUploadError';
  }
}
