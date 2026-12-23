import { cleanup, resource, signal, Text, View } from "nsh";
import type { PluginsListView, PluginView } from "../../../../src/bridge/domains/plugins.ts";
import type { ToolConnection } from "../../../../src/bridge/domains/tools.ts";
import { formattingLocale, t } from "../../i18n.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import {
  addPluginFolder, cancelToolConnection, pickFolder, preparePluginServer, readPlugins, readToolsets, removePlugin, setPluginEnabled,
} from "../../store.ts";
import { Button, Icon, type IconName, Input, Spinner, Switch } from "../../ui/index.ts";
import { ADDRESS_REFUSAL } from "./AddToolDialog.tsx";
import { Section, settingsLook } from "./SettingsLayout.tsx";
import { finishToolConnection } from "./ToolConnectionDialog.tsx";
import { ConnectedToolChoice, connectedToolNames, RulesError } from "./ToolRules.tsx";

export const pluginTitle = (plugin: PluginView) => plugin.displayName ?? plugin.name;

const botNames = (bots: readonly { readonly name: string }[]) =>
  new Intl.ListFormat(formattingLocale(), { style: "short", type: "conjunction" }).format(bots.map(({ name }) => name));

/** The plugin's mark, in the same quiet frame as a catalog entry's. */
export function PluginTile() {
  return (
    <View accessibilityElementsHidden class="size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-card">
      <Icon name="blocks" class="size-5 text-foreground" />
    </View>
  );
}

/** The state line under a plugin's name: nothing for one that is off or simply works. */
export function PluginStatus(props: { plugin: PluginView; testID: string }) {
  return (
    <If when={props.plugin.enabled && props.plugin.state !== "usable"}>
      <Text testID={props.testID} class="text-xs text-warning">{t(`plugins.state.${props.plugin.state}`)}</Text>
    </If>
  );
}

interface Entry {
  readonly key: string;
  readonly icon: IconName;
  readonly name: string;
  readonly unavailable: boolean;
  /** The server of a tool the owner can allow, be asked about, or turn off. */
  readonly server?: string;
}

/** What is in the plugin: its skills, then each server's known tools, else the server. */
function entriesOf(plugin: PluginView, tools: ReadonlyMap<string, readonly string[]>): readonly Entry[] {
  const skills = plugin.skills.map((skill): Entry => ({
    key: `skill-${skill.id}`, icon: "sparkles", name: skill.id, unavailable: skill.status === "missing" || skill.status === "invalid",
  }));
  const servers = plugin.servers.flatMap((server): readonly Entry[] => {
    const listed = connectedToolNames(server.name, tools.get(server.name));
    return listed.length === 0 || server.toolsetId === null
      ? [{ key: `server-${server.name}`, icon: "plug", name: server.name, unavailable: server.state === "error" }]
      : listed.map((name) => ({ key: `tool-${server.name}-${name}`, icon: "wrench", name, unavailable: false, server: server.name }));
  });
  const shown = new Set([...plugin.skills.map(({ id }) => `skills/${id}`), ...plugin.servers.map(({ name }) => `mcp/${name}`)]);
  const refused = plugin.problems
    .filter(({ component, id }) => component !== "manifest" && id !== null && !shown.has(`${component}/${id}`))
    .map(({ component, id }): Entry => ({
      key: `refused-${component}-${id}`, icon: component === "skills" ? "sparkles" : "plug", name: id!, unavailable: true,
    }));
  return [...skills, ...servers, ...refused];
}

function PluginRow(props: {
  plugin: PluginView;
  tools: ReadonlyMap<string, readonly string[]>;
  busy: boolean;
  error: string | null;
  onToggle: (enabled: boolean) => void;
  onRemove: () => void;
  onRetry: () => void;
  onChanged: () => void;
}) {
  const id = () => `plugin-${props.plugin.name}`;
  const title = () => pluginTitle(props.plugin);
  const open = signal(false);
  const typed = signal("");
  const connecting = signal<ToolConnection | true | null>(null);
  const failure = signal<string | null>(null);
  let mounted = true;
  cleanup(() => {
    mounted = false;
    const running = connecting();
    if (running !== null && running !== true && running.kind === "oauth") void cancelToolConnection(running).catch(() => {});
    typed.set("");
  });
  // One server at a time, in the order of the state line: the next one that waits shows once this one is done.
  const waiting = () => (props.plugin.enabled
    ? props.plugin.servers.find(({ state }) => state === "needs_sign_in") ?? props.plugin.servers.find(({ state }) => state === "needs_key")
    : undefined);
  const asks = (state: "needs_sign_in" | "needs_key") => (waiting()?.state === state ? waiting() : undefined);

  const connect = async (server: string, secret?: Parameters<typeof finishToolConnection>[1]) => {
    if (connecting() !== null) return;
    connecting.set(true);
    failure.set(null);
    try {
      const prepared = await preparePluginServer({ name: props.plugin.name, server });
      if (!mounted) return;
      if (!prepared.ok) {
        failure.set(prepared.code in ADDRESS_REFUSAL ? ADDRESS_REFUSAL[prepared.code as keyof typeof ADDRESS_REFUSAL] : "tools.connect.failed");
        return;
      }
      connecting.set(prepared.connection);
      const failed = await finishToolConnection(prepared.connection, secret);
      if (mounted) failure.set(failed === "tools.connect.cancelled" ? null : failed);
    } catch {
      if (mounted) failure.set("tools.connect.failed");
    } finally {
      if (mounted) {
        connecting.set(null);
        props.onChanged();
      }
    }
  };
  const cancel = () => {
    const running = connecting();
    if (running !== null && running !== true) void cancelToolConnection(running).catch(() => {});
  };
  const saveKey = (server: string) => {
    if (typed().trim() !== "") void connect(server, { read: typed, clear: () => typed.set("") });
  };

  return (
    <View testID={id()} class={settingsLook.row}>
      <View class="flex-row flex-wrap items-center gap-3">
        <PluginTile />
        <View class="min-w-40 flex-1 gap-0.5">
          <Text role="header" accessibilityLevel={3} class="text-sm font-medium text-foreground line-clamp-1">{title()}</Text>
          <PluginStatus plugin={props.plugin} testID={`${id()}-state`} />
        </View>
        <If when={asks("needs_sign_in")}>
          {(server) => (
            <Button
              testID={`${id()}-sign-in`}
              variant="outline"
              size="sm"
              disabled={props.busy || connecting() === true}
              onPress={() => (connecting() === null ? void connect(server().name) : cancel())}
            >
              {t(connecting() === null ? "plugins.signIn" : "common.cancel")}
            </Button>
          )}
        </If>
        <If when={asks("needs_key")}>
          {(server) => (
            <View class="flex-row items-center gap-2">
              <Input
                testID={`${id()}-key`}
                type="password"
                class="w-48"
                value={typed()}
                disabled={props.busy || connecting() !== null}
                placeholder={t("plugins.key")}
                accessibilityLabel={t("plugins.key")}
                onChange={(event) => typed.set(event.value)}
                onSubmit={() => saveKey(server().name)}
              />
              <Button
                testID={`${id()}-key-save`}
                size="sm"
                loading={connecting() !== null}
                disabled={props.busy || connecting() !== null || typed().trim() === ""}
                onPress={() => saveKey(server().name)}
              >
                {t("common.save")}
              </Button>
            </View>
          )}
        </If>
        <If when={props.plugin.enabled && props.plugin.servers.some((server) => server.state === "error")}>
          <Button testID={`${id()}-retry`} variant="outline" size="sm" disabled={props.busy} onPress={props.onRetry}>
            {t("common.retry")}
          </Button>
        </If>
        <Button
          testID={`${id()}-open`}
          variant="ghost"
          size="icon-sm"
          expanded={open()}
          accessibilityLabel={t("plugins.show", { name: title() })}
          onPress={() => open.update((value) => !value)}
        >
          <Icon name={open() ? "chevron-down" : "chevron-right"} />
        </Button>
        <Switch
          testID={`${id()}-switch`}
          checked={props.plugin.enabled}
          disabled={props.busy || connecting() !== null}
          accessibilityLabel={t("plugins.use", { name: title() })}
          onChange={props.onToggle}
        />
      </View>
      <If when={props.error ?? (failure() === null ? null : t(failure()!))}>
        {(message) => <Text testID={`${id()}-error`} role="alert" class="pl-13 text-xs text-destructive">{message()}</Text>}
      </If>
      <If when={open()}>
        <View testID={`${id()}-entries`} class="gap-3 pl-13">
          <Each of={entriesOf(props.plugin, props.tools)} key={(entry) => entry.key}>
            {(entry) => (
              <View testID={`${id()}-${entry().key}`} class="flex-row items-center gap-3">
                <Icon name={entry().icon} class="size-4 text-muted-foreground" />
                <Text class="min-w-0 flex-1 text-sm text-foreground line-clamp-1">{entry().name}</Text>
                <If when={entry().unavailable}>
                  <Text class="text-xs text-warning">{t("plugins.entry.unavailable")}</Text>
                </If>
                <If when={entry().server}>
                  {(server) => <ConnectedToolChoice server={server()} tool={entry().name} />}
                </If>
              </View>
            )}
          </Each>
          <RulesError />
          <View class="flex-row justify-end">
            <Button
              testID={`${id()}-remove`}
              variant="ghost"
              size="sm"
              disabled={props.busy || connecting() !== null}
              accessibilityLabel={t("plugins.removeNamed", { name: title() })}
              onPress={props.onRemove}
            >
              <Icon name="trash-2" />
              {t("plugins.remove")}
            </Button>
          </View>
        </View>
      </If>
    </View>
  );
}

/**
 * The first section of Settings › Tools library (#3400): each installed plugin as icon, name, state and switch. What a
 * plugin still needs (a sign-in, a key) is done in its row; the row opens to what is in it. Add picks a folder, and the
 * same plugin picked again is updated. `onChanged` runs after every change, since a plugin's skills and tools are in the
 * shared libraries.
 */
export function PluginsSection(props: { onChanged: () => void }) {
  const plugins = resource(() => readPlugins());
  const toolsets = resource(() => readToolsets());
  const running = signal<string | null>(null);
  const errors = signal<Readonly<Record<string, string>>>({});
  let mounted = true;
  cleanup(() => {
    mounted = false;
  });
  const list = () => (plugins() as PluginsListView | null | undefined)?.plugins ?? [];
  const tools = () => new Map((toolsets()?.toolsets ?? []).flatMap((toolset) =>
    Object.entries(toolset.observedTools?.servers ?? {}).map(([, names]) => [toolset.id, names] as const)));
  const changed = () => {
    plugins.refetch();
    toolsets.refetch();
    props.onChanged();
  };

  /** One change at a time; `key` is the plugin's row, or "" for Add. The operation returns a refusal in words, or null. */
  const run = async (key: string, operation: () => Promise<string | null>) => {
    if (running() !== null) return;
    running.set(key);
    errors.set({});
    let message: string | null;
    try {
      message = await operation();
    } catch (error) {
      message = bridgeErrorText(error);
    }
    if (!mounted) return;
    if (message !== null) errors.set({ [key]: message });
    running.set(null);
    changed();
  };
  const add = () => run("", async () => {
    const picked = await pickFolder();
    if (picked === null) return null;
    const result = await addPluginFolder(picked.path);
    if (result.ok) return null;
    return result.code === "in_use" ? t("plugins.inUse", { bots: botNames(result.bots ?? []) }) : t("plugins.notPlugin");
  });
  const setEnabled = (name: string, enabled: boolean) => run(name, async () => {
    await setPluginEnabled({ name, enabled });
    return null;
  });
  const remove = (name: string) => run(name, async () => {
    const result = await removePlugin(name);
    return "bots" in result ? t("plugins.inUse", { bots: botNames(result.bots) }) : null;
  });

  return (
    <Section
      testID="plugins"
      kind="bare"
      title={t("plugins.title")}
      trailing={
        <Button testID="plugins-add" variant="outline" size="sm" loading={running() === ""} disabled={running() !== null} onPress={() => void add()}>
          <Icon name="plus" />
          {t("plugins.add")}
        </Button>
      }
    >
      <If when={plugins.loading() && plugins() === undefined}><Spinner label={t("plugins.loading")} /></If>
      <If when={errors()[""] ?? (plugins.error() === undefined ? null : bridgeErrorText(plugins.error()))}>
        {(message) => <Text testID="plugins-error" role="alert" class="text-xs text-destructive">{message()}</Text>}
      </If>
      <If when={list().length > 0}>
        <View role="list" accessibilityLabel={t("plugins.title")} class={settingsLook.group}>
          <Each of={list()} key={(plugin) => plugin.name}>
            {(plugin) => (
              <PluginRow
                plugin={plugin()}
                tools={tools()}
                busy={running() !== null}
                error={errors()[plugin().name] ?? null}
                onToggle={(enabled) => void setEnabled(plugin().name, enabled)}
                onRetry={() => void setEnabled(plugin().name, true)}
                onRemove={() => void remove(plugin().name)}
                onChanged={changed}
              />
            )}
          </Each>
        </View>
      </If>
    </Section>
  );
}
