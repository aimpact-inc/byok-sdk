/**
 * Test entry for plugin tool results in the conversation (`chat.toolview`, #3406): the pilots' fixture results as the
 * Host sends them, chosen by `show-<case>`. `pilots`: each result with its card; `neighbours`: a refused result and one
 * whose leaf cannot be drawn between two cards; `uninstalled`: the pilots' results once their plugins are gone.
 */
import { mount, signal, View } from "nsh";
import renewalsCases from "../../../../../plugins/contract-renewals/fixtures/tools/renewals/renewals_due.json";
import equityCases from "../../../../../plugins/cn-equity-research-local/fixtures/tools/equity-data/compute_dcf_valuation.json";
import { Button } from "../../../ui/index.ts";
import { DEV_CATALOG_ID, registerDevUiPlugin } from "./dev-assembly.tsx";
import { surfaceOf } from "./fixtures.ts";
import { ToolviewRow, type ToolviewShape } from "./Toolview.tsx";

registerDevUiPlugin();

const BOT = "toolview-fixture";

interface FixtureResult {
  readonly content: readonly { readonly type: string; readonly text: string }[];
  readonly structuredContent: { readonly widgetSpec: Readonly<Record<string, unknown>> };
}

const resultsOf = (file: { readonly cases: readonly { readonly result: FixtureResult }[] }) => file.cases.map((each) => each.result);

/** The renewals plugin's fixture results, then the local equity plugin's, as the pilots' MCP servers return them. */
export const RENEWALS = resultsOf(renewalsCases as { cases: { result: FixtureResult }[] });
export const EQUITY = resultsOf(equityCases as { cases: { result: FixtureResult }[] });

const RENEWALS_SLOT = "local.creator.contract-renewals/renewals-card";
const EQUITY_SLOT = "local.creator.cn-equity-research/dcf-card";

/** A result the Host kept, with the card it drew while the slot was active, as `board.view` carries it. */
function toolview(
  key: `v${number}`,
  slotBindingId: string,
  source: string,
  result: FixtureResult,
  card: "drawn" | "refused" | "gone",
): ToolviewShape {
  const props = result.structuredContent.widgetSpec;
  const component = String(props.component);
  const item = { kind: "toolview" as const, key, slotBindingId, source, text: result.content.map((each) => each.text).join("\n") };
  if (card === "gone") return item;
  if (card === "refused") return { ...item, card: null };
  return {
    ...item,
    card: {
      component,
      surface: surfaceOf(key, 1, [
        { id: "root", component: "Card", child: "leaf" },
        { ...props, id: "leaf", component, "@catalogId": DEV_CATALOG_ID },
      ]),
    },
  };
}

const pilots = (card: "drawn" | "gone"): readonly ToolviewShape[] => [
  ...RENEWALS.map((result, index) => toolview(`v${index + 1}`, RENEWALS_SLOT, "Contract renewals", result, card)),
  ...EQUITY.map((result, index) => toolview(`v${RENEWALS.length + index + 1}`, EQUITY_SLOT, "A股财报核验与估值工作台", result, card)),
];

const [good] = RENEWALS;
if (good === undefined) throw new Error("The renewals pilot has no fixture result");
const spec = good.structuredContent.widgetSpec as { readonly sections: readonly { readonly rows: readonly unknown[] }[] };
/** Its rows twice: a row id repeats, which the leaf refuses to draw. */
const repeated: FixtureResult = {
  ...good,
  structuredContent: { widgetSpec: { ...spec, sections: spec.sections.map((section) => ({ ...section, rows: [...section.rows, ...section.rows] })) } },
};

/** A refused result and a leaf that cannot be drawn, between two cards. */
export const NEIGHBOURS: readonly ToolviewShape[] = [
  toolview("v11", RENEWALS_SLOT, "Contract renewals", good, "drawn"),
  toolview("v12", RENEWALS_SLOT, "Contract renewals", repeated, "refused"),
  toolview("v13", RENEWALS_SLOT, "Contract renewals", repeated, "drawn"),
  toolview("v14", RENEWALS_SLOT, "Contract renewals", good, "drawn"),
];

const CASES: Readonly<Record<string, readonly ToolviewShape[]>> = {
  pilots: pilots("drawn"),
  neighbours: NEIGHBOURS,
  uninstalled: pilots("gone"),
};

const selected = signal<string | undefined>(undefined);
const onStage = (): readonly string[] => {
  const name = selected();
  return name === undefined ? [] : [name];
};

mount(() => (
  <View class="flex-1 bg-background p-4 gap-3">
    <View class="flex-row gap-1">
      <Each of={Object.keys(CASES)}>
        {(name) => (
          <Button testID={`show-${name()}`} size="sm" variant="ghost" onPress={() => selected.set(name())}>
            {name()}
          </Button>
        )}
      </Each>
    </View>
    <Each of={onStage()} key={(name) => name}>
      {(name) => (
        <View testID={`case-${name()}`} class="flex-1 gap-3">
          <Each of={CASES[name()] ?? []} key={(item) => item.key}>
            {(item) => <ToolviewRow botId={BOT} item={item} />}
          </Each>
        </View>
      )}
    </Each>
  </View>
));
