/** Every method of each store in `CoreStores`, which conformance compares with what a composition really has. */
import type { CoreStoreName } from './stores.js';

export const CORE_PORT_METHODS: Readonly<Record<CoreStoreName, readonly string[]>> = {
  board: ['create', 'get', 'list', 'claim', 'unclaim', 'updateStatus', 'remove'],
  truth: ['writeTerminal', 'writeSnapshot', 'getRecord', 'listManifest'],
  presence: ['publish', 'read', 'list', 'collectExpired', 'deleteDevice'],
  objects: [
    'putManifest',
    'commit',
    'get',
    'list',
    'addReference',
    'removeReference',
    'markDeletePending',
    'markDeleted',
    'collectExpired',
  ],
  quota: [
    'readEntitlement',
    'writeEntitlement',
    'readUsage',
    'readStatus',
    'readReservation',
    'reserve',
    'finalizeReservation',
    'abortReservation',
    'collectExpired',
  ],
};
