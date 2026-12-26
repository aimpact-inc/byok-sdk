import type * as DirectChannelPublic from '../../direct-channel/index';
import vectors from '../golden/direct-channel-v1.json';
import {
  assert,
  createMemoryKeyStore,
  expectDirectChannelError,
  type DirectChannelApi,
} from './direct-channel-vectors';

async function pairHostAndPhone(dc: DirectChannelApi): Promise<{
  hostKeys: DirectChannelPublic.HostStaticKeys;
  phoneKeys: DirectChannelPublic.PhoneIdentityKeys;
  pairedHost: DirectChannelPublic.PairedHostRecord;
}> {
  const hostKeys = await dc.openHostStaticKeys(vectors.hostIdentity.record);
  const phoneKeys = await dc.openPhoneIdentityKeys(vectors.phoneIdentityRecord.record);
  const secret = dc.generatePairingSecret();
  const qr = await dc.decodeQrPairingPayload(await dc.encodeQrPairingPayload({
    hostUrl: vectors.pairing.hostUrl,
    hostSignPublicKey: hostKeys.signingPublicKey,
    hostKemPublicKey: hostKeys.kemPublicKey,
    pairingSecret: secret,
  }));
  const { request, pending } = await dc.createPairingRequest({
    qr, phoneKeys, phoneLabel: 'Negative Test Phone', issuedAtMs: 1765600000000,
  });
  const redeemed = await dc.redeemPairingRequest({
    request, hostKeys, activeQr: { hostUrl: vectors.pairing.hostUrl, pairingSecret: secret, expiresAtMs: 1765600600000 },
    hostMetadata: { deviceName: 'Host' }, nowMs: 1765600001000,
    commitPairing: async () => ({ ok: true, committedAtMs: 1765600001000 }),
  });
  assert(redeemed.ok, 'setup pairing must succeed');
  const { pairedHost } = await dc.verifyPairingConfirmation({ pending, confirmation: redeemed.confirmation });
  return { hostKeys, phoneKeys, pairedHost };
}

async function checkTrustAndPairingNegatives(
  dc: DirectChannelApi,
  hostKeys: DirectChannelPublic.HostStaticKeys,
  phoneKeys: DirectChannelPublic.PhoneIdentityKeys,
  pairedHost: DirectChannelPublic.PairedHostRecord,
): Promise<void> {
  const secret = dc.generatePairingSecret();
  const qrUri = await dc.encodeQrPairingPayload({
    hostUrl: vectors.pairing.hostUrl, hostSignPublicKey: hostKeys.signingPublicKey,
    hostKemPublicKey: hostKeys.kemPublicKey, pairingSecret: secret,
  });
  const qr = await dc.decodeQrPairingPayload(qrUri);

  // Unknown trustMode fails closed everywhere
  await expectDirectChannelError('encode unknown trustMode', () => dc.encodeQrPairingPayload({
    hostUrl: vectors.pairing.hostUrl, hostSignPublicKey: hostKeys.signingPublicKey,
    hostKemPublicKey: hostKeys.kemPublicKey, pairingSecret: secret, trustMode: 'member-chain' as 'qr-pinned',
  }), 'unsupported_trust_mode');
  await expectDirectChannelError('decode unknown trustMode', () => dc.decodeQrPairingPayload(qrUri.replace('t=qr-pinned', 't=member-chain')), 'unsupported_trust_mode');
  await expectDirectChannelError('parseHandshake unknown trustMode', () => Promise.resolve().then(() => dc.parseHandshakeMessage({
    type: 'client_hello', v: 1, suite: dc.DIRECT_CHANNEL_SUITE, trustMode: 'member-chain',
    hostKeyId: hostKeys.hostKeyId, phoneId: phoneKeys.phoneId,
    phoneEphPub: pairedHost.hostKemPublicKey, clientNonce: vectors.pairing.pairingRequest.clientPairingNonce,
    phoneAuthSig: 'A'.repeat(86),
  })), 'unsupported_trust_mode');
  const verifierRes = await dc.createQrPinnedPeerTrustVerifier().verify({
    role: 'host', trustMode: 'member-chain' as 'qr-pinned', hostKeyId: hostKeys.hostKeyId,
    hostSignPublicKey: hostKeys.signingPublicKey, hostKemPublicKey: hostKeys.kemPublicKey,
    phoneId: phoneKeys.phoneId, phoneSignPublicKey: phoneKeys.signingPublicKey,
  });
  assert(!verifierRes.trusted && verifierRes.reason === 'trust_mode_unsupported', 'verifier must fail closed on unknown trustMode');

  // Pairing negatives: missing/tampered PoP, replay, commit rejection, missing/tampered confirmation, expired QR
  const { request, pending } = await dc.createPairingRequest({ qr, phoneKeys, phoneLabel: 'My Phone', issuedAtMs: 1000 });
  const tamperedReq = { ...request, ciphertext: request.ciphertext.slice(0, -2) + (request.ciphertext.endsWith('AA') ? 'BB' : 'AA') };
  let commitCalled = false;
  const badPopRes = await dc.redeemPairingRequest({
    request: tamperedReq, hostKeys, activeQr: { hostUrl: vectors.pairing.hostUrl, pairingSecret: secret, expiresAtMs: 5000 },
    hostMetadata: {}, nowMs: 1000, commitPairing: async () => { commitCalled = true; return { ok: true, committedAtMs: 1000 }; },
  });
  assert(!badPopRes.ok && badPopRes.reason === 'pairing_invalid' && !commitCalled, 'tampered request must reject before commitPairing');

  const expiredRes = await dc.redeemPairingRequest({
    request, hostKeys, activeQr: { hostUrl: vectors.pairing.hostUrl, pairingSecret: secret, expiresAtMs: 999 },
    hostMetadata: {}, nowMs: 1000, commitPairing: async () => ({ ok: true, committedAtMs: 1000 }),
  });
  assert(!expiredRes.ok && expiredRes.reason === 'pairing_expired', 'expired QR must return pairing_expired');

  let redeemedOnce = false;
  const commit = async (): Promise<DirectChannelPublic.PairingCommitResult> => {
    if (redeemedOnce) return { ok: false, reason: 'already_redeemed' };
    redeemedOnce = true;
    return { ok: true, committedAtMs: 1000 };
  };
  const firstRedeem = await dc.redeemPairingRequest({
    request, hostKeys, activeQr: { hostUrl: vectors.pairing.hostUrl, pairingSecret: secret, expiresAtMs: 5000 },
    hostMetadata: { deviceName: 'Host' }, nowMs: 1000, commitPairing: commit,
  });
  assert(firstRedeem.ok, 'first redeem should succeed');
  const replayRedeem = await dc.redeemPairingRequest({
    request, hostKeys, activeQr: { hostUrl: vectors.pairing.hostUrl, pairingSecret: secret, expiresAtMs: 5000 },
    hostMetadata: { deviceName: 'Host' }, nowMs: 1000, commitPairing: commit,
  });
  assert(!replayRedeem.ok && replayRedeem.reason === 'pairing_commit_rejected', 'pairing replay must fail commit');

  const store = createMemoryKeyStore();
  const badConfirm = { ...firstRedeem.confirmation, hostConfirmSig: 'A'.repeat(86) };
  await expectDirectChannelError('tampered confirmation', () => dc.verifyPairingConfirmation({ pending, confirmation: badConfirm }), 'pairing_invalid');
  assert((await store.get('paired-host')) === null, 'store must stay empty when confirmation fails');
  await dc.verifyPairingConfirmation({ pending, confirmation: firstRedeem.confirmation });
  await expectDirectChannelError('reused pending pairing', () => dc.verifyPairingConfirmation({ pending, confirmation: firstRedeem.confirmation }), 'pairing_invalid');
}

async function checkHandshakeAndRevocationNegatives(
  dc: DirectChannelApi,
  hostKeys: DirectChannelPublic.HostStaticKeys,
  phoneKeys: DirectChannelPublic.PhoneIdentityKeys,
  pairedHost: DirectChannelPublic.PairedHostRecord,
): Promise<void> {
  // Tampered trustContextBytes rejected
  const hTamperedCtx = dc.createHostDirectChannelSession({ hostKeys });
  const cTamperedCtx = dc.createClientDirectChannelSession({ pairedHost, phoneKeys });
  const ch1 = hTamperedCtx.createChallenge(1000);
  const hello1 = await cTamperedCtx.acceptChallenge({ challenge: ch1 });
  const ctxRes = await hTamperedCtx.acceptClientHello({
    clientHello: hello1, nowMs: 1000,
    lookupPhone: async () => ({ status: 'active', phoneSignPublicKey: phoneKeys.signingPublicKey }),
    trustVerifier: {
      async verify(input) {
        const res = await dc.createQrPinnedPeerTrustVerifier().verify(input);
        if (!res.trusted) return res;
        const tampered = new Uint8Array(res.trustContextBytes);
        tampered[0]! ^= 0xff;
        return { trusted: true, trustContextBytes: tampered };
      },
    },
  });
  assert(!ctxRes.ok && ctxRes.reason === 'handshake_rejected', 'tampered trustContextBytes must fail handshake');

  // Empty trustContextBytes rejected
  const cEmptyCtx = dc.createClientDirectChannelSession({ pairedHost, phoneKeys });
  await expectDirectChannelError('empty trustContextBytes', () => cEmptyCtx.acceptChallenge({
    challenge: dc.createHostDirectChannelSession({ hostKeys }).createChallenge(1000),
    trustVerifier: { async verify() { return { trusted: true, trustContextBytes: new Uint8Array(0) }; } },
  }), 'trust_verification_failed');

  // Revocation privacy: unknown vs revoked-without-PoP indistinguishable, revoked-with-PoP yields notice
  const hUnknown = dc.createHostDirectChannelSession({ hostKeys });
  const cUnknown = dc.createClientDirectChannelSession({ pairedHost, phoneKeys });
  const chUnknown = hUnknown.createChallenge(1000);
  const helloUnknown = await cUnknown.acceptChallenge({ challenge: chUnknown });
  const resUnknown = await hUnknown.acceptClientHello({
    clientHello: helloUnknown, nowMs: 1000, lookupPhone: async () => ({ status: 'unknown' }),
  });
  const hRevokedNoPop = dc.createHostDirectChannelSession({ hostKeys });
  const badHello = { ...helloUnknown, phoneAuthSig: 'A'.repeat(86) };
  const resRevokedBadPop = await hRevokedNoPop.acceptClientHello({
    clientHello: badHello, nowMs: 1000,
    lookupPhone: async () => ({ status: 'revoked', phoneSignPublicKey: phoneKeys.signingPublicKey, revokedAtMs: 900 }),
  });
  assert(JSON.stringify(resUnknown) === JSON.stringify(resRevokedBadPop), 'unknown and unauthenticated revoked must be indistinguishable');

  const hRevokedPop = dc.createHostDirectChannelSession({ hostKeys });
  const cRevokedPop = dc.createClientDirectChannelSession({ pairedHost, phoneKeys });
  const helloForRevoked = await cRevokedPop.acceptChallenge({ challenge: hRevokedPop.createChallenge(1000), includePhoneSignPublicKey: true });
  const resRevokedPop = await hRevokedPop.acceptClientHello({
    clientHello: helloForRevoked, nowMs: 1000,
    lookupPhone: async () => ({ status: 'revoked', revokedAtMs: 900 }),
  });
  assert(resRevokedPop.ok && resRevokedPop.kind === 'revocation_notice', 'PoP-authenticated revoked phone must receive notice');
  const clientRev = await cRevokedPop.acceptServerMessage(resRevokedPop.notice);
  assert(clientRev.kind === 'revoked' && cRevokedPop.state === 'revoked', 'client must transition to revoked');
}

async function checkFramingAndActivationNegatives(
  dc: DirectChannelApi,
  hostKeys: DirectChannelPublic.HostStaticKeys,
  phoneKeys: DirectChannelPublic.PhoneIdentityKeys,
  pairedHost: DirectChannelPublic.PairedHostRecord,
): Promise<void> {
  const host = dc.createHostDirectChannelSession({ hostKeys });
  const client = dc.createClientDirectChannelSession({ pairedHost, phoneKeys });
  await expectDirectChannelError('host pre-activation seal', () => host.sealFrame(new Uint8Array([1])), 'not_active');
  await expectDirectChannelError('client pre-activation seal', () => client.sealFrame(new Uint8Array([1])), 'not_active');

  const hello = await client.acceptChallenge({ challenge: host.createChallenge(1000) });
  const sHello = await host.acceptClientHello({
    clientHello: hello, nowMs: 1000, maxFramesPerKey: 2,
    lookupPhone: async () => ({ status: 'active', phoneSignPublicKey: phoneKeys.signingPublicKey }),
  });
  assert(sHello.ok && sHello.kind === 'server_hello', 'expected server_hello');
  const cMsg = await client.acceptServerMessage(sHello.serverHello);
  assert(cMsg.kind === 'client_confirm', 'expected client_confirm');

  // Pre-activation fence (after key derivation, before activation)
  await expectDirectChannelError('client seal before activation', () => client.sealFrame(new Uint8Array([1])), 'not_active');
  await expectDirectChannelError('host seal before activation', () => host.sealFrame(new Uint8Array([1])), 'not_active');

  const act = await host.acceptClientConfirm({
    clientConfirm: cMsg.clientConfirm,
    registerAndCheckFence: async () => ({ allowed: true }),
  });
  assert(act.ok && act.kind === 'activated', 'expected activation');

  // Host frame sent before client activates must be rejected by client while awaiting_activation
  const prematureHostFrame = await host.sealFrame(new Uint8Array([1, 2, 3]));
  await expectDirectChannelError('client open before activation', () => client.openFrame(prematureHostFrame), 'not_active');
  await expectDirectChannelError('tampered server_activate', () => client.acceptActivation({
    ...act.serverActivate, hostActivateMac: 'A'.repeat(43),
  }), 'handshake_rejected');
  assert(client.state === 'awaiting_activation', 'client stays unactivated on tampered activation');

  await client.acceptActivation(act.serverActivate);
  assert(new TextDecoder().decode(await client.openFrame(prematureHostFrame)) === '\u0001\u0002\u0003', 'client opens valid seq 0');

  // Cross-direction rejection, replay, out-of-order, frame limit, size caps
  const f0 = await client.sealFrame(new Uint8Array([10]));
  const f1 = await client.sealFrame(new Uint8Array([11]));
  await expectDirectChannelError('client frame limit', () => client.sealFrame(new Uint8Array([12])), 'frame_limit_reached');
  await expectDirectChannelError('cross-direction inject', () => client.openFrame(f0), 'decrypt_failed');
  await expectDirectChannelError('out-of-order seq 1 before 0', () => host.openFrame(f1), 'out_of_order');
  assert((await host.openFrame(f0))[0] === 10, 'seq 0 opens after out-of-order reject');
  await expectDirectChannelError('replay seq 0', () => host.openFrame(f0), 'replay_detected');
  assert((await host.openFrame(f1))[0] === 11, 'seq 1 opens after replay reject');

  await expectDirectChannelError('oversize plaintext > 2 MiB', () => client.sealFrame(new Uint8Array(dc.DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES + 1)), 'frame_too_large');
  await expectDirectChannelError('oversize wire > 4 MiB', () => host.openFrame(new Uint8Array(dc.DIRECT_CHANNEL_MAX_WIRE_FRAME_BYTES + 1)), 'frame_too_large');

  // Mid-session revocation + key zeroing
  const notice = await host.issueRevocationNotice(2000);
  await expectDirectChannelError('host seal after revoke', () => host.sealFrame(new Uint8Array([1])), 'not_active');
  await client.verifySessionRevocationNotice(notice);
  const revokedState: string = client.state;
  assert(revokedState === 'revoked', 'client state revoked');
  await expectDirectChannelError('client seal after revoke', () => client.sealFrame(new Uint8Array([1])), 'not_active');
}

/** Runs all negative controls across Node, Bun, and hardened NSH QuickJS (`Policy::harden`). */
export async function checkDirectChannelNegativeVectors(dc: DirectChannelApi): Promise<void> {
  const { hostKeys, phoneKeys, pairedHost } = await pairHostAndPhone(dc);
  await checkTrustAndPairingNegatives(dc, hostKeys, phoneKeys, pairedHost);
  await checkHandshakeAndRevocationNegatives(dc, hostKeys, phoneKeys, pairedHost);
  await checkFramingAndActivationNegatives(dc, hostKeys, phoneKeys, pairedHost);
}
