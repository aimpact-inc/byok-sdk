import { hmacSha256Sign, importEcdhP256PrivateKeyJwk, type P256PrivateJwk } from '../../crypto';
import type * as DirectChannelPublic from '../../direct-channel/index';
import { concatBytes, decodeBase64Url, encodeBase64Url, lenPrefixed, u32be, utf8 } from '../../direct-channel/codec';
import { FramedTransportEngine } from '../../direct-channel/framing';
import { p256PublicJwkToBytes } from '../../direct-channel/keys';
import { deriveHandshakeSecrets } from '../../direct-channel/session';
import { importP256PublicKey } from '../../hpke';
import { deriveEcdhP256Bits } from '../../webcrypto';
import vectors from '../golden/direct-channel-v1.json';

export type DirectChannelApi = typeof DirectChannelPublic;

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  if (hex.length % 2 !== 0) throw new Error(`Invalid hex length: ${hex.length}`);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

export function assertBytes(actual: Uint8Array | null, expectedHex: string, label = 'bytes'): void {
  if (actual === null || bytesToHex(actual) !== expectedHex) {
    throw new Error(`${label}: expected ${expectedHex}, got ${actual === null ? 'null' : bytesToHex(actual)}`);
  }
}

export function createMemoryKeyStore(): DirectChannelPublic.ClientKeyStore {
  const blobs = new Map<string, Uint8Array>();
  return {
    async get(key) {
      const found = blobs.get(key);
      return found ? new Uint8Array(found) : null;
    },
    async set(key, value) {
      blobs.set(key, new Uint8Array(value));
    },
    async delete(key) {
      return blobs.delete(key);
    },
  };
}

export async function expectDirectChannelError(
  label: string,
  fn: () => Promise<unknown> | unknown,
  reason?: DirectChannelPublic.DirectChannelFailureReason,
): Promise<DirectChannelPublic.DirectChannelError> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof Error && (err as { name?: string }).name === 'DirectChannelError') {
      const dcErr = err as DirectChannelPublic.DirectChannelError;
      if (reason !== undefined && dcErr.reason !== reason) {
        throw new Error(`${label}: expected reason ${reason}, got ${dcErr.reason} (${dcErr.message})`);
      }
      return dcErr;
    }
    throw new Error(`${label}: expected DirectChannelError, got ${String(err)}`);
  }
  throw new Error(`${label}: expected DirectChannelError(${reason ?? '*'}), but resolved`);
}

/** Checks canonical P-256 identity derivation, key validation rejections, and qr-pinned trustContextBytes. */
export async function checkPhoneIdentityVectors(
  deriveOrApi: DirectChannelApi['derivePhoneIdBytes'] | DirectChannelApi,
): Promise<void> {
  const derive = typeof deriveOrApi === 'function' ? deriveOrApi : deriveOrApi.derivePhoneIdBytes;
  const { publicKeyHex, phoneIdHex, phoneIdB64u, rejectedPublicKeys } = vectors.phoneIdentity;
  const point = hexToBytes(publicKeyHex);
  const pending = derive(point);
  point.fill(0);
  assertBytes(await pending, phoneIdHex, 'phoneIdBytes');

  for (const { description, hex } of rejectedPublicKeys) {
    await expectDirectChannelError(`rejectedPublicKey:${description}`, () => derive(hexToBytes(hex)));
  }
  if (typeof deriveOrApi === 'function') return;

  const dc = deriveOrApi;
  assert((await dc.derivePhoneId(hexToBytes(publicKeyHex))) === phoneIdB64u, 'phoneIdB64u mismatch');
  const hostKeys = await dc.openHostStaticKeys(vectors.hostIdentity.record);
  assert(hostKeys.hostKeyId === vectors.hostIdentity.hostKeyId, 'hostKeyId mismatch');
  assertBytes(hostKeys.signingPublicKey, vectors.hostIdentity.hostSignPublicKeyHex, 'hostSignPub');
  assertBytes(hostKeys.kemPublicKey, vectors.hostIdentity.hostKemPublicKeyHex, 'hostKemPub');
  const phoneKeys = await dc.openPhoneIdentityKeys(vectors.phoneIdentityRecord.record);
  assert(phoneKeys.phoneId === vectors.phoneIdentityRecord.phoneId, 'phoneId mismatch');
  assertBytes(phoneKeys.signingPublicKey, vectors.phoneIdentityRecord.phoneSignPublicKeyHex, 'phoneSignPub');

  const trustCtx = await dc.deriveQrPinnedTrustContextBytes({
    hostKeyId: hostKeys.hostKeyId,
    hostSignPublicKey: hostKeys.signingPublicKey,
    hostKemPublicKey: hostKeys.kemPublicKey,
    phoneId: phoneKeys.phoneId,
    phoneSignPublicKey: phoneKeys.signingPublicKey,
  });
  assertBytes(trustCtx, vectors.trustContext.qrPinnedTrustContextHex, 'qrPinnedTrustContext');
}

/** Checks ClientKeyStore opaque blob contract and persisted PhoneIdentity/PairedHost store helpers. */
export async function checkClientKeyStoreVectors(
  store: DirectChannelPublic.ClientKeyStore,
  dc?: DirectChannelApi,
): Promise<void> {
  const { key, initialHex, replacementHex } = vectors.clientKeyStore;
  assert((await store.get(key)) === null, 'Storage vector requires an unused test key');
  await store.set(key, hexToBytes(initialHex));
  assertBytes(await store.get(key), initialHex, 'initial blob');
  await store.set(key, hexToBytes(replacementHex));
  assertBytes(await store.get(key), replacementHex, 'replacement blob');
  assert((await store.delete(key)) === true, 'Expected delete to return true');
  assert((await store.get(key)) === null, 'Expected deleted blob to be null');
  assert((await store.delete(key)) === false, 'Expected absent delete to return false');
  if (!dc) return;

  const loadedPhone = await dc.savePhoneIdentityToStore(store, 'phone-id', vectors.phoneIdentityRecord.record as DirectChannelPublic.PhoneIdentityKeyRecord);
  assert(loadedPhone.phoneId === vectors.phoneIdentityRecord.phoneId, 'saved phoneId mismatch');
  const readPhone = await dc.loadPhoneIdentityFromStore(store, 'phone-id');
  assert(readPhone !== null && readPhone.phoneId === loadedPhone.phoneId, 'loaded phoneId mismatch');
}

/** Verifies deterministic QR, golden pairing request/confirmation vectors, and live pairing round trip. */
export async function checkGoldenPairingVectors(dc: DirectChannelApi): Promise<void> {
  const p = vectors.pairing;
  const hostKeys = await dc.openHostStaticKeys(vectors.hostIdentity.record);
  const phoneKeys = await dc.openPhoneIdentityKeys(vectors.phoneIdentityRecord.record);

  const decoded = await dc.decodeQrPairingPayload(p.qrUri);
  assert(decoded.hostUrl === p.hostUrl && decoded.hostKeyId === hostKeys.hostKeyId, 'decoded QR mismatch');
  assertBytes(decoded.pairingSecret, p.pairingSecretHex, 'decoded pairingSecret');
  const reEncoded = await dc.encodeQrPairingPayload({
    hostUrl: decoded.hostUrl,
    hostSignPublicKey: decoded.hostSignPublicKey,
    hostKemPublicKey: decoded.hostKemPublicKey,
    hostKeyId: decoded.hostKeyId,
    pairingSecret: decoded.pairingSecret,
    trustMode: decoded.trustMode,
  });
  assert(reEncoded === p.qrUri, 'QR re-encoding mismatch');

  let committed = false;
  const redeemed = await dc.redeemPairingRequest({
    request: p.pairingRequest,
    hostKeys,
    activeQr: { hostUrl: p.hostUrl, pairingSecret: hexToBytes(p.pairingSecretHex), expiresAtMs: p.issuedAtMs + 600_000 },
    hostMetadata: p.hostMetadata,
    nowMs: p.issuedAtMs + 500,
    commitPairing: async (c) => {
      committed = true;
      assert(c.phoneId === phoneKeys.phoneId && c.phoneLabel === p.phoneLabel, 'commit input mismatch');
      return { ok: true, committedAtMs: p.committedAtMs };
    },
  });
  assert(committed && redeemed.ok, 'golden pairingRequest redeem failed');

  const goldenPending: DirectChannelPublic.PendingPairingState = {
    trustMode: 'qr-pinned',
    hostUrl: p.hostUrl,
    hostKeyId: hostKeys.hostKeyId,
    hostSignPublicKey: hostKeys.signingPublicKey,
    hostKemPublicKey: hostKeys.kemPublicKey,
    phoneId: phoneKeys.phoneId,
    respKey: hexToBytes(p.pendingRespKeyHex),
    respNonce: hexToBytes(p.pendingRespNonceHex),
    pairingBindingHash: hexToBytes(p.pendingPairingBindingHashHex),
    consumed: false,
  };
  const verified = await dc.verifyPairingConfirmation({ pending: goldenPending, confirmation: p.pairingConfirmation });
  assert(verified.pairedHost.pairedAtMs === p.committedAtMs, 'golden confirmation pairedAtMs mismatch');
  assert(verified.hostMetadata['deviceName'] === p.hostMetadata.deviceName, 'golden confirmation metadata mismatch');

  const secret = dc.generatePairingSecret();
  assert(secret.byteLength === dc.DIRECT_CHANNEL_PAIRING_SECRET_BYTES, 'pairing secret size');
  const qr = await dc.decodeQrPairingPayload(await dc.encodeQrPairingPayload({
    hostUrl: p.hostUrl, hostSignPublicKey: hostKeys.signingPublicKey, hostKemPublicKey: hostKeys.kemPublicKey, pairingSecret: secret,
  }));
  const live = await dc.createPairingRequest({ qr, phoneKeys, phoneLabel: 'Live Phone', issuedAtMs: p.issuedAtMs });
  assert(!JSON.stringify(live.request).includes('Live Phone'), 'phoneLabel leaked in clear');
  const liveRedeem = await dc.redeemPairingRequest({
    request: live.request, hostKeys, activeQr: { hostUrl: p.hostUrl, pairingSecret: secret, expiresAtMs: p.issuedAtMs + 1000 },
    hostMetadata: p.hostMetadata, nowMs: p.issuedAtMs, commitPairing: async () => ({ ok: true, committedAtMs: p.committedAtMs }),
  });
  assert(liveRedeem.ok, 'live pairing redeem failed');
  const liveVerified = await dc.verifyPairingConfirmation({ pending: live.pending, confirmation: liveRedeem.confirmation });
  const store = createMemoryKeyStore();
  await dc.savePairedHostToStore(store, 'paired-host', liveVerified.pairedHost);
  const loaded = await dc.loadPairedHostFromStore(store, 'paired-host');
  assert(loaded !== null && loaded.hostKeyId === hostKeys.hostKeyId, 'pairedHost store round-trip failed');
}

/** Verifies deterministic handshake KDF, cross-direction unique nonces, and byte-exact AEAD wire frames. */
export async function checkGoldenHandshakeAndFramingVectors(dc: DirectChannelApi): Promise<void> {
  const h = vectors.handshakeAndFraming;
  const hostKeys = await dc.openHostStaticKeys(vectors.hostIdentity.record);
  const phoneKeys = await dc.openPhoneIdentityKeys(vectors.phoneIdentityRecord.record);
  const trustCtx = hexToBytes(vectors.trustContext.qrPinnedTrustContextHex);
  const phoneEph = await importEcdhP256PrivateKeyJwk(h.phoneEphJwk as P256PrivateJwk);
  const hostEph = await importEcdhP256PrivateKeyJwk(h.hostEphJwk as P256PrivateJwk);
  const phoneEphPub = await p256PublicJwkToBytes(phoneEph.publicJwk);
  const hostEphPub = await p256PublicJwkToBytes(hostEph.publicJwk);
  const chTranscript = concatBytes(
    utf8('byok-direct-ch-v1\n'),
    Uint8Array.of(dc.DIRECT_CHANNEL_VERSION),
    lenPrefixed(utf8(dc.DIRECT_CHANNEL_SUITE)),
    lenPrefixed(utf8('qr-pinned')),
    lenPrefixed(trustCtx),
    hostKeys.hostKeyIdBytes,
    phoneKeys.phoneIdBytes,
    hexToBytes(h.serverNonceHex),
    hexToBytes(h.clientNonceHex),
    phoneEphPub,
  );
  const fullTranscript = concatBytes(
    utf8('byok-direct-hs-v1\n'),
    chTranscript,
    hexToBytes(h.sessionIdHex),
    hostEphPub,
    u32be(h.maxFramesPerKey),
  );
  const dh = await deriveEcdhP256Bits(phoneEph.privateKey, await importP256PublicKey(hostEphPub));
  const secrets = await deriveHandshakeSecrets({ dh, trustMode: 'qr-pinned', trustContextBytes: trustCtx, fullTranscript });
  assertBytes(secrets.transcriptHash, h.transcriptHashHex, 'transcriptHash');
  assertBytes(secrets.serverConfirmKey, h.serverConfirmKeyHex, 'serverConfirmKey');
  assertBytes(secrets.clientConfirmKey, h.clientConfirmKeyHex, 'clientConfirmKey');
  assertBytes(secrets.hostActivateKey, h.hostActivateKeyHex, 'hostActivateKey');
  assertBytes(secrets.phoneToHostKey, h.phoneToHostKeyHex, 'phoneToHostKey');
  assertBytes(secrets.hostToPhoneKey, h.hostToPhoneKeyHex, 'hostToPhoneKey');
  assertBytes(secrets.phoneToHostIvPrefix, h.phoneToHostIvPrefixHex, 'p2hIvPrefix');
  assertBytes(secrets.hostToPhoneIvPrefix, h.hostToPhoneIvPrefixHex, 'h2pIvPrefix');

  assertBytes(dc.deriveFrameNonce(secrets.phoneToHostIvPrefix, 'phone-to-host', 0), h.p2hSeq0NonceHex, 'p2hSeq0');
  assertBytes(dc.deriveFrameNonce(secrets.phoneToHostIvPrefix, 'phone-to-host', 1), h.p2hSeq1NonceHex, 'p2hSeq1');
  assertBytes(dc.deriveFrameNonce(secrets.hostToPhoneIvPrefix, 'host-to-phone', 0), h.h2pSeq0NonceHex, 'h2pSeq0');
  assertBytes(dc.deriveFrameNonce(secrets.hostToPhoneIvPrefix, 'host-to-phone', 1), h.h2pSeq1NonceHex, 'h2pSeq1');
  assert(h.p2hSeq0NonceHex !== h.h2pSeq0NonceHex, 'cross-direction nonces must differ');

  const sMac = await hmacSha256Sign(secrets.serverConfirmKey, concatBytes(utf8('byok-direct-server-confirm-v1\n'), secrets.transcriptHash));
  const cMac = await hmacSha256Sign(secrets.clientConfirmKey, concatBytes(utf8('byok-direct-client-confirm-v1\n'), secrets.transcriptHash));
  const aMac = await hmacSha256Sign(secrets.hostActivateKey, concatBytes(utf8('byok-direct-activate-mac-v1\n'), secrets.transcriptHash, hexToBytes(h.sessionIdHex)));
  assertBytes(sMac, h.serverKeyConfirmHex, 'serverKeyConfirm');
  assertBytes(cMac, h.clientKeyConfirmHex, 'clientKeyConfirm');
  assertBytes(aMac, h.hostActivateMacHex, 'hostActivateMac');

  const sessionIdBytes = hexToBytes(h.sessionIdHex);
  const pEngine = new FramedTransportEngine({
    sessionIdBytes, sendDirection: 'phone-to-host', recvDirection: 'host-to-phone',
    sendKey: secrets.phoneToHostKey, sendIvPrefix: secrets.phoneToHostIvPrefix,
    recvKey: secrets.hostToPhoneKey, recvIvPrefix: secrets.hostToPhoneIvPrefix, maxFramesPerKey: h.maxFramesPerKey,
  });
  const hEngine = new FramedTransportEngine({
    sessionIdBytes, sendDirection: 'host-to-phone', recvDirection: 'phone-to-host',
    sendKey: secrets.hostToPhoneKey, sendIvPrefix: secrets.hostToPhoneIvPrefix,
    recvKey: secrets.phoneToHostKey, recvIvPrefix: secrets.phoneToHostIvPrefix, maxFramesPerKey: h.maxFramesPerKey,
  });
  const p2hWire = await pEngine.sealFrame(utf8(h.p2hPlaintext0Utf8));
  const h2pWire = await hEngine.sealFrame(utf8(h.h2pPlaintext0Utf8));
  assertBytes(p2hWire, h.p2hWire0Hex, 'p2hWire0');
  assertBytes(h2pWire, h.h2pWire0Hex, 'h2pWire0');
  assert(new TextDecoder().decode(await hEngine.openFrame(hexToBytes(h.p2hWire0Hex))) === h.p2hPlaintext0Utf8, 'open golden p2h');
  assert(new TextDecoder().decode(await pEngine.openFrame(hexToBytes(h.h2pWire0Hex))) === h.h2pPlaintext0Utf8, 'open golden h2p');
  assert(encodeBase64Url(decodeBase64Url(vectors.phoneIdentity.phoneIdB64u, 'id', 32)) === vectors.phoneIdentity.phoneIdB64u, 'b64u roundtrip');
}
