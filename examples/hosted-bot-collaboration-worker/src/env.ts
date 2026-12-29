/** What Cloudflare gives to the Worker, and how it logs. */

// The parts of the Workers runtime that this example uses. It typechecks against the types of Node only.
export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}
export interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}
export interface DurableObjectState {
  readonly storage: AlarmStorage;
}
interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(url: string): Promise<Response> };
}
export interface ScheduledController {
  readonly cron: string;
}

/** The bindings of `wrangler.json` and the variables of the deployment. */
export interface Env {
  /** Hyperdrive. Its query cache has to be off, because the Host reads what it has just written. */
  readonly BYOK_PG: { readonly connectionString: string };
  readonly HOST_CLOCK: DurableObjectNamespace;
  /** The Postgres schema of the table `host_scope`. */
  readonly HOST_SCHEMA: string;
  /** Secret, lowercase hex. It signs the access tokens of the devices, so every invocation needs the same one. */
  readonly BYOK_TOKEN_SECRET: string;
  /** Secret. The bearer token of the operator. */
  readonly HOST_ADMIN_TOKEN: string;
  readonly BYOK_S3_ENDPOINT: string;
  readonly BYOK_S3_BUCKET: string;
  readonly BYOK_S3_REGION: string;
  /** Secret. */
  readonly BYOK_S3_ACCESS_KEY_ID: string;
  /** Secret. */
  readonly BYOK_S3_SECRET_ACCESS_KEY: string;
  /** The longest time between two alarms of the clock in milliseconds, 1 to 15 000. 10 000 when it is not set. */
  readonly H_CLOCK_MS?: string;
}

const DEFAULT_CLOCK_MS = 10_000;
/** A routine then starts at most this late, plus the time of one pass. */
const MAX_CLOCK_MS = 15_000;

export function clockMs({ H_CLOCK_MS: value }: Env): number {
  if (value === undefined || value === '') return DEFAULT_CLOCK_MS;
  const ms = Number(value);
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_CLOCK_MS) throw new Error(`H_CLOCK_MS has to be 1 to ${MAX_CLOCK_MS}`);
  return ms;
}

/** Bytes of a secret in lowercase hex. */
export function hexBytes(hex: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/u.test(hex)) throw new Error('BYOK_TOKEN_SECRET has to be lowercase hex');
  return Uint8Array.from(hex.match(/../gu) ?? [], byte => Number.parseInt(byte, 16));
}

/**
 * Logs that something failed, by the name and the code of the error. The message of an error can hold words of a user: a
 * Postgres error quotes the row, and a model or a device can write into others.
 */
export function logFailure(what: string, error: unknown): void {
  const code = (error as { readonly code?: unknown } | null)?.code;
  const kind = error instanceof Error ? error.name : 'unknown';
  console.error(`[host] ${what} failed: ${kind}${typeof code === 'string' ? ` ${code}` : ''}`);
}
