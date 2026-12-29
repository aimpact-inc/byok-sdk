import { describe, expect, it } from 'vitest';

import * as dc from '@byok-sdk/wire/direct-channel';
import { checkDirectChannelNegativeVectors } from './support/direct-channel-negative-vectors';
import { expectDirectChannelError } from './support/direct-channel-vectors';

/** Pairs a phone and runs the handshake up to, not including, the Host's client_confirm step. */
async function setupAwaitingConfirm(maxFramesPerKey?: number) {
  const hostKeys = await dc.HostKeys.open(await dc.HostKeys.generateRecord());
  const phoneKeys = await dc.PhoneKeys.open(await dc.PhoneKeys.generateRecord());
  const qr = new dc.QrPayload('https://remote.example.test', hostKeys.identity, dc.PairingSecret.generate());
  const { request, pending } = await dc.PendingPairing.start(qr, phoneKeys, 'Test Phone', 1000);
  const redemption = await dc.redeem({
    request, hostKeys, qr, expiresAtMs: 5000, hostMetadata: { deviceName: 'Host' }, nowMs: 1000,
  });
  const pairedHost = await pending.finish(await redemption.confirm(1000));
  return { hostKeys, phoneKeys, pairedHost, ...(await handshake(hostKeys, phoneKeys, pairedHost, maxFramesPerKey)) };
}

async function handshake(hostKeys: dc.HostKeys, phoneKeys: dc.PhoneKeys, pairedHost: dc.PairedHost, maxFramesPerKey?: number) {
  const host = new dc.HostSession(hostKeys, 1000);
  const client = new dc.PhoneSession(pairedHost, phoneKeys);
  expect(host.receiveHello(await client.receiveChallenge(host.challenge), 1000)).toBe(phoneKeys.id);
  const sHello = await host.answerHello({ status: 'active', signingKey: phoneKeys.signingKey }, maxFramesPerKey);
  if (sHello.kind !== 'server_hello') throw new Error('server hello failed');
  const cMsg = await client.receiveAnswer(sHello.message);
  if (cMsg.kind !== 'client_confirm') throw new Error('client confirm failed');
  return { host, client, clientConfirm: cMsg.message };
}

async function setupActivePair(maxFramesPerKey?: number) {
  const { clientConfirm, ...pair } = await setupAwaitingConfirm(maxFramesPerKey);
  await pair.host.receiveConfirm(clientConfirm);
  const act = await pair.host.activate({ status: 'registered' });
  if (act.kind !== 'server_activate') throw new Error('activation failed');
  await pair.client.receiveActivation(act.message);
  return pair;
}

describe('direct-channel sessions and negative controls', () => {
  it('passes all direct-channel negative controls', async () => {
    await checkDirectChannelNegativeVectors(dc);
  });

  it('serializes concurrent sealFrame calls with strictly monotonic unique sequences', async () => {
    const { host, client } = await setupActivePair(6);
    const payloads = ['m0', 'm1', 'm2', 'm3', 'm4'].map((s) => new TextEncoder().encode(s));
    const sealed = await Promise.all(payloads.map((p) => client.sealFrame(p)));
    expect(client.framesLeft).toBe(1);
    const opened = [];
    for (const wire of sealed) {
      opened.push(new TextDecoder().decode(await host.openFrame(wire)));
    }
    expect(opened).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']);
  });

  it('allows exact 2 MiB plaintext boundary within 4 MiB wire limit and rejects 2 MiB + 1', async () => {
    const { host, client } = await setupActivePair();
    const exactMax = new Uint8Array(dc.MAX_PLAINTEXT_BYTES);
    exactMax[0] = 0x5a;
    exactMax[exactMax.byteLength - 1] = 0xa5;
    const wire = await client.sealFrame(exactMax);
    expect(wire.byteLength).toBeLessThanOrEqual(dc.MAX_WIRE_FRAME_BYTES);
    const opened = await host.openFrame(wire);
    expect(opened.byteLength).toBe(dc.MAX_PLAINTEXT_BYTES);
    expect(opened[0]).toBe(0x5a);
    expect(opened[opened.byteLength - 1]).toBe(0xa5);

    await expectDirectChannelError('over 2 MiB', () =>
      client.sealFrame(new Uint8Array(dc.MAX_PLAINTEXT_BYTES + 1)), 'frame_too_large');
  });

  it('never activates a session that closes, is revoked or gets another step while a step is awaiting', async () => {
    const rejected = (step: Promise<unknown>) => expectDirectChannelError('host step', () => step, 'handshake_rejected');
    const interruptions: Array<(host: dc.HostSession) => unknown> = [
      (host) => host.close(),
      (host) => host.revoke(2000),
      (host) => host.activate({ status: 'registered' }).catch(() => undefined),
    ];
    for (const interrupt of interruptions) {
      const confirming = await setupAwaitingConfirm();
      const confirm = rejected(confirming.host.receiveConfirm(confirming.clientConfirm));
      await interrupt(confirming.host);
      await confirm;

      const activating = await setupAwaitingConfirm();
      await activating.host.receiveConfirm(activating.clientConfirm);
      const activate = rejected(activating.host.activate({ status: 'registered' }));
      await interrupt(activating.host);
      await activate;

      for (const { host } of [confirming, activating]) {
        expect(host.isActive).toBe(false);
        await rejected(host.activate({ status: 'registered' }));
        await expectDirectChannelError('closed host rejects seal', () => host.sealFrame(new Uint8Array([1])), 'not_active');
      }
    }

    const late = await setupAwaitingConfirm();
    await late.host.receiveConfirm(late.clientConfirm);
    const act = await late.host.activate({ status: 'registered' });
    const activation = expectDirectChannelError('client closed during activation', () => late.client.receiveActivation(act.message), 'not_active');
    // Let the activation start verifying before the phone closes.
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    late.client.close();
    await activation;
    expect(late.client.state).toBe('closed');
  });

  it('never activates a session that gets two confirms at the same time', async () => {
    const { host, clientConfirm } = await setupAwaitingConfirm();
    const confirms = await Promise.allSettled([host.receiveConfirm(clientConfirm), host.receiveConfirm(clientConfirm)]);
    for (const confirm of confirms) expect(confirm).toMatchObject({ status: 'rejected', reason: { reason: 'handshake_rejected' } });
    await expectDirectChannelError('activate after two confirms', () => host.activate({ status: 'registered' }), 'handshake_rejected');
    expect(host.isActive).toBe(false);
  });

  it('activates only for a registered session, and closes for every other result', async () => {
    for (const result of [
      { status: 'refused' }, { status: 'registering' }, { status: 'revoked', revokedAtMs: -1 }, {}, null, undefined,
      Promise.resolve({ status: 'refused' }), Promise.resolve({ status: 'registered' }),
    ]) {
      const { host, clientConfirm } = await setupAwaitingConfirm();
      await host.receiveConfirm(clientConfirm);
      await expectDirectChannelError('not registered', () => host.activate(result as dc.FenceResult), 'handshake_rejected');
      expect(host.isActive).toBe(false);
      await expectDirectChannelError('stays closed', () => host.activate({ status: 'registered' }), 'handshake_rejected');
    }
  });

  it('keeps a Host session closed when it closes during the phone lookup', async () => {
    const { hostKeys, phoneKeys, pairedHost } = await setupActivePair();
    const host = new dc.HostSession(hostKeys, 1000);
    host.receiveHello(await new dc.PhoneSession(pairedHost, phoneKeys).receiveChallenge(host.challenge), 1000);
    host.close();
    await expectDirectChannelError('closed during lookup', () =>
      host.answerHello({ status: 'active', signingKey: phoneKeys.signingKey }), 'handshake_rejected');
    expect(host.isActive).toBe(false);
  });

  it('closes a Host session on a malformed, late or foreign hello', async () => {
    const { hostKeys, phoneKeys, pairedHost } = await setupActivePair();
    const other = await dc.HostKeys.open(await dc.HostKeys.generateRecord());
    const phone = () => new dc.PhoneSession(pairedHost, phoneKeys);
    for (const [change, nowMs] of [
      [{ phoneId: 'short' }, 1000],
      [{ phoneId: `${'A'.repeat(42)}=` }, 1000],
      [{ hostKeyId: other.identity.id }, 1000],
      [{}, 1000 + dc.MAX_CHALLENGE_AGE_MS + 1],
      [{}, 999],
    ] as const) {
      const host = new dc.HostSession(hostKeys, 1000);
      const hello = await phone().receiveChallenge(host.challenge);
      await expectDirectChannelError('refused hello', () => host.receiveHello({ ...hello, ...change }, nowMs), 'handshake_rejected');
      await expectDirectChannelError('no second hello', () => host.receiveHello(hello, 1000), 'handshake_rejected');
    }
  });

  it('gives a revoked phone a notice between its confirm and the activation', async () => {
    const { hostKeys, host, client, clientConfirm } = await setupAwaitingConfirm();
    await expectDirectChannelError('nobody to tell yet', () => new dc.HostSession(hostKeys, 1000).revoke(1), 'not_active');
    await host.receiveConfirm(clientConfirm);
    expect(await client.receiveRevocation(await host.revoke(1234))).toBe(1234);
    await expectDirectChannelError('activate after revoke', () => host.activate({ status: 'registered' }), 'handshake_rejected');
  });

  it('rejects an oversized pairing confirmation before the commit spends the QR secret', async () => {
    const hostKeys = await dc.HostKeys.open(await dc.HostKeys.generateRecord());
    const phoneKeys = await dc.PhoneKeys.open(await dc.PhoneKeys.generateRecord());
    const qr = new dc.QrPayload('https://remote.example.test', hostKeys.identity, dc.PairingSecret.generate());
    const { request } = await dc.PendingPairing.start(qr, phoneKeys, 'Test Phone', 1000);
    await expectDirectChannelError('oversized hostMetadata', () => dc.redeem({
      request, hostKeys, qr, expiresAtMs: 5000, hostMetadata: { deviceName: 'x'.repeat(20 * 1024) }, nowMs: 1000,
    }), 'frame_too_large');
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

    const second = await handshake(hostKeys, phoneKeys, pairedHost);
    await second.host.receiveConfirm(second.clientConfirm);
    const fenced = await second.host.activate({ status: 'revoked', revokedAtMs: 1234 });
    if (fenced.kind !== 'revocation_notice') throw new Error('expected revocation_notice');
    expect(await second.client.receiveRevocation(fenced.message)).toBe(1234);
    expect(second.client.state).toBe('closed');

    const third = await handshake(hostKeys, phoneKeys, pairedHost);
    await third.host.receiveConfirm(third.clientConfirm);
    await expectDirectChannelError('refused registration', () => third.host.activate({ status: 'refused' }), 'handshake_rejected');
  });
});
