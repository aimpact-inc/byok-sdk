import { cleanup, resource, signal } from "nsh";
import type {
  InstalledPluginView,
  PluginKeyView,
  PluginRefusal,
  PluginReviewResult,
  PluginsMutationResult,
  PluginSourceParams,
} from "../../../../src/bridge/domains/plugins.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import {
  approvePlugin,
  boardView,
  checkPluginKeys,
  checkPluginWrite,
  dismissPluginWrite,
  hostReady,
  inspectPlugin,
  installPlugin,
  pickFolder,
  readPlugins,
  removePluginKey,
  revokePlugin,
  stateHintCount,
  uninstallPlugin,
  upgradePlugin,
} from "../../store.ts";
import { PluginKeyDialog } from "./PluginKeyDialog.tsx";
import { PluginsPanel, type PluginsAction, type PluginsPanelProps, type PluginsReview, type PluginsRunning } from "./PluginsPanel.tsx";

/**
 * The state of Settings › Plugins (#3411), with the drafts Creator conversations asked to install (#3412). Mount it
 * only while the Host runs. The list is read again on every Host hint, so a write the Host settled in the background,
 * a draft a conversation offered, or a plugin another window changed, shows without a reload.
 */
export function PluginsSettings() {
  const view = resource(() => (hostReady() ? { tick: stateHintCount() } : false), () => readPlugins());
  const running = signal<PluginsRunning | null>(null);
  const refusal = signal<{ readonly action: PluginsAction; readonly code: PluginRefusal } | null>(null);
  // Kept as the error, not its text, so the text follows a language switch.
  const thrown = signal<{ readonly error: unknown } | null>(null);
  const notice = signal<PluginsPanelProps["notice"]>(null);
  // `reviewId` names exactly the files the card describes: approving sends it back unchanged.
  const review = signal<(PluginsReview & { readonly reviewId: string }) | null>(null);
  const detailsOpen = signal(false);
  const removing = signal<InstalledPluginView | null>(null);
  const deleteData = signal(false);
  const enteringKey = signal<{ readonly plugin: InstalledPluginView; readonly key: PluginKeyView } | null>(null);
  let mounted = true;
  cleanup(() => {
    mounted = false;
  });

  const failure = () => {
    const error = thrown();
    if (error !== null) return bridgeErrorText(error.error);
    return refusal() ?? (view.error() === undefined ? null : bridgeErrorText(view.error()));
  };

  const run = async (action: PluginsAction, target: string, operation: () => Promise<void>) => {
    if (running() !== null) return;
    refusal.set(null);
    thrown.set(null);
    notice.set(null);
    running.set({ action, target });
    try {
      await operation();
    } catch (error) {
      if (mounted) thrown.set({ error });
    } finally {
      if (mounted) running.set(null);
    }
  };

  /** True when the Host made the change. A refusal shows, and the list is read again to show what holds now. */
  const apply = (action: PluginsAction, result: PluginsMutationResult): boolean => {
    if (!mounted) return false;
    if (result.ok) {
      view.mutate(result.view);
      return true;
    }
    refusal.set({ action, code: result.code });
    view.refetch();
    return false;
  };

  const openCard = (action: PluginsAction, purpose: PluginsReview["purpose"], result: PluginReviewResult) => {
    if (!mounted) return;
    if (!result.ok) {
      refusal.set({ action, code: result.code });
      return;
    }
    detailsOpen.set(false);
    review.set({ reviewId: result.reviewId, card: result.card, purpose, bots: result.card.chosenBots });
  };

  const install = (source: PluginSourceParams, target: string) =>
    run("install", target, async () => openCard("install", "install", await installPlugin(source)));

  const installFolder = () => void run("install", "", async () => {
    const picked = await pickFolder();
    if (mounted && picked !== null) openCard("install", "install", await installPlugin({ kind: "folder", path: picked.path }));
  });

  const approve = () => {
    const current = review();
    if (current === null) return;
    void run("approve", current.card.pluginId, async () => {
      const result = await approvePlugin({ reviewId: current.reviewId, bots: current.bots });
      // A card that is no longer current closes: the person opens the plugin again and reads what holds now.
      if (apply("approve", result) || (!result.ok && result.code === "review_expired")) review.set(null);
    });
  };

  /** Update an installed plugin; `target` is what shows as busy, the draft's row when it came from one. */
  const update = (plugin: Pick<InstalledPluginView, "pluginId" | "name">, target: string) =>
    void run("upgrade", target, async () => {
      const result = await upgradePlugin(plugin.pluginId);
      if (!mounted) return;
      if (!result.ok) {
        refusal.set({ action: "upgrade", code: result.code });
        view.refetch();
      } else if (result.outcome === "review") {
        openCard("upgrade", "update", result);
      } else {
        view.mutate(result.view);
        notice.set({ outcome: result.outcome, name: plugin.name });
      }
    });

  const confirmRemove = () => {
    const plugin = removing();
    if (plugin === null) return;
    void run("uninstall", plugin.pluginId, async () => {
      if (apply("uninstall", await uninstallPlugin({ pluginId: plugin.pluginId, deleteData: deleteData() }))) removing.set(null);
    });
  };

  // The key is stored now, so the plugin's connections can say whether it is what they needed.
  const keySaved = (plugin: InstalledPluginView, key: PluginKeyView) => {
    enteringKey.set(null);
    void run("key", key.entry, async () => {
      apply("key", await checkPluginKeys(plugin.pluginId));
    });
  };

  return (
    <>
      <PluginsPanel
        view={view()}
        running={running()}
        failure={failure()}
        notice={notice()}
        bots={(boardView()?.bots ?? []).filter((bot) => !bot.archived).map(({ id, name }) => ({ id, name }))}
        review={review()}
        removing={removing()}
        deleteData={deleteData()}
        detailsOpen={detailsOpen()}
        onDetailsOpenChange={(open) => detailsOpen.set(open)}
        onInstallFolder={installFolder}
        onInstallShipped={(name) => void install({ kind: "bundled", name }, name)}
        onInstallDraft={(draft) => void install({ kind: "creator", lineageId: draft.lineageId }, draft.lineageId)}
        onUpdateDraft={(draft) => update(draft, draft.lineageId)}
        onUpdate={(plugin) => update(plugin, plugin.pluginId)}
        onTurnOff={(plugin) => void run("revoke", plugin.pluginId, async () => {
          apply("revoke", await revokePlugin(plugin.pluginId));
        })}
        onTurnOn={(plugin) => void run("inspect", plugin.pluginId, async () => {
          openCard("inspect", "turnOn", await inspectPlugin(plugin.pluginId));
        })}
        onRemove={(plugin) => {
          if (running() !== null) return;
          refusal.set(null);
          thrown.set(null);
          deleteData.set(false);
          removing.set(plugin);
        }}
        onEnterKey={(plugin, key) => {
          if (running() === null) enteringKey.set({ plugin, key });
        }}
        onRemoveKey={(plugin, key) => void run("removeKey", key.entry, async () => {
          apply("removeKey", await removePluginKey(plugin.pluginId, key.entry));
        })}
        onBotChange={(botId, on) => review.update((current) => current && {
          ...current,
          bots: on ? [...new Set([...current.bots, botId])] : current.bots.filter((id) => id !== botId),
        })}
        onApprove={approve}
        onCancelReview={() => {
          if (running()?.action === "approve") return;
          refusal.set(null);
          thrown.set(null);
          review.set(null);
        }}
        onDeleteDataChange={(on) => deleteData.set(on)}
        onConfirmRemove={confirmRemove}
        onCancelRemove={() => {
          if (running()?.action === "uninstall") return;
          refusal.set(null);
          thrown.set(null);
          removing.set(null);
        }}
        onCheckWrite={(write) => void run("check", write.id, async () => {
          apply("check", await checkPluginWrite(write.id));
        })}
        onDismissWrite={(write) => void run("dismiss", write.id, async () => {
          apply("dismiss", await dismissPluginWrite(write.id));
        })}
      />
      <If when={enteringKey()}>
        {(entering) => (
          <PluginKeyDialog
            name={entering().plugin.name}
            keyView={entering().key}
            onSaved={() => keySaved(entering().plugin, entering().key)}
            onClose={(refresh) => {
              enteringKey.set(null);
              if (refresh) view.refetch();
            }}
          />
        )}
      </If>
    </>
  );
}
