/** Tells a device that it can fetch the key of a scope and epoch. One notice for each of them. */
import type { InstallationId, TenantId } from '@byok-sdk/kernel';
import { type Applied, type RunStore, tellExtensionRow } from '@byok-sdk/store';
import type { E2eeKeyPackageAvailablePayload } from '@byok-sdk/wire';
import { untilWritten } from './rows.js';

export const KEY_PACKAGES = 'key-package-notices';

export interface KeyPackageNotice {
  readonly payload: E2eeKeyPackageAvailablePayload;
  readonly at: string;
}

export function notifyKeyPackage(
  store: RunStore,
  tenant: TenantId,
  installation: InstallationId,
  payload: E2eeKeyPackageAvailablePayload,
  at: string,
): Promise<Applied> {
  return untilWritten(async () => {
    const key = JSON.stringify([installation, payload.scopeId, payload.epoch]);
    if (await store.loadRow(tenant, KEY_PACKAGES, key) !== null) return 'replayed';
    const body = JSON.stringify({ payload, at } satisfies KeyPackageNotice);
    await tellExtensionRow(store, tenant, installation, { area: KEY_PACKAGES, key, expected: null, body }, { version: `${payload.scopeId}/${payload.epoch}` });
    return 'committed';
  });
}
