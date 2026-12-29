import { t } from "../../i18n.ts";
import { Text, View } from "nsh";

/**
 * The emoji the Bot put on an owner's message, in the Host's order (DESIGN.md §28). Reactions are the Bot's way of answering a
 * message without a reply; the owner sees them and has no control to add or take one away (owner 2026-12-05).
 */
export function BotReactions(props: { itemKey: string; reactions: readonly string[] }) {
  return (
    <If when={props.reactions.length > 0}>
      <View
        testID={`conv-reactions-${props.itemKey}`}
        accessible
        accessibilityLabel={t("conversation.reaction.fromBot", { reactions: props.reactions.join(" ") })}
        class="flex-row flex-wrap justify-end gap-1"
      >
        <Each of={[...props.reactions]} key={(emoji) => emoji}>
          {(emoji) => (
            <View class="h-6 px-1.5 items-center justify-center rounded-full bg-muted">
              <Text class="text-sm leading-none">{emoji()}</Text>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}
