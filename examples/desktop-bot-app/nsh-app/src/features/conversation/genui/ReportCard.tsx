import { cleanup, Text, View, type ViewRef } from "nsh";
import { t } from "../../../i18n.ts";
import { driveSavedFor, selectedBotId } from "../../../store.ts";
import { Button, Card, CardHeader, Icon, Separator } from "../../../ui/index.ts";
import { reportCard } from "./reports.ts";
import type { ReportShape } from "./surface.ts";
import type { RestoreFocus } from "./WidgetCard.tsx";

/** Opens the report's full view, with the way to give the focus back to the card's Open report button. */
export type OpenReport = (restoreFocus: RestoreFocus) => void;

/**
 * A report in the transcript (ADR-056 D8, DESIGN.md §22): its summary envelope as a card of one total height in every
 * state and rev, so a retry never moves the rows below it (ADR-053 D2). No narrative and no chart: Open report shows
 * the report. A report the Host placed without an envelope keeps the frame, says it can't be shown, and cannot be opened.
 */
export function ReportCard(props: { item: ReportShape; onOpen: OpenReport }) {
  const model = () => reportCard(props.item);
  const key = () => props.item.key;
  let opener: ViewRef | undefined;
  cleanup(() => {
    opener = undefined;
  });
  const restoreFocus: RestoreFocus = () => opener?.focus();
  const inDrive = () => {
    const botId = selectedBotId();
    return botId !== null && driveSavedFor(botId, key()) !== undefined;
  };
  return (
    <Card size="sm" testID={`report-${key()}`} class="w-full max-w-xl">
      <CardHeader>
        <View class="h-5">
          <Text role="header" accessibilityLevel={2} class="text-sm font-semibold text-card-foreground truncate">
            {model().title}
          </Text>
        </View>
        <View class="h-4">
          <Text testID={`report-${key()}-subtitle`} class="text-xs text-muted-foreground truncate">{model().subtitle}</Text>
        </View>
      </CardHeader>
      <View testID={`report-${key()}-body`} class="h-9 gap-1">
        <If
          when={model().state === "ready"}
          else={
            <View class="h-4">
              <Text testID={`report-${key()}-unavailable`} class="text-xs text-muted-foreground truncate">{t("report.unavailable.body")}</Text>
            </View>
          }
        >
          <View class="h-4">
            <Text testID={`report-${key()}-counts`} accessibilityLabel={model().countsLabel} class="text-xs text-muted-foreground truncate">
              {model().counts}
            </Text>
          </View>
          <View class="h-4">
            <Text testID={`report-${key()}-as-of`} class="text-xs text-muted-foreground truncate">{model().asOf}</Text>
          </View>
        </If>
      </View>
      <View testID={`report-${key()}-notice`} accessibilityLiveRegion="polite" class="h-4">
        <Text class="text-xs text-muted-foreground truncate">{model().hint}</Text>
      </View>
      <View class="gap-1.5">
        <Separator />
        <View class="h-6 flex-row items-center justify-between">
          <If when={inDrive()} else={<View />}>
            <View testID={`report-${key()}-in-drive`} class="flex-row items-center gap-1">
              <Icon name="cloud-check" class="size-3.5 text-muted-foreground" />
              <Text class="text-xs text-muted-foreground">{t("drive.inDrive")}</Text>
            </View>
          </If>
          <Button
            testID={`report-${key()}-open`}
            variant="ghost"
            size="sm"
            accessibilityLabel={t("report.openNamed", { title: model().title })}
            disabled={model().state === "unavailable"}
            ref={(node) => {
              opener = node;
            }}
            onPress={() => props.onOpen(restoreFocus)}
          >
            {t("report.open")}
          </Button>
        </View>
      </View>
    </Card>
  );
}
