import { hmacSha256Verify, verifyEcdsaP256, verifyEd25519 } from '@byok-sdk/core/crypto';
import {
  checkWatchConfig,
  WATCH_SOURCE_MAX_BYTES_DEFAULT,
  type WatchConfig,
  type WatchPushAuthDescriptor,
} from '../contract.js';
import { watchScriptName } from '../env.js';
import type { WatchWorkerEnv } from './cf-types.js';
import { boundedBytes, constantTimeEqual, routeError, sha256Hex, type WatchDeployment } from './http.js';
import { isEpoch, type WatchSourceBinding } from './source.js';

export interface WatchPushSignature {
  /** Epoch milliseconds of the signed timestamp header after vendor-specific decoding. */
  readonly timestamp: number;
  readonly signature: Uint8Array<ArrayBuffer>;
  readonly keyId?: string;
  /** The recipient header, when the vendor includes it in the signature input. */
  readonly recipient?: string;
  /** Reconstructs the vendor's exact signed bytes, covering the entire raw body, timestamp and any recipient header. */
  signingInput(body: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer>;
}

/** A trusted template adapter for a vendor's signing format and numeric JSON, without access to Worker secrets. */
export interface WatchPushChannel {
  /** Parses the vendor signature and timestamp headers. Return undefined for malformed headers. */
  readSignature(headers: Headers): WatchPushSignature | undefined;
  /** Template-pinned public JWKs as JSON strings, indexed by vendor kid. Required for global keys. */
  readonly publicKeys?: Readonly<Record<string, string>>;
  /** For global keys, obtains the recipient from the signed JSON or the signed recipient header in `proof`. */
  recipient?(document: unknown, proof: WatchPushSignature): string | undefined;
  /** Picks numeric data and event identity from the signed document. `asOf` may use the signed timestamp. */
  extract(document: unknown, verifiedTs: number, descriptor: PushBinding['descriptor']): {
    readonly params: unknown;
    readonly value: unknown;
    readonly asOf: unknown;
    readonly vendorEventId?: unknown;
  };
}

type PushBinding = Extract<WatchSourceBinding, { push: WatchPushChannel }>;

/** Internal request path reachable only through the Worker-to-Hub binding. */
export const INGEST_PUSH_PATH = '/__byok/ingest-push';

export interface VerifiedWatchPush {
  readonly sourceId: string;
  readonly params: WatchConfig['source']['params'];
  readonly value: number;
  readonly asOf: number;
  readonly dedupeKey: string;
  readonly receivedAt: number;
  readonly expiresAt: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const signatureLength = { 'hmac-sha256': 32, ed25519: 64, 'ecdsa-p256': 64 };
const secretValue = (env: WatchWorkerEnv, name: string): string | undefined => {
  const value = env[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

/** Verifies vendor wire signatures, using IEEE P1363 (raw `r || s`) for ECDSA. */
async function verifySignature(
  scheme: WatchPushAuthDescriptor['scheme'],
  key: string,
  data: Uint8Array<ArrayBuffer>,
  signature: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  try {
    if (scheme === 'hmac-sha256') {
      return await hmacSha256Verify(encoder.encode(key), signature, data);
    }
    const jwk = JSON.parse(key) as Record<string, unknown> | null;
    if (jwk === null || typeof jwk !== 'object' || 'd' in jwk) return false;
    if (scheme === 'ed25519') {
      if (jwk['kty'] !== 'OKP' || jwk['crv'] !== 'Ed25519' || typeof jwk['x'] !== 'string') return false;
      return await verifyEd25519(jwk['x'], signature, data);
    }
    if (jwk['kty'] !== 'EC' || jwk['crv'] !== 'P-256' || typeof jwk['x'] !== 'string' || typeof jwk['y'] !== 'string') {
      return false;
    }
    return await verifyEcdsaP256({ kty: 'EC', crv: 'P-256', x: jwk['x'], y: jwk['y'] }, signature, data);
  } catch {
    return false;
  }
}

/** Reads and authenticates a push at the edge. Only the projected numeric event may cross into the DO. */
export async function verifyWatchPush(
  request: Request,
  source: PushBinding,
  env: WatchWorkerEnv,
  deployment: WatchDeployment,
  now: () => number,
): Promise<VerifiedWatchPush | Response> {
  const { descriptor, push } = source;
  const { auth, eventIdStrategy, replayWindowSec, maxClockSkewSec } = descriptor.channel;
  let current: string | undefined;
  let previous: string | undefined;
  let expectedRecipient: string | undefined;
  if ('currentSecret' in auth) {
    current = secretValue(env, auth.currentSecret);
    if (current === undefined) return secretMissing();
    if (auth.previousSecret !== undefined) previous = secretValue(env, auth.previousSecret);
  } else if (auth.recipientBinding === 'signed_binding_url') {
    const url = new URL(request.url);
    const script = watchScriptName(deployment.bindingId);
    if (url.protocol === 'https:' && url.hostname.startsWith(`${script}.`) && /^[a-z0-9-]+\.workers\.dev$/.test(url.hostname.slice(script.length + 1))) {
      expectedRecipient = url.origin + url.pathname;
    }
  } else {
    expectedRecipient = secretValue(env, auth.recipientBinding.secret);
    if (expectedRecipient === undefined) return secretMissing();
  }

  const tooLarge = new RangeError('push body exceeds the source byte cap');
  let body: Uint8Array<ArrayBuffer>;
  try {
    body = await boundedBytes(request, descriptor.maxBytes ?? WATCH_SOURCE_MAX_BYTES_DEFAULT, () => tooLarge);
  } catch (error) {
    return error === tooLarge
      ? routeError(413, 'payload_too_large', tooLarge.message)
      : routeError(400, 'bad_request', 'could not read the push body');
  }
  // A slow upload must not preserve a timestamp window after its body arrives.
  const receivedAt = now();

  let proof: WatchPushSignature | undefined;
  try { proof = push.readSignature(request.headers); } catch { /* malformed vendor header */ }
  if (!proof || !isEpoch(proof.timestamp) || !(proof.signature instanceof Uint8Array) || proof.signature.byteLength !== signatureLength[auth.scheme]) {
    return routeError(401, 'unauthorized', 'a signature and signed timestamp are required');
  }
  const lower = receivedAt - replayWindowSec * 1000;
  const upper = receivedAt + maxClockSkewSec * 1000;
  const verifiedTs = proof.timestamp;
  if (verifiedTs < lower || verifiedTs > upper) return routeError(401, 'timestamp_out_of_window', 'signed timestamp is outside the replay window');

  let data: Uint8Array<ArrayBuffer>;
  try { data = proof.signingInput(body); } catch { return routeError(401, 'unauthorized', 'malformed vendor signature input'); }
  const pins = push.publicKeys;
  const kid = proof.keyId;
  const key = 'currentSecret' in auth ? current : pins && kid !== undefined && Object.hasOwn(pins, kid) ? pins[kid] : undefined;
  if (key === undefined || (!(await verifySignature(auth.scheme, key, data, proof.signature)) &&
      (previous === undefined || !(await verifySignature(auth.scheme, previous, data, proof.signature))))) {
    return routeError(401, 'invalid_signature', 'vendor signature did not verify');
  }

  let document: unknown;
  try { document = JSON.parse(decoder.decode(body)); } catch { return routeError(400, 'source_not_json', 'signed body is not JSON'); }
  if (!('currentSecret' in auth)) {
    let signedRecipient: string | undefined;
    try { signedRecipient = push.recipient!(document, proof); } catch { /* malformed signed recipient */ }
    if (expectedRecipient === undefined || typeof signedRecipient !== 'string' || !constantTimeEqual(signedRecipient, expectedRecipient)) {
      return routeError(401, 'recipient_mismatch', 'signed recipient does not match this Worker');
    }
  }

  let extracted: ReturnType<WatchPushChannel['extract']>;
  try { extracted = push.extract(document, verifiedTs, descriptor); } catch { return routeError(400, 'bad_request', 'could not extract the signed event'); }
  const { value, asOf, vendorEventId } = extracted;
  // Reuse the protocol's closed param validation and its canonical config order.
  const checked = checkWatchConfig({
    source: { id: descriptor.id, params: extracted.params },
    title: 'Push event', condition: { op: 'changes', minDelta: 1 }, sustain: 1, cooldown: '15m',
  }, [descriptor]);
  if (!checked.ok) return routeError(400, 'watch_params_invalid', 'signed event parameters do not match the source');
  if (typeof value !== 'number' || !Number.isFinite(value) || !isEpoch(asOf) || asOf < lower || asOf > upper) {
    return routeError(400, 'source_not_number', 'signed event needs a finite value and an in-window data timestamp');
  }

  const { params } = checked.config.source;
  let token: string;
  if (eventIdStrategy === 'vendor_event_id') {
    if (typeof vendorEventId !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(vendorEventId)) {
      return routeError(400, 'bad_request', 'signed event needs a valid vendor event ID');
    }
    token = `id:${vendorEventId}`;
  } else {
    const sortedParams = Object.fromEntries(Object.keys(params).sort().map(name => [name, params[name]]));
    token = `hash:${await sha256Hex(JSON.stringify({ asOf, params: sortedParams, value }))}`;
  }
  return {
    sourceId: descriptor.id, params, value, asOf, receivedAt,
    dedupeKey: await sha256Hex(`watch-push-v1\0${descriptor.id}\0${token}`),
    expiresAt: Math.max(receivedAt, verifiedTs) + replayWindowSec * 1000,
  };
}

function secretMissing(): Response {
  return routeError(503, 'secret_missing', 'the Worker is missing a required push secret');
}
