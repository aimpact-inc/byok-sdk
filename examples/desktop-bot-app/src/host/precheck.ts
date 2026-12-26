import { inspectLedger } from '@byok-sdk/bot-collaboration/node';
import { inspectDaemonStores } from '@byok-sdk/cli';
import { inspectProviderProfileStore } from '@byok-sdk/device';
import { inspectSqliteStore } from '@byok-sdk/store/sqlite';
import { inspectHostStore, type HostStoreCompatibility } from './store/store.ts';

type StoreCompatibility = Awaited<ReturnType<typeof inspectSqliteStore>> | HostStoreCompatibility;

/** The stores the Host checks before it opens any of them. */
export interface HostStorePaths {
  readonly storeDir: string;
  readonly serverDb: string;
  readonly keysDb: string;
  readonly hostStoreDb: string;
  readonly k8LedgerDb: string;
  readonly k8LedgerTenant: string;
}

/** A store this build will not open as it is. The Host stops with this reason; nothing repairs the store. */
export class HostStoreRefusedError extends Error {
  readonly store: StoreCompatibility;
  constructor(store: StoreCompatibility) {
    super(`Store ${store.store} at ${store.path} is ${store.verdict}${store.code ? ` (${store.code})` : ''}: ${store.reason}`);
    this.name = 'HostStoreRefusedError';
    this.store = store;
  }
}

/**
 * Runs the SDK and Host store inspectors before any store opens. Every store is checked
 * before any store opens, so a refusal leaves every file as it was. Any
 * verdict other than `accepted` or `absent` refuses.
 */
export async function precheckHostStores(paths: HostStorePaths): Promise<void> {
  const stores: StoreCompatibility[] = [
    ...await inspectDaemonStores({ storeDir: paths.storeDir }),
    await inspectSqliteStore(paths.serverDb),
    await inspectProviderProfileStore(paths.keysDb),
    inspectHostStore(paths.hostStoreDb),
    inspectLedger(paths.k8LedgerDb, paths.k8LedgerTenant),
  ];
  const refused = stores.find(store => store.verdict !== 'accepted' && store.verdict !== 'absent');
  if (refused) throw new HostStoreRefusedError(refused);
}
