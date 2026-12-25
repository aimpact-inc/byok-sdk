import { WATCH_DIGEST, type WatchRouteError, type WatchRouteErrorCode } from '../contract.js';
import { WATCH_BINDING_ID, WATCH_HUB_BINDING, WATCH_SECRETS, WATCH_VARS } from '../env.js';
import type { DurableObjectNamespace, WatchWorkerEnv } from './cf-types.js';

/** A JSON response. */
export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

/** A `WatchRouteError` response (ADR-059 D6): every non-2xx route answer has this body. */
export function routeError(status: number, error: WatchRouteErrorCode, message: string): Response {
  const body: WatchRouteError = { error, message };
  return json(body, status);
}

/** Checks the declared size and cancels the stream as soon as it exceeds the byte cap. */
export async function boundedBytes(message: Request | Response, maxBytes: number, tooLarge: () => Error): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(message.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await message.body?.cancel();
    throw tooLarge();
  }
  if (!message.body) return new Uint8Array();
  const reader = message.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

/** Request bodies are a config at most; anything longer is refused before parsing. */
const BODY_MAX_BYTES = 16_384;

/** The parsed JSON body, or undefined when it is missing, too long or not JSON. */
export async function readJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length === 0 || text.length > BODY_MAX_BYTES) return undefined;
  try { return JSON.parse(text) as unknown; } catch { return undefined; }
}

/** The value as a record with exactly `keys`, or undefined. */
export function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const own = Object.keys(record);
  return own.length === keys.length && keys.every(k => own.includes(k)) ? record : undefined;
}

/** A decimal non-negative safe integer, as a query or path segment carries it. */
export function decimalSeq(text: string): number | undefined {
  if (!/^(0|[1-9]\d{0,15})$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : undefined;
}

/** The deployment the custody upload wrote (`../env.ts`); every field is required. */
export interface WatchDeployment {
  readonly bindingId: string;
  readonly generation: number;
  readonly templateDigest: string;
  readonly inboxKeyHash: string;
  readonly adminKeyHash: string;
  readonly hub: DurableObjectNamespace;
}

/** Reads the deployment from `env`; null when any binding, var or secret is missing or malformed (`not_configured`). */
export function readDeployment(env: WatchWorkerEnv): WatchDeployment | null {
  const bindingId = env[WATCH_VARS.bindingId];
  const generationText = env[WATCH_VARS.generation];
  const templateDigest = env[WATCH_VARS.templateDigest];
  const inboxKeyHash = env[WATCH_SECRETS.inboxKeyHash];
  const adminKeyHash = env[WATCH_SECRETS.adminKeyHash];
  const hub = env[WATCH_HUB_BINDING] as DurableObjectNamespace | undefined;
  if (typeof bindingId !== 'string' || !WATCH_BINDING_ID.test(bindingId)) return null;
  if (typeof generationText !== 'string' || !/^[1-9]\d{0,15}$/.test(generationText)) return null;
  const generation = Number(generationText);
  if (!Number.isSafeInteger(generation)) return null;
  for (const digest of [templateDigest, inboxKeyHash, adminKeyHash]) if (typeof digest !== 'string' || !WATCH_DIGEST.test(digest)) return null;
  if (!hub || typeof hub.idFromName !== 'function' || typeof hub.get !== 'function') return null;
  return { bindingId, generation, templateDigest: templateDigest as string, inboxKeyHash: inboxKeyHash as string, adminKeyHash: adminKeyHash as string, hub };
}

/** Lowercase hex SHA-256 of a UTF-8 string. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  let hex = '';
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/** Compares two equal-length strings in time independent of where they differ. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Longest bearer token considered; the Host's keys are 256-bit random values in any text encoding. */
const BEARER_MAX = 512;

/**
 * Whether the request carries `Authorization: Bearer <key>` whose SHA-256 is
 * `expectedHash` (ADR-059 D6). Only hashes live in the Worker; the comparison
 * is on the equal-length hex digests, in constant time.
 */
export async function bearerMatches(request: Request, expectedHash: string): Promise<boolean> {
  const header = request.headers.get('authorization');
  const match = header === null ? null : /^Bearer ([\x21-\x7e]+)$/i.exec(header);
  if (!match || match[1]!.length > BEARER_MAX) return false;
  return constantTimeEqual(await sha256Hex(match[1]!), expectedHash);
}
