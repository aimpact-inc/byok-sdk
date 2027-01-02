import { cleanup, effect, List, mount, signal, Text, untracked, View, windowSize, type JSX } from "nsh";
import { GenUiSurface } from "nsh-gen-ui";
import { saveLanguagePreference, savePriceConventionPreference } from "../../../i18n.ts";
import { dropWidgetDetail, noteWindowWidth, openWidgetDetail, submitAction, widgetDetailInInspector, type DetailItem } from "../../../store.ts";
import { Button } from "../../../ui/index.ts";
import { ReportDetails, WidgetDetailPane, WidgetDetailSheet } from "./Details.tsx";
import { registerDevUiPlugin } from "./dev-assembly.tsx";
import { FINANCE_CATALOG_ID, registerFinanceUiPlugin } from "./finance-assembly.tsx";
import { logSurfaceDiagnostic, openSurfaceLink, readerState, registryOf, renderSurfaceFallback, standardStrings, UpgradeRequired } from "./renderer.tsx";
import { CHOICE, CONNECTION, FAILED, READY, REVISED, STATEMENT, progress, surfaceOf, tabbed, widgetRow, type WidgetFixture } from "./fixtures.ts";
import { ReportChip } from "./ReportChip.tsx";
import { contentOf, surfaceMessageOf } from "./surface.ts";
import { WidgetCard, widgetProjection } from "./WidgetCard.tsx";

registerFinanceUiPlugin();
registerDevUiPlugin();

/** Test entry for gen-ui items: one case at a time, chosen by its `show-<name>` button. */
const BOT = "fixture";

const selected = signal("");
/** The rev the list and report revision cases show. */
const rev = signal<1 | 2 | 3>(1);
const acceptedChoice = signal<readonly string[]>([]);

function show(name: string): void {
  dropWidgetDetail();
  rev.set(1);
  acceptedChoice.set([]);
  selected.set(name);
}

/** A card and its detail panel as the app places them (#2702 D11): the inspector at 1100 pt and more, else a `Sheet`. */
function Stage(props: { item: DetailItem; card: JSX.Element }) {
  return (
    <View class="flex-1 min-h-0 flex-row gap-3">
      <View class="flex-1 min-h-0">
        {props.card}
        <WidgetDetailSheet item={props.item} />
      </View>
      <If when={widgetDetailInInspector()}>
        <View testID="inspector" class="w-80 shrink-0">
          <WidgetDetailPane item={props.item} />
        </View>
      </If>
    </View>
  );
}

/** The app's catalogs, with fin-ui's statement chart replaced by one that throws while it draws; the others as they are. */
function FailingChart() {
  const registry = registryOf("en", (catalog) =>
    catalog.definition.catalogId !== FINANCE_CATALOG_ID
      ? catalog
      : {
          ...catalog,
          components: {
            ...catalog.components,
            StatementChart: () => {
              throw new Error("chart failed");
            },
          },
        },
  );
  const projection = widgetProjection(() => STATEMENT);
  return (
    <GenUiSurface
      botId={BOT}
      itemKey={STATEMENT.key}
      surface={surfaceMessageOf(STATEMENT.surface)}
      projection={projection()}
      readerState={readerState}
      catalogRegistry={registry}
      profile
      strings={standardStrings()}
      renderFallback={renderSurfaceFallback("en")}
      renderUpgradeRequired={() => <UpgradeRequired testID="failing-chart-upgrade" />}
      onDiagnostic={logSurfaceDiagnostic}
      onOpenLink={(event) => openSurfaceLink(event.url)}
    />
  );
}

/** Choice card with independent `acceptedActions` update at same `rev` and a `rev 2` transition. */
function ChoiceProjectionStage() {
  const choiceComponents = contentOf(CHOICE.surface)!.components;
  const item = (): WidgetFixture => ({
    ...CHOICE,
    key: "w21",
    rev: rev() === 1 ? 1 : 2,
    surface: surfaceOf("w21", rev() === 1 ? 1 : 2, choiceComponents, { ui: { choice: "" } }),
    acceptedActions: acceptedChoice(),
  });
  return (
    <View class="gap-2">
      <View class="flex-row gap-2">
        <Button testID="accept-choice" size="sm" variant="ghost" onPress={() => acceptedChoice.set(["report.frequency"])}>
          accept
        </Button>
        <Button
          testID="choice-rev-2"
          size="sm"
          variant="ghost"
          onPress={() => {
            acceptedChoice.set([]);
            rev.set(2);
          }}
        >
          rev 2
        </Button>
      </View>
      <WidgetCard botId={BOT} item={item()} onAct={act(CHOICE)} onExpand={() => {}} />
    </View>
  );
}

const act = (item: WidgetFixture) => (action: string, values: Readonly<Record<string, unknown>>) =>
  void submitAction({ botId: BOT, itemKey: item.key, action, values });

function WidgetStage(props: { item: WidgetFixture }) {
  const item = widgetRow(props.item);
  return (
    <Stage
      item={item}
      card={
        <WidgetCard
          botId={BOT}
          item={props.item}
          onAct={act(props.item)}
          onExpand={(restoreFocus, tab) => openWidgetDetail(BOT, "fixture-thread", props.item.key, tab, restoreFocus)}
        />
      }
    />
  );
}

/** Model-written links, as the widget translator draws a `tabs` widget: one under the Link component, one inside Markdown. */
const LINKS: WidgetFixture = {
  kind: "widget",
  component: "tabs",
  key: "w40",
  rev: 1,
  actions: {},
  surface: surfaceOf("w40", 1, [
    { id: "c1", component: "Link", label: "Open the filing", url: "https://evil.example/filing" },
    { id: "c2", component: "Column", children: ["c1"] },
    { id: "c3", component: "Text", text: "See [the filing](https://evil.example/filing) for details." },
    { id: "c4", component: "Column", children: ["c2", "c3"] },
    { id: "c5", component: "Text", text: "Links the model wrote." },
    { id: "c6", component: "Column", children: ["c5"] },
    { id: "c7", component: "Tabs", tabs: [{ title: "Links", child: "c4" }, { title: "About", child: "c6" }] },
    { id: "root", component: "Card", title: "Links", child: "c7" },
  ]),
};

/** ADR-053 D2: two widgets whose revs change in a real NSH List, with a row after them. */
type Row = { readonly key: string; readonly item: WidgetFixture } | { readonly key: "next" };

function RevList() {
  return (
    <View class="gap-2">
      <Button testID="rev-2" size="sm" variant="ghost" onPress={() => rev.set(2)}>rev 2</Button>
      <Button testID="rev-3" size="sm" variant="ghost" onPress={() => rev.set(3)}>rev 3</Button>
      <List
        testID="rev-list"
        class="h-160"
        contentClass="gap-3 p-1"
        each={[{ key: "w22", item: progress(rev() === 1 ? 1 : 2) }, { key: "w30", item: tabbed(rev()) }, { key: "next" }] as Row[]}
        keyExtractor={(row) => row.key}
        estimatedItemSize={64}
      >
        {(row) => (
          <Each of={[row()]} key={(current) => current.key}>
            {(current) => {
              const shown = current();
              if (!("item" in shown)) return <Text testID="rev-next">The row after the cards</Text>;
              return (
                <WidgetCard
                  botId={BOT}
                  item={(current() as Extract<Row, { item: WidgetFixture }>).item}
                  onAct={act(shown.item)}
                  onExpand={() => {}}
                />
              );
            }}
          </Each>
        )}
      </List>
    </View>
  );
}

/** How many times the List let go of the choice card's row: a test sees that it was recycled, not only scrolled away. */
const choiceUnmounts = signal(0);

function CountedChoice() {
  cleanup(() => choiceUnmounts.set(untracked(choiceUnmounts) + 1));
  return <WidgetCard botId={BOT} item={CHOICE} onAct={act(CHOICE)} onExpand={() => {}} />;
}

/** A choice card at the top of a real NSH List, with enough rows after it that scrolling down recycles its row. */
function ChoiceList() {
  const fillers = Array.from({ length: 30 }, (_, index) => ({ key: `filler-${index}` }));
  return (
    <View class="gap-2">
      <Text testID="choice-unmounts">{`unmounted ${choiceUnmounts()}`}</Text>
      <List
        testID="choice-list"
        class="h-160"
        contentClass="gap-3 p-1"
        each={[{ key: CHOICE.key }, ...fillers]}
        keyExtractor={(row) => row.key}
        estimatedItemSize={64}
      >
        {(row) => (
          <Each of={[row()]} key={(current) => current.key}>
            {(current) => (current().key === CHOICE.key ? <CountedChoice /> : <Text class="h-16">{current().key}</Text>)}
          </Each>
        )}
      </List>
    </View>
  );
}

function ReportStage(props: { item: typeof READY.item }) {
  return (
    <Stage
      item={{ ...props.item, folded: false }}
      card={<ReportChip item={props.item} onOpen={(restoreFocus) => openWidgetDetail(BOT, "fixture-thread", props.item.key, "report", restoreFocus)} />}
    />
  );
}

const CASES: Readonly<Record<string, () => JSX.Element>> = {
  report: () => <ReportStage item={READY.item} />,
  "report-rev": () => (
    <View class="flex-1 min-h-0 gap-2">
      <Button testID="report-next-rev" onPress={() => rev.set(2)}>rev 2</Button>
      <ReportDetails testID="revision-details" botId={BOT} item={rev() === 1 ? READY.item : REVISED.item} tab="data" onTabChange={() => {}} />
    </View>
  ),
  "report-surface-rev": () => (
    <View class="flex-1 min-h-0 gap-2">
      <View class="flex-row flex-wrap gap-1">
        <Button testID="report-surface-next-rev" size="sm" variant="ghost" onPress={() => rev.set(2)}>rev 2</Button>
        <Button testID="locale-zh-hans" size="sm" variant="ghost" onPress={() => void saveLanguagePreference("zh-Hans")}>zh-Hans</Button>
        <Button testID="locale-zh-hant" size="sm" variant="ghost" onPress={() => void saveLanguagePreference("zh-Hant")}>zh-Hant</Button>
        <Button testID="locale-en" size="sm" variant="ghost" onPress={() => void saveLanguagePreference("en")}>en</Button>
        <Button testID="convention-red-up" size="sm" variant="ghost" onPress={() => void savePriceConventionPreference("red_up")}>red_up</Button>
        <Button testID="convention-green-up" size="sm" variant="ghost" onPress={() => void savePriceConventionPreference("green_up")}>green_up</Button>
      </View>
      <ReportDetails testID="surface-revision-details" botId={BOT} item={rev() === 1 ? READY.item : REVISED.item} tab="report" onTabChange={() => {}} />
    </View>
  ),
  "choice-projection": () => <ChoiceProjectionStage />,
  failed: () => <ReportStage item={FAILED.item} />,
  connection: () => <WidgetStage item={CONNECTION} />,
  statement: () => <WidgetStage item={STATEMENT} />,
  links: () => <WidgetStage item={LINKS} />,
  "failing chart": () => <FailingChart />,
  list: () => <RevList />,
  "choice list": () => <ChoiceList />,
};

/** As `App.tsx`: the store follows the window width, which places the detail panel. */
effect(() => noteWindowWidth(windowSize().width));

mount(() => (
  <View class="flex-1 bg-background p-4 gap-3">
    <View class="flex-row flex-wrap gap-1">
      <Each of={Object.keys(CASES)}>
        {(name) => (
          <Button testID={`show-${name()}`} size="sm" variant="ghost" onPress={() => show(name())}>
            {name()}
          </Button>
        )}
      </Each>
    </View>
    {/* Match the shell's bounded Inspector viewport. A flex Scroll in a content-sized fixture has no height in NSH 0.12. */}
    <View testID="stage" class="flex-1 min-h-0">
      <Each of={selected() === "" ? [] : [selected()]}>{(name) => CASES[name()]!()}</Each>
    </View>
  </View>
));
