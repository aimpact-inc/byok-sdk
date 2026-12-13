import { Scroll, signal, View } from "nsh";
import { Badge, Card, CardContent, CardHeader, CardTitle, Icon, Spinner } from "nsh-design";
import { Text } from "nsh-design/typography";
import { SAFE_AREA_BOTTOM_CLASS } from "../platform/safe-area.ts";
import type { MobileAppStore } from "../state/store.ts";

export interface ReportScreenProps {
  store: MobileAppStore;
  botId: string;
  itemKey: string;
  title: string;
}

/**
 * Phone report summary (`PhoneReportRead`): renders `rev`, `summary.{blockCount, readyBlockCount,
 * degradedBlockCount, asOf}`, and `items[].ref` (`<bindingName>@<digest>`) only.
 * Receives no report surface or spec.
 */
export function ReportScreen(props: ReportScreenProps) {
  const loading = signal(true);
  const reportKey = () => `${props.botId}:${props.itemKey}`;
  const report = () => props.store.reports()[reportKey()] ?? null;

  void props.store.loadReport(props.botId, props.itemKey).finally(() => loading.set(false));

  return (
    <Scroll
      testID="report-screen"
      class="flex-1 bg-background"
      contentClass={`px-4 pt-3 pb-8 gap-4 ${SAFE_AREA_BOTTOM_CLASS}`}
    >
      <If when={loading() && report() === null}>
        <View class="items-center py-12">
          <Spinner />
        </View>
      </If>

      <If when={report() !== null}>
        {() => {
          const data = () => report()!;
          return (
            <Card testID="report-summary-card">
              <CardHeader>
                <View class="flex-row items-center justify-between gap-2">
                  <Badge variant="secondary">{`Revision ${data().rev}`}</Badge>
                  <If when={data().summary.asOf !== null}>
                    <Text class="text-xs text-muted-foreground">{`As of ${data().summary.asOf}`}</Text>
                  </If>
                </View>
                <CardTitle>{props.title}</CardTitle>
              </CardHeader>
              <CardContent class="gap-3">
                <View class="flex-row items-center gap-2">
                  <Icon name="file-check" size={16} class="text-primary" />
                  <Text testID="report-block-counts" class="text-sm font-medium text-foreground">
                    {`${data().summary.readyBlockCount} of ${data().summary.blockCount} blocks ready`}
                    {data().summary.degradedBlockCount > 0
                      ? `, ${data().summary.degradedBlockCount} degraded`
                      : ""}
                  </Text>
                </View>

                <If when={data().items.length > 0}>
                  <View class="gap-1.5 rounded-lg border border-border bg-muted p-3">
                    <Each of={data().items} key={(entry) => entry.ref}>
                      {(entry) => (
                        <Text class="font-mono text-xs text-foreground">{entry().ref}</Text>
                      )}
                    </Each>
                  </View>
                </If>
              </CardContent>
            </Card>
          );
        }}
      </If>
    </Scroll>
  );
}
