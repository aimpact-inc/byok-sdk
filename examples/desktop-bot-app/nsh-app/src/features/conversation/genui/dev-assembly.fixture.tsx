/** Test entry for the optional dev-ui assembly (#3405): valid leaves and a refused card beside neighbours and Inspector. */
import { effect, mount, signal, View, windowSize } from "nsh";
import { dropWidgetDetail, noteWindowWidth, openWidgetDetail, widgetDetail, widgetDetailInInspector } from "../../../store.ts";
import { Button } from "../../../ui/index.ts";
import { WidgetDetailPane } from "./Details.tsx";
import { DEV_CATALOG_ID, registerDevUiPlugin } from "./dev-assembly.tsx";
import { surfaceOf, widgetRow, type WidgetFixture } from "./fixtures.ts";
import { WidgetCard } from "./WidgetCard.tsx";

registerDevUiPlugin();
const BOT = "dev-fixture";

export const devWidget = (key: `w${number}`, component: string, props: Readonly<Record<string, unknown>>): WidgetFixture => ({
  kind: "widget",
  key,
  rev: 1,
  component,
  actions: {},
  surface: surfaceOf(key, 1, [{ id: "leaf", component, "@catalogId": DEV_CATALOG_ID, ...props }, { id: "root", component: "Card", child: "leaf" }]),
});

export const CODE = devWidget("w501", "CodeSample", { sourceCode: 'print("Build finished")', codeLanguage: "py" });
export const METRICS = devWidget("w502", "MetricCards", {
  compare: "Last 20 builds",
  stats: [
    { id: "build-time", label: "Build time", value: "4m 12s", detail: "Median", delta: "-18s", trend: "down", values: [270, 252] },
    { id: "pass-rate", label: "Tests passing", value: "98.4%", delta: "+0.6 pts", trend: "up" },
  ],
});
export const DETAILS = devWidget("w503", "StructuredDetails", {
  title: "Northwind support renewal",
  sections: [
    { id: "terms", label: "Terms", rows: [{ id: "term", label: "Term", value: "12 months", detail: "Starts 1 March", tags: ["auto-renews"] }] },
    { id: "risks", label: "Open questions", collapsed: true, rows: [{ id: "cap", label: "Price cap", detail: "Not stated", tags: ["legal", "blocking"] }] },
  ],
});

const CASES: Readonly<Record<string, readonly WidgetFixture[]>> = {
  code: [CODE],
  metrics: [METRICS],
  details: [DETAILS],
  neighbours: [
    devWidget("w601", "MetricCards", { stats: [{ id: "builds", label: "Builds", value: "12" }] }),
    devWidget("w602", "MetricCards", { stats: [{ id: "builds", label: "Builds", value: "12" }, { id: "builds", label: "Duplicate", value: "3" }] }),
    devWidget("w603", "StructuredDetails", { title: "Checklist", sections: [{ id: "s1", label: "Steps", rows: [{ id: "r1", label: "Build" }] }] }),
  ],
};

const selected = signal("");
const shown = (): readonly WidgetFixture[] => CASES[selected()] ?? [];
effect(() => noteWindowWidth(windowSize().width));

mount(() => (
  <View class="flex-1 bg-background p-4 gap-3">
    <View class="flex-row flex-wrap gap-1">
      <Each of={Object.keys(CASES)}>
        {(name) => (
          <Button testID={`show-${name()}`} size="sm" variant="ghost" onPress={() => { dropWidgetDetail(); selected.set(name()); }}>
            {name()}
          </Button>
        )}
      </Each>
    </View>
    <View class="flex-1 flex-row gap-3">
      <View testID="dev-cards" class="flex-1 gap-3">
        <Each of={shown()} key={(item) => item.key}>
          {(item) => <WidgetCard botId={BOT} item={item()} onAct={() => {}} onExpand={(restoreFocus, tab) => openWidgetDetail(BOT, "fixture-thread", item().key, tab, restoreFocus)} />}
        </Each>
      </View>
      <If when={widgetDetailInInspector() ? shown().find((item) => item.key === widgetDetail()?.itemKey) : undefined}>
        {(item) => <View testID="inspector" class="w-80 shrink-0"><WidgetDetailPane item={widgetRow(item())} /></View>}
      </If>
    </View>
  </View>
));
