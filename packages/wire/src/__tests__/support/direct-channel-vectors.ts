import { hmacSha256Sign, importEcdhP256PrivateKeyJwk, type P256PrivateJwk } from '../../crypto';
import type * as DirectChannelPublic from '@byok-sdk/wire/direct-channel';
import { concatBytes, decodeBase64Url, encodeBase64Url, lenPrefixed, u32be, utf8 } from '../../direct-channel/codec';
import { FramedTransportEngine, deriveFrameNonce } from '../../direct-channel/framing';
import { idBytes, p256PublicJwkToBytes, phoneIdOf, type HostIdentity, type PhoneId } from '../../direct-channel/keys';
import { pendingPairing } from '../../direct-channel/pairing';
import { deriveHandshakeSecrets } from '../../direct-channel/session';
import { DIRECT_CHANNEL_SUITE, DIRECT_CHANNEL_VERSION, trustContext } from '../../direct-channel/trust';
import { importP256PublicKey } from '../../hpke';
import { deriveEcdhP256Bits } from '../../webcrypto';
import vectors from '../golden/direct-channel-v1.json';

export type DirectChannelApi = typeof DirectChannelPublic;

/** The checks get the built entry. The internal helpers here come from the source, where the same classes are other types. */
const sourceHost = (host: DirectChannelPublic.HostIdentity) => host as unknown as HostIdentity;
const sourceId = (id: DirectChannelPublic.PhoneId | DirectChannelPublic.HostKeyId) => id as string as PhoneId;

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

/** Checks canonical P-256 identity derivation, key validation rejections, and the `qr-pinned` trust context. */
export async function checkPhoneIdentityVectors(dc: DirectChannelApi): Promise<void> {
  const { publicKeyHex, phoneIdHex, phoneIdB64u, rejectedPublicKeys } = vectors.phoneIdentity;
  const point = hexToBytes(publicKeyHex);
  const pending = phoneIdOf(point);
  point.fill(0);
  const id = await pending;
  assert(id === phoneIdB64u, 'phoneIdB64u mismatch');
  assertBytes(idBytes(id), phoneIdHex, 'phoneIdBytes');

  for (const { description, hex } of rejectedPublicKeys) {
    await expectDirectChannelError(`rejectedPublicKey:${description}`, () => phoneIdOf(hexToBytes(hex)));
  }

  const { identity: host } = await dc.HostKeys.open(vectors.hostIdentity.record);
  assert(host.id === vectors.hostIdentity.hostKeyId, 'hostKeyId mismatch');
  assertBytes(host.signingKey, vectors.hostIdentity.hostSignPublicKeyHex, 'hostSignPub');
  assertBytes(host.kemKey, vectors.hostIdentity.hostKemPublicKeyHex, 'hostKemPub');
  const phoneKeys = await dc.PhoneKeys.open(vectors.phoneIdentityRecord.record);
  assert(phoneKeys.id === vectors.phoneIdentityRecord.phoneId, 'phoneId mismatch');
  assertBytes(phoneKeys.signingKey, vectors.phoneIdentityRecord.phoneSignPublicKeyHex, 'phoneSignPub');

  assertBytes(await trustContext(sourceHost(host), phoneKeys.signingKey), vectors.trustContext.qrPinnedTrustContextHex, 'qrPinnedTrustContext');
}

/** Verifies deterministic QR, golden pairing request/confirmation vectors, and live pairing round trip. */
export async function checkGoldenPairingVectors(dc: DirectChannelApi): Promise<void> {
  const p = vectors.pairing;
  const hostKeys = await dc.HostKeys.open(vectors.hostIdentity.record);
  const phoneKeys = await dc.PhoneKeys.open(vectors.phoneIdentityRecord.record);

  const decoded = await dc.QrPayload.decode(p.qrUri);
  assert(decoded.hostUrl === p.hostUrl && decoded.host.id === hostKeys.identity.id, 'decoded QR mismatch');
  assert(decoded.toUri() === p.qrUri, 'QR re-encoding mismatch');
  const qr = new dc.QrPayload(p.hostUrl, hostKeys.identity, dc.PairingSecret.fromBytes(hexToBytes(p.pairingSecretHex)));
  assert(qr.toUri() === p.qrUri, 'QR encoding of the pairingSecret mismatch');

  const redemption = await dc.redeem({
    request: p.pairingRequest, hostKeys, qr, expiresAtMs: p.issuedAtMs + 600_000,
    hostMetadata: p.hostMetadata, nowMs: p.issuedAtMs + 500,
  });
  assert(redemption.phoneId === phoneKeys.id && redemption.phoneLabel === p.phoneLabel, 'golden redemption mismatch');
  assertBytes(redemption.phoneKey, vectors.phoneIdentityRecord.phoneSignPublicKeyHex, 'redeemed phone key');

  const goldenPending = pendingPairing({
    hostUrl: p.hostUrl,
    host: sourceHost(hostKeys.identity),
    phoneId: sourceId(phoneKeys.id),
    binding: hexToBytes(p.pendingPairingBindingHashHex),
    response: { key: hexToBytes(p.pendingRespKeyHex), nonce: hexToBytes(p.pendingRespNonceHex) },
  });
  const verified = await goldenPending.finish(p.pairingConfirmation);
  assert(verified.pairedAtMs === p.committedAtMs, 'golden confirmation pairedAtMs mismatch');
  assert(verified.hostMetadata['deviceName'] === p.hostMetadata.deviceName, 'golden confirmation metadata mismatch');

  const liveQr = await dc.QrPayload.decode(
    new dc.QrPayload(p.hostUrl, hostKeys.identity, dc.PairingSecret.generate()).toUri(),
  );
  const live = await dc.PendingPairing.start(liveQr, phoneKeys, 'Live Phone', p.issuedAtMs);
  assert(!JSON.stringify(live.request).includes('Live Phone'), 'phoneLabel leaked in clear');
  const liveRedemption = await dc.redeem({
    request: live.request, hostKeys, qr: liveQr, expiresAtMs: p.issuedAtMs + 1000,
    hostMetadata: p.hostMetadata, nowMs: p.issuedAtMs,
  });
  const paired = await live.pending.finish(await liveRedemption.confirm(p.committedAtMs));
  const loaded = await dc.PairedHost.decode(paired.encode());
  assert(loaded.host.id === hostKeys.identity.id, 'pairedHost store round-trip failed');
}

/** Verifies deterministic handshake KDF, cross-direction unique nonces, and byte-exact AEAD wire frames. */
export async function checkGoldenHandshakeAndFramingVectors(dc: DirectChannelApi): Promise<void> {
  const h = vectors.handshakeAndFraming;
  const { identity: host } = await dc.HostKeys.open(vectors.hostIdentity.record);
  const phoneKeys = await dc.PhoneKeys.open(vectors.phoneIdentityRecord.record);
  const trustCtx = hexToBytes(vectors.trustContext.qrPinnedTrustContextHex);
  const phoneEph = await importEcdhP256PrivateKeyJwk(h.phoneEphJwk as P256PrivateJwk);
  const hostEph = await importEcdhP256PrivateKeyJwk(h.hostEphJwk as P256PrivateJwk);
  const phoneEphPub = await p256PublicJwkToBytes(phoneEph.publicJwk);
  const hostEphPub = await p256PublicJwkToBytes(hostEph.publicJwk);
  const chTranscript = concatBytes(
    utf8('byok-direct-ch-v1\n'),
    Uint8Array.of(DIRECT_CHANNEL_VERSION),
    lenPrefixed(utf8(DIRECT_CHANNEL_SUITE)),
    lenPrefixed(utf8('qr-pinned')),
    lenPrefixed(trustCtx),
    idBytes(sourceId(host.id)),
    idBytes(sourceId(phoneKeys.id)),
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
  const secrets = await deriveHandshakeSecrets({ dh, trustContextBytes: trustCtx, fullTranscript });
  assertBytes(secrets.transcriptHash, h.transcriptHashHex, 'transcriptHash');
  assertBytes(secrets.serverConfirmKey, h.serverConfirmKeyHex, 'serverConfirmKey');
  assertBytes(secrets.clientConfirmKey, h.clientConfirmKeyHex, 'clientConfirmKey');
  assertBytes(secrets.hostActivateKey, h.hostActivateKeyHex, 'hostActivateKey');
  assertBytes(secrets.phoneToHostKey, h.phoneToHostKeyHex, 'phoneToHostKey');
  assertBytes(secrets.hostToPhoneKey, h.hostToPhoneKeyHex, 'hostToPhoneKey');
  assertBytes(secrets.phoneToHostIvPrefix, h.phoneToHostIvPrefixHex, 'p2hIvPrefix');
  assertBytes(secrets.hostToPhoneIvPrefix, h.hostToPhoneIvPrefixHex, 'h2pIvPrefix');

  assertBytes(deriveFrameNonce(secrets.phoneToHostIvPrefix, 'phone-to-host', 0), h.p2hSeq0NonceHex, 'p2hSeq0');
  assertBytes(deriveFrameNonce(secrets.phoneToHostIvPrefix, 'phone-to-host', 1), h.p2hSeq1NonceHex, 'p2hSeq1');
  assertBytes(deriveFrameNonce(secrets.hostToPhoneIvPrefix, 'host-to-phone', 0), h.h2pSeq0NonceHex, 'h2pSeq0');
  assertBytes(deriveFrameNonce(secrets.hostToPhoneIvPrefix, 'host-to-phone', 1), h.h2pSeq1NonceHex, 'h2pSeq1');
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
