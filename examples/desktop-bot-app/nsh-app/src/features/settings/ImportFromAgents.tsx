import { cleanup, resource, signal, Text, View } from "nsh";
import type { FoundTool, ToolsImportResult, ToolsScanView } from "../../../../src/bridge/domains/tools.ts";
import { formatNumber, t } from "../../i18n.ts";
import { bridgeErrorText } from "../../statusCopy.ts";
import { importAgentTools, scanAgentTools } from "../../store.ts";
import { Button, Icon, Spinner } from "../../ui/index.ts";
import type { AddToolAddress } from "./AddToolDialog.tsx";
import type { ReviewTool } from "./ToolConnectionDialog.tsx";
import { Row, SettingsGroup } from "./SettingsLayout.tsx";

/** The `.one` or `.other` form of a message that also takes other values. */
const plural = (key: string, count: number): string => `${key}.${count === 1 ? "one" : "other"}`;

/** The most keys one `tools.import` call takes (the Host's limit). */
const IMPORT_BATCH = 128;

const SOURCE_NAME: Readonly<Record<FoundTool["source"], string>> = { claude: "Claude", codex: "Codex" };

/** The plain line under a found tool: where it is from, and why it cannot come in when it cannot. */
function foundLine(tool: FoundTool): string {
  const from = t("tools.import.from", { agent: SOURCE_NAME[tool.source] });
  if (tool.connection || (tool.address && tool.status === "remote")) return from;
  if (tool.status === "importable" || tool.status === "added") return tool.description ? `${from} · ${tool.description}` : from;
  return `${from} · ${t(`tools.import.reason.${tool.status}`)}`;
}

/** "Claude 和 Codex", "Claude": the AIs the importable tools came from, in a fixed order. */
function agentsLabel(tools: readonly FoundTool[]): string {
  const names = (["claude", "codex"] as const).filter((source) => tools.some((tool) => tool.source === source)).map((source) => SOURCE_NAME[source]);
  return names.length > 1 ? t("tools.import.and", { first: names[0]!, second: names[1]! }) : (names[0] ?? "");
}

/**
 * Settings › Tools: the banner that offers what the person's own Claude and Codex already have (#2896, board P-Tools).
 * It reads once when the page opens; View lists each one with the reason it can or cannot come in, Import all brings in
 * every one that can. A tool that needs a key or an online sign-in is listed, never imported half-way.
 */
export function ImportFromAgents(props: { onImported?: () => void; onReview: ReviewTool; onAddAddress: AddToolAddress; toolRevision: number }) {
  const scan = resource(() => ({ revision: props.toolRevision }), () => scanAgentTools());
  const open = signal(false);
  const busy = signal<string | null>(null);
  const outcome = signal<{ readonly imported: number; readonly failed: readonly string[] } | null>(null);
  const thrown = signal<{ readonly error: unknown } | null>(null);
  let mounted = true;
  cleanup(() => {
    mounted = false;
  });

  const found = (): readonly FoundTool[] => (scan() as ToolsScanView | null | undefined)?.found ?? [];
  const importable = () => found().filter((tool) => tool.status === "importable");
  const connectable = () => found().some((tool) => tool.connection !== undefined && tool.status !== "added");
  const listed = () => found().filter((tool) => tool.status !== "added");

  const run = async (label: string, keys: readonly string[]) => {
    if (busy() !== null || keys.length === 0) return;
    busy.set(label);
    thrown.set(null);
    outcome.set(null);
    try {
      // The Host takes at most IMPORT_BATCH keys a call; a large Import all goes in turns, each on a fresh scan.
      const results: ToolsImportResult["results"][number][] = [];
      for (let start = 0; start < keys.length; start += IMPORT_BATCH) {
        const result = await importAgentTools(keys.slice(start, start + IMPORT_BATCH));
        if (!mounted) return;
        scan.mutate({ found: result.found });
        results.push(...result.results);
      }
      const failed = results.flatMap((entry) => (entry.ok ? [] : [entry.message]));
      outcome.set({ imported: results.length - failed.length, failed });
      props.onImported?.();
    } catch (error) {
      if (mounted) thrown.set({ error });
    } finally {
      if (mounted) busy.set(null);
    }
  };

  const names = () => {
    if (importable().length === 0) return "";
    const shown = importable().slice(0, 3).map((tool) => tool.name);
    return t(importable().length > shown.length ? "tools.import.namesMore" : "tools.import.names", { names: shown.join(t("tools.import.separator")) });
  };

  // With nothing to say the banner leaves the page's column, so it adds no gap under the title.
  const shown = () => listed().length > 0 || outcome() !== null || thrown() !== null || scan.error() !== undefined;

  return (
    <View testID="settings-tools-import" class={shown() ? "gap-2" : "hidden"}>
      {/* Shown while anything found is not added yet: tools that cannot come in are still listed with the reason. */}
      <If when={listed().length > 0}>
        <View class="flex-row flex-wrap items-center gap-3 py-2">
          <Icon name="arrow-down" class="size-5 text-muted-foreground" />
          <View class="flex-1 min-w-48 gap-0.5">
            <Text class="text-sm font-medium text-foreground">
              {importable().length > 0
                ? t(plural("tools.import.title", importable().length), { agents: agentsLabel(importable()), count: formatNumber(importable().length) })
                : t(plural(connectable() ? "tools.import.title" : "tools.import.titleNone", listed().length), { agents: agentsLabel(listed()), count: formatNumber(listed().length) })}
            </Text>
            <If when={names()}>{(line) => <Text class="text-xs text-muted-foreground">{line()}</Text>}</If>
          </View>
          <View class="flex-row items-center gap-2">
            <Button testID="settings-tools-import-view" variant="outline" size="sm" onPress={() => open.update((value) => !value)}>
              {open() ? t("tools.import.hide") : t("tools.import.view")}
            </Button>
            <If when={importable().length > 0}>
              <Button testID="settings-tools-import-all" size="sm" disabled={busy() !== null} onPress={() => void run("all", importable().map((tool) => tool.key))}>
                <If when={busy() === "all"}>
                  <Spinner />
                </If>
                {t("tools.import.all")}
              </Button>
            </If>
          </View>
        </View>
      </If>
      <If when={open() && listed().length > 0}>
        <SettingsGroup testID="settings-tools-import-list">
          <Each of={listed()} key={(tool) => tool.key}>
            {(tool) => (
              <Row testID={`settings-tools-found-${tool().key}`}>
                <View class="flex-1 min-w-48 gap-0.5">
                  <Text class="text-sm text-foreground">{tool().name}</Text>
                  <View testID={`settings-tools-found-${tool().key}-line`}>
                    <Text class="text-xs text-muted-foreground">{foundLine(tool())}</Text>
                  </View>
                </View>
                <If when={tool().connection}>
                  {(connection) => (
                    <Button
                      testID={`settings-tools-found-${tool().key}-connect`}
                      variant="outline"
                      size="sm"
                      disabled={busy() !== null}
                      accessibilityLabel={t("tools.connect.title", { name: tool().name })}
                      onPress={() => props.onReview(tool().name, connection())}
                    >
                      {t("tools.connect.button")}
                    </Button>
                  )}
                </If>
                <If when={tool().status === "remote" ? tool().address : undefined}>
                  {(address) => (
                    <Button
                      testID={`settings-tools-found-${tool().key}-connect`}
                      variant="outline"
                      size="sm"
                      disabled={busy() !== null}
                      accessibilityLabel={t("tools.connect.title", { name: tool().name })}
                      onPress={() => props.onAddAddress(tool().name, address())}
                    >
                      {t("tools.connect.button")}
                    </Button>
                  )}
                </If>
                <If when={tool().status === "importable"}>
                  <Button
                    testID={`settings-tools-found-${tool().key}-import`}
                    variant="outline"
                    size="sm"
                    disabled={busy() !== null}
                    onPress={() => void run(tool().key, [tool().key])}
                  >
                    <If when={busy() === tool().key}>
                      <Spinner />
                    </If>
                    {t("tools.import.button")}
                  </Button>
                </If>
              </Row>
            )}
          </Each>
        </SettingsGroup>
      </If>
      <If when={outcome() !== null}>
        <View testID="settings-tools-import-outcome">
          <Text class="text-xs text-muted-foreground">
            {outcome()!.failed.length === 0
              ? t(plural("tools.import.done", outcome()!.imported), { count: formatNumber(outcome()!.imported) })
              : t("tools.import.partly", { count: formatNumber(outcome()!.imported), failed: outcome()!.failed.join(" ") })}
          </Text>
        </View>
      </If>
      <If when={thrown() !== null || scan.error() !== undefined}>
        <Text testID="settings-tools-import-error" class="text-xs text-destructive">
          {bridgeErrorText(thrown()?.error ?? scan.error())}
        </Text>
      </If>
    </View>
  );
}
