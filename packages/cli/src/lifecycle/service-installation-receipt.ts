import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { OwnedProcessGroupRecord } from '@byok-sdk/platform';
import type { InstallPointer } from '@byok-sdk/platform/internal';
import type { ServiceInstallationErrorCode, ServiceUpgradeReceipt } from './service-installation.js';
import { exists, writeFileAtomic, type ServiceInstallationErrorCtor } from './service-installation-errors.js';
import type { ServiceProgram } from '@byok-sdk/platform';
import { within } from './store-path-identity.js';

/** A receipt as stored: a pending one also keeps what recover() needs. */
export interface StoredReceipt extends ServiceUpgradeReceipt {
  /** The migrate program's process group while it may run (#2011). */
  migrate?: OwnedProcessGroupRecord;
  /** A pending repair: the final receipt it replaced, written back when it settles. */
  prior?: ServiceUpgradeReceipt;
}

/** What a pending receipt journals: everything recover() needs, with `kind` set. */
export type Journal = Omit<StoredReceipt, 'format' | 'version' | 'at' | 'state' | 'kind'> & { kind: NonNullable<StoredReceipt['kind']> };

export const PENDING_KINDS: ReadonlySet<unknown> = new Set(['upgrade', 'rollback', 'repair']);
/** Codes a restored `from` settles as `rolled-back`; a refusal's code settles as `failed`. */
export const ROLLED_BACK_CODES: ReadonlySet<ServiceInstallationErrorCode> = new Set(['health_check_failed', 'upgrade_pending']);

/**
 * recover()'s whole decision (#2011): a pending receipt's `kind`, its code
 * (none, `health_check_failed`, or a refusal's) and where `current` points
 * (absent, `from`, `to`, another version) select one action. A cell no
 * operation leaves is missing here and is `receipt_state_inconsistent`.
 */
export const RECOVER: Readonly<Record<string, 'restore' | 'from' | 'to' | 'unhealthy' | 'repair'>> = {
  'upgrade none absent': 'restore', 'upgrade none from': 'from', 'upgrade none to': 'to',
  'upgrade refusal absent': 'restore', 'upgrade refusal from': 'from',
  'upgrade health absent': 'restore', 'upgrade health from': 'from', 'upgrade health to': 'unhealthy',
  'rollback none absent': 'restore', 'rollback none from': 'from', 'rollback none to': 'to',
  'repair none absent': 'repair', 'repair none from': 'repair',
};

export async function readUpgradeReceipt(
  installRoot: string,
  Err: ServiceInstallationErrorCtor,
): Promise<StoredReceipt | undefined> {
  return (await readStoredReceipt(installRoot, Err))?.receipt;
}

/**
 * Reads the receipt (#2011). A pending version 1 receipt is
 * `receipt_upgrade_required`; a final one has the same fields and meaning in
 * version 2 and reads as one, and the next write stores version 2.
 */
export async function readStoredReceipt(
  installRoot: string,
  Err: ServiceInstallationErrorCtor,
): Promise<{ receipt: StoredReceipt; v1: boolean } | undefined> {
  const receiptPath = path.join(installRoot, 'upgrade-receipt.json');
  let text: string;
  try {
    text = await fs.readFile(receiptPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const receipt = JSON.parse(text) as Omit<Partial<StoredReceipt>, 'version'> & { version?: unknown };
  if (receipt.format === 'byok-service-upgrade-receipt' && receipt.version === 1) {
    // A v1 pending receipt is restored only by the SDK that wrote it.
    if (receipt.state === 'pending') throw new Err('receipt_upgrade_required');
    return { receipt: { ...receipt, version: 2 } as StoredReceipt, v1: true };
  }
  if (receipt.format !== 'byok-service-upgrade-receipt' || receipt.version !== 2 || (receipt.state === 'pending' && !PENDING_KINDS.has(receipt.kind))) {
    throw new Error(`${receiptPath} is not a version 2 upgrade receipt`);
  }
  return { receipt: receipt as StoredReceipt, v1: false };
}

export async function writeReceiptFile(
  receiptPath: string,
  fields: Omit<StoredReceipt, 'format' | 'version' | 'at'>,
): Promise<ServiceUpgradeReceipt> {
  const receipt: StoredReceipt = { format: 'byok-service-upgrade-receipt', version: 2, ...fields, at: new Date().toISOString() };
  await writeFileAtomic(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

/** Puts back the final receipt a repair journaled, or removes the receipt when there was none. */
export async function writeBackReceipt(
  receiptPath: string,
  prior: ServiceUpgradeReceipt | undefined,
): Promise<void> {
  if (prior === undefined) await fs.rm(receiptPath, { force: true });
  else await writeFileAtomic(receiptPath, `${JSON.stringify(prior, null, 2)}\n`);
}

/**
 * Points `name` at `versions/<id>`. POSIX renames a fresh symlink over the
 * old one, which is atomic. Windows uses a directory junction, which a
 * rename cannot replace: the old one moves aside first. Both run only while
 * the service is stopped, and a pending receipt makes `recover()` set every
 * pointer again, so the window with no `current` is never observed by a run.
 */
export async function setInstallPointer(
  root: string,
  versionsDir: string,
  platform: NodeJS.Platform,
  name: InstallPointer,
  id: string | undefined,
): Promise<void> {
  const link = path.join(root, name);
  const next = `${link}.next`;
  const old = `${link}.old`;
  await fs.rm(next, { force: true });
  await fs.rm(old, { force: true });
  if (id === undefined) {
    await fs.rm(link, { force: true });
    return;
  }
  if (platform === 'win32') {
    await fs.symlink(path.join(versionsDir, id), next, 'junction');
    if (await exists(link)) await fs.rename(link, old);
    await fs.rename(next, link);
    await fs.rm(old, { force: true });
  } else {
    await fs.symlink(path.join('versions', id), next);
    await fs.rename(next, link);
  }
}

/**
 * Whether the command or an argument lies under `current` (#2011). A
 * plausibility check only, without resolving links: the factory is
 * synchronous, and a program that names the path but runs something else
 * is the Host's responsibility.
 */
export function runsFromCurrent(program: ServiceProgram, current: string, platform: NodeJS.Platform): boolean {
  return [program.command, ...program.args].some((value) => within(path.resolve(value), current, platform));
}
