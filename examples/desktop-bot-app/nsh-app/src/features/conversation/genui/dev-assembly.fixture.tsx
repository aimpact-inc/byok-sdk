/**
 * Test entry for the optional dev-ui assembly (#3405): each shared dev-ui leaf fixture a renderer can receive as a widget
 * card, chosen by its `show-<index>` button, and `show-neighbours`: a refused card between two that draw, beside the
 * Inspector. Imports `dev-assembly.tsx`, so it is left out of `nsh check` until `nsh.json` depends on dev-ui 0.8.0.
 */
import { effect, mount, signal, View, windowSize, type JSX } from "nsh";
import { DEV_LEAF_FIXTURES, type DevLeafFixture } from "../../../../../src/widgets/dev-leaf.fixtures.ts";
import { dropWidgetDetail, noteWindowWidth, openWidgetDetail, widgetDetail, widgetDetailInInspector } from "../../../store.ts";
import { Button } from "../../../ui/index.ts";
import { WidgetDetailPane } from "./Details.tsx";
import { DEV_CATALOG_ID, registerDevUiPlugin } from "./dev-assembly.tsx";
import { surfaceOf, widgetRow, type WidgetFixture } from "./fixtures.ts";
import { WidgetCard } from "./WidgetCard.tsx";

registerDevUiPlugin();

const BOT = "dev-fixture";

/** The fixtures a stored card can carry: the schema-only refusals never reach a renderer. */
export const DRAWN: readonly DevLeafFixture[] = DEV_LEAF_FIXTURES.filter((fixture) => fixture.drawn !== undefined);

/** A card whose root `Card` holds one dev-ui leaf, as the Host stores it. */
export function devWidget(key: `w${number}`, fixture: DevLeafFixture): WidgetFixture {
  return {
    kind: "widget",
    key,
    rev: 1,
    component: fixture.component,
    actions: {},
    surface: surfaceOf(key, 1, [
      { id: "leaf", component: fixture.component, "@catalogId": DEV_CATALOG_ID, ...fixture.props },
      { id: "root", component: "Card", child: "leaf" },
    ]),
  };
}

const named = (name: string): DevLeafFixture => {
  const fixture = DRAWN.find((each) => each.name === name);
  if (fixture === undefined) throw new Error(`No drawn dev-ui fixture is named ${name}`);
  return fixture;
};

/** A refused card between two that draw. */
export const NEIGHBOURS: readonly WidgetFixture[] = [
  devWidget("w601", named("metric cards, minimum")),
  devWidget("w602", named("metric cards repeating a metric id")),
  devWidget("w603", named("structured details of a contract renewal")),
];

const CASES: readonly (readonly WidgetFixture[])[] = [...DRAWN.map((fixture, index) => [devWidget(`w${500 + index}`, fixture)]), NEIGHBOURS];
const NEIGHBOURS_CASE = CASES.length - 1;

const selected = signal<number | undefined>(undefined);

function show(index: number): void {
  dropWidgetDetail();
  selected.set(index);
}

function Cards(props: { items: readonly WidgetFixture[] }): JSX.Element {
  return (
    <View testID="dev-cards" class="flex-1 gap-3">
      <Each of={props.items} key={(item) => item.key}>
        {(item) => (
          <WidgetCard
            botId={BOT}
            item={item()}
            onAct={() => {}}
            onExpand={(restoreFocus, tab) => openWidgetDetail(BOT, "fixture-thread", item().key, tab, restoreFocus)}
          />
        )}
      </Each>
    </View>
  );
}

/** The case on stage, as a list Each keys by: a new case mounts its own cards. */
const onStage = (): readonly number[] => {
  const index = selected();
  return index === undefined ? [] : [index];
};

const shown = (): readonly WidgetFixture[] => onStage().flatMap((index) => CASES[index] ?? []);

effect(() => noteWindowWidth(windowSize().width));

mount(() => (
  <View class="flex-1 bg-background p-4 gap-3">
    <View class="flex-row flex-wrap gap-1">
      <Each of={CASES.map((_, index) => index)}>
        {(index) => (
          <Button testID={`show-${index() === NEIGHBOURS_CASE ? "neighbours" : index()}`} size="sm" variant="ghost" onPress={() => show(index())}>
            {index() === NEIGHBOURS_CASE ? "neighbours" : String(index())}
          </Button>
        )}
      </Each>
    </View>
    <View class="flex-1 flex-row gap-3">
      <Each of={onStage()}>{(index) => <Cards items={CASES[index()] ?? []} />}</Each>
      <If when={widgetDetailInInspector() ? shown().find((item) => item.key === widgetDetail()?.itemKey) : undefined}>
        {(item) => (
          <View testID="inspector" class="w-80 shrink-0">
            <WidgetDetailPane item={widgetRow(item())} />
          </View>
        )}
      </If>
    </View>
  </View>
));
