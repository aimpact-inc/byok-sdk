import type * as DirectChannelPublic from '@byok-sdk/wire/direct-channel';
import { encodeBase64Url } from '../../direct-channel/codec';
import { parseHandshakeMessage } from '../../direct-channel/session';
import { DIRECT_CHANNEL_SUITE } from '../../direct-channel/trust';
import vectors from '../golden/direct-channel-v1.json';
import { assert, expectDirectChannelError, type DirectChannelApi } from './direct-channel-vectors';

interface Pair {
  readonly hostKeys: DirectChannelPublic.HostKeys;
  readonly phoneKeys: DirectChannelPublic.PhoneKeys;
  readonly pairedHost: DirectChannelPublic.PairedHost;
}

async function pairHostAndPhone(dc: DirectChannelApi): Promise<Pair> {
  const hostKeys = await dc.HostKeys.open(vectors.hostIdentity.record);
  const phoneKeys = await dc.PhoneKeys.open(vectors.phoneIdentityRecord.record);
  const qr = new dc.QrPayload(vectors.pairing.hostUrl, hostKeys.identity, dc.PairingSecret.generate());
  const { request, pending } = await dc.PendingPairing.start(qr, phoneKeys, 'Negative Test Phone', 1765600000000);
  const redemption = await dc.redeem({
    request, hostKeys, qr, expiresAtMs: 1765600600000, hostMetadata: { deviceName: 'Host' }, nowMs: 1765600001000,
  });
  return { hostKeys, phoneKeys, pairedHost: await pending.finish(await redemption.confirm(1765600001000)) };
}

async function checkTrustAndPairingNegatives(dc: DirectChannelApi, { hostKeys, phoneKeys }: Pair): Promise<void> {
  const host = hostKeys.identity;
  const qr = new dc.QrPayload(vectors.pairing.hostUrl, host, dc.PairingSecret.generate());

  // Unknown trustMode fails closed everywhere
  await expectDirectChannelError('decode unknown trustMode', () => dc.QrPayload.decode(qr.toUri().replace('t=qr-pinned', 't=member-chain')), 'unsupported_trust_mode');
  await expectDirectChannelError('parseHandshake unknown trustMode', () => parseHandshakeMessage({
    type: 'client_hello', v: 1, suite: DIRECT_CHANNEL_SUITE, trustMode: 'member-chain',
    hostKeyId: host.id, phoneId: phoneKeys.id,
    phoneEphPub: encodeBase64Url(host.kemKey), clientNonce: vectors.pairing.pairingRequest.clientPairingNonce,
    phoneAuthSig: 'A'.repeat(86),
  }), 'unsupported_trust_mode');

  // Pairing negatives: tampered request, expired QR, refused commit, tampered and repeated confirmation
  const { request, pending } = await dc.PendingPairing.start(qr, phoneKeys, 'My Phone', 1000);
  const input = { request, hostKeys, qr, expiresAtMs: 5000, hostMetadata: { deviceName: 'Host' }, nowMs: 1000 };
  const tamperedReq = { ...request, ciphertext: request.ciphertext.slice(0, -2) + (request.ciphertext.endsWith('AA') ? 'BB' : 'AA') };
  await expectDirectChannelError('tampered request', () => dc.redeem({ ...input, request: tamperedReq }), 'pairing_invalid');
  await expectDirectChannelError('expired QR', () => dc.redeem({ ...input, expiresAtMs: 999 }), 'pairing_expired');

  const redemption = await dc.redeem(input);
  const confirmation = await redemption.confirm(1000);
  await expectDirectChannelError('second confirm', () => redemption.confirm(1000), 'not_active');
  const refused = await dc.redeem(input);
  refused.wipe();
  await expectDirectChannelError('confirm after a refused commit', () => refused.confirm(1000), 'not_active');

  const badConfirm = { ...confirmation, hostConfirmSig: 'A'.repeat(86) };
  await expectDirectChannelError('tampered confirmation', () => pending.finish(badConfirm), 'pairing_invalid');
  await pending.finish(confirmation);
  await expectDirectChannelError('reused pending pairing', () => pending.finish(confirmation), 'pairing_invalid');

  qr.wipe();
  await expectDirectChannelError('text of a wiped code', () => qr.toUri(), 'pairing_invalid');
  await expectDirectChannelError('redeem with a wiped code', () => dc.redeem(input), 'pairing_invalid');
}

async function checkHandshakeAndRevocationNegatives(dc: DirectChannelApi, { hostKeys, phoneKeys, pairedHost }: Pair): Promise<void> {
  // Revocation privacy: unknown vs revoked-without-PoP indistinguishable, revoked-with-PoP yields notice
  const hUnknown = new dc.HostSession(hostKeys, 1000);
  const helloUnknown = await new dc.PhoneSession(pairedHost, phoneKeys).receiveChallenge(hUnknown.challenge);
  hUnknown.receiveHello(helloUnknown, 1000);
  const unknown = await expectDirectChannelError('unknown phone', () => hUnknown.answerHello({ status: 'unknown' }), 'handshake_rejected');
  const hRevokedNoPop = new dc.HostSession(hostKeys, 1000);
  hRevokedNoPop.receiveHello({ ...helloUnknown, phoneAuthSig: 'A'.repeat(86) }, 1000);
  const unproven = await expectDirectChannelError('revoked phone without a proof', () => hRevokedNoPop.answerHello({
    status: 'revoked', signingKey: phoneKeys.signingKey, revokedAtMs: 900,
  }), 'handshake_rejected');
  assert(unknown.message === unproven.message, 'unknown and unauthenticated revoked must be indistinguishable');

  const hRevokedPop = new dc.HostSession(hostKeys, 1000);
  const cRevokedPop = new dc.PhoneSession(pairedHost, phoneKeys);
  hRevokedPop.receiveHello(await cRevokedPop.receiveChallenge(hRevokedPop.challenge, true), 1000);
  const resRevokedPop = await hRevokedPop.answerHello({ status: 'revoked', revokedAtMs: 900 });
  assert(resRevokedPop.kind === 'revocation_notice', 'PoP-authenticated revoked phone must receive notice');
  const clientRev = await cRevokedPop.receiveAnswer(resRevokedPop.message);
  assert(clientRev.kind === 'revoked' && clientRev.revokedAtMs === 900 && cRevokedPop.state === 'closed', 'client must learn of the revocation and close');
}

async function checkFramingAndActivationNegatives(dc: DirectChannelApi, { hostKeys, phoneKeys, pairedHost }: Pair): Promise<void> {
  const host = new dc.HostSession(hostKeys, 1000);
  const client = new dc.PhoneSession(pairedHost, phoneKeys);
  await expectDirectChannelError('host pre-activation seal', () => host.sealFrame(new Uint8Array([1])), 'not_active');
  await expectDirectChannelError('client pre-activation seal', () => client.sealFrame(new Uint8Array([1])), 'not_active');

  host.receiveHello(await client.receiveChallenge(host.challenge), 1000);
  const sHello = await host.answerHello({ status: 'active', signingKey: phoneKeys.signingKey }, 2);
  assert(sHello.kind === 'server_hello', 'expected server_hello');
  const cMsg = await client.receiveAnswer(sHello.message);
  assert(cMsg.kind === 'client_confirm', 'expected client_confirm');

  // Pre-activation fence (after key derivation, before activation)
  await expectDirectChannelError('client seal before activation', () => client.sealFrame(new Uint8Array([1])), 'not_active');
  await expectDirectChannelError('host seal before activation', () => host.sealFrame(new Uint8Array([1])), 'not_active');

  await host.receiveConfirm(cMsg.message);
  await expectDirectChannelError('host seal before registration', () => host.sealFrame(new Uint8Array([1])), 'not_active');
  const act = await host.activate({ status: 'registered' });
  assert(act.kind === 'server_activate', 'expected activation');

  // Host frame sent before client activates must be rejected by client while awaiting_activation
  const prematureHostFrame = await host.sealFrame(new Uint8Array([1, 2, 3]));
  await expectDirectChannelError('client open before activation', () => client.openFrame(prematureHostFrame), 'not_active');
  await expectDirectChannelError('tampered server_activate', () => client.receiveActivation({
    ...act.message, hostActivateMac: 'A'.repeat(43),
  }), 'handshake_rejected');
  assert(client.state === 'awaiting_activation', 'client stays unactivated on tampered activation');

  await client.receiveActivation(act.message);
  assert(new TextDecoder().decode(await client.openFrame(prematureHostFrame)) === '\u0001\u0002\u0003', 'client opens valid seq 0');

  // Cross-direction rejection, replay, out-of-order, frame limit, size caps
  const f0 = await client.sealFrame(new Uint8Array([10]));
  const f1 = await client.sealFrame(new Uint8Array([11]));
  assert(client.framesLeft === 0, 'both frames of the key are used');
  await expectDirectChannelError('client frame limit', () => client.sealFrame(new Uint8Array([12])), 'frame_limit_reached');
  await expectDirectChannelError('cross-direction inject', () => client.openFrame(f0), 'decrypt_failed');
  await expectDirectChannelError('out-of-order seq 1 before 0', () => host.openFrame(f1), 'out_of_order');
  assert((await host.openFrame(f0))[0] === 10, 'seq 0 opens after out-of-order reject');
  await expectDirectChannelError('replay seq 0', () => host.openFrame(f0), 'replay_detected');
  assert((await host.openFrame(f1))[0] === 11, 'seq 1 opens after replay reject');

  await expectDirectChannelError('oversize plaintext > 2 MiB', () => client.sealFrame(new Uint8Array(dc.MAX_PLAINTEXT_BYTES + 1)), 'frame_too_large');
  await expectDirectChannelError('oversize wire > 4 MiB', () => host.openFrame(new Uint8Array(dc.MAX_WIRE_FRAME_BYTES + 1)), 'frame_too_large');

  // Mid-session revocation + key zeroing
  const notice = await host.revoke(2000);
  await expectDirectChannelError('host seal after revoke', () => host.sealFrame(new Uint8Array([1])), 'not_active');
  assert((await client.receiveRevocation(notice)) === 2000, 'client reads the time of the revocation');
  await expectDirectChannelError('client seal after revoke', () => client.sealFrame(new Uint8Array([1])), 'not_active');
}

/** Runs all negative controls across Node, Bun, and hardened NSH QuickJS (`Policy::harden`). */
export async function checkDirectChannelNegativeVectors(dc: DirectChannelApi): Promise<void> {
  const pair = await pairHostAndPhone(dc);
  await checkTrustAndPairingNegatives(dc, pair);
  await checkHandshakeAndRevocationNegatives(dc, pair);
  await checkFramingAndActivationNegatives(dc, pair);
}
