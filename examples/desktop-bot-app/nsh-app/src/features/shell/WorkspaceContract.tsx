import { resource, Text, View, type JSX } from "nsh";
import type { BotView } from "../../../../src/host/conversation/view.ts";
import { bridge } from "../../bridge.ts";
import { formatNumber, t, tCount } from "../../i18n.ts";
import { botLibrary, hostReady, openThread, selectedBotThreads, stateHintCount } from "../../store.ts";
import { threadName } from "../threads/copy.ts";
import { Badge, Card, Icon, type IconName, cn, focusRing, motion } from "../../ui/index.ts";
import {
  buildWorkspaceContract,
  type WorkspaceConfirmableAction,
  type WorkspaceInputItem,
  type WorkspaceInputOrigin,
} from "./workspaceContract.ts";

const INPUT_META: Readonly<Record<WorkspaceInputOrigin, { readonly icon: IconName; readonly labelKey: string }>> = {
  watch: { icon: "eye", labelKey: "workspaceContract.inputs.watches" },
  routine: { icon: "clock", labelKey: "workspaceContract.inputs.routines" },
};

function SectionHeading(props: { text: string }) {
  return (
    <Text role="header" accessibilityLevel={3} class="text-xs font-semibold text-muted-foreground">
      {props.text}
    </Text>
  );
}

function InputSubgroup(props: { botId: string; origin: WorkspaceInputOrigin; items: readonly WorkspaceInputItem[] }) {
  const meta = () => INPUT_META[props.origin];
  const groupName = () => t(meta().labelKey);
  return (
    <If when={props.items.length > 0}>
      <View testID={`workspace-contract-inputs-${props.origin}s`} class="gap-1">
        <View class="flex-row items-center justify-between gap-2 px-1">
          <Text class="text-xs font-medium text-muted-foreground">{groupName()}</Text>
          <Text class="text-xs text-muted-foreground">{formatNumber(props.items.length)}</Text>
        </View>
        <View class="gap-0.5">
          <Each of={props.items} key={(item) => item.threadId}>
            {(item) => {
              const title = () => threadName({ title: item().title });
              return (
                <View
                  testID={`workspace-contract-input-${item().threadId}`}
                  accessible
                  role="button"
                  focusable
                  accessibilityLabel={t("workspaceContract.inputs.openThread", { kind: groupName(), title: title() })}
                  onPress={() => openThread(props.botId, item().threadId)}
                  class={cn("min-h-8 flex-row items-center gap-2 rounded-md px-2 py-1 hover:bg-accent active:bg-accent", motion.color, focusRing)}
                >
                  <Icon name={meta().icon} class="size-3.5 text-muted-foreground" />
                  <Text class="min-w-0 flex-1 text-sm text-foreground truncate">{title()}</Text>
                </View>
              );
            }}
          </Each>
        </View>
      </View>
    </If>
  );
}

function actionLabel(action: WorkspaceConfirmableAction): string {
  if (action.labelKey !== undefined) return t(action.labelKey);
  if (action.kind === "toolset") return t("workspaceContract.capabilities.action.toolset", { name: action.name });
  if (action.kind === "skill") return t("workspaceContract.capabilities.action.skill", { name: action.name });
  return action.name;
}

/**
 * Read-only Profile › Workspace contract view (ADR-052 / ADR-057 / ADR-058 / ADR-059):
 * organizes the Bot's workspace as `Inputs -> Capabilities -> Outputs`, strictly without settings switches,
 * persona/role text, Host-local file paths, secret values, or extra `watch.view` / `routine.list` calls.
 */
export function WorkspaceContract(props: { bot: BotView; children?: JSX.Element }) {
  const resourcesRead = resource(
    () => (hostReady() && !props.bot.archived ? { botId: props.bot.id, tick: stateHintCount() } : false),
    async (source) => {
      try {
        const view = await bridge.call("bot.resources", { botId: source.botId });
        return { botId: source.botId, view: view && typeof view === "object" ? view : null };
      } catch {
        return { botId: source.botId, view: null };
      }
    },
  );

  const connectorsRead = resource(
    () => (hostReady() && !props.bot.archived ? { botId: props.bot.id, tick: stateHintCount() } : false),
    async (source) => {
      try {
        const view = await bridge.call("bot.connectors", { botId: source.botId });
        return { botId: source.botId, view: view && typeof view === "object" ? view : null };
      } catch {
        return { botId: source.botId, view: null };
      }
    },
  );

  const contract = () => {
    const threads = selectedBotThreads();
    const res = resourcesRead();
    const conn = connectorsRead();
    const lib = botLibrary();
    return buildWorkspaceContract({
      bot: props.bot,
      threadGroups: threads !== undefined && threads.botId === props.bot.id ? threads.groups : [],
      resourcesView: res !== undefined && res.botId === props.bot.id ? res.view : null,
      connectorsView: conn !== undefined && conn.botId === props.bot.id ? conn.view : null,
      library: lib !== undefined && lib.botId === props.bot.id ? lib.library : null,
    });
  };

  const hasInputs = () => {
    const { watches, routines } = contract().inputs;
    return watches.length > 0 || routines.length > 0;
  };

  const outputsSummary = () => {
    const outputs = contract().outputs;
    return outputs.artifacts > 0
      ? t("workspaceContract.outputs.summary", {
        reports: tCount("workspaceContract.outputs.reports", outputs.reports),
        widgets: tCount("workspaceContract.outputs.widgets", outputs.widgets),
      })
      : t("workspaceContract.outputs.emptySummary");
  };

  return (
    <View testID="workspace-contract" role="region" accessibilityLabel={t("workspaceContract.region")} class="gap-4">
      <View testID="workspace-contract-inputs" class="gap-2">
        <SectionHeading text={t("workspaceContract.inputs.title")} />
        <Card size="xs" class="gap-2">
          <If
            when={hasInputs()}
            else={<Text testID="workspace-contract-inputs-empty" class="text-xs text-muted-foreground">{t("workspaceContract.inputs.empty")}</Text>}
          >
            <InputSubgroup botId={props.bot.id} origin="watch" items={contract().inputs.watches} />
            <InputSubgroup botId={props.bot.id} origin="routine" items={contract().inputs.routines} />
          </If>
        </Card>
      </View>

      <View testID="workspace-contract-capabilities" class="gap-2">
        <SectionHeading text={t("workspaceContract.capabilities.title")} />
        <Card size="xs" class="gap-3">
          <View testID="workspace-contract-resources" class="gap-1.5">
            <Text class="text-xs font-medium text-muted-foreground">{t("workspaceContract.capabilities.resources")}</Text>
            <If
              when={contract().capabilities.resourcesSupported !== false}
              else={
                <Text testID="workspace-contract-resources-unsupported" class="text-xs text-muted-foreground">
                  {t("workspaceContract.capabilities.resourcesUnsupported")}
                </Text>
              }
            >
              <If
                when={contract().capabilities.resources.length > 0}
                else={
                  <Text testID="workspace-contract-resources-empty" class="text-xs text-muted-foreground">
                    {t("workspaceContract.capabilities.resourcesEmpty")}
                  </Text>
                }
              >
                <View class="gap-1.5">
                  <Each of={contract().capabilities.resources} key={(item) => item.id}>
                    {(item) => (
                      <View testID={`workspace-contract-resource-${item().id}`} class="flex-row items-center gap-2">
                        <Icon name={item().kind === "file" ? "file-text" : "folder-open"} class="size-3.5 text-muted-foreground" />
                        <Text class="min-w-0 flex-1 text-sm text-foreground truncate">{item().name}</Text>
                        <Badge variant="outline">
                          <Text class="text-xs font-medium leading-none text-foreground">
                            {t(`workspaceContract.capabilities.kind.${item().kind}`)}
                          </Text>
                        </Badge>
                        <Badge variant="secondary">
                          <Text class="text-xs font-medium leading-none text-secondary-foreground">
                            {t(`workspaceContract.capabilities.access.${item().access}`)}
                          </Text>
                        </Badge>
                        <If when={!item().available}>
                          <Badge testID={`workspace-contract-resource-${item().id}-unavailable`} variant="warning">
                            <Text class="text-xs font-medium leading-none text-warning">
                              {t("workspaceContract.capabilities.unavailable")}
                            </Text>
                          </Badge>
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </If>
          </View>

          <View testID="workspace-contract-actions" class="gap-1.5">
            <Text class="text-xs font-medium text-muted-foreground">{t("workspaceContract.capabilities.actions")}</Text>
            <If
              when={contract().capabilities.confirmableActions.length > 0}
              else={
                <Text testID="workspace-contract-actions-empty" class="text-xs text-muted-foreground">
                  {t("workspaceContract.capabilities.actionsEmpty")}
                </Text>
              }
            >
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={contract().capabilities.confirmableActions} key={(action) => action.id}>
                  {(action) => (
                    <Badge testID={`workspace-contract-action-${action().id}`} variant="secondary">
                      <Text class="text-xs font-medium leading-none text-secondary-foreground">
                        {actionLabel(action())}
                      </Text>
                    </Badge>
                  )}
                </Each>
              </View>
            </If>
          </View>
        </Card>
      </View>

      <View testID="workspace-contract-outputs" class="gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <SectionHeading text={t("workspaceContract.outputs.title")} />
          <Text testID="workspace-contract-outputs-summary" class="text-xs text-muted-foreground">
            {outputsSummary()}
          </Text>
        </View>
        {props.children}
      </View>
    </View>
  );
}
