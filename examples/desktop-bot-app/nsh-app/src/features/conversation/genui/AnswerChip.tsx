import { cleanup, Text, View, type ViewRef } from "nsh";
import { cn, focusRing, Icon, motion, type IconName } from "../../../ui/index.ts";
import type { RestoreFocus } from "./WidgetCard.tsx";

/**
 * An answer's one object in the conversation (ADR-0090, DESIGN.md §22): a report or a Turn's brief as one quiet row of
 * fixed height under the Bot's reply, with its title and one line of facts. A press opens it in the right panel (a
 * `Sheet` in a narrow window); the evidence itself never shows in the conversation. One the Host cannot show stays,
 * says why in its facts line, and does not open.
 */
export function AnswerChip(props: {
  testID: string;
  icon: IconName;
  title: string;
  facts: string;
  accessibilityLabel: string;
  disabled?: boolean;
  onOpen: (restoreFocus: RestoreFocus) => void;
}) {
  let opener: ViewRef | undefined;
  cleanup(() => {
    opener = undefined;
  });
  const restoreFocus: RestoreFocus = () => opener?.focus();
  return (
    <View testID={props.testID} class="w-full max-w-xl">
      <View
        testID={`${props.testID}-open`}
        ref={(node) => {
          opener = node;
        }}
        accessible
        role="button"
        focusable={!props.disabled}
        accessibilityLabel={props.accessibilityLabel}
        accessibilityState={{ disabled: props.disabled === true }}
        onPress={() => {
          if (!props.disabled) props.onOpen(restoreFocus);
        }}
        class={cn(
          "h-14 w-full flex-row items-center gap-3 rounded-lg border border-border bg-card px-3",
          props.disabled ? "opacity-60" : "hover:bg-accent active:opacity-80",
          motion.color,
          focusRing,
        )}
      >
        <View class="size-8 items-center justify-center rounded-md bg-muted" accessibilityElementsHidden>
          <Icon name={props.icon} class="text-muted-foreground" />
        </View>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text testID={`${props.testID}-title`} class="text-sm font-semibold text-card-foreground truncate">{props.title}</Text>
          <Text testID={`${props.testID}-facts`} class="text-xs text-muted-foreground truncate">{props.facts}</Text>
        </View>
        <View accessibilityElementsHidden>
          <Icon name="chevron-right" class="text-muted-foreground" />
        </View>
      </View>
    </View>
  );
}
