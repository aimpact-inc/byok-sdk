import { Text, View } from "nsh";
import type { ToolsetRegistryView, ToolsetView } from "../../../../src/bridge/domains/settings.ts";
import type { BotPluginToolset } from "../../../../src/host/plugins/types.ts";
import { productToolsetText, t } from "../../i18n.ts";
import { SheetSection } from "./SheetSection.tsx";
import { Badge, type BadgeVariant, Button, Card, Checkbox, Spinner } from "../../ui/index.ts";

/** Only the states that need the user get a tinted pill (status glyph rule); the rest stay muted text. */
const ATTENTION: Partial<Record<ToolsetView["lifecycle"], { variant: BadgeVariant; symbol: string }>> = {
  unauthorized: { variant: "warning", symbol: "▲" },
  degraded: { variant: "warning", symbol: "!" },
  crashed: { variant: "destructive", symbol: "✕" },
  incompatible: { variant: "destructive", symbol: "⊘" },
};

/** A plugin toolset's name: the plugin's title, and the toolset's own name when the plugin has more than one. */
const pluginToolsetName = (toolset: BotPluginToolset): string =>
  toolset.label === undefined ? toolset.plugin : t("profile.pluginToolset", { plugin: toolset.plugin, toolset: toolset.label });

/**
 * The Toolsets section of the Bot sheet's Tools tab: each admitted toolset as a checkbox with its state, then the
 * toolsets this Bot has from its plugins, read-only: the Bots a plugin's tools go to are chosen on its card.
 */
export function BotToolsPanel(props: {
  registry: ToolsetRegistryView | undefined;
  selected: readonly string[];
  /** The plugin toolsets this Bot has, and how to open Settings › Plugins. A new Bot has none. */
  plugins?: { readonly toolsets: readonly BotPluginToolset[]; readonly onManage: () => void };
  /** Whether the Bot's agent takes toolsets; without it the section only says so. */
  supported: boolean;
  collision: string | undefined;
  error: string | null;
  loading: boolean;
  disabled: boolean;
  onToggle: (id: string, checked: boolean) => void;
  onRetry: () => void;
  onManage: () => void;
}) {
  const products = () => props.registry?.productToolsets ?? [];
  const plugins = () => props.plugins?.toolsets ?? [];
  const hasTools = () => products().length > 0 || (props.registry?.toolsets.length ?? 0) > 0;
  return (
    <SheetSection
      testID="conv-profile-tools"
      title={t("profile.toolsets")}
      action={
        <Button size="sm" variant="link" testID="conv-tools-settings" onPress={props.onManage} disabled={props.disabled}>
          {t("profile.manageMcp")}
        </Button>
      }
    >
      <If
        when={props.supported}
        else={
          <Text testID="conv-profile-toolsets-unsupported" class="text-xs px-1 text-muted-foreground">
            {t("mcp.refusal.mcp_toolset_model_unsupported")}
          </Text>
        }
      >
        <View class="gap-1.5">
          <If when={props.loading}><Spinner label={t("mcp.loading")} /></If>
          <If when={props.error}>
            {(error) => (
              <View role="alert" class="flex-row items-center gap-3">
                <Text class="text-xs flex-1 text-destructive">{error()}</Text>
                <Button size="sm" variant="outline" testID="conv-tools-retry" onPress={props.onRetry} disabled={props.disabled || props.loading}>
                  {t("common.retry")}
                </Button>
              </View>
            )}
          </If>
          <If when={props.registry && !hasTools() && plugins().length === 0 && !props.loading}>
            <Text class="px-1 text-sm text-muted-foreground">{t("mcp.empty")}</Text>
          </If>
          <If when={hasTools()}>
            <Card size="xs">
              <Each of={products()} key={(toolset) => toolset.id}>
                {(toolset) => (
                  <View class="min-h-11 px-3 py-1.5 gap-0.5">
                    <Checkbox
                      testID={`conv-toolset-${toolset().id}`}
                      label={productToolsetText(toolset().id, "label", toolset().label)}
                      checked={props.selected.includes(toolset().id)}
                      disabled={props.disabled || props.loading}
                      onChange={(checked) => props.onToggle(toolset().id, checked)}
                    />
                    <Text class="text-xs pl-6 text-muted-foreground">
                      {productToolsetText(toolset().id, "description", toolset().description ?? "")}
                    </Text>
                  </View>
                )}
              </Each>
              <Each of={props.registry?.toolsets ?? []} key={(toolset) => toolset.id}>
                {(toolset) => {
                  const attention = () => ATTENTION[toolset().lifecycle];
                  return (
                    <View class="min-h-11 px-3 py-1.5 flex-row items-center gap-3">
                      <View class="flex-1 min-w-0">
                        <Checkbox
                          testID={`conv-toolset-${toolset().id}`}
                          label={toolset().id}
                          checked={props.selected.includes(toolset().id)}
                          disabled={props.disabled || props.loading}
                          onChange={(checked) => props.onToggle(toolset().id, checked)}
                        />
                      </View>
                      <If
                        when={attention()}
                        else={<Text class="text-xs text-muted-foreground">{t(`mcp.lifecycle.${toolset().lifecycle}`)}</Text>}
                      >
                        {(meta) => (
                          <Badge variant={meta().variant} accessibilityLabel={t(`mcp.lifecycle.${toolset().lifecycle}`)}>{meta().symbol}{t(`mcp.lifecycle.${toolset().lifecycle}`)}</Badge>
                        )}
                      </If>
                    </View>
                  );
                }}
              </Each>
            </Card>
          </If>
          <If when={props.collision}>
            {(server) => (
              <View role="alert" testID="conv-tools-collision">
                <Text class="text-xs px-1 text-destructive">{t("profile.toolsCollision", { server: server() })}</Text>
              </View>
            )}
          </If>
          <If when={plugins().length > 0}>
            <View testID="conv-plugin-toolsets" class="gap-1">
              <Card size="xs">
                <Each of={plugins()} key={(toolset) => toolset.id}>
                  {(toolset) => (
                    <View testID={`conv-plugin-toolset-${toolset().id}`} class="min-h-11 px-3 py-1.5 justify-center">
                      <Text class="text-sm">{pluginToolsetName(toolset())}</Text>
                    </View>
                  )}
                </Each>
              </Card>
              <View class="flex-row items-center gap-2 px-1">
                <Text class="text-xs flex-1 text-muted-foreground">{t("profile.pluginToolsetsNote")}</Text>
                <Button size="sm" variant="link" testID="conv-plugin-toolsets-manage" onPress={() => props.plugins?.onManage()} disabled={props.disabled}>
                  {t("profile.pluginToolsetsManage")}
                </Button>
              </View>
            </View>
          </If>
        </View>
      </If>
    </SheetSection>
  );
}
