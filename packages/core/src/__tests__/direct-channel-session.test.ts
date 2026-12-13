import { describe, expect, it } from 'vitest';

import * as dc from '@byok-sdk/core/direct-channel';
import { checkDirectChannelNegativeVectors } from './support/direct-channel-negative-vectors';
import { expectDirectChannelError } from './support/direct-channel-vectors';

/** Pairs a phone and runs the handshake up to, not including, the Host's client_confirm step. */
async function setupAwaitingConfirm(maxFramesPerKey?: number) {
  const hostKeys = await dc.openHostStaticKeys(await dc.generateHostStaticKeyRecord());
  const phoneKeys = await dc.openPhoneIdentityKeys(await dc.generatePhoneIdentityKeyRecord());
  const secret = dc.generatePairingSecret();
  const qr = await dc.decodeQrPairingPayload(await dc.encodeQrPairingPayload({
    hostUrl: 'https://remote.example.test',
    hostSignPublicKey: hostKeys.signingPublicKey,
    hostKemPublicKey: hostKeys.kemPublicKey,
    pairingSecret: secret,
  }));
  const { request, pending } = await dc.createPairingRequest({
    qr, phoneKeys, phoneLabel: 'Test Phone', issuedAtMs: 1000,
  });
  const redeemed = await dc.redeemPairingRequest({
    request, hostKeys, activeQr: { hostUrl: 'https://remote.example.test', pairingSecret: secret, expiresAtMs: 5000 },
    hostMetadata: { deviceName: 'Host' }, nowMs: 1000,
    commitPairing: async () => ({ ok: true, committedAtMs: 1000 }),
  });
  if (!redeemed.ok) throw new Error('pairing failed');
  const { pairedHost } = await dc.verifyPairingConfirmation({ pending, confirmation: redeemed.confirmation });

  const host = dc.createHostDirectChannelSession({ hostKeys });
  const client = dc.createClientDirectChannelSession({ pairedHost, phoneKeys });
  const hello = await client.acceptChallenge({ challenge: host.createChallenge(1000) });
  const sHello = await host.acceptClientHello({
    clientHello: hello, nowMs: 1000, maxFramesPerKey,
    lookupPhone: async () => ({ status: 'active', phoneSignPublicKey: phoneKeys.signingPublicKey }),
  });
  if (!sHello.ok || sHello.kind !== 'server_hello') throw new Error('server hello failed');
  const cMsg = await client.acceptServerMessage(sHello.serverHello);
  if (cMsg.kind !== 'client_confirm') throw new Error('client confirm failed');
  return { hostKeys, phoneKeys, pairedHost, host, client, clientConfirm: cMsg.clientConfirm };
}

async function setupActivePair(maxFramesPerKey?: number) {
  const { hostKeys, phoneKeys, pairedHost, host, client, clientConfirm } = await setupAwaitingConfirm(maxFramesPerKey);
  const act = await host.acceptClientConfirm({
    clientConfirm,
    registerAndCheckFence: async () => ({ allowed: true }),
  });
  if (!act.ok || act.kind !== 'activated') throw new Error('activation failed');
  await client.acceptActivation(act.serverActivate);
  return { hostKeys, phoneKeys, pairedHost, host, client };
}

describe('direct-channel sessions and negative controls', () => {
  it('passes all direct-channel negative controls', async () => {
    await checkDirectChannelNegativeVectors(dc);
  });

  it('serializes concurrent sealFrame calls with strictly monotonic unique sequences', async () => {
    const { host, client } = await setupActivePair();
    const payloads = ['m0', 'm1', 'm2', 'm3', 'm4'].map((s) => new TextEncoder().encode(s));
    const sealed = await Promise.all(payloads.map((p) => client.sealFrame(p)));
    expect(client.sendSeq).toBe(5);
    const opened = [];
    for (const wire of sealed) {
      opened.push(new TextDecoder().decode(await host.openFrame(wire)));
    }
    expect(opened).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']);
    expect(host.recvSeq).toBe(5);
  });

  it('allows exact 2 MiB plaintext boundary within 4 MiB wire limit and rejects 2 MiB + 1', async () => {
    const { host, client } = await setupActivePair();
    const exactMax = new Uint8Array(dc.DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES);
    exactMax[0] = 0x5a;
    exactMax[exactMax.byteLength - 1] = 0xa5;
    const wire = await client.sealFrame(exactMax);
    expect(wire.byteLength).toBeLessThanOrEqual(dc.DIRECT_CHANNEL_MAX_WIRE_FRAME_BYTES);
    const opened = await host.openFrame(wire);
    expect(opened.byteLength).toBe(dc.DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES);
    expect(opened[0]).toBe(0x5a);
    expect(opened[opened.byteLength - 1]).toBe(0xa5);

    await expectDirectChannelError('over 2 MiB', () =>
      client.sealFrame(new Uint8Array(dc.DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES + 1)), 'frame_too_large');
  });

  it('never activates a session that closes, is revoked or is confirmed twice while a handshake step is awaiting', async () => {
    const endings: Array<(host: dc.HostDirectChannelSession) => unknown> = [
      (host) => host.close(),
      (host) => host.issueRevocationNotice(2000),
    ];
    for (const end of endings) {
      const { host, clientConfirm } = await setupAwaitingConfirm();
      const outcome = await host.acceptClientConfirm({
        clientConfirm,
        registerAndCheckFence: async () => {
          await end(host);
          return { allowed: true };
        },
      });
      expect(outcome).toEqual({ ok: false, reason: 'handshake_rejected' });
      expect(host.state).toBe('closed');
      await expectDirectChannelError('closed host rejects seal', () => host.sealFrame(new Uint8Array([1])), 'not_active');
    }

    // A session that closes before its confirm is verified never reaches the Host's registration fence.
    const early = await setupAwaitingConfirm();
    let registrations = 0;
    const confirming = early.host.acceptClientConfirm({
      clientConfirm: early.clientConfirm,
      registerAndCheckFence: async () => {
        registrations += 1;
        return { allowed: true };
      },
    });
    early.host.close();
    expect(await confirming).toEqual({ ok: false, reason: 'handshake_rejected' });
    expect(registrations).toBe(0);

    // The later of two overlapping confirms finds the pending keys already wiped, so it ends the session.
    const twice = await setupAwaitingConfirm();
    let releaseSecond!: () => void;
    const secondFence = new Promise<void>((resolve) => { releaseSecond = resolve; });
    let fences = 0;
    const confirm = () => twice.host.acceptClientConfirm({
      clientConfirm: twice.clientConfirm,
      registerAndCheckFence: async () => {
        fences += 1;
        if (fences === 2) await secondFence;
        return { allowed: true };
      },
    });
    const outcomes = [confirm(), confirm()];
    const first = await Promise.race(outcomes);
    expect(first.ok && first.kind === 'activated').toBe(true);
    releaseSecond();
    expect((await Promise.all(outcomes)).filter((outcome) => !outcome.ok)).toHaveLength(1);
    expect(twice.host.state).toBe('closed');

    const late = await setupAwaitingConfirm();
    const act = await late.host.acceptClientConfirm({
      clientConfirm: late.clientConfirm,
      registerAndCheckFence: async () => ({ allowed: true }),
    });
    if (!act.ok || act.kind !== 'activated') throw new Error('activation failed');
    const activation = late.client.acceptActivation(act.serverActivate);
    const rejected = expectDirectChannelError('client closed during activation', () => activation, 'not_active');
    // Let the activation pass its key lookup and start verifying before the phone closes.
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    late.client.close();
    await rejected;
    expect(late.client.state).toBe('closed');
  });

  it('keeps a Host session closed when it closes during the phone lookup', async () => {
    const { hostKeys, phoneKeys, pairedHost } = await setupActivePair();
    const host = dc.createHostDirectChannelSession({ hostKeys });
    const client = dc.createClientDirectChannelSession({ pairedHost, phoneKeys });
    const outcome = await host.acceptClientHello({
      clientHello: await client.acceptChallenge({ challenge: host.createChallenge(1000) }),
      nowMs: 1000,
      lookupPhone: async () => {
        host.close();
        return { status: 'active', phoneSignPublicKey: phoneKeys.signingPublicKey };
      },
    });
    expect(outcome).toEqual({ ok: false, reason: 'handshake_rejected' });
    expect(host.state).toBe('closed');
  });

  it('rejects an oversized pairing confirmation before the commit spends the QR secret', async () => {
    const hostKeys = await dc.openHostStaticKeys(await dc.generateHostStaticKeyRecord());
    const phoneKeys = await dc.openPhoneIdentityKeys(await dc.generatePhoneIdentityKeyRecord());
    const pairingSecret = dc.generatePairingSecret();
    const hostUrl = 'https://remote.example.test';
    const qr = await dc.decodeQrPairingPayload(await dc.encodeQrPairingPayload({
      hostUrl, hostSignPublicKey: hostKeys.signingPublicKey, hostKemPublicKey: hostKeys.kemPublicKey, pairingSecret,
    }));
    const { request } = await dc.createPairingRequest({ qr, phoneKeys, phoneLabel: 'Test Phone', issuedAtMs: 1000 });
    let commits = 0;
    await expectDirectChannelError('oversized hostMetadata', () => dc.redeemPairingRequest({
      request, hostKeys, activeQr: { hostUrl, pairingSecret, expiresAtMs: 5000 },
      hostMetadata: { deviceName: 'x'.repeat(20 * 1024) }, nowMs: 1000,
      commitPairing: async () => {
        commits += 1;
        return { ok: true, committedAtMs: 1000 };
      },
    }), 'frame_too_large');
    expect(commits).toBe(0);
  });

  it('sanitizes JSON frames and handles handshake-bound fence revocation while awaiting_activation', async () => {
    const { host, client, hostKeys, phoneKeys, pairedHost } = await setupActivePair();
    const wire = await host.sealJson({ ok: true, nested: [1, 'a'] });
    expect(await client.openJson(wire)).toEqual({ ok: true, nested: [1, 'a'] });
    await expectDirectChannelError('non-finite JSON', () => host.sealJson({ bad: Number.NaN }), 'invalid_input');
    const protoObj = JSON.parse('{"__proto__":{"polluted":true}}');
    await expectDirectChannelError('__proto__ rejected', () => host.sealJson(protoObj), 'invalid_input');
    host.close();
    await expectDirectChannelError('closed host rejects seal', () => host.sealFrame(new Uint8Array([1])), 'not_active');

    // Fence revocation during acceptClientConfirm produces a handshake-bound notice accepted by verifySessionRevocationNotice
    const h2 = dc.createHostDirectChannelSession({ hostKeys });
    const c2 = dc.createClientDirectChannelSession({ pairedHost, phoneKeys });
    const hello2 = await c2.acceptChallenge({ challenge: h2.createChallenge(1000) });
    const sHello2 = await h2.acceptClientHello({
      clientHello: hello2, nowMs: 1000,
      lookupPhone: async () => ({ status: 'active', phoneSignPublicKey: phoneKeys.signingPublicKey }),
    });
    if (!sHello2.ok || sHello2.kind !== 'server_hello') throw new Error('expected server_hello');
    const cMsg2 = await c2.acceptServerMessage(sHello2.serverHello);
    if (cMsg2.kind !== 'client_confirm') throw new Error('expected client_confirm');
    const fenceRes = await h2.acceptClientConfirm({
      clientConfirm: cMsg2.clientConfirm,
      registerAndCheckFence: async () => ({ allowed: false, revokedAtMs: 1234 }),
    });
    expect(fenceRes.ok && fenceRes.kind === 'revocation_notice').toBe(true);
    if (fenceRes.ok && fenceRes.kind === 'revocation_notice') {
      const verified = await c2.verifySessionRevocationNotice(fenceRes.notice);
      expect(verified.revokedAtMs).toBe(1234);
      expect(c2.state).toBe('revoked');
    }
  });
});
