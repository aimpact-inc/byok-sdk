import { DEV_CATALOG_ID, devCatalog, type DevCatalogOptions } from "dev-ui/catalog";
import { Text, View, type JSX } from "nsh";
import type { ComponentFallbackProps, TsxLeafCatalogImplementation, TsxLeafRenderer } from "nsh-gen-ui";
import { MODEL_TEXT, MUTED_TEXT } from "nsh-gen-ui/standard";
import type { SelectComponent } from "nsh-gen-ui/select";
import type { RoleLocale } from "../../../../../src/host/conversation/catalog.ts";
import { copyText } from "../../../components/copy-button.tsx";
import { lookup } from "../../../i18n.ts";
import type { DataCell, DataTableModel } from "./data.ts";
import { registerGenUiDomainPlugin, unregisterGenUiDomainPlugin, type GenUiDomainUiPlugin } from "./domain-plugin.ts";

/**
 * Single optional NSH UI dev-ui assembly (#3405): the ONLY module under `nsh-app/src/features/conversation/genui/`
 * that imports `dev-ui`. `App.tsx` turns it on with `registerDevUiPlugin()` beside the Host's `withDevAssembly` in
 * `extensions/host.ts`; a fork drops both calls to omit dev-ui.
 *
 * Every dev-ui block shows its source note and never a verified badge. `dev-ui`'s own catalog renderers enforce the
 * schema and cross-field rules and throw on invalid props, which routes that block alone to `devFallback`.
 */

export { DEV_CATALOG_ID };

const say = (locale: RoleLocale, key: string): string => lookup(key, { locale });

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

/** Recognized dev-ui leaves: bounded transcript card heights and locale label keys. */
const DEV_COMPONENT_INFO = {
  CodeSample: { height: "h-64", labelKey: "genui.dev.component.CodeSample" },
  MetricCards: { height: "h-48", labelKey: "genui.dev.component.MetricCards" },
  StructuredDetails: { height: "h-72", labelKey: "genui.dev.component.StructuredDetails" },
} as const satisfies Record<string, { readonly height: string; readonly labelKey: string }>;

type DevComponentName = keyof typeof DEV_COMPONENT_INFO;

const devName = (component: SelectComponent): DevComponentName | null =>
  component["@catalogId"] === DEV_CATALOG_ID && Object.hasOwn(DEV_COMPONENT_INFO, component.component)
    ? (component.component as DevComponentName)
    : null;

function componentName(componentType: string, locale: RoleLocale): string {
  return Object.hasOwn(DEV_COMPONENT_INFO, componentType)
    ? say(locale, DEV_COMPONENT_INFO[componentType as DevComponentName].labelKey)
    : say(locale, "report.block.unknown");
}

function SourceNote(props: { testID: string; locale: RoleLocale }): JSX.Element {
  return (
    <Text testID={props.testID} class={`text-xs ${MUTED_TEXT}`}>
      {say(props.locale, "genui.dev.source")}
    </Text>
  );
}

/** Wraps each dev-ui leaf with its source note; dev-ui's own guards throw on invalid props, hitting `devFallback`. */
function devLeafCatalog(locale: RoleLocale): TsxLeafCatalogImplementation {
  const base = devCatalog(devCatalogOptions(locale));
  const components: Record<string, TsxLeafRenderer> = {};
  for (const [componentType, render] of Object.entries(base.components)) {
    components[componentType] = (ctx) => (
      <View class="gap-1">
        {render(ctx)}
        <SourceNote testID={`${ctx.testID}-source`} locale={locale} />
      </View>
    );
  }
  return { definition: base.definition, components };
}

/** One dev-ui block that could not be drawn: its title and the notice, so neighbouring cards and the Inspector stay. */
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
 * A dev-ui block's Data tables, for the Data tab, CSV, and print. Every cell is text (never a verified `value`) and
 * each table carries its source note.
 */
function devTables(name: DevComponentName, component: SelectComponent, locale: RoleLocale): readonly DataTableModel[] {
  const provenance = say(locale, "genui.dev.source");
  switch (name) {
    case "MetricCards": {
      const label = componentName("MetricCards", locale);
      const compare = text(component.compare);
      return [
        {
          title: compare === "" ? label : `${label} · ${compare}`,
          header: [
            { text: say(locale, "genui.dev.column.metric") },
            { text: say(locale, "widget.column.value"), numeric: true },
            { text: say(locale, "genui.dev.column.change"), numeric: true },
            { text: say(locale, "widget.column.detail"), wide: true },
          ],
          rows: records(component.stats).map((stat) => [
            { text: text(stat.label) },
            { text: text(stat.value), numeric: true },
            { text: text(stat.delta), numeric: true },
            { text: text(stat.detail), wide: true },
          ]),
          provenance,
        },
      ];
    }
    case "StructuredDetails":
      return [
        {
          title: text(component.title) || componentName("StructuredDetails", locale),
          header: [
            { text: say(locale, "genui.dev.column.section") },
            { text: say(locale, "genui.dev.column.item") },
            { text: say(locale, "widget.column.value") },
            { text: say(locale, "widget.column.detail"), wide: true },
            { text: say(locale, "genui.dev.column.tags") },
          ],
          rows: records(component.sections).flatMap((section) =>
            records(section.rows).map((row) => [
              { text: text(section.label) },
              { text: text(row.label) },
              { text: text(row.value) },
              { text: text(row.detail), wide: true },
              { text: (Array.isArray(row.tags) ? row.tags : []).filter((tag): tag is string => typeof tag === "string").join(", ") },
            ]),
          ),
          provenance,
        },
      ];
    case "CodeSample":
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
  matches: (component) => devName(component) !== null,
  bodyHeight: (component) => {
    const name = devName(component);
    return name === null ? undefined : DEV_COMPONENT_INFO[name].height;
  },
  componentLabel: (component, locale) => {
    const name = devName(component);
    return name === null ? undefined : say(locale, DEV_COMPONENT_INFO[name].labelKey);
  },
  tablesOf: (component, _content, locale) => {
    const name = devName(component);
    return name === null ? null : devTables(name, component, locale);
  },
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
