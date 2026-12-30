/**
 * Connects the Worker of `worker.ts` and makes a watch for a Bot, with the code of 0.57.1: `node add-watch.mjs <folder>`.
 *
 * In the app the owner signs in to Cloudflare for the one and allows a card for the other. The Host has to be stopped.
 */
import path from 'node:path';
import { botLedgerOptions } from '@byok-sdk/bot-collaboration';
import { personalHostLedgerTenant } from '@byok-sdk/bot-collaboration/personal-host';
import { HostLedger, project } from '@byok-sdk/server/execution-core';
import { stateOf } from '../../../../../../packages/bot-collaboration/src/model.ts';
import { applyWatchWrite } from '../../../../../../packages/bot-collaboration/src/rules/watches.ts';
import { watchBindingFile, watchBindingStore } from '../../watch/binding.ts';
import { BINDING, PRODUCT, WATCH } from './worker.ts';

const [root] = process.argv.slice(2);
const home = path.join(root, 'home');
const ledger = new HostLedger(path.join(home, 'host/k8.sqlite'), personalHostLedgerTenant(PRODUCT), botLedgerOptions);
ledger.transaction(row => {
  const { botId, id: watchId, version, config } = WATCH;
  applyWatchWrite(stateOf(row.application), botId, { watchId, version, config, state: 'active' }, Date.now(), (key, value) => project(row, key, value), () => {});
});
ledger.close();
await watchBindingStore(watchBindingFile(home)).write({ ...BINDING, state: 'connected', accountId: '0'.repeat(32), scriptName: `byok-watch-${BINDING.bindingId}`, secretsInWorker: [] });
console.log('add-watch: ok');
