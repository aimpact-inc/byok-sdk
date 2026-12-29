import { createWebCrypto } from '@byok-sdk/host';
import { composeFacadeStores, serverTenantId } from '@byok-sdk/store/sqlite';
import { runBotStoreRules } from './store-rules.js';

runBotStoreRules('sqlite', async () => {
  const { runs, core, cloud, close } = composeFacadeStores({
    tenant: serverTenantId('bots'), maxBlobSizeBytes: 1_024, storage: { kind: 'sqlite', path: ':memory:' }, crypto: createWebCrypto(), presenceTtlMs: 1_000,
    onRateLimited: () => {},
  });
  // One process owns the file, so two Hosts share what it opened.
  const process = { store: runs, devices: cloud.devices, objects: core.objects };
  return { processes: [process, process], dispose: close };
});
