import { formatListTime, t, tCount } from "../../i18n.ts";
import { Text, View } from "nsh";
import { channelList, hostReady, openChannel, openChannelSheet, route, selectedChannelId } from "../../store.ts";
import { ChannelDialog } from "./ChannelDialog.tsx";
import { Button, Icon, Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "../../ui/index.ts";

/**
 * The sidebar's Channels (ADR-0080): boards of topics, under the Bot list, the most recently active first. `+` opens the
 * New Channel dialog; a row shows its topics in the centre.
 */
export function ChannelList() {
  const channels = () => channelList() ?? [];
  return (
    <View testID="channel-list" role="navigation" accessibilityLabel={t("channels.title")} class="shrink-0 max-h-60 pb-2">
      <View class="flex-row items-center justify-between gap-2 pl-4 pr-3 pt-2 pb-1">
        <Text role="header" accessibilityLevel={2} class="text-xs font-medium text-muted-foreground">
          {t("channels.title")}
        </Text>
        <Button
          variant="ghost"
          testID="channel-new"
          size="icon-sm"
          accessibilityLabel={t("channels.new")}
          disabled={!hostReady()}
          onPress={() => openChannelSheet({ mode: "new" })}
        >
          <Icon name="plus" />
        </Button>
      </View>
      <View role="list" accessibilityLabel={t("channels.title")} class="px-2 gap-0.5">
        <If when={channels().length > 0} else={<Text class="text-xs px-2 py-1 text-muted-foreground">{t("channels.empty")}</Text>}>
          <Each of={channels()} key={(channel) => channel.id}>
            {(channel) => (
              <Item
                size="sm"
                testID={`channel-row-${channel().id}`}
                selected={route().mode === "bots" && selectedChannelId() === channel().id}
                accessibilityLabel={t("channels.rowLabel", {
                  name: channel().name,
                  topics: tCount("channels.topics", channel().topics),
                  unread: channel().unread ? t("channels.unread") : "",
                })}
                onPress={() => openChannel(channel().id)}
                class="px-3 py-2"
              >
                <ItemMedia><Icon name="hash" class="size-5 text-muted-foreground" /></ItemMedia>
                <ItemContent class="gap-0.5">
                  <ItemTitle>{channel().name}</ItemTitle>
                  <ItemDescription>{tCount("channels.topics", channel().topics)}</ItemDescription>
                </ItemContent>
                <ItemActions>
                  <If when={channel().unread}>
                    <View testID={`channel-row-${channel().id}-unread`} accessibilityElementsHidden class="size-2 rounded-full bg-status-unread" />
                  </If>
                  <If when={channel().unread ? null : channel().at}>
                    {(at) => <Text class="text-xs text-muted-foreground">{formatListTime(at())}</Text>}
                  </If>
                </ItemActions>
              </Item>
            )}
          </Each>
        </If>
      </View>
      <ChannelDialog />
    </View>
  );
}
