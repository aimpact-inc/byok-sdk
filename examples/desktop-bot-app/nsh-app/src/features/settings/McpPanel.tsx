import { cleanup, computed, resource, signal, Text, View } from "nsh";
import type {
  DesktopMcpToolsetRefusalCode, ToolsetMutationResult, ToolsetView,
} from "../../../../src/bridge/domains/settings.ts";
import { formatDate, t, tCount } from "../../i18n.ts";
import { bridgeErrorText, toolsetRefusalText } from "../../statusCopy.ts";
import {
  hostReady, isQuitting, readToolsets, reloadToolsets, removeToolset, selectSettingsToolset, settingsToolset,
} from "../../store.ts";
import { PageIntro, Row, Section } from "./SettingsLayout.tsx";
import { Badge, type BadgeVariant, Button, Item, ItemActions, ItemContent, ItemTitle, Spinner } from "../../ui/index.ts";
import { AddToolDialog } from "./AddToolDialog.tsx";
import { ConnectedToolChoice, connectedToolNames, RulesError } from "./ToolRules.tsx";

/** StatusGlyphs (DESIGN.md §17): only a toolset that needs the person (warning) or cannot run (danger) is coloured. */
const LIFECYCLE_BADGE = {
  ready: { variant: "ghost", symbol: "●" },
  installed: { variant: "ghost", symbol: "?" },
  unobserved: { variant: "ghost", symbol: "?" },
  starting: { variant: "ghost", symbol: "◐" },
  unauthorized: { variant: "warning", symbol: "▲" },
  degraded: { variant: "warning", symbol: "!" },
  crashed: { variant: "destructive", symbol: "✕" },
  incompatible: { variant: "destructive", symbol: "⊘" },
} as const satisfies Record<ToolsetView["lifecycle"], { variant: BadgeVariant; symbol: string }>;

const lifecycleLabel = (toolset: ToolsetView) => t(`mcp.lifecycle.${toolset.lifecycle}`);

function ToolsetStatus(props: { toolset: ToolsetView; testID: string }) {
  const badge = () => LIFECYCLE_BADGE[props.toolset.lifecycle];
  return (
    <View class="shrink-0">
      <Badge testID={props.testID} variant={badge().variant} accessibilityLabel={lifecycleLabel(props.toolset)}>{badge().symbol}{lifecycleLabel(props.toolset)}</Badge>
    </View>
  );
}

/**
 * What the toolset's servers listed the last time a task probed them (#2704). A toolset with one server
 * shows its tools; with more, each server's tools under its name. Each tool has its own choice. Before a task uses it,
 * only tools with a decision are listed.
 */
function ObservedTools(props: { toolset: ToolsetView }) {
  const observed = () => props.toolset.observedTools;
  const servers = () => props.toolset.servers
    .map(({ name }) => ({ name, tools: connectedToolNames(name, observed()?.servers[name]) }))
    .filter(({ tools }) => tools.length > 0);
  const count = () => Object.values(observed()?.servers ?? {}).reduce((sum, tools) => sum + tools.length, 0);
  return (
    <If when={observed() !== null || servers().length > 0} else={
      <View testID="mcp-detail-tools-none" class="flex-1 min-w-40">
        <Text class="text-sm text-muted-foreground">{t("mcp.toolsNotListed")}</Text>
      </View>
    }>
      <View testID="mcp-detail-tools" class="flex-1 min-w-40 gap-1">
        <Each of={servers()} key={({ name }) => name}>
          {(server) => (
            <View testID={`mcp-detail-tools-${server().name}`} class="gap-1">
              <If when={props.toolset.servers.length > 1}>
                <Text class="text-xs font-medium text-foreground">{server().name}</Text>
              </If>
              <Each of={server().tools} key={(tool) => tool}>
                {(tool) => (
                  <View class="flex-row items-center gap-3">
                    <Text class="min-w-0 flex-1 text-sm text-muted-foreground line-clamp-1">{tool()}</Text>
                    <ConnectedToolChoice server={server().name} tool={tool()} />
                  </View>
                )}
              </Each>
            </View>
          )}
        </Each>
        <RulesError />
        <If when={observed()}>
          {(listed) => (
            <View testID="mcp-detail-tools-listed">
              <Text class="text-xs text-muted-foreground">
                {t("mcp.toolsListed", { tools: tCount("mcp.toolsCount", count()), date: formatDate(listed().observedAt) })}
              </Text>
            </View>
          )}
        </If>
      </View>
    </If>
  );
}

function ToolsetDetail(props: { toolset: ToolsetView; disabled: boolean; onRemove: () => void }) {
  const bots = () => props.toolset.usedByBots.map(({ name }) => name).join(", ");
  return (
    <View testID="mcp-detail" class="gap-4">
      <Section
        title={props.toolset.id}
        trailing={<ToolsetStatus toolset={props.toolset} testID="mcp-detail-status" />}
      >
        <Row label={t("mcp.tools")} start>
          <ObservedTools toolset={props.toolset} />
        </Row>
        <Row>
          <View testID="mcp-detail-used-by" class="flex-1 min-w-40">
            <Text class="text-sm text-foreground">
              {props.toolset.usedByBots.length > 0 ? t("mcp.usedByBots", { bots: bots() }) : t("mcp.usedByNone")}
            </Text>
          </View>
          <Button
            testID="mcp-remove"
            size="sm"
            variant="ghost"
            disabled={props.disabled}
            accessibilityLabel={t("mcp.removeNamed", { id: props.toolset.id })}
            onPress={props.onRemove}
          >
            {t("mcp.remove")}
          </Button>
        </Row>
      </Section>
    </View>
  );
}

function McpRegistry() {
  const reloads = signal(0);
  const registry = resource(reloads, (count) => count === 0 ? readToolsets() : reloadToolsets());
  const adding = signal(false);
  const pending = signal(false);
  const failure = signal<DesktopMcpToolsetRefusalCode | (() => string) | null>(null);
  const disabled = computed(() => registry.loading() || pending() || isQuitting());
  // A plugin's tools are in its row in the Tools library.
  const toolsets = () => (registry()?.toolsets ?? []).filter((toolset) => toolset.source === undefined);
  const selected = () => toolsets().find(({ id }) => id === settingsToolset()) ?? toolsets()[0];
  let mounted = true;
  cleanup(() => { mounted = false; });

  const errorCopy = () => {
    const error = registry.error();
    const current = failure();
    if (typeof current === "function") return current();
    if (current !== null) return toolsetRefusalText(current);
    return error === undefined ? null : bridgeErrorText(error);
  };
  const apply = (result: ToolsetMutationResult) => {
    if (!mounted) return;
    if (result.ok) {
      registry.mutate(result.registry);
      selectSettingsToolset(null);
    } else if ("bots" in result) {
      const key = result.code === "mcp_toolset_in_use" ? "mcp.inUseByBots" : "mcp.collisionForBots";
      failure.set(() => t(key, { bots: result.bots.map(({ name }) => name).join(", ") }));
    } else {
      failure.set(result.code);
    }
  };
  const remove = async (id: string) => {
    const snapshot = registry();
    if (!snapshot || disabled()) return;
    failure.set(null);
    pending.set(true);
    try {
      apply(await removeToolset({ id, expectedRevision: snapshot.revision }));
    } catch (error) {
      if (mounted) failure.set(() => bridgeErrorText(error));
    } finally {
      if (mounted) pending.set(false);
    }
  };

  return (
    <View class="gap-6">
      <PageIntro>
        <Button
          size="sm"
          variant="outline"
          testID="mcp-reload"
          disabled={disabled()}
          onPress={() => {
            if (disabled()) return;
            failure.set(null);
            reloads.update((n) => n + 1);
          }}
        >{t("mcp.reload")}</Button>
        <Button size="sm" testID="mcp-add" disabled={disabled() || !registry()} onPress={() => adding.set(true)}>
          {t("mcp.add")}
        </Button>
      </PageIntro>
      <If when={registry.loading()}><Spinner label={t("mcp.loading")} /></If>
      <If when={errorCopy()}>
        {(message) => <View testID="mcp-error" role="alert"><Text class="text-sm text-destructive">{message()}</Text></View>}
      </If>
      <If when={registry()}>
        {(snapshot) => (
          <View class="flex-row flex-wrap items-start gap-6">
            <View class="w-64 shrink-0 gap-4">
              <Section testID="mcp-toolsets" kind="card" title={t("mcp.toolsets")}>
                <If
                  when={toolsets().length > 0}
                  else={<Text testID="mcp-empty" class="px-4 py-3 text-sm text-muted-foreground">{t("mcp.empty")}</Text>}
                >
                  <View role="list" accessibilityLabel={t("mcp.toolsets")} class="p-1 gap-0.5">
                    <Each of={toolsets()} key={(toolset) => toolset.id}>
                      {(toolset) => (
                        <Item
                          size="sm"
                          testID={`mcp-toolset-${toolset().id}`}
                          selected={selected()?.id === toolset().id}
                          accessibilityLabel={t("mcp.toolsetLine", { id: toolset().id, status: lifecycleLabel(toolset()) })}
                          onPress={() => selectSettingsToolset(toolset().id)}
                          class="px-3 py-2"
                        >
                          <ItemContent>
                            <ItemTitle>{toolset().id}</ItemTitle>
                          </ItemContent>
                          <ItemActions><ToolsetStatus toolset={toolset()} testID={`mcp-toolset-${toolset().id}-status`} /></ItemActions>
                        </Item>
                      )}
                    </Each>
                  </View>
                </If>
              </Section>
            </View>
            <View class="flex-1 min-w-72">
              <If when={selected()}>
                {(toolset) => <ToolsetDetail toolset={toolset()} disabled={disabled()} onRemove={() => void remove(toolset().id)} />}
              </If>
            </View>
          </View>
        )}
      </If>
      <If when={adding()}>
        <AddToolDialog onClose={(refresh) => {
          adding.set(false);
          if (refresh) void readToolsets().then((view) => { if (mounted) registry.mutate(view); }, () => {});
        }} />
      </If>
    </View>
  );
}

/**
 * Settings › Custom tools: the tools Bots can use, as a list with each tool's status, and the selected tool's detail
 * beside it. A tool is added by its server's address and a name (#3265).
 */
export function McpPanel() {
  return (
    <View testID="settings-mcp-card" class="gap-6">
      <If
        when={hostReady()}
        else={<PageIntro text={t("settings.wait")} />}
      >
        <McpRegistry />
      </If>
    </View>
  );
}
