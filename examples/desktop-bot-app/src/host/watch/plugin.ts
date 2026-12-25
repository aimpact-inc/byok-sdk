/**
 * Composable desktop watch plugin factory (`#3525`, `R5`).
 *
 * Keeps all `@byok-sdk/watch-worker` and `src/watch/*` imports isolated behind the optional
 * `HostCompositionOptions.watchPlugin` hook so `compose.ts`, `domains.ts`, `k8/domain.ts`,
 * `k8/conversation.ts`, `conversation/{service,cards}.ts`, and `rules/service.ts` build and
 * run with zero dependency on `@byok-sdk/watch-worker` when watches are not composed.
 */
import path from 'node:path';
import type { WatchTemplate } from '@byok-sdk/watch-worker/custody';
import { cfCommandOf, requireCloudflareCli, type CloudflareCliProvisioning } from '../../watch/cf-cli.ts';
import { WATCH_CATALOG } from '../../watch/sources.ts';
import type { HostWatchPlugin, HostWatchPluginFactory } from '../domains.ts';
import { WatchBindingDamagedError, watchBindingFile, watchBindingStore } from './binding.ts';
import { custodyProcess, type CustodyCommand } from './custody-process.ts';
import { createWatchDomain } from './domain.ts';
import { WatchService } from './service.ts';

export interface CreateWatchPluginOptions {
  readonly template: WatchTemplate;
  readonly custody: CustodyCommand;
  readonly cloudflareCli?: CloudflareCliProvisioning;
}

/**
 * Builds an optional `HostWatchPluginFactory` for `composeHost({ watchPlugin })`.
 * A damaged binding record does not stop the Host: Settings › Connectors shows it and disconnect clears it.
 */
export function createWatchPlugin(pluginOptions: CreateWatchPluginOptions): HostWatchPluginFactory {
  return async ({ hostStorageRoot, changed, onEvent, cloudflareCli }) => {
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
    const plugin: HostWatchPlugin = {
      prepare: input => service.prepare(input),
      bind: port => service.bind(port),
      connected: () => service.connected(),
      confirmable: botId => service.confirmable(botId),
      contextSection: botId => service.contextSection(botId),
      guidance: botId => service.guidance(botId),
      validateDraft: (action, draft, botId, openCards) => service.validateDraft(action, draft, botId, openCards),
      needsPrepare: (action, draft) => service.needsPrepare(action, draft),
      prepareCard: (card, signal) => service.prepareCard(card, signal),
      connector: port => service.connector(port),
      previewCard: card => service.previewCard(card),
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
    return plugin;
  };
}
