import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  ServiceInstallationError,
  ServiceInstallationErrorCode,
  ServiceInstallationOptions,
  ServiceStoreVerdict,
} from './service-installation.js';
import { ServiceUnitError } from '@byok-sdk/platform';
import type { StorePathRefusal } from './store-path-identity.js';

export type ServiceInstallationErrorCtor = new (
  code: ServiceInstallationErrorCode,
  stores?: readonly ServiceStoreVerdict[],
  options?: ErrorOptions,
) => ServiceInstallationError;

/**
 * A first install's store snapshot, `.install-<uuid>`. A version id starts
 * with an alphanumeric, so recover never selects one, and
 * prune() and uninstall() keep every one: a leftover cannot be told from a
 * backup that is still needed.
 */
export const INSTALL_SNAPSHOT_PREFIX = '.install-';
/** An install snapshot whose restore failed, renamed so the next first install restores it before anything else. */
export const REPAIR_SNAPSHOT_PREFIX = '.install-repair-';

export const RELEASE_NOTE = 'The store gates or leases could not be released.';
export const STOP_NOTE = 'The service could not be stopped and its stores leased.';

/**
 * The failures of one operation, in the order they happened (#2010): the
 * first is the primary, and a later failure never replaces it. It is the one
 * cause shape every joined error carries, and the only AggregateError this
 * module spreads when it joins more failures; a Host callback's
 * AggregateError stays one item.
 */
export class FailureList extends AggregateError {}

/** One error as the failures it stands for: a FailureList, or an error whose cause is one, is spread. */
export function failureParts(error: unknown, Err: ServiceInstallationErrorCtor): unknown[] {
  if (error instanceof FailureList) return [...error.errors];
  if ((error instanceof Err || error instanceof ServiceUnitError) && error.cause instanceof FailureList) return [...error.cause.errors];
  return [error];
}

/**
 * `error` with failures that came after it: the same class, code and
 * message, with every failure in one FailureList cause, the primary first.
 * An error that is not ours becomes the FailureList.
 */
export function joinLater(error: unknown, later: readonly unknown[], Err: ServiceInstallationErrorCtor): unknown {
  if (later.length === 0) return error;
  const all = [...failureParts(error, Err), ...later.flatMap((item) => failureParts(item, Err))];
  if (error instanceof Err) {
    const joined = new Err(error.code, error.stores, { cause: new FailureList(all, error.message) });
    joined.message = error.message;
    return joined;
  }
  if (error instanceof ServiceUnitError) return new ServiceUnitError(error.code, { cause: new FailureList(all, error.message), exitConfirmed: error.exitConfirmed });
  return new FailureList(all, 'Service installation failed, and a later step failed too.');
}

/**
 * The error of an operation that left its work unfinished: the receipt stays
 * `pending`, or a repair snapshot remains. The next step is recover(), so the
 * code is `upgrade_pending`; `note` says what remains.
 */
export function unfinishedFailure(errors: readonly unknown[], note: string, Err: ServiceInstallationErrorCtor): ServiceInstallationError {
  const error = new Err('upgrade_pending', undefined, { cause: new FailureList(errors.flatMap((item) => failureParts(item, Err)), note) });
  error.message = `${note} Run recover() (CLI: byok-agent upgrade recover); if it reports store_busy, restart the Host process first.`;
  return error;
}

/** A payload path that cannot be read as the manifest lists it (#1962), the failure as its cause. */
export function makePayloadFileError(Err: ServiceInstallationErrorCtor): (file: string, cause?: unknown) => ServiceInstallationError {
  return (file: string, cause?: unknown): ServiceInstallationError => {
    const error = new Err('payload_invalid', undefined, cause === undefined ? undefined : { cause });
    error.message += ` (${file})`;
    return error;
  };
}

/** The installation error for a refused store path, its message naming the path. */
export function storePathError(refusal: StorePathRefusal, Err: ServiceInstallationErrorCtor): ServiceInstallationError {
  const error = new Err(refusal.code);
  error.message += refusal.detail;
  return error;
}

/** A migration an upgrade by SDK 0.57 or older journaled may still write the stores (#2011). */
export const migrateNote = (pgid: number): string => `Migrate process group ${pgid} may still run; nothing restored or started. Run recover() after it ends.`;

/** A preparation exit is typed (#2010): an error that is not ours becomes `store_preparation_failed`. */
export function preparationError(error: unknown, Err: ServiceInstallationErrorCtor): unknown {
  return error instanceof Err || error instanceof ServiceUnitError
    ? error
    : new Err('store_preparation_failed', undefined, { cause: error });
}

/** The failures of a preparation exit, the primary typed. */
export function typedParts(error: unknown, Err: ServiceInstallationErrorCtor): unknown[] {
  const [primary, ...later] = failureParts(error, Err);
  return [preparationError(primary, Err), ...later];
}

/**
 * A failed store preparation, released. `errors` starts with the typed
 * primary; `unfinished` names what a failed restore kept, and then nothing
 * may start on the stores.
 */
export class PreparationFailure extends Error {
  constructor(readonly errors: readonly unknown[], readonly unfinished?: string) {
    super('store preparation failed');
  }
}

export async function releaseStoreLeasesForUninstallWith(
  release: ServiceInstallationOptions['releaseStoreLeases'],
  Err: ServiceInstallationErrorCtor,
): Promise<number> {
  if (release === 'no-agent-home') return 0;
  try {
    const { kept } = await release();
    return kept.own + kept.foreignOwner + kept.corrupt;
  } catch (error) {
    // AgentHomeLeaseHeldError and DeviceOperatorError both carry `blockedBy`.
    if ((error as { blockedBy?: unknown } | null)?.blockedBy === 'writer-running') {
      throw new Err('agent_home_lease_held', undefined, { cause: error });
    }
    throw error;
  }
}

export async function exists(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function listDir(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function writeFileAtomic(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temp, 'w');
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temp, file);
}

export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
