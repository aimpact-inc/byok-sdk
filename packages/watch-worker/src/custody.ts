/** Admin operations on the deployed Watch Worker (ADR-059 D5, D6). */
import {
  isWatchId,
  parseWatchGenerationState,
  WATCH_ROUTES,
  WatchWireError,
  type WatchAdminPut,
  type WatchGenerationState,
  type WatchRunState,
} from './contract.js';
import { scrub, WatchCustodyError } from './custody/errors.js';
import { KEY_SHAPE, sha256Hex, workerOrigin } from './host/keys.js';

export { WatchCustodyError, type WatchCustodyErrorCode } from './custody/errors.js';
/** The script name a binding id deploys as: the name the owner finds in the dashboard. */
export { watchScriptName } from './env.js';

/** Lowercase hex SHA-256 of the template bytes: the `templateDigest` a Host ships and `/v1/status` reports (ADR-059 D5). */
export function watchTemplateDigest(bytes: Uint8Array): Promise<string> {
  return sha256Hex(bytes);
}

/** The bundled Worker module the Host ships. */
export interface WatchTemplate {
  readonly bytes: Uint8Array;
  readonly compatibilityDate: string;
  /** The module's part name; defaults to `worker.js`. */
  readonly mainModule?: string;
}

/**
 * `POST /v1/generation/seal`: the handoff's first step (ADR-059 D5). The
 * generation starts no check and writes no hit; the answer comes after the
 * checks in flight committed, so its `latestSeq` is final and the Host's next
 * drain is the last. Idempotent. `generation_mismatch` when the Worker serves
 * another generation, which is then left as it is.
 */
export async function sealWatchGeneration(worker: WatchWorkerAdmin, input: { generation: number }): Promise<WatchGenerationState> {
  return expectGeneration(await generationRequest(worker, 'seal', input.generation), input.generation);
}

/**
 * `POST /v1/generation/resume`: enables evaluations after all watches are
 * restored into a new generation, or undoes the seal on an abandoned switch.
 * Pull checks run from the watches' due times.
 * Idempotent. `generation_mismatch` when the Worker serves another generation:
 * an upload the caller thought failed has landed, and the upgrade is finished
 * by retrying the deployment.
 */
export async function resumeWatchGeneration(worker: WatchWorkerAdmin, input: { generation: number }): Promise<WatchGenerationState> {
  return expectGeneration(await generationRequest(worker, 'resume', input.generation), input.generation);
}

function expectGeneration(state: WatchGenerationState, generation: number): WatchGenerationState {
  if (state.generation !== generation) throw new WatchCustodyError('generation_mismatch', `the Worker serves generation ${state.generation}, not ${generation}`);
  return state;
}

async function generationRequest(worker: WatchWorkerAdmin, route: 'seal' | 'resume', generation: number): Promise<WatchGenerationState> {
  if (!Number.isSafeInteger(generation) || generation < 1) throw new WatchCustodyError('input_invalid', 'generation must be a positive integer');
  const body = await adminRequest(worker, 'POST', WATCH_ROUTES[route], { generation });
  try {
    return parseWatchGenerationState(body);
  } catch (error) {
    if (error instanceof WatchWireError) throw new WatchCustodyError('worker_route_error', `POST ${WATCH_ROUTES[route]} answered a malformed generation state`);
    throw error;
  }
}

/** The deployed Worker's admin routes, as the role calls them with the admin key it holds. */
export interface WatchWorkerAdmin {
  /** The Worker's `https:` origin from the Host's binding. */
  readonly url: string;
  readonly adminKey: string;
  readonly fetch?: typeof fetch;
}

/**
 * `PUT /v1/watches/<watchId>`: writes the Host's ledger version and run state
 * as is (ADR-059 D1, D5). The Worker validates the config with the same
 * `checkWatchConfig`; a stale version or a full Worker comes back as
 * `worker_route_error` with the Worker's code.
 */
export async function writeWatch(worker: WatchWorkerAdmin, watchId: string, put: WatchAdminPut): Promise<{ watchId: string; version: number; state: WatchRunState }> {
  if (!Number.isSafeInteger(put.version) || put.version < 1) throw new WatchCustodyError('input_invalid', 'version must be a positive integer');
  if (put.state !== 'active' && put.state !== 'paused') throw new WatchCustodyError('input_invalid', 'state must be active or paused');
  await adminRequest(worker, 'PUT', watchPath(watchId), { version: put.version, config: put.config, state: put.state });
  return { watchId, version: put.version, state: put.state };
}

/** `DELETE /v1/watches/<watchId>`. */
export async function removeWatch(worker: WatchWorkerAdmin, watchId: string): Promise<{ watchId: string; removed: true }> {
  await adminRequest(worker, 'DELETE', watchPath(watchId), undefined);
  return { watchId, removed: true };
}

function watchPath(watchId: string): string {
  if (!isWatchId(watchId)) throw new WatchCustodyError('input_invalid', 'watchId is malformed');
  return `${WATCH_ROUTES.watches}/${watchId}`;
}

/** One admin-key request; the parsed JSON body of a 2xx answer, undefined when it has none. */
async function adminRequest(worker: WatchWorkerAdmin, method: 'PUT' | 'DELETE' | 'POST', path: string, body: unknown): Promise<unknown> {
  let origin: string;
  try { origin = workerOrigin(worker.url); } catch (error) { throw new WatchCustodyError('input_invalid', (error as Error).message); }
  if (!KEY_SHAPE.test(worker.adminKey)) throw new WatchCustodyError('input_invalid', 'admin key must be 43 base64url characters');
  const route = `${method} ${path}`;
  const headers: Record<string, string> = { authorization: `Bearer ${worker.adminKey}`, accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  let response: Response;
  try {
    response = await (worker.fetch ?? globalThis.fetch)(`${origin}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new WatchCustodyError('worker_unreachable', `${route} is unreachable`);
  }
  let json: unknown;
  try { json = await response.json(); } catch { json = undefined; }
  if (response.ok) return json;
  const v = typeof json === 'object' && json !== null ? json as Record<string, unknown> : {};
  const routeError = typeof v.error === 'string' && /^[a-z_]{1,64}$/.test(v.error) ? v.error : undefined;
  const message = typeof v.message === 'string' ? scrub(v.message, [worker.adminKey]) : '';
  throw new WatchCustodyError('worker_route_error', `${route} failed with ${response.status}${routeError ? ` ${routeError}` : ''}${message ? `: ${message}` : ''}`, { status: response.status, routeError });
}
