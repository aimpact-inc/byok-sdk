/** Member signing keys for tests in any package that seal or open contents. */
import { readFileSync } from 'node:fs';
import type { sealContent } from '../../sealed-payload/sealed-content';

export type SealSigner = Parameters<typeof sealContent>[0]['sender'];

/** A fresh member signing key. */
export async function sealSigner(): Promise<SealSigner> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { x, y } = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { signingPublicJwk: { kty: 'EC', crv: 'P-256', x: x!, y: y! }, signingPrivateKey: pair.privateKey };
}

const members = (JSON.parse(readFileSync(new URL('../golden/sealed-payload-v1.json', import.meta.url), 'utf8')) as {
  members: { memberId: string; signing: { x: string; y: string } }[];
}).members;

/** The signing key of a golden member: `client` and `device` signed the version 2 lines of the wire corpus. */
export function goldenSigningKey(memberId: unknown): SealSigner['signingPublicJwk'] | undefined {
  const found = members.find((member) => member.memberId === memberId);
  return found && { kty: 'EC', crv: 'P-256', x: found.signing.x, y: found.signing.y };
}
