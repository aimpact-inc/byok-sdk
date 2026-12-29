import { describe, expect, it } from 'vitest';

import * as dc from '@byok-sdk/wire/direct-channel';
import {
  checkGoldenHandshakeAndFramingVectors,
  checkGoldenPairingVectors,
  checkPhoneIdentityVectors,
  expectDirectChannelError,
} from './support/direct-channel-vectors';

describe('direct-channel vectors and pairing', () => {
  it('validates P-256 points, key records, and the qr-pinned trust context', async () => {
    await checkPhoneIdentityVectors(dc);
  });

  it('passes golden QR, pairing request/confirmation, and live pairing round trip', async () => {
    await checkGoldenPairingVectors(dc);
  });

  it('passes golden handshake KDF, cross-direction nonces, and byte-exact AEAD wire frames', async () => {
    await checkGoldenHandshakeAndFramingVectors(dc);
  });

  it('refuses equal Host keys and a Host address that is not a plain https URL', async () => {
    const { identity: host } = await dc.HostKeys.open(await dc.HostKeys.generateRecord());
    expect((await dc.HostIdentity.from(host.signingKey, host.kemKey)).id).toBe(host.id);
    await expectDirectChannelError('same host keys', () => dc.HostIdentity.from(host.signingKey, host.signingKey), 'invalid_public_key');
    await expectDirectChannelError('http URL rejected', () =>
      new dc.QrPayload('http://remote.example.test', host, dc.PairingSecret.generate()), 'pairing_invalid');
    await expectDirectChannelError('query param rejected in hostUrl', () =>
      new dc.QrPayload('https://remote.example.test/?a=1', host, dc.PairingSecret.generate()), 'pairing_invalid');
  });

  it('refuses a stored Host whose key id is not the hash of its keys', async () => {
    const hostKeys = await dc.HostKeys.open(await dc.HostKeys.generateRecord());
    const phoneKeys = await dc.PhoneKeys.open(await dc.PhoneKeys.generateRecord());
    const qr = new dc.QrPayload('https://remote.example.test', hostKeys.identity, dc.PairingSecret.generate());
    const { request, pending } = await dc.PendingPairing.start(qr, phoneKeys, 'Phone', 1000);
    const redemption = await dc.redeem({ request, hostKeys, qr, expiresAtMs: 5000, hostMetadata: {}, nowMs: 1000 });
    const stored = JSON.parse(new TextDecoder().decode((await pending.finish(await redemption.confirm(1000))).encode()));
    expect(Object.keys(stored)).toEqual([
      'v', 'trustMode', 'hostUrl', 'hostKeyId', 'hostSignPublicKey', 'hostKemPublicKey', 'phoneId', 'pairedAtMs', 'hostMetadata',
    ]);
    const other = await dc.HostKeys.open(await dc.HostKeys.generateRecord());
    await expectDirectChannelError('key id of another Host', () =>
      dc.PairedHost.decode(new TextEncoder().encode(JSON.stringify({ ...stored, hostKeyId: other.identity.id }))), 'pairing_invalid');
  });

  it('shows no secret of a pairing in JSON', async () => {
    const hostKeys = await dc.HostKeys.open(await dc.HostKeys.generateRecord());
    const secret = dc.PairingSecret.fromBytes(new Uint8Array(16).fill(7));
    const qr = new dc.QrPayload('https://remote.example.test', hostKeys.identity, secret);
    secret.wipe();
    const text = qr.toUri().split('&p=')[1]!;
    expect(JSON.stringify([qr, secret, hostKeys])).not.toContain(text);
  });
});
