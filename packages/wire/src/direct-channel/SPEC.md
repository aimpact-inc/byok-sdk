# `@byok-sdk/core/direct-channel` Wire Specification (v1)

Specification text © aimpact-inc, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Implementation code and executable examples use AGPL-3.0-only.

Status: Normative v1 specification for ADR-0079 mobile remote control (`#3090`).

## 1. Scope & Portability Boundaries

- **Single portable implementation**: Runs unmodified in Node, Bun, browsers, Workers, and hardened QuickJS (`Policy::harden`).
- **Zero forbidden dependencies**: Zero `node:*` imports, zero `Buffer`, zero `zod`, zero `eval`/`Function` codegen, zero `Date.now()` clock reads.
- **Zero relay/chunking coupling**: Explicitly excludes hosted-wire headers (`tenantId`, `scope`, `epoch`, `chainHead`), Durable Object 256 KiB chunking, and relay framing.
- **No plaintext fallback**: Every application payload travels inside a padded AES-256-GCM frame (`0x01`).

## 2. Fixed Cryptographic Suite (`v1`)

Protocol version `1` admits exactly one cipher suite (`byok-direct-v1.p256.hkdf-sha256.aes-256-gcm`) with no algorithm negotiation:

| Role | Primitive | Encoding |
| --- | --- | --- |
| Key Agreement | ECDH on NIST P-256 (`secp256r1`) | 65-byte uncompressed SEC1 (`0x04 \|\| x \|\| y`), 32-byte raw DH output |
| Signatures | ECDSA P-256 with SHA-256 | 64-byte IEEE P1363 (`r \|\| s`) |
| Key Derivation | RFC 5869 HKDF-SHA-256 | WebCrypto HKDF |
| Key Confirmation / MAC | HMAC-SHA-256 | 32-byte tag |
| Application & Pairing AEAD | AES-256-GCM | 32-byte key, 12-byte nonce, 16-byte tag |
| Digest | SHA-256 | 32-byte digest |

### 2.1 Strict P-256 Point Validation

Every received or caller-supplied P-256 public key MUST be a `Uint8Array` of exact length `65` whose first byte is `0x04` and MUST pass WebCrypto curve validation (`importKey('raw', ECDH P-256)` and `importKey('jwk', ECDSA P-256)`). Compressed (`0x02`/`0x03`), hybrid (`0x06`/`0x07`), `(0,0)`, infinity, off-curve, and wrong-length keys fail closed.

### 2.2 Canonical Identities

- **Phone ID (`32` bytes)**: `SHA-256(uncompressedPhoneSignPub_65B)`. String representation: unpadded base64url (43 ASCII characters).
- **Host Key ID (`32` bytes)**: `SHA-256("byok-direct-host-key-id-v1\n" || hostSignPub_65B || hostKemPub_65B)`, requiring `hostSignPub !== hostKemPub`. String representation: unpadded base64url (43 ASCII characters).

## 3. Trust Anchor Seam (`trustMode: 'qr-pinned'`)

- `trustMode` is closed in v1 to `'qr-pinned'`. Any other `trustMode` value fails closed immediately.
- For `'qr-pinned'`:
  ```text
  trustContextBytes = SHA-256(
    "byok-direct-trust-qr-pinned-v1\n" ||
    hostKeyIdBytes(32) ||
    hostSignPub(65) ||
    hostKemPub(65) ||
    phoneIdBytes(32) ||
    phoneSignPub(65)
  )
  ```
- Both `trustMode` and `trustContextBytes` are bound directly into the handshake signing transcript, HKDF `salt`, and every HKDF `info` label.

## 4. `qr-pinned` Pairing Protocol

### 4.1 QR URI Payload

```text
byok-remote://v1/pair?t=qr-pinned&u=<urlEnc(hostUrl)>&s=<b64u(hostSignPub)>&k=<b64u(hostKemPub)>&id=<hostKeyId>&p=<b64u(pairingSecret)>
```

- `hostUrl`: valid `https:` URL with no username, password, or `#` fragment.
- `pairingSecret`: 16 bytes (128 bits) CSPRNG.
- Decoder rejects unknown/duplicate query keys, fragments, invalid `hostUrl`, invalid/identical Host P-256 keys, `hostKeyId` mismatch, or non-16-byte `pairingSecret`.

### 4.2 Sealed Pairing Request (`pairing_request`)

1. Phone generates ephemeral ECDH P-256 keypair `(phonePairEphPriv, phonePairEphPub)` and 32-byte `clientPairingNonce`.
2. Let `dh = ECDH(phonePairEphPriv, hostKemPub)` (32 bytes) and `pairingSecretHash = SHA-256("byok-direct-pair-secret-v1\n" || pairingSecret)`.
3. Let `pairingAad`:
   ```text
   "byok-direct-pair-aad-v1\n" || u8(1) || lp(suite) || lp(trustMode) ||
   hostKeyIdBytes(32) || lp(hostUrlUtf8) || phonePairEphPub(65) ||
   clientPairingNonce(32) || u64be(issuedAtMs)
   ```
   where `lp(x) = u32be(x.byteLength) || x`.
4. Derive pairing keys with `HKDF-SHA-256(ikm = dh || pairingSecret, salt = SHA-256(pairingAad))`:
   - `reqKey` (`32B`, info `"byok-direct-pair-req-key-v1"`)
   - `reqNonce` (`12B`, info `"byok-direct-pair-req-nonce-v1"`)
   - `respKey` (`32B`, info `"byok-direct-pair-resp-key-v1"`)
   - `respNonce` (`12B`, info `"byok-direct-pair-resp-nonce-v1"`)
5. Compute `pairingBindingHash = SHA-256("byok-direct-pair-bind-v1\n" || pairingAad || pairingSecretHash(32) || phoneIdBytes(32) || phoneSignPub(65) || hostSignPub(65) || hostKemPub(65))`.
6. Phone signs `phonePopSig = ECDSA_Sign(phoneSignPriv, "byok-direct-pair-pop-v1\n" || pairingBindingHash)`.
7. Plaintext JSON `{ phoneSignPublicKey, phoneLabel, phonePopSig }` is padded per Section 6.2 and encrypted via AES-256-GCM `(reqKey, reqNonce, pairingAad)`. Sensitive `phoneLabel` never leaves in clear.

### 4.3 Atomic Host Redemption & Post-Commit Confirmation (`pairing_confirmation`)

1. Host validates request fields, clock skew (`|nowMs - issuedAtMs| <= MAX_CLOCK_SKEW_MS`), and active QR expiry (`nowMs <= expiresAtMs`). A `hostMetadata` too large for the confirmation plaintext limit fails here, before the caller spends `pairingSecret`.
2. Host derives `dh = ECDH(hostKemPriv, phonePairEphPub)`, decrypts and unpads the inner payload, validates `phoneSignPublicKey`, derives `phoneId`, and verifies `phonePopSig`.
3. `redeem` returns a `Redemption` and writes nothing. The caller spends `pairingSecret` and persists the phone in one atomic step. If it refuses the phone, it calls `wipe`, and no confirmation is signed.
4. Only after that step the caller calls `Redemption.confirm(committedAtMs)`: Host encrypts `{ committedAtMs, hostMetadata }` (padded) via AES-256-GCM `(respKey, respNonce, confirmAad)` where `confirmAad = "byok-direct-pair-confirm-aad-v1\n" || pairingBindingHash`, and signs:
   `hostConfirmSig = ECDSA_Sign(hostSignPriv, "byok-direct-pair-confirm-sig-v1\n" || pairingBindingHash || SHA-256(confirmCiphertext))`.
5. Phone verifies AEAD decryption AND `hostConfirmSig` under its QR-pinned `hostSignPub` BEFORE `PendingPairing.finish` returns the `PairedHost` that the phone persists.

## 5. Session Handshake, Activation, & Revocation Privacy

### 5.1 Message Flow

1. **Host -> Phone (`server_challenge`)**: `{ type: 'server_challenge', v: 1, suite, hostKeyId, serverNonce(32B), issuedAtMs }`.
2. **Phone -> Host (`client_hello`)**: `{ type: 'client_hello', v: 1, suite, trustMode, hostKeyId, phoneId, phoneEphPub(65B), clientNonce(32B), phoneAuthSig(64B), phoneSignPublicKey? }`.
   - `clientHelloTranscript`:
     ```text
     "byok-direct-ch-v1\n" || u8(1) || lp(suite) || lp(trustMode) ||
     lp(trustContextBytes) || hostKeyIdBytes(32) || phoneIdBytes(32) ||
     serverNonce(32) || clientNonce(32) || phoneEphPub(65)
     ```
   - `phoneAuthSig = ECDSA_Sign(phoneSignPriv, clientHelloTranscript)`.
   - **Revocation privacy**: Unknown phones and revoked phones without valid `phoneAuthSig` yield the exact same `'handshake_rejected'` failure. Only after Host verifies `phoneAuthSig` for a revoked `phoneId` (via stored `phoneSignPublicKey` or validated `clientHello.phoneSignPublicKey` hashing to `phoneId`) does Host issue a signed `revocation_notice`.
3. **Host -> Phone (`server_hello`)**: `{ type: 'server_hello', v: 1, suite, trustMode, sessionId(16B), hostKeyId, phoneId, hostEphPub(65B), serverNonce, clientNonce, maxFramesPerKey, hostAuthSig(64B), serverKeyConfirm(32B) }`.
   - `fullTranscript = "byok-direct-hs-v1\n" || clientHelloTranscript || sessionIdBytes(16) || hostEphPub(65) || u32be(maxFramesPerKey)`.
   - `transcriptHash = SHA-256(fullTranscript)`.
   - `dh = ECDH(myEphPriv, peerEphPub)`.
   - `kdfSalt = SHA-256("byok-direct-kdf-salt-v1\n" || lp(trustMode) || lp(trustContextBytes) || transcriptHash)`.
   - For each derived output `(label, length)`:
     `info = "byok-direct-kdf-v1\n" || lp(label) || lp(trustMode) || SHA-256(trustContextBytes) || transcriptHash`.
   - Derived secrets:
     - `serverConfirmKey` (32B, `"server-key-confirm"`)
     - `clientConfirmKey` (32B, `"client-key-confirm"`)
     - `hostActivateKey` (32B, `"host-activate"`)
     - `phoneToHostKey` (32B, `"key-p2h"`)
     - `hostToPhoneKey` (32B, `"key-h2p"`)
     - `phoneToHostIvPrefix` (3B, `"iv-p2h"`)
     - `hostToPhoneIvPrefix` (3B, `"iv-h2p"`)
   - `hostAuthSig = ECDSA_Sign(hostSignPriv, "byok-direct-host-auth-v1\n" || transcriptHash)`.
   - `serverKeyConfirm = HMAC-SHA-256(serverConfirmKey, "byok-direct-server-confirm-v1\n" || transcriptHash)`.
4. **Phone -> Host (`client_confirm`)**: `{ type: 'client_confirm', v: 1, sessionId, clientKeyConfirm(32B) }`.
   - `clientKeyConfirm = HMAC-SHA-256(clientConfirmKey, "byok-direct-client-confirm-v1\n" || transcriptHash)`.
5. **Host -> Phone (`server_activate`)**: Issued ONLY AFTER Host verifies `clientKeyConfirm` AND the caller passes its atomic session-registration / revocation fence and gives the `FenceResult` to `HostSession.activate`.
   - `hostActivateMac = HMAC-SHA-256(hostActivateKey, "byok-direct-activate-mac-v1\n" || transcriptHash || sessionIdBytes)`.
   - `hostActivateSig = ECDSA_Sign(hostSignPriv, "byok-direct-activate-sig-v1\n" || transcriptHash || sessionIdBytes)`.
   - **Pre-activation fence**: Both sides reject any application frame (`sealFrame`/`openFrame`) until `server_activate` has been issued (Host) and verified (Phone).

### 5.2 Host-Authenticated Revocation Notice (`revocation_notice`)

- `bindingKind === 'handshake'`:
  `ECDSA_Sign(hostSignPriv, "byok-direct-revoke-hs-v1\n" || hostKeyIdBytes(32) || phoneIdBytes(32) || serverNonce(32) || clientNonce(32) || u64be(revokedAtMs))`
- `bindingKind === 'session'`:
  `ECDSA_Sign(hostSignPriv, "byok-direct-revoke-sess-v1\n" || hostKeyIdBytes(32) || phoneIdBytes(32) || sessionIdBytes(16) || u64be(revokedAtMs))`
- Phone deletes its persisted pairing only after verifying `hostRevocationSig` under its pinned `hostSignPub` and exact expected nonce/session binding.

## 6. Framed Padded AEAD Transport

### 6.1 Wire Layout & Size Caps

- `MAX_PLAINTEXT_BYTES = 2_097_152` (2 MiB)
- `MAX_WIRE_FRAME_BYTES = 4_194_304` (4 MiB)
- Binary wire frame:
  - Bytes `0`: `0x01` (`DIRECT_CHANNEL_VERSION`)
  - Byte `1`: `0x01` (application data frame)
  - Byte `2`: direction (`0x01` = `phone-to-host`, `0x02` = `host-to-phone`)
  - Byte `3`: `0x00` (reserved)
  - Bytes `4..20`: `sessionId` (`16` bytes)
  - Bytes `20..28`: `seq` (`u64be`, starting at `0`, strictly `< maxFramesPerKey`)
  - Bytes `28..32`: `paddedLength` (`u32be`)
  - Bytes `32..`: AES-256-GCM ciphertext (`paddedLength` bytes) followed by 16-byte authentication tag.
- `AAD = "byok-direct-frame-v1\n" || headerBytes(32)`.

### 6.2 Padding Grammar

Inner padded frame = `u32be(contentLength) || plaintext || zeroPadding`:
- Let `unpaddedLength = 4 + contentLength`.
- For `unpaddedLength <= 16_384`: round up to the next multiple of `256` bytes.
- Above `16_384`: Padmé — `E = floor(log2(unpaddedLength))`, `S = floor(log2(E)) + 1`, round up to the next multiple of `2^(E - S)`.
- Receiver checks exact `paddedLength`, `contentLength <= MAX_PLAINTEXT_BYTES`, `directPaddedLength(4 + contentLength) === paddedLength`, and that every padding byte is `0x00`.

### 6.3 Sequence Discipline, Unique Nonces, & Frame Limits

- Each direction allocates `seq` through a single serialized counter starting at `0` (`0, 1, ..., maxFramesPerKey - 1`).
- AEAD 12-byte nonce construction:
  ```text
  nonce = dirIvPrefix(3 bytes) || directionByte(1 byte: 0x01 | 0x02) || u64be(seq)(8 bytes)
  ```
  Distinct directional keys (`key-p2h` vs `key-h2p`), distinct directional byte (`0x01` vs `0x02`), and strictly monotonic `seq` guarantee nonce uniqueness across every encryption under a key, including across both directions.
- Receivers serialize frame processing, reject `seq < expectedRecvSeq` (replay) and `seq > expectedRecvSeq` (out-of-order) before delivery, and advance `expectedRecvSeq` only after full authentication and unpadding succeed.
- Reaching `maxFramesPerKey` (default `65_536`, protocol cap `1_048_576`) fails closed and forces a fresh ephemeral handshake.
- `close()` zeroes symmetric keys in memory and rejects all subsequent frame operations. Closing and revocation are terminal: a handshake step still in progress is rejected and never activates the session.
