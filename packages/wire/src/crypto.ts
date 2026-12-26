/**
 * `@byok-sdk/core/crypto` — single portable WebCrypto entry for the workspace.
 *
 * Exposes one-shot HPKE (never reusable contexts, caller-chosen-nonce AEAD, or
 * low-level schedule/KDF primitives), Ed25519 and ECDSA P-256 sign/verify,
 * ECDH P-256 custody helpers, HMAC-SHA-256, SHA-256, and CSPRNG bytes. Zero
 * `zod`, zero `node:*`, zero `Buffer` — safe for browsers, Cloudflare Workers,
 * Node, and Bun.
 */
export {
  HPKE_AEAD_TAG_BYTES,
  HPKE_P256_PUBLIC_KEY_BYTES,
  hpkeOpenBase,
  hpkeSealBase,
} from './hpke.js';
export {
  deriveEd25519PublicKeyFromPkcs8,
  exportEd25519PrivateKeyPkcs8,
  generateEcdhP256KeyPair,
  generateEcdhP256PrivateJwk,
  generateEcdsaP256KeyPair,
  generateEcdsaP256PrivateJwk,
  generateEd25519KeyPair,
  hmacSha256Sign,
  hmacSha256Verify,
  importEcdhP256PrivateKeyJwk,
  importEcdsaP256PrivateKeyJwk,
  importEd25519PrivateKeyPkcs8,
  randomBytes,
  sha256,
  signEcdsaP256,
  signEd25519,
  verifyEcdsaP256,
  verifyEd25519,
} from './webcrypto.js';
export type {
  Ed25519KeyPair,
  P256KeyPair,
  P256PrivateJwk,
  P256PublicJwk,
  WebCryptoKey,
} from './webcrypto.js';
