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
} from "nsh-design";
import { Text } from "nsh-design/typography";
import { SAFE_AREA_TAB_CONTENT_BOTTOM_CLASS } from "../platform/safe-area.ts";
import type { MobileAppStore, UnifiedAsk } from "../state/store.ts";
import { ConnectionBanner } from "./ConnectionBanner.tsx";

export interface AsksScreenProps {
  store: MobileAppStore;
  onOpenAsk: (ask: UnifiedAsk) => void;
}

function askTitle(ask: UnifiedAsk): string {
  if (ask.kind === "question") return ask.prompt;
  return ask.summary;
}

function askKindLabel(ask: UnifiedAsk): string {
  if (ask.kind === "approval") return "Tool";
  if (ask.kind === "card") return "Confirm";
  return "Question";
}

function askStatusBadge(ask: UnifiedAsk, unconfirmed: string | null): { label: string; variant: "default" | "secondary" | "destructive" | "outline" } {
  if (unconfirmed) return { label: "Not confirmed", variant: "destructive" };
  if (ask.kind === "approval") {
    if (ask.status === "pending") return { label: "Waiting", variant: "default" };
    if (ask.status === "approved") return { label: "Approved", variant: "secondary" };
    if (ask.status === "rejected") return { label: "Rejected", variant: "outline" };
    return { label: "Resolved", variant: "secondary" };
  }
  if (ask.kind === "card") {
    if (ask.phase === "pending") return { label: "Waiting", variant: "default" };
    if (ask.phase === "rejected" || ask.phase === "cancelled") return { label: "Declined", variant: "outline" };
    if (ask.phase === "expired") return { label: "Expired", variant: "outline" };
    if (ask.phase === "failed") return { label: "Failed", variant: "outline" };
    if (ask.phase === "resolved") return { label: "Resolved", variant: "secondary" };
    return { label: "Confirmed", variant: "secondary" };
  }
  if (ask.answer !== undefined) return { label: "Answered", variant: "secondary" };
  if (ask.closed) return { label: "Closed", variant: "outline" };
  return { label: "Waiting", variant: "default" };
}

function isPending(ask: UnifiedAsk): boolean {
  if (ask.kind === "approval") return ask.status === "pending";
  if (ask.kind === "card") return ask.phase === "pending";
  return ask.answer === undefined && !ask.closed;
}

/** Pending & recent Asks list with pull-to-refresh and Host-authoritative badges. */
export function AsksScreen(props: AsksScreenProps) {
  const pendingItems = () => props.store.asks().filter(isPending);
  const resolvedItems = () => props.store.asks().filter((item) => !isPending(item));

  return (
    <Scroll
      testID="asks-scroll"
      class="flex-1 bg-background"
      contentClass={`px-4 pt-3 gap-4 ${SAFE_AREA_TAB_CONTENT_BOTTOM_CLASS}`}
      refreshing={props.store.refreshing()}
      onRefresh={() => void props.store.refresh()}
    >
      <ConnectionBanner store={props.store} />

      <If when={props.store.asks().length === 0}>
        <Empty testID="asks-empty" class="py-16">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Icon name="circle-check" size={24} class="text-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle>All caught up</EmptyTitle>
          </EmptyHeader>
        </Empty>
      </If>

      <If when={pendingItems().length > 0}>
        <View class="gap-2">
          <Text class="px-1 text-xs font-medium uppercase text-muted-foreground">
            Needs decision
          </Text>
          <Card size="xs">
            <CardContent class="p-0">
              <ItemGroup testID="asks-pending-list">
                <Each of={pendingItems()} key={(item) => item.key}>
                  {(item) => {
                    const ask = () => item();
                    const note = () => props.store.unconfirmedNote(ask().key);
                    const badge = () => askStatusBadge(ask(), note());
                    return (
                      <Item
                        testID={`ask-row-${ask().key}`}
                        onPress={() => props.onOpenAsk(ask())}
                      >
                        <ItemMedia variant="icon">
                          <Icon
                            name={ask().kind === "approval" ? "wrench" : ask().kind === "card" ? "shield" : "message-circle"}
                            class="text-muted-foreground"
                          />
                        </ItemMedia>
                        <ItemContent>
                          <ItemTitle>{askTitle(ask())}</ItemTitle>
                          <ItemDescription>{note() ?? askKindLabel(ask())}</ItemDescription>
                        </ItemContent>
                        <ItemActions>
                          <Badge variant={badge().variant}>{badge().label}</Badge>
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

      <If when={resolvedItems().length > 0}>
        <View class="gap-2">
          <Text class="px-1 text-xs font-medium uppercase text-muted-foreground">
            Resolved
          </Text>
          <Card size="xs">
            <CardContent class="p-0">
              <ItemGroup testID="asks-resolved-list">
                <Each of={resolvedItems()} key={(item) => item.key}>
                  {(item) => {
                    const ask = () => item();
                    const badge = () => askStatusBadge(ask(), null);
                    return (
                      <Item
                        testID={`ask-row-${ask().key}`}
                        onPress={() => props.onOpenAsk(ask())}
                      >
                        <ItemMedia variant="icon">
                          <Icon name="circle-check" class="text-muted-foreground" />
                        </ItemMedia>
                        <ItemContent>
                          <ItemTitle>{askTitle(ask())}</ItemTitle>
                          <ItemDescription>{askKindLabel(ask())}</ItemDescription>
                        </ItemContent>
                        <ItemActions>
                          <Badge variant={badge().variant}>{badge().label}</Badge>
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
