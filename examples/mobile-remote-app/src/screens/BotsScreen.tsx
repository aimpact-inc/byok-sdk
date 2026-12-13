import { Scroll, View } from "nsh";
import {
  Badge,
  Card,
  CardContent,
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Icon,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
  StatusIcon,
  type StatusTone,
} from "nsh-design";
import { Text } from "nsh-design/typography";
import type { PhoneBoardView } from "@byok-sdk/example-desktop-bot-app/phone-contract";
import { SAFE_AREA_TAB_CONTENT_BOTTOM_CLASS } from "../platform/safe-area.ts";
import type { MobileAppStore } from "../state/store.ts";
import { ConnectionBanner } from "./ConnectionBanner.tsx";

export interface BotsScreenProps {
  store: MobileAppStore;
  onOpenThread: (botId: string, threadId: string, title: string) => void;
}

type BotEntry = PhoneBoardView["bots"][number];

function botTone(bot: BotEntry): StatusTone {
  if (bot.pendingApprovals > 0 || bot.state === "waiting" || bot.state === "runtime_unavailable") return "warning";
  if (bot.state === "working" || bot.state === "profile_updating") return "info";
  if (bot.state === "idle") return "success";
  return "muted";
}

function botSubtitle(bot: BotEntry): string {
  if (bot.last && (bot.last.kind === "input" || bot.last.kind === "reply")) return bot.last.text;
  return bot.role;
}

/** Bots & active threads list (`board.view`, `status`) with pull-to-refresh. */
export function BotsScreen(props: BotsScreenProps) {
  const bots = () => (props.store.board()?.bots ?? []).filter((bot) => !bot.archived);
  const activeThreads = () =>
    (props.store.board()?.groups ?? []).flatMap((group) => group.threads);

  const botNameById = (botId: string): string =>
    bots().find((bot) => bot.id === botId)?.name ?? botId;

  return (
    <Scroll
      testID="bots-scroll"
      class="flex-1 bg-background"
      contentClass={`px-4 pt-3 gap-4 ${SAFE_AREA_TAB_CONTENT_BOTTOM_CLASS}`}
      refreshing={props.store.refreshing()}
      onRefresh={() => void props.store.refresh()}
    >
      <ConnectionBanner store={props.store} />

      <If when={props.store.hostState() !== null && props.store.connectionState() === "ready"}>
        <View
          testID="host-status-row"
          class="flex-row items-center justify-between rounded-xl border border-border bg-card px-3.5 py-2.5"
        >
          <View class="flex-row items-center gap-2">
            <StatusIcon tone="success" />
            <Text class="text-sm font-medium text-foreground">
              {props.store.board()?.deviceName ?? "Host"}
            </Text>
          </View>
          <Badge variant="secondary">
            {props.store.hostState()!.state}
          </Badge>
        </View>
      </If>

      <If when={bots().length === 0}>
        <Empty testID="bots-empty" class="py-16">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Icon name="bot" size={24} class="text-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle>No bots yet</EmptyTitle>
          </EmptyHeader>
        </Empty>
      </If>

      <If when={bots().length > 0}>
        <View class="gap-2">
          <Text class="px-1 text-xs font-medium uppercase text-muted-foreground">
            Bots
          </Text>
          <Card size="xs">
            <CardContent class="p-0">
              <ItemGroup testID="bots-list">
                <Each of={bots()} key={(bot) => bot.id}>
                  {(bot) => (
                    <Item
                      testID={`bot-row-${bot().id}`}
                      onPress={() => props.onOpenThread(bot().id, bot().mainThreadId, bot().name)}
                    >
                      <ItemMedia variant="icon">
                        <StatusIcon tone={botTone(bot())} />
                      </ItemMedia>
                      <ItemContent>
                        <ItemTitle>{bot().name}</ItemTitle>
                        <ItemDescription>{botSubtitle(bot())}</ItemDescription>
                      </ItemContent>
                      <ItemActions>
                        <If when={bot().pendingApprovals > 0}>
                          <Badge variant="default">{String(bot().pendingApprovals)}</Badge>
                        </If>
                        <Icon name="chevron-right" class="text-muted-foreground" />
                      </ItemActions>
                    </Item>
                  )}
                </Each>
              </ItemGroup>
            </CardContent>
          </Card>
        </View>
      </If>

      <If when={activeThreads().length > 0}>
        <View class="gap-2">
          <Text class="px-1 text-xs font-medium uppercase text-muted-foreground">
            Active threads
          </Text>
          <Card size="xs">
            <CardContent class="p-0">
              <ItemGroup testID="threads-list">
                <Each of={activeThreads()} key={(thread) => `${thread.botId}:${thread.id}`}>
                  {(thread) => {
                    const label = () => thread().title ?? botNameById(thread().botId);
                    return (
                      <Item
                        testID={`thread-row-${thread().id}`}
                        onPress={() => props.onOpenThread(thread().botId, thread().id, label())}
                      >
                        <ItemMedia variant="icon">
                          <Icon name="message-square" class="text-muted-foreground" />
                        </ItemMedia>
                        <ItemContent>
                          <ItemTitle>{label()}</ItemTitle>
                          <ItemDescription>{botNameById(thread().botId)}</ItemDescription>
                        </ItemContent>
                        <ItemActions>
                          <If when={thread().status === "needs_you"}>
                            <Badge variant="default">Needs you</Badge>
                          </If>
                          <If when={thread().status === "working"}>
                            <Badge variant="secondary">Working</Badge>
                          </If>
                          <Icon name="chevron-right" class="text-muted-foreground" />
                        </ItemActions>
                      </Item>
                    );
                  }}
                </Each>
              </ItemGroup>
            </CardContent>
          </Card>
        </View>
      </If>
    </Scroll>
  );
}
