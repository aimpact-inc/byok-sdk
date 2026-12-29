/**
 * Sealed contents as a header and the ciphertext bytes, so a test can change or
 * swap one part. The functions go through `Sealer` and `Opener`. The caller
 * passes the module, because a scope key of the source is not one of the build.
 * The vectors also run in browsers and on workerd, so nothing here needs Node.
 */
import type { JsonObject } from '../../attestation';
import type { SealedPayload } from '../../sealed-payload';
import { type P256PublicJwk, decodeBase64Url, encodeBase64Url, hex, sha256 } from '../../sealed-payload/primitives';
import { SEALED_INLINE_MAX_PADDED_LENGTH } from '../../wire-scalars';
import type {
  OpenerParts,
  SealedBinding,
  SealedContentHeaderV2,
  SealedContentOpenFailure,
  SealedContentOpenResult,
  SealerParts,
} from '../../sealed-payload/sealed-content';

export interface SealInput<Key> extends Omit<SealerParts, 'scopeKey' | 'scopeId' | 'epoch'> {
  readonly scopeKey: Key;
  readonly scope: { readonly id: string; readonly epoch: number };
  readonly plaintext: JsonObject;
  readonly maxContentLength: number;
}

export interface ContentParts {
  readonly header: SealedContentHeaderV2;
  readonly ciphertext: Uint8Array;
}

export interface OpenInput<Key> {
  readonly header: unknown;
  readonly ciphertext: Uint8Array;
  readonly senderSigningPublicJwk: P256PublicJwk;
  /** Asked for only after the signature verified. */
  readonly scopeKey: () => Promise<Key | undefined>;
  readonly binding: SealedBinding;
  readonly sealing: { readonly scopeId: string; readonly epoch: number };
  readonly maxContentLength: number;
}

interface SealingApi<Key> {
  readonly Sealer: new (parts: Omit<SealerParts, 'scopeKey'> & { readonly scopeKey: Key }) => {
    seal(content: JsonObject, maxBytes: number): Promise<
      | { readonly kind: 'inline'; readonly fields: SealedPayload & { readonly ciphertext: string } }
      | { readonly kind: 'blob'; readonly upload: { readonly ciphertext: Uint8Array; finish(blob: { blobId: string; contentType: string }): SealedPayload } }
    >;
  };
  readonly Opener: new (parts: OpenerParts) => {
    verify(fields: unknown, sender: { readonly signingPublicJwk: P256PublicJwk }, downloaded?: Uint8Array): Promise<
      | { readonly ok: true; readonly verified: { open(scopeKey: Key, maxBytes: number): Promise<SealedContentOpenResult> } }
      | { readonly ok: false; readonly reason: SealedContentOpenFailure }
    >;
  };
}

/** The parts of a `Sealer` from the parts of a {@link SealInput}. */
export function sealerParts<Key>(input: SealInput<Key>) {
  const { scopeKey, scope, chainHead, sender, category, binding } = input;
  return { scopeKey, scopeId: scope.id, epoch: scope.epoch, chainHead, sender, category, binding };
}

export function contentParts<Key>({ Sealer, Opener }: SealingApi<Key>) {
  return {
    async sealParts(input: SealInput<Key>): Promise<ContentParts> {
      const content = await new Sealer(sealerParts(input)).seal(input.plaintext, input.maxContentLength);
      const fields = content.kind === 'inline' ? content.fields : content.upload.finish({ blobId: 'blob', contentType: 'application/octet-stream' });
      const { ciphertext, ciphertextRef: _ref, ...header } = fields;
      return {
        header,
        ciphertext: content.kind === 'inline' ? decodeBase64Url(ciphertext!, 'ciphertext') : content.upload.ciphertext,
      };
    },
    async openParts(input: OpenInput<Key>): Promise<SealedContentOpenResult> {
      const { epoch, ...scope } = Object(input.sealing) as OpenInput<Key>['sealing'];
      const { header, ciphertext } = input;
      const inline = Object(header).paddedLength <= SEALED_INLINE_MAX_PADDED_LENGTH;
      const place = inline
        ? { ciphertext: encodeBase64Url(ciphertext) }
        : { ciphertextRef: { contentHash: `sha256:${hex(await sha256(ciphertext))}`, size: ciphertext.byteLength } };
      const checked = await new Opener({ ...scope, minEpoch: epoch, binding: input.binding })
        .verify({ ...place, ...Object(header) }, { signingPublicJwk: input.senderSigningPublicJwk }, inline ? undefined : ciphertext);
      if (!checked.ok) return checked;
      const scopeKey = await input.scopeKey();
      return scopeKey === undefined ? { ok: false, reason: 'sealed_key_unavailable' } : checked.verified.open(scopeKey, input.maxContentLength);
    },
  };
}
