/**
 * The only way into the watches for the rest of the Host. Nothing outside this folder imports `@byok-sdk/watch-worker`, so
 * a build without watches does not need that package: `HostCompositionOptions.watchPlugin` is then absent.
 */
import path from 'node:path';
import type { WatchTemplate } from '@byok-sdk/watch-worker/custody';
import { cfCommandOf, requireCloudflareCli, type CloudflareCliProvisioning } from '../../watch/cf-cli.ts';
import { WATCH_CATALOG } from '../../watch/sources.ts';
import type { WatchPlugin, WatchPluginFactory } from '../bots/contract.ts';
import { WatchBindingDamagedError, watchBindingFile, watchBindingStore } from './binding.ts';
import { custodyProcess, type CustodyCommand } from './custody-process.ts';
import { createWatchDomain } from './domain.ts';
import { from057 } from './from-057.ts';
import { WatchService } from './service.ts';

export interface CreateWatchPluginOptions {
  readonly template: WatchTemplate;
  readonly custody: CustodyCommand;
  readonly cloudflareCli?: CloudflareCliProvisioning;
}

/**
 * Makes the plugin for `composeHost({ watchPlugin })`.
 * A damaged binding record does not stop the Host: Settings › Connectors shows it and disconnect clears it.
 */
export function createWatchPlugin(pluginOptions: CreateWatchPluginOptions): WatchPluginFactory {
  const open = async ({ hostStorageRoot, changed, onEvent, cloudflareCli }: Parameters<WatchPluginFactory>[0]): Promise<WatchPlugin> => {
    const cli = (cloudflareCli as CloudflareCliProvisioning | undefined) ?? pluginOptions.cloudflareCli;
    const store = watchBindingStore(watchBindingFile(hostStorageRoot));
    let binding = null;
    let damaged: WatchBindingDamagedError | undefined;
    try {
      binding = await store.read();
    } catch (error) {
      if (!(error instanceof WatchBindingDamagedError)) throw error;
      damaged = error;
    }
    const service = await WatchService.create({
      store,
      dbPath: path.join(hostStorageRoot, 'host', 'watch.sqlite'),
      binding,
      template: pluginOptions.template,
      catalog: WATCH_CATALOG,
      custody: custodyProcess(pluginOptions.custody),
      cf: () => cfCommandOf(requireCloudflareCli(cli).binDir),
      ...(cli ? { cfProvisioned: cli.settled } : {}),
      onAuthEvent: auth => onEvent?.({ event: 'watch.auth', auth }),
      changed,
      ...(damaged ? { damaged: damaged.message } : {}),
    });
    return {
      prepare: input => service.prepare(input),
      bind: port => service.bind(port),
      actions: deps => service.actions(deps),
      listHandler: callers => service.listHandler(callers),
      connected: () => service.connected(),
      hasHitTurn: turnId => service.hasHitTurn(turnId),
      drainPendingHits: () => service.drainPendingHits(),
      standingRuleActions: () => service.standingRuleActions(),
      liveWatches: botId => service.liveWatches(botId),
      view: () => service.view(),
      credentialsChanged: () => service.credentialsChanged(),
      switchExportRefusal: () => service.switchExportRefusal(),
      createDomain: () => createWatchDomain(service),
      close: () => service.close(),
    };
  };
  return Object.assign(open, { from057 });
}
