import { uuidFromSha256 } from '@byok-sdk/wire/internal';

/** The id of a message that says the same thing each time that it is sent. */
export async function hashedId(identity: { readonly domain: string; readonly [member: string]: unknown }): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(identity))));
  return uuidFromSha256(`sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`);
}
