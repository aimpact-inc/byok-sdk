import type { SqliteFileProbe } from '@byok-sdk/runtime/internal';
import { closeLocalDurableStorage, openExistingLocalDurableStorage } from './adapters/pi-durable/storage.js';

/** Verify a disposable copy without exposing the Pi storage handle to the Host. */
export async function checkExistingDurableReplica(file: string, probe: SqliteFileProbe): Promise<void> {
  const storage = await openExistingLocalDurableStorage(file, probe);
  await closeLocalDurableStorage(storage);
}
