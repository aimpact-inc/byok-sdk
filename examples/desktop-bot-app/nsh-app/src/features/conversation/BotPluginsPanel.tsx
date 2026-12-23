import { Text, View } from "nsh";
import type { PluginView } from "../../../../src/bridge/domains/plugins.ts";
import { t } from "../../i18n.ts";
import { Button, Switch } from "../../ui/index.ts";
import { PluginStatus, PluginTile, pluginTitle } from "../settings/PluginsSection.tsx";
import { SheetSection } from "./SheetSection.tsx";

export interface BotSelection { readonly toolsets: readonly string[]; readonly skills: readonly string[] }

/** Whether the Bot uses anything of the plugin. */
export const botUsesPlugin = (plugin: PluginView, selection: BotSelection): boolean =>
  plugin.servers.some(({ name }) => selection.toolsets.includes(name)) || plugin.skills.some(({ id }) => selection.skills.includes(id));

/**
 * The Bot's selection with the whole plugin on or off. On takes what the Bot's AI can use, and no skill that does not
 * verify, since the Host refuses a Bot that has one.
 */
export function selectPlugin(
  plugin: PluginView, on: boolean, selection: BotSelection, supports: { readonly toolsets: boolean; readonly skills: boolean },
): BotSelection {
  const servers = plugin.servers.map(({ name }) => name), skills = plugin.skills.map(({ id }) => id);
  const without = (list: readonly string[], ids: readonly string[]) => list.filter((id) => !ids.includes(id));
  return {
    toolsets: [...without(selection.toolsets, servers), ...(on && supports.toolsets ? servers : [])].sort(),
    skills: [
      ...without(selection.skills, skills),
      ...(on && supports.skills ? plugin.skills.filter(({ status }) => status === "verified").map(({ id }) => id) : []),
    ].sort(),
  };
}

/** The first section of the Bot's Tools tab: each plugin that is on in Settings, with one switch for this Bot. */
export function BotPluginsPanel(props: {
  plugins: readonly PluginView[];
  selection: BotSelection;
  disabled: boolean;
  onToggle: (plugin: PluginView, on: boolean) => void;
  onManage: () => void;
}) {
  const shown = () => props.plugins.filter(({ enabled }) => enabled);
  return (
    <If when={shown().length > 0}>
      <SheetSection
        testID="bot-plugins"
        title={t("plugins.title")}
        action={
          <Button size="sm" variant="link" testID="bot-plugins-settings" onPress={props.onManage} disabled={props.disabled}>
            {t("connectors.manage")}
          </Button>
        }
      >
        <View>
          <Each of={shown()} key={(plugin) => plugin.name}>
            {(plugin) => (
              <View testID={`bot-plugin-${plugin().name}`} class="min-h-11 flex-row items-center gap-3 py-1.5">
                <PluginTile />
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="text-sm font-medium text-foreground line-clamp-1">{pluginTitle(plugin())}</Text>
                  <PluginStatus plugin={plugin()} testID={`bot-plugin-${plugin().name}-state`} />
                </View>
                <Switch
                  testID={`bot-plugin-${plugin().name}-switch`}
                  accessibilityLabel={t("plugins.use", { name: pluginTitle(plugin()) })}
                  checked={botUsesPlugin(plugin(), props.selection)}
                  disabled={props.disabled}
                  onChange={(on) => props.onToggle(plugin(), on)}
                />
              </View>
            )}
          </Each>
        </View>
      </SheetSection>
    </If>
  );
}
