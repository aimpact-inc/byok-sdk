import { devCatalog, type DevCatalogOptions } from "dev-ui/catalog";
import { Text, View, type JSX } from "nsh";
import type { ComponentFallbackProps, TsxLeafCatalogImplementation, TsxLeafComponentContext, TsxLeafRenderer } from "nsh-gen-ui";
import { MODEL_TEXT, MUTED_TEXT } from "nsh-gen-ui/standard";
import type { SelectComponent } from "nsh-gen-ui/select";
import type { RoleLocale } from "../../../../../src/host/conversation/catalog.ts";
import {
  CODE_SAMPLE_EXCERPT_CHARACTERS,
  codeSampleLimit,
  DEV_CATALOG_ID,
  devLeafIssues,
  readDevLeaf,
  type DevLeafIssue,
} from "../../../../../src/widgets/dev-leaf.ts";
import { copyText } from "../../../components/copy-button.tsx";
import { formatNumber, lookup } from "../../../i18n.ts";
import type { DataCell, DataTableModel } from "./data.ts";
import { registerGenUiDomainPlugin, unregisterGenUiDomainPlugin, type GenUiDomainUiPlugin } from "./domain-plugin.ts";

/**
 * Single optional NSH UI dev-ui assembly (#3405, leaf catalog proposal §3.3): the ONLY module under
 * `nsh-app/src/features/conversation/genui/` that imports `dev-ui`. A build without dev-ui never imports this file, as a
 * no-finance build never imports `finance-assembly.tsx`; `App.tsx` opts in with `registerDevUiPlugin()`, beside the
 * Host's `withDevAssembly` in `extensions/host.ts`.
 *
 * Until `nsh.json` depends on dev-ui 0.8.0, `tsconfig.json` leaves this file and its test files out of `nsh check`, and
 * its test is named `dev-assembly.suite.tsx` so that `nsh test`, which runs every `*.test.tsx`, does not run it.
 *
 * Every dev-ui block shows that its data came from a plugin and never shows a verified mark: dev-ui leaves bind no
 * snapshot (proposal §3.2 item 2). Before a leaf draws, it re-checks the rules the Host pre-check applied
 * (`src/widgets/dev-leaf.ts`), so a block that breaks one shows this block's notice and nothing else changes.
 */

export { DEV_CATALOG_ID };

const say = (locale: RoleLocale, key: string, args?: Record<string, string>): string => lookup(key, { ...args, locale });

/** The words dev-ui's leaves show, from the app's locale files (dev-ui 0.8.0 `DevCatalogOptions`). */
function devCatalogOptions(locale: RoleLocale): DevCatalogOptions {
  return {
    sampleLabel: say(locale, "genui.dev.sample"),
    copy: {
      label: say(locale, "ui.copy.copy"),
      copied: say(locale, "ui.copy.copied"),
      failed: say(locale, "ui.copy.failed"),
      // dev-ui shows its failed label when the write throws.
      write: async (text) => {
        if ((await copyText(text)) === "failed") throw new Error("The clipboard refused the text");
      },
    },
  };
}

/** Card body heights inside a scrollable action card, so a long sample or list never stretches the conversation. */
const DEV_HEIGHTS: Readonly<Record<string, string>> = {
  CodeSample: "h-64",
  MetricCards: "h-48",
  StructuredDetails: "h-72",
};

const isDev = (component: SelectComponent): boolean => component["@catalogId"] === DEV_CATALOG_ID;

/** The component's own name for the reader, when the block carries no title. */
function componentName(componentType: string, locale: RoleLocale): string {
  const key = `genui.dev.component.${componentType}`;
  const name = say(locale, key);
  return name === `${locale}.${key}` ? say(locale, "report.block.unknown") : name;
}

/** Where and why a leaf was refused, without its content: the renderer's diagnostic for this block. */
const refusal = (componentType: string, issues: readonly DevLeafIssue[]): Error =>
  new Error(`${componentType} not drawn: ${issues.map((issue) => `${issue.pointer || "/"} ${issue.reason}`).join("; ")}`);

function SourceNote(props: { testID: string; locale: RoleLocale }): JSX.Element {
  return (
    <Text testID={props.testID} class={`text-xs ${MUTED_TEXT}`}>
      {say(props.locale, "genui.dev.source")}
    </Text>
  );
}

/** A stored `CodeSample` over the cap (proposal §3.5): its first characters as plain text, and why the rest is not shown. */
function CodeSummary(props: { ctx: TsxLeafComponentContext; excerpt: string; characters: number; locale: RoleLocale }): JSX.Element {
  const { ctx, locale } = props;
  return (
    <View testID={`${ctx.testID}-summary`} class="gap-2 rounded-lg bg-ai-narrative p-3">
      <Text class="text-xs font-medium text-ai-narrative-foreground">{say(locale, "genui.dev.sample")}</Text>
      <Text testID={`${ctx.testID}-excerpt`} class={`font-mono text-xs ${MODEL_TEXT}`}>
        {props.excerpt}
      </Text>
      <Text testID={`${ctx.testID}-length`} class={`text-xs ${MUTED_TEXT}`}>
        {say(locale, "genui.dev.codeSummary", {
          shown: formatNumber(CODE_SAMPLE_EXCERPT_CHARACTERS),
          total: formatNumber(props.characters),
        })}
      </Text>
    </View>
  );
}

/**
 * dev-ui's catalog, each leaf behind the rules both sides share. A refused leaf throws, which shows `devFallback` for this
 * block alone; dev-ui's own guards throw the same way.
 */
function devLeafCatalog(locale: RoleLocale): TsxLeafCatalogImplementation {
  const base = devCatalog(devCatalogOptions(locale));
  const cap = codeSampleLimit(base.definition);
  const components: Record<string, TsxLeafRenderer> = {};
  for (const [componentType, render] of Object.entries(base.components)) {
    components[componentType] = (ctx) => {
      const reading = readDevLeaf(componentType, ctx.props, cap);
      if (reading.kind === "notice") throw refusal(componentType, reading.issues);
      return (
        <View class="gap-1">
          {reading.kind === "summary" ? (
            <CodeSummary ctx={ctx} excerpt={reading.excerpt} characters={reading.characters} locale={locale} />
          ) : (
            render(ctx)
          )}
          <SourceNote testID={`${ctx.testID}-source`} locale={locale} />
        </View>
      );
    };
  }
  return { definition: base.definition, components };
}

/** One dev-ui block that could not be drawn: its title and the notice, so the cards around it and the Inspector stay. */
function devFallback(payload: ComponentFallbackProps, locale: RoleLocale): JSX.Element {
  const title = typeof payload.props.title === "string" && payload.props.title !== "" ? payload.props.title : undefined;
  return (
    <View testID={`${payload.testId}-fallback`} class="gap-1 rounded-xl border border-border bg-card p-4">
      <Text testID={`${payload.testId}-fallback-title`} class={`text-sm font-semibold ${title === undefined ? "text-foreground" : MODEL_TEXT}`}>
        {title ?? componentName(payload.componentType, locale)}
      </Text>
      <Text class={`text-xs ${MUTED_TEXT}`}>{`✕ ${say(locale, "report.block.notDrawn")}`}</Text>
    </View>
  );
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const records = (value: unknown): readonly Readonly<Record<string, unknown>>[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is Readonly<Record<string, unknown>> => typeof entry === "object" && entry !== null && !Array.isArray(entry))
    : [];

/**
 * A dev-ui block's Data tables, for the Data tab, the CSV and print. Every cell is text: a plugin's figure is never a
 * verified number, so no cell carries `value`. Each table names its source, and a block a shared rule refuses keeps its
 * notice instead of rows.
 */
function devTables(component: SelectComponent, locale: RoleLocale): readonly DataTableModel[] {
  const provenance = say(locale, "genui.dev.source");
  const refused = devLeafIssues(component.component, component).length > 0;
  const table = (title: string, header: readonly DataCell[], rows: readonly (readonly DataCell[])[]): DataTableModel => ({
    title,
    header,
    rows: refused ? [] : rows,
    provenance,
    ...(refused ? { emptyMessage: `✕ ${say(locale, "report.block.notDrawn")}` } : {}),
  });
  switch (component.component) {
    case "MetricCards": {
      const name = componentName("MetricCards", locale);
      const compare = text(component.compare);
      return [
        table(
          compare === "" ? name : `${name} · ${compare}`,
          [
            { text: say(locale, "genui.dev.column.metric") },
            { text: say(locale, "widget.column.value"), numeric: true },
            { text: say(locale, "genui.dev.column.change"), numeric: true },
            { text: say(locale, "widget.column.detail"), wide: true },
          ],
          records(component.stats).map((stat) => [
            { text: text(stat.label) },
            { text: text(stat.value), numeric: true },
            { text: text(stat.delta), numeric: true },
            { text: text(stat.detail), wide: true },
          ]),
        ),
      ];
    }
    case "StructuredDetails":
      return [
        table(
          text(component.title) || componentName("StructuredDetails", locale),
          [
            { text: say(locale, "genui.dev.column.section") },
            { text: say(locale, "genui.dev.column.item") },
            { text: say(locale, "widget.column.value") },
            { text: say(locale, "widget.column.detail"), wide: true },
            { text: say(locale, "genui.dev.column.tags") },
          ],
          records(component.sections).flatMap((section) =>
            records(section.rows).map((row) => [
              { text: text(section.label) },
              { text: text(row.label) },
              { text: text(row.value) },
              { text: text(row.detail), wide: true },
              { text: (Array.isArray(row.tags) ? row.tags : []).filter((tag): tag is string => typeof tag === "string").join(", ") },
            ]),
          ),
        ),
      ];
    default:
      // A code sample is not tabular data.
      return [];
  }
}

export const DEV_UI_PLUGIN: GenUiDomainUiPlugin = {
  catalogId: DEV_CATALOG_ID,
  createCatalog({ locale, wrap }) {
    const base = devLeafCatalog(locale);
    return wrap ? wrap(base) : base;
  },
  renderFallback: (payload, locale) => devFallback(payload, locale),
  matches: isDev,
  bodyHeight: (component) => (isDev(component) ? DEV_HEIGHTS[component.component] : undefined),
  componentLabel: (component, locale) => (isDev(component) ? componentName(component.component, locale) : undefined),
  tablesOf: (component, _content, locale) => (isDev(component) ? devTables(component, locale) : null),
  // dev-ui leaves bind no snapshot, so no block has a data date.
  asOfDate: () => undefined,
};

/** Enables the optional dev-ui catalog in `nsh-app`'s gen-ui renderer, Data tab, and export. */
export function registerDevUiPlugin(): void {
  registerGenUiDomainPlugin(DEV_UI_PLUGIN);
}

/** Disables the optional dev-ui catalog (for testing builds without it). */
export function unregisterDevUiPlugin(): void {
  unregisterGenUiDomainPlugin(DEV_CATALOG_ID);
}
