import { formatListTime, t } from "../../i18n.ts";
import { Text, View } from "nsh";
import { bridgeErrorText } from "../../statusCopy.ts";
import { botAutonomy, reloadBotAutonomy, selectedBotAutonomy } from "../../store.ts";
import type { SuggestionView } from "../../../../src/host/autonomy/view.ts";
import { scheduleText } from "./schedule.ts";
import { Button, Card, ItemSeparator } from "../../ui/index.ts";

/**
 * The Threads tab's Suggested (#2713): what the Bot would have done while it observed (Act on its own off, in Edit Bot),
 * newest first, in one card. Drawn only while there are any, or when the read failed.
 */
export function SuggestedGroup() {
  const failure = () => {
    const error = botAutonomy.error();
    return error === undefined ? null : bridgeErrorText(error);
  };
  const rows = () => selectedBotAutonomy()?.suggested ?? [];
  return (
    <If
      when={failure()}
      else={
        <If when={rows().length > 0}>
          <View testID="threads-suggested" class="gap-1.5">
            <Text role="header" accessibilityLevel={3} class="text-xs font-semibold text-muted-foreground">
              {t("autonomy.suggested")}
            </Text>
            <Card size="xs" class="p-0 gap-0">
              <View role="list" accessibilityLabel={t("autonomy.suggested")}>
                <Each of={rows()} key={(row) => row.id}>
                  {(row) => (
                    <View>
                      <If when={rows()[0]?.id !== row().id}>
                        <ItemSeparator />
                      </If>
                      <View testID={`threads-suggested-${row().id}`} class="gap-0.5 px-3 py-2.5">
                        <Text class="text-sm text-foreground">{suggestionText(row())}</Text>
                        <Text class="text-xs text-muted-foreground">{formatListTime(row().at)}</Text>
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            </Card>
          </View>
        </If>
      }
    >
      {(message) => (
        <View role="alert" testID="threads-suggested-error" class="flex-row items-center gap-3">
          <Text class="text-sm text-destructive flex-1">{t("autonomy.unavailable", { error: message() })}</Text>
          <Button testID="threads-suggested-retry" variant="outline" size="sm" loading={botAutonomy.loading()} onPress={reloadBotAutonomy}>
            {t("common.retry")}
          </Button>
        </View>
      )}
    </If>
  );
}

/** One suggestion in words, from the frozen action's fields. */
export function suggestionText(row: SuggestionView): string {
  switch (row.action) {
    case "create_routine":
      return t("autonomy.createRoutine", { prompt: row.prompt.split("\n")[0]!, schedule: scheduleText(row.schedule) });
    case "open_thread":
      return t("autonomy.openThread", { title: row.title });
  }
}
