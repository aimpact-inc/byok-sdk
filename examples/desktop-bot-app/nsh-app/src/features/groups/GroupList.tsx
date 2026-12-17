import { formatListTime, t, tCount } from "../../i18n.ts";
import { Text, View } from "nsh";
import { groupList, hostReady, openGroup, openGroupSheet, route, selectedGroupId } from "../../store.ts";
import { GroupDialog } from "./GroupDialog.tsx";
import { Button, Icon, Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "../../ui/index.ts";

/**
 * The sidebar's Groups (ADR-0080): boards of topics, under the Bot list, the most recently active first. `+` opens the
 * New Group dialog; a row shows its topics in the centre.
 */
export function GroupList() {
  const groups = () => groupList() ?? [];
  return (
    <View testID="group-list" role="navigation" accessibilityLabel={t("groups.title")} class="shrink-0 max-h-60 pb-2">
      <View class="flex-row items-center justify-between gap-2 pl-4 pr-3 pt-2 pb-1">
        <Text role="header" accessibilityLevel={2} class="text-xs font-medium text-muted-foreground">
          {t("groups.title")}
        </Text>
        <Button
          variant="ghost"
          testID="group-new"
          size="icon-sm"
          accessibilityLabel={t("groups.new")}
          disabled={!hostReady()}
          onPress={() => openGroupSheet({ mode: "new" })}
        >
          <Icon name="plus" />
        </Button>
      </View>
      <View role="list" accessibilityLabel={t("groups.title")} class="px-2 gap-0.5">
        <If when={groups().length > 0} else={<Text class="text-xs px-2 py-1 text-muted-foreground">{t("groups.empty")}</Text>}>
          <Each of={groups()} key={(group) => group.id}>
            {(group) => (
              <Item
                size="sm"
                testID={`group-row-${group().id}`}
                selected={route().mode === "bots" && selectedGroupId() === group().id}
                accessibilityLabel={t("groups.rowLabel", {
                  name: group().name,
                  topics: tCount("groups.topics", group().topics),
                  unread: group().unread ? t("groups.unread") : "",
                })}
                onPress={() => openGroup(group().id)}
                class="px-3 py-2"
              >
                <ItemMedia><Icon name="hash" class="size-5 text-muted-foreground" /></ItemMedia>
                <ItemContent class="gap-0.5">
                  <ItemTitle>{group().name}</ItemTitle>
                  <ItemDescription>{tCount("groups.topics", group().topics)}</ItemDescription>
                </ItemContent>
                <ItemActions>
                  <If when={group().unread}>
                    <View testID={`group-row-${group().id}-unread`} accessibilityElementsHidden class="size-2 rounded-full bg-status-unread" />
                  </If>
                  <If when={group().unread ? null : group().at}>
                    {(at) => <Text class="text-xs text-muted-foreground">{formatListTime(at())}</Text>}
                  </If>
                </ItemActions>
              </Item>
            )}
          </Each>
        </If>
      </View>
      <GroupDialog />
    </View>
  );
}
