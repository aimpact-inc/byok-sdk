import { cleanup, computed, resource, signal, Text, View } from "nsh";
import type {
  DesktopMcpToolsetRefusalCode, ToolsetMutationResult, ToolsetView,
} from "../../../../src/bridge/domains/settings.ts";
import { formatDate, t, tCount } from "../../i18n.ts";
import { bridgeErrorText, toolsetRefusalText } from "../../statusCopy.ts";
import {
  hostReady, isQuitting, pickFile, readToolsets, reloadToolsets, removeToolset, saveToolset, selectSettingsToolset,
  settingsToolset,
} from "../../store.ts";
import { PageIntro, Row, Section } from "./SettingsLayout.tsx";
import { Badge, type BadgeVariant, Button, Field, FieldLabel, Input, Item, ItemActions, ItemContent, ItemTitle, Select, Spinner, Textarea } from "../../ui/index.ts";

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

interface ServerDraft {
  readonly key: number;
  readonly name: string;
  readonly command: string;
  readonly args: string;
  readonly approveTools: string;
}

interface ToolsetDraft {
  readonly editing: boolean;
  readonly expectedRevision: string;
  readonly id: string;
  readonly exposure: ToolsetView["exposure"];
  readonly servers: readonly ServerDraft[];
}

const lines = (value: string): string[] => value === "" ? [] : value.split(/\r?\n/);
const lifecycleLabel = (toolset: ToolsetView) => t(`mcp.lifecycle.${toolset.lifecycle}`);

function ToolsetStatus(props: { toolset: ToolsetView; testID: string }) {
  const badge = () => LIFECYCLE_BADGE[props.toolset.lifecycle];
  return (
    <View class="shrink-0">
      <Badge testID={props.testID} variant={badge().variant} accessibilityLabel={lifecycleLabel(props.toolset)}>{badge().symbol}{lifecycleLabel(props.toolset)}</Badge>
    </View>
  );
}

function ServerEditor(props: {
  server: ServerDraft;
  disabled: boolean;
  picking: boolean;
  removable: boolean;
  onChange: (patch: Partial<ServerDraft>) => void;
  onPick: () => void;
  onRemove: () => void;
}) {
  return (
    <View class="gap-3">
      <Field>
        <FieldLabel>{t("mcp.serverName")}</FieldLabel>
        <Input
          testID={`mcp-server-name-${props.server.key}`}
          value={props.server.name}
          disabled={props.disabled}
          accessibilityLabel={t("mcp.serverName")}
          onChange={({ value }) => props.onChange({ name: value })}
        />
      </Field>
      <Field>
        <FieldLabel>{t("mcp.executable")}</FieldLabel>
        <Input testID={`mcp-server-command-${props.server.key}`} value={props.server.command} readonly accessibilityLabel={t("mcp.executable")} />
        <View class="flex-row items-center gap-2">
          <Button testID={`mcp-pick-executable-${props.server.key}`} size="sm" variant="outline" loading={props.picking} disabled={props.disabled} onPress={props.onPick}>
            {t("mcp.pickExecutable")}
          </Button>
          <If when={props.removable}>
            <Button size="sm" variant="ghost" disabled={props.disabled} onPress={props.onRemove}>
              {t("mcp.removeServer")}
            </Button>
          </If>
        </View>
      </Field>
      <Field>
        <FieldLabel>{t("mcp.args")}</FieldLabel>
        <Textarea
          value={props.server.args}
          disabled={props.disabled}
          accessibilityLabel={t("mcp.args")}
          onChange={({ value }) => props.onChange({ args: value })}
        />
      </Field>
      <Field>
        <FieldLabel>{t("mcp.approveTools")}</FieldLabel>
        <Textarea
          value={props.server.approveTools}
          disabled={props.disabled}
          accessibilityLabel={t("mcp.approveTools")}
          onChange={({ value }) => props.onChange({ approveTools: value })}
        />
      </Field>
    </View>
  );
}

/**
 * What the toolset's servers listed the last time a task probed them (#2704). A toolset with one server
 * shows its tools; with more, each server's tools under its name. Before a task uses it, nothing is listed.
 */
function ObservedTools(props: { toolset: ToolsetView }) {
  const servers = () => Object.entries(props.toolset.observedTools?.servers ?? {});
  const count = () => servers().reduce((sum, [, tools]) => sum + tools.length, 0);
  return (
    <If when={props.toolset.observedTools} else={
      <View testID="mcp-detail-tools-none" class="flex-1 min-w-40">
        <Text class="text-sm text-muted-foreground">{t("mcp.toolsNotListed")}</Text>
      </View>
    }>
      {(observed) => (
        <View testID="mcp-detail-tools" class="flex-1 min-w-40 gap-1">
          <Each of={servers()} key={([name]) => name}>
            {(entry) => (
              <View testID={`mcp-detail-tools-${entry()[0]}`} selectable class="gap-0.5">
                <If when={servers().length > 1}>
                  <Text class="text-xs font-medium text-foreground">{entry()[0]}</Text>
                </If>
                <Text class="text-sm text-muted-foreground">{entry()[1].join(", ")}</Text>
              </View>
            )}
          </Each>
          <View testID="mcp-detail-tools-listed">
            <Text class="text-xs text-muted-foreground">
              {t("mcp.toolsListed", { tools: tCount("mcp.toolsCount", count()), date: formatDate(observed().observedAt) })}
            </Text>
          </View>
        </View>
      )}
    </If>
  );
}

function ToolsetDetail(props: { toolset: ToolsetView; disabled: boolean; onEdit: () => void; onRemove: () => void }) {
  const approved = () => props.toolset.servers.flatMap((server) => server.approveTools);
  const bots = () => props.toolset.usedByBots.map(({ name }) => name).join(", ");
  return (
    <View testID="mcp-detail" class="gap-4">
      <Section
        title={props.toolset.id}
        trailing={<ToolsetStatus toolset={props.toolset} testID="mcp-detail-status" />}
      >
        <Row label={t("mcp.exposure")}>
          <View testID="mcp-detail-exposure">
            <Text class="text-sm text-muted-foreground">{t(`mcp.exposure.${props.toolset.exposure}`)}</Text>
          </View>
        </Row>
        <Row label={t("mcp.tools")} start>
          <ObservedTools toolset={props.toolset} />
        </Row>
        <Row label={t("mcp.approveTools")}>
          <View testID="mcp-detail-approved" selectable class="shrink min-w-0">
            <Text class="text-sm text-muted-foreground">
              {approved().length > 0 ? approved().join(", ") : t("mcp.approvedNone")}
            </Text>
          </View>
        </Row>
        <Row>
          <View testID="mcp-detail-used-by" class="flex-1 min-w-40">
            <Text class="text-sm text-foreground">
              {props.toolset.usedByBots.length > 0 ? t("mcp.usedByBots", { bots: bots() }) : t("mcp.usedByNone")}
            </Text>
          </View>
          <Button
            testID="mcp-edit"
            size="sm"
            variant="outline"
            disabled={props.disabled || props.toolset.connection === true}
            accessibilityLabel={t("mcp.editNamed", { id: props.toolset.id })}
            onPress={props.onEdit}
          >
            {t("mcp.edit")}
          </Button>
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
  const draft = signal<ToolsetDraft | null>(null);
  const pending = signal<"save" | "remove" | number | null>(null);
  const failure = signal<DesktopMcpToolsetRefusalCode | (() => string) | null>(null);
  const disabled = computed(() => registry.loading() || pending() !== null || isQuitting());
  const listDisabled = computed(() => disabled() || draft() !== null);
  const reloadDisabled = computed(() => disabled() || (draft() !== null
    && failure() !== "mcp_toolset_revision_conflict" && failure() !== "mcp_toolset_definition_revision_conflict"));
  const toolsets = () => registry()?.toolsets ?? [];
  const selected = () => toolsets().find(({ id }) => id === settingsToolset()) ?? toolsets()[0];
  let nextServerKey = 0;
  let mounted = true;
  cleanup(() => { mounted = false; });

  const errorCopy = () => {
    const error = registry.error();
    const current = failure();
    if (typeof current === "function") return current();
    if (current !== null) return toolsetRefusalText(current);
    return error === undefined ? null : bridgeErrorText(error);
  };
  const startEdit = (toolset?: ToolsetView) => {
    const snapshot = registry();
    if (!snapshot || listDisabled() || toolset?.connection) return;
    failure.set(null);
    draft.set({
      editing: toolset !== undefined,
      expectedRevision: snapshot.revision,
      id: toolset?.id ?? "",
      exposure: toolset?.exposure ?? "direct",
      servers: toolset?.servers.map((server) => ({
        key: nextServerKey++, name: server.name, command: server.command,
        args: server.args.join("\n"), approveTools: server.approveTools.join("\n"),
      })) ?? [{ key: nextServerKey++, name: "", command: "", args: "", approveTools: "" }],
    });
  };
  const updateDraft = (patch: Partial<ToolsetDraft>) => {
    draft.update((current) => current && { ...current, ...patch });
  };
  const updateServer = (key: number, patch: Partial<ServerDraft>) => {
    const current = draft();
    if (current) updateDraft({ servers: current.servers.map((server) => server.key === key ? { ...server, ...patch } : server) });
  };
  const run = async (action: NonNullable<ReturnType<typeof pending>>, operation: () => Promise<void>) => {
    if (disabled()) return;
    failure.set(null);
    pending.set(action);
    try {
      await operation();
    } catch (error) {
      if (mounted) failure.set(() => bridgeErrorText(error));
    } finally {
      if (mounted) pending.set(null);
    }
  };
  /** Applies a mutation; `select` is the toolset the detail pane shows after a successful one. */
  const apply = (result: ToolsetMutationResult, select: string | null) => {
    if (!mounted) return;
    if (result.ok) {
      registry.mutate(result.registry);
      draft.set(null);
      selectSettingsToolset(select);
    } else if ("bots" in result) {
      const key = result.code === "mcp_toolset_in_use" ? "mcp.inUseByBots" : "mcp.collisionForBots";
      failure.set(() => t(key, { bots: result.bots.map(({ name }) => name).join(", ") }));
    } else {
      failure.set(result.code);
    }
  };
  const save = async () => {
    const current = draft();
    if (!current) return;
    await run("save", async () => {
      const saved = registry()?.toolsets.find(({ id }) => id === current.id);
      if (!current.editing && saved) {
        failure.set(() => t("mcp.idExists"));
        return;
      }
      if (new Set(current.servers.map(({ name }) => name)).size !== current.servers.length) {
        failure.set(() => t("mcp.duplicateServer"));
        return;
      }
      const mcpServers = Object.fromEntries(current.servers.map((server) => [server.name, {
        command: server.command, args: lines(server.args), approveTools: lines(server.approveTools),
      }]));
      apply(await saveToolset({
        id: current.id,
        expectedRevision: current.expectedRevision,
        config: { exposure: current.exposure, mcpServers },
      }), current.id);
    });
  };
  const remove = (id: string) => {
    const snapshot = registry();
    if (!snapshot || listDisabled()) return;
    void run("remove", async () => apply(await removeToolset({ id, expectedRevision: snapshot.revision }), null));
  };

  return (
    <View class="gap-6">
      <PageIntro>
        <Button
          size="sm"
          variant="outline"
          testID="mcp-reload"
          disabled={reloadDisabled()}
          onPress={() => {
          if (reloadDisabled()) return;
          draft.set(null);
          failure.set(null);
          reloads.update((n) => n + 1);
        }}
        >{t("mcp.reload")}</Button>
        <Button size="sm" testID="mcp-add" disabled={listDisabled() || !registry()} onPress={() => startEdit()}>
          {t("mcp.add")}
        </Button>
      </PageIntro>
      <If when={registry.loading()}><Spinner label={t("mcp.loading")} /></If>
      <If when={errorCopy()}>
        {(message) => <View testID="mcp-error" role="alert"><Text class="text-sm text-destructive">{message()}</Text></View>}
      </If>
      <If when={registry()?.notice === "custom_tools_readd"}>
        <View testID="mcp-readd-notice"><Text class="text-sm text-muted-foreground">{t("mcp.readdNotice")}</Text></View>
      </If>
      <If when={registry()}>
        {(snapshot) => (
          <View class="flex-row flex-wrap items-start gap-6">
            <View class="w-64 shrink-0 gap-4">
              <Section testID="mcp-toolsets" kind="card" title={t("mcp.toolsets")}>
                <If
                  when={snapshot().toolsets.length > 0}
                  else={<Text testID="mcp-empty" class="px-4 py-3 text-sm text-muted-foreground">{t("mcp.empty")}</Text>}
                >
                  <View role="list" accessibilityLabel={t("mcp.toolsets")} class="p-1 gap-0.5">
                    <Each of={snapshot().toolsets} key={(toolset) => toolset.id}>
                      {(toolset) => (
                        <Item
                          size="sm"
                          testID={`mcp-toolset-${toolset().id}`}
                          selected={draft() === null && selected()?.id === toolset().id}
                          disabled={draft() !== null}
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
              <If
                when={draft()}
                else={
                  <If when={selected()}>
                    {(toolset) => (
                      <ToolsetDetail
                        toolset={toolset()}
                        disabled={listDisabled()}
                        onEdit={() => startEdit(toolset())}
                        onRemove={() => remove(toolset().id)}
                      />
                    )}
                  </If>
                }
              >
                {(current) => (
                  <Section testID="mcp-editor" kind="card" title={current().editing ? t("mcp.editNamed", { id: current().id }) : t("mcp.add")}>
                    <View class="gap-4 p-4">
                      <Field>
                        <FieldLabel>{t("mcp.id")}</FieldLabel>
                        <Input
                          testID="mcp-id"
                          value={current().id}
                          readonly={current().editing}
                          disabled={disabled()}
                          accessibilityLabel={t("mcp.id")}
                          onChange={({ value }) => updateDraft({ id: value })}
                        />
                      </Field>
                      <Field>
                        <FieldLabel>{t("mcp.exposure")}</FieldLabel>
                        <Select
                          items={[
                          { value: "direct", title: t("mcp.exposure.direct") },
                          { value: "search", title: t("mcp.exposure.search") },
                        ]}
                          value={current().exposure}
                          disabled={disabled()}
                          accessibilityLabel={t("mcp.exposure")}
                          onValueChange={(value) => { if (value === "direct" || value === "search") updateDraft({ exposure: value }); }}
                        />
                      </Field>
                      <Each of={current().servers} key={(server) => server.key}>
                        {(server) => (
                          <View class="gap-3 pt-4 border-t border-border">
                            <ServerEditor server={server()} disabled={disabled()} picking={pending() === server().key}
                              removable={current().servers.length > 1} onChange={(patch) => updateServer(server().key, patch)}
                              onPick={() => {
                                const { key } = server();
                                void run(key, async () => {
                                  const selectedPath = await pickFile();
                                  if (mounted && selectedPath) updateServer(key, { command: selectedPath.path });
                                });
                              }}
                              onRemove={() => updateDraft({ servers: current().servers.filter(({ key }) => key !== server().key) })} />
                          </View>
                        )}
                      </Each>
                      <View class="flex-row flex-wrap items-center gap-2 pt-4 border-t border-border">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={disabled()}
                          onPress={() => updateDraft({
                          servers: [...current().servers, { key: nextServerKey++, name: "", command: "", args: "", approveTools: "" }],
                        })}
                        >{t("mcp.addServer")}</Button>
                        <View class="flex-1" />
                        <Button
                          size="sm"
                          variant="ghost"
                          testID="mcp-cancel"
                          disabled={disabled()}
                          onPress={() => { draft.set(null); failure.set(null); }}
                        >
                          {t("common.cancel")}
                        </Button>
                        <Button
                          size="sm"
                          testID="mcp-save"
                          loading={pending() === "save"}
                          disabled={disabled()}
                          onPress={() => void save()}
                        >{t("common.save")}</Button>
                      </View>
                    </View>
                  </Section>
                )}
              </If>
            </View>
          </View>
        )}
      </If>
    </View>
  );
}

/**
 * Settings › MCP (Settings-MCP board): the toolsets Bots can use, as a list with each toolset's status, and the selected
 * toolset's detail or editor beside it.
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
