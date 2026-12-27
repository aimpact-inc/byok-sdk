import { Text, View } from "nsh";
import { formatNumber, t } from "../../i18n.ts";
import { setTopicBudget } from "../../store.ts";
import type { TopicBudget } from "../../../../src/host/channels/view.ts";
import { createCommand } from "../conversation/command.ts";
import { Button, DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuSeparator, Icon } from "../../ui/index.ts";
import { cn } from "../../ui/index.ts";

/** The budgets a topic can take, in tokens; the menu also clears it. */
export const TOPIC_BUDGET_PRESETS = [100_000, 500_000, 1_000_000, 5_000_000] as const;

const compact = (value: number) => formatNumber(value, { notation: "compact", maximumFractionDigits: 1 });

/** Spend at or past 80 % of the limit: the Host asks the owner from here on. */
export const nearLimit = (budget: TopicBudget) => budget.spent * 5 >= budget.limit * 4;

/** `6万 / 50万`: the spend over the limit, both compact. */
export function budgetText(budget: TopicBudget): string {
  return t("channels.budgetUsed", { spent: compact(budget.spent), limit: compact(budget.limit) });
}

/** A topic's budget in its header: a gauge with the spend over the limit, and a menu of limits. */
export function TopicBudgetMenu(props: { topicId: string; budget: TopicBudget | null }) {
  const command = createCommand();
  const set = (budget: number | null) => void command.run(() => setTopicBudget(props.topicId, budget));
  const near = () => props.budget !== null && nearLimit(props.budget);
  return (
    <DropdownMenu
      testID="topic-budget-menu"
      align="end"
      trigger={
        <Button
          variant="ghost"
          size="sm"
          testID="topic-budget"
          disabled={command.busy()}
          accessibilityLabel={props.budget === null ? t("channels.budget") : t("channels.budgetLabel", { used: budgetText(props.budget) })}
        >
          <Icon name="gauge" class={cn(near() ? "text-warning" : "text-muted-foreground")} />
          <If when={props.budget}>
            {(budget) => (
              <Text testID="topic-budget-used" class={cn("text-xs tabular-nums", near() ? "text-warning" : "text-muted-foreground")}>
                {budgetText(budget())}
              </Text>
            )}
          </If>
        </Button>
      }
    >
      <Each of={[...TOPIC_BUDGET_PRESETS]} key={(limit) => String(limit)}>
        {(limit) => (
          <DropdownMenuCheckboxItem
            testID={`topic-budget-${limit()}`}
            indicator="radio"
            checked={props.budget?.limit === limit()}
            onSelect={() => set(limit())}
          >
            {compact(limit())}
          </DropdownMenuCheckboxItem>
        )}
      </Each>
      <DropdownMenuSeparator />
      <DropdownMenuCheckboxItem testID="topic-budget-none" indicator="radio" checked={props.budget === null} onSelect={() => set(null)}>
        {t("channels.budgetNone")}
      </DropdownMenuCheckboxItem>
    </DropdownMenu>
  );
}

/** A topic row's budget: the gauge and the spend over the limit, warning-coloured near the limit. */
export function TopicBudgetChip(props: { testID: string; budget: TopicBudget }) {
  const near = () => nearLimit(props.budget);
  return (
    <View testID={props.testID} class="flex-row items-center gap-1">
      <Icon name="gauge" class={cn("size-3.5", near() ? "text-warning" : "text-muted-foreground")} />
      <Text class={cn("text-xs tabular-nums", near() ? "text-warning" : "text-muted-foreground")}>{budgetText(props.budget)}</Text>
    </View>
  );
}
