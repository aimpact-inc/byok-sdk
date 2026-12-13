import { Text, View } from "nsh";
import { formatAgo, t } from "../../i18n.ts";
import { Icon } from "../../ui/index.ts";
import { cn } from "../../ui/index.ts";

/** How long until `at`, as a thread row writes a time ("12m", "2h", "3d"). */
export const timeLeft = (at: number, now: number = Date.now()): string => formatAgo(now, at);

/**
 * A decision's two facts under its question (ADR-0082): whether the choice can be undone (a lock when it cannot), and,
 * when it expires, a clock with the time left. The option it falls back to carries the same clock on its button.
 */
export function ChoiceMeta(props: { testID: string; undoable: boolean; expiresAt?: number; defaultLabel?: string }) {
  return (
    <View class="flex-row flex-wrap items-center gap-3">
      <View
        testID={`${props.testID}-undo`}
        accessible
        accessibilityLabel={props.undoable ? t("choice.undoable") : t("choice.final")}
        class="flex-row items-center gap-1"
      >
        <Icon name={props.undoable ? "history" : "lock"} class={cn("size-3.5", props.undoable ? "text-muted-foreground" : "text-warning")} />
        <Text class={cn("text-xs", props.undoable ? "text-muted-foreground" : "text-warning")}>
          {props.undoable ? t("choice.undoable") : t("choice.final")}
        </Text>
      </View>
      <If when={props.expiresAt}>
        {(at) => (
          <View
            testID={`${props.testID}-expires`}
            accessible
            accessibilityLabel={t("choice.expiresLabel", { time: timeLeft(at()), option: props.defaultLabel ?? "" })}
            class="flex-row items-center gap-1"
          >
            <Icon name="clock" class="size-3.5 text-muted-foreground" />
            <Text class="text-xs text-muted-foreground tabular-nums">{timeLeft(at())}</Text>
          </View>
        )}
      </If>
    </View>
  );
}
