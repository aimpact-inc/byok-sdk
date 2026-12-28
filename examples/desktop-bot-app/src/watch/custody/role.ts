/**
 * The `byok-cloudflare-custody` role (ADR-058 D5; ADR-059 D5, D6). Only this process reads the Worker admin key and
 * data-source API secrets from the OS credential store. Worker deployments and secret changes go through the Host-installed
 * `cf` CLI (using `cf`'s own native login; no Cloudflare token is stored). Worker admin HTTP routes reuse
 * `@byok-sdk/watch-worker/custody`. One request in, one receipt out, then the process exits.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import type { KeyStore } from '@byok-sdk/platform';
import {
  parseWatchGenerationState, WATCH_ROUTES, WatchWireError, type WatchGenerationState,
} from '@byok-sdk/watch-worker/contract';
import {
  removeWatch, resumeWatchGeneration, sealWatchGeneration, WatchCustodyError, watchScriptName, watchTemplateDigest,
  writeWatch, type WatchTemplate, type WatchWorkerAdmin,
} from '@byok-sdk/watch-worker/custody';
import type { CloudflareCliRunner } from '../cf-cli.ts';
import {
  ACCOUNT_ID, ADMIN_KEY_ENTRY, CloudflareCustodyError, credentialEntry,
  type CloudflareCustodyReceipt, type CloudflareCustodyRequest, type CloudflareCustodyResults,
} from './protocol.ts';

const WATCH_INBOX_KEY_HASH_SECRET = 'BYOK_WATCH_INBOX_KEY_SHA256';
const WATCH_ADMIN_KEY_HASH_SECRET = 'BYOK_WATCH_ADMIN_KEY_SHA256';

const REQUEST_MAX_BYTES = 64 * 1024;
const HASH = z.string().regex(/^[0-9a-f]{64}$/);
const binding = { accountId: z.string().regex(ACCOUNT_ID), bindingId: z.string().min(1).max(64) };
const requestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('status'), sources: z.array(z.string().max(64)).max(32) }),
  z.strictObject({ op: z.literal('connect'), ...binding, inboxKeyHash: HASH }),
  z.strictObject({ op: z.literal('put_secret'), ...binding, name: z.string().max(64) }),
  z.strictObject({ op: z.literal('delete_secret'), ...binding, name: z.string().max(64) }),
  z.strictObject({ op: z.literal('rotate_inbox_key'), ...binding, inboxKeyHash: HASH }),
  z.strictObject({ op: z.literal('write_watch'), url: z.string().max(256), watchId: z.string().max(128),
    put: z.strictObject({ version: z.number().int().min(1), config: z.record(z.string(), z.unknown()), state: z.enum(['active', 'paused']) }) }),
  z.strictObject({ op: z.literal('remove_watch'), url: z.string().max(256), watchId: z.string().max(128) }),
  z.strictObject({ op: z.literal('seal_generation'), url: z.string().max(256), generation: z.number().int().min(1) }),
  z.strictObject({ op: z.literal('upgrade_template'), ...binding, url: z.string().max(256), generation: z.number().int().min(2) }),
  z.strictObject({ op: z.literal('resume_generation'), url: z.string().max(256), generation: z.number().int().min(1) }),
  z.strictObject({ op: z.literal('disconnect') }),
]);

export function parseCloudflareCustodyRequest(value: unknown): CloudflareCustodyRequest {
  const parsed = requestSchema.safeParse(value);
  if (!parsed.success) throw new CloudflareCustodyError('custody_request_invalid', `Request is not a Cloudflare custody request: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  return parsed.data as CloudflareCustodyRequest;
}

export interface CloudflareCustodyDeps {
  /** The OS credential store, already scoped to `WATCH_CREDENTIAL_NAMESPACE`. */
  readonly secrets: KeyStore<string>;
  /** The template this Host executable embeds; connect refuses without one. */
  readonly template: WatchTemplate | undefined;
  /** The catalog's managed secret names for `put_secret` and `delete_secret`. */
  readonly sourceSecrets: readonly string[];
  /** Runner for Worker deploy and secret changes, using the Host-owned Cloudflare CLI. */
  readonly cf: CloudflareCliRunner;
  /** Injected by the tests for the deployed Worker's admin HTTP routes. */
  readonly fetch?: typeof fetch;
}

const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex');
const randomAdminKey = (): string => randomBytes(32).toString('base64url');

async function required(secrets: KeyStore<string>, entry: string, code: string, message: string): Promise<string> {
  const value = await secrets.read(entry);
  if (value === undefined || value === '') throw new CloudflareCustodyError(code, message);
  return value;
}

const adminKey = (deps: CloudflareCustodyDeps) => required(deps.secrets, ADMIN_KEY_ENTRY, 'watch_admin_key_missing',
  'This device holds no admin key for the Worker; disconnect Cloudflare and connect again');

/** The deployed Worker's admin routes, with the admin key only this role reads. */
async function worker(deps: CloudflareCustodyDeps, url: string): Promise<WatchWorkerAdmin> {
  return { url, adminKey: await adminKey(deps), ...(deps.fetch ? { fetch: deps.fetch } : {}) };
}

/** Reads `POST /v1/generation/seal` without rejecting when the Worker already serves the target generation (receipt-loss recovery, ADR-059 D5). */
async function sealStateForUpgrade(admin: WatchWorkerAdmin, previous: number): Promise<WatchGenerationState> {
  let origin: string;
  try {
    const parsed = new URL(admin.url);
    if (parsed.protocol !== 'https:') throw new Error('Worker URL must use https:');
    origin = parsed.origin;
  } catch (error) {
    throw new CloudflareCustodyError('input_invalid', error instanceof Error ? error.message : String(error));
  }
  let response: Response;
  try {
    response = await (admin.fetch ?? globalThis.fetch)(`${origin}${WATCH_ROUTES.seal}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${admin.adminKey}`, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ generation: previous }),
    });
  } catch {
    throw new CloudflareCustodyError('worker_unreachable', `POST ${WATCH_ROUTES.seal} is unreachable`);
  }
  let json: unknown;
  try { json = await response.json(); } catch { json = undefined; }
  if (!response.ok) {
    const v = typeof json === 'object' && json !== null ? json as Record<string, unknown> : {};
    const routeError = typeof v.error === 'string' && /^[a-z_]{1,64}$/.test(v.error) ? v.error : undefined;
    throw new CloudflareCustodyError('worker_route_error', `POST ${WATCH_ROUTES.seal} failed with ${response.status}${routeError ? ` ${routeError}` : ''}`);
  }
  try {
    return parseWatchGenerationState(json);
  } catch (error) {
    if (error instanceof WatchWireError) throw new CloudflareCustodyError('worker_route_error', `POST ${WATCH_ROUTES.seal} answered a malformed generation state`);
    throw error;
  }
}

/** Runs one request. Throws a coded error; never puts a credential in a result or a message. */
export async function runCloudflareCustody(request: CloudflareCustodyRequest, deps: CloudflareCustodyDeps): Promise<CloudflareCustodyResults[CloudflareCustodyRequest['op']]> {
  const { secrets } = deps;
  switch (request.op) {
    case 'status': {
      const has = async (entry: string) => await secrets.read(entry) !== undefined;
      const sources: Record<string, boolean> = {};
      for (const name of request.sources) sources[name] = await has(credentialEntry(`source:${name}`));
      return { adminKey: await has(ADMIN_KEY_ENTRY), sources };
    }
    case 'connect': {
      if (!deps.template) throw new CloudflareCustodyError('watch_template_missing', 'This app build carries no watch Worker template');
      const scriptName = watchScriptName(request.bindingId);
      const templateDigest = await watchTemplateDigest(deps.template.bytes);
      const key = randomAdminKey();
      const adminKeyHash = sha256Hex(key);
      const { url } = await deps.cf.connectWorker({
        accountId: request.accountId,
        scriptName,
        bindingId: request.bindingId,
        generation: 1,
        templateDigest,
        template: deps.template,
        secrets: { [WATCH_INBOX_KEY_HASH_SECRET]: request.inboxKeyHash, [WATCH_ADMIN_KEY_HASH_SECRET]: adminKeyHash },
      });
      try {
        await secrets.write(ADMIN_KEY_ENTRY, key);
      } catch (error) {
        // The Worker exists; without its admin key on this device it cannot be used, so the owner deletes it.
        throw new CloudflareCustodyError('connect_incomplete',
          `Worker ${scriptName} was created, but this device could not keep its key: ${error instanceof Error ? error.message : String(error)}`);
      }
      return { scriptName, url, templateDigest, generation: 1, deployedAt: new Date().toISOString() };
    }
    case 'put_secret': {
      if (!deps.sourceSecrets.includes(request.name)) throw new CloudflareCustodyError('custody_request_invalid', `${request.name} is not a data-source secret of this app`);
      const value = await required(secrets, credentialEntry(`source:${request.name}`), 'watch_secret_missing', `Add ${request.name} in Settings first`);
      const scriptName = watchScriptName(request.bindingId);
      await deps.cf.putSecret({ accountId: request.accountId, scriptName, name: request.name, value });
      return { scriptName, name: request.name, writtenAt: new Date().toISOString() };
    }
    case 'delete_secret': {
      if (!deps.sourceSecrets.includes(request.name)) throw new CloudflareCustodyError('custody_request_invalid', `${request.name} is not a data-source secret of this app`);
      const scriptName = watchScriptName(request.bindingId);
      await deps.cf.deleteSecret({ accountId: request.accountId, scriptName, name: request.name });
      await secrets.delete(credentialEntry(`source:${request.name}`));
      return { scriptName, name: request.name, deletedAt: new Date().toISOString() };
    }
    case 'rotate_inbox_key': {
      const scriptName = watchScriptName(request.bindingId);
      await deps.cf.putSecret({ accountId: request.accountId, scriptName, name: WATCH_INBOX_KEY_HASH_SECRET, value: request.inboxKeyHash });
      return { scriptName, rotatedAt: new Date().toISOString() };
    }
    case 'write_watch':
      return writeWatch(await worker(deps, request.url), request.watchId, request.put as Parameters<typeof writeWatch>[2]);
    case 'remove_watch':
      return removeWatch(await worker(deps, request.url), request.watchId);
    case 'seal_generation':
      return sealWatchGeneration(await worker(deps, request.url), { generation: request.generation });
    case 'upgrade_template': {
      if (!deps.template) throw new CloudflareCustodyError('watch_template_missing', 'This app build carries no watch Worker template');
      const previous = request.generation - 1;
      const state = await sealStateForUpgrade(await worker(deps, request.url), previous);
      if (state.generation === previous) {
        if (!state.sealed || state.pending > 0) {
          throw new CloudflareCustodyError('generation_not_drained',
            `generation ${previous} still holds ${state.pending} unacknowledged hits through seq ${state.latestSeq}; the Host drains and acks them first`);
        }
      } else if (state.generation !== request.generation) {
        throw new CloudflareCustodyError('generation_mismatch',
          `the Worker serves generation ${state.generation}, not ${previous} or ${request.generation}`);
      }
      const scriptName = watchScriptName(request.bindingId);
      const templateDigest = await watchTemplateDigest(deps.template.bytes);
      await deps.cf.upgradeWorker({
        accountId: request.accountId,
        scriptName,
        bindingId: request.bindingId,
        generation: request.generation,
        templateDigest,
        template: deps.template,
      });
      return { scriptName, templateDigest, generation: request.generation, deployedAt: new Date().toISOString() };
    }
    case 'resume_generation':
      return resumeWatchGeneration(await worker(deps, request.url), { generation: request.generation });
    case 'disconnect': {
      const deleted: string[] = [];
      if (await secrets.delete(ADMIN_KEY_ENTRY)) deleted.push(ADMIN_KEY_ENTRY);
      return { deleted };
    }
  }
}

/** A refusal receipt: the error's code and its scrubbed message, never the request. */
export function cloudflareRefusal(error: unknown): CloudflareCustodyReceipt {
  if (error instanceof CloudflareCustodyError || error instanceof WatchCustodyError) return { ok: false, code: error.code, message: error.message };
  const coded = error as { code?: unknown; message?: unknown } | null;
  if (typeof coded?.code === 'string' && typeof coded.message === 'string') return { ok: false, code: coded.code, message: coded.message };
  return { ok: false, code: 'custody_failed', message: error instanceof Error ? error.message : String(error) };
}

async function readRequest(input: Readable): Promise<CloudflareCustodyRequest> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    size += (chunk as Buffer).length;
    if (size > REQUEST_MAX_BYTES) throw new CloudflareCustodyError('custody_request_invalid', `Request exceeds ${REQUEST_MAX_BYTES} bytes`);
    chunks.push(chunk as Buffer);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new CloudflareCustodyError('custody_request_invalid', 'Request is not JSON'); }
  return parseCloudflareCustodyRequest(value);
}

/** One request from `input`, one receipt line on `output`. Resolves to the exit code: 0 only for a result. */
export async function runCloudflareCustodyCommand(input: Readable, output: NodeJS.WritableStream, deps: () => CloudflareCustodyDeps): Promise<number> {
  let receipt: CloudflareCustodyReceipt;
  try {
    receipt = { ok: true, result: await runCloudflareCustody(await readRequest(input), deps()) };
  } catch (error) {
    receipt = cloudflareRefusal(error);
  }
  await new Promise<void>((resolve, reject) => output.write(`${JSON.stringify(receipt)}\n`, error => (error ? reject(error) : resolve())));
  return receipt.ok ? 0 : 1;
}
