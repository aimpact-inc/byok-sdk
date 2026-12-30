import {
  FIN_UI_LIMITS, FINANCE_COMPONENTS, validateSnapshot as validateFinanceSnapshot,
  type FigureChipSnapshot, type FinanceComponent, type FinanceSnapshotMap,
} from '@aimpact-inc/fin-ui-spec';
import {
  CATALOG_COMPONENTS, catalogComponentOf, FINANCE_CATALOG_ID, FINANCE_NUMBER_UNITS, financeAdapters,
  subjectCodeExemption, type CatalogComponent, type EvidenceNumber,
} from '@aimpact-inc/fin-ui-spec/adapters';
import { FINANCE_CATALOG } from '@aimpact-inc/fin-ui-spec/catalog';
import { createNumberComparator } from '@aimpact-inc/gen-ui-host';
import type { JsonValue } from '@byok-sdk/wire';
import { z } from 'zod';
import {
  buildWidgetCatalog, DATA_TABLE_WIDGET_COMPONENT, snapshotWidgetCommon, unique, widgetIdentifier,
  type Catalog, type ModelArgs, type WidgetDomainAssembly,
} from '../../widgets/spec.ts';
import { pointerOf, refuseWidget } from '../../widgets/validate.ts';
import { dataTableSourceRegistry, hostStoreOutlet, widgetIdOf } from '../reports/defaults.ts';
import type { ReportDomainAdapter, ReportExtensions, ReportGenUiConfig, ReportSourceRegistry } from '../reports/extensions.ts';
import type { HostStore } from '../store/store.ts';
import { createGenUiRuntime, type GenUiRuntime } from './config.ts';
import { createSeriesPeriodExemption } from './series-period-exemption.ts';

/**
 * Single optional Host finance assembly (#3216): the ONLY Host module that imports `@aimpact-inc/fin-ui-spec`.
 *
 * A no-finance desktop build never imports this file and therefore loads zero `fin-ui` / `@aimpact-inc/fin-ui-spec`
 * modules while retaining full `dynamic_report.v2` `DataTable`, pure narrative, patching, and export support.
 * Finance-enabled products (e.g. AiphaBee / Market Data) wire `financeReportExtensions` from `extensions/host.ts`
 * (carrying `widgetAssembly: FINANCE_WIDGET_ASSEMBLY` for the widget MCP helper).
 */

export { CATALOG_COMPONENTS, catalogComponentOf, FINANCE_CATALOG, FINANCE_CATALOG_ID, FINANCE_COMPONENTS, FINANCE_NUMBER_UNITS };
export type { CatalogComponent, FinanceComponent, FinanceSnapshotMap };

const F = FIN_UI_LIMITS;

const financeCommon = z.strictObject(snapshotWidgetCommon).describe(
  'Display options only (optional title, size, layout); no asOf, no code, no metrics, and no figures.',
);

export const FINANCE_PROPS = {
  metric_compare: z.strictObject({
    ...snapshotWidgetCommon,
    metrics: z.array(widgetIdentifier).min(F.COMPARE_METRICS_MIN).max(F.COMPARE_METRICS_MAX).describe(
      `Required for metric_compare only: ${F.COMPARE_METRICS_MIN} to ${F.COMPARE_METRICS_MAX} unique metric id strings from the snapshot's metrics list.`,
    ),
  }).superRefine((props, ctx) => unique(ctx, props.metrics, index => ['metrics', index])),
  statement_chart: financeCommon,
  price_chart: financeCommon,
  price_trend: z.strictObject({
    ...snapshotWidgetCommon,
    overlay: z.enum(['ma', 'ema', 'boll', 'none']).optional().describe(
      'price_trend only: the line drawn over the candles: ma (5, 10, 20, 60; the default), ema (6, 12, 20), boll (20, 2) or none.',
    ),
    indicator: z.enum(['none', 'macd', 'rsi', 'kdj']).optional().describe(
      'price_trend only: the indicator pane under the volume: none (the default), macd (12, 26, 9), rsi (6, 12, 24) or kdj (9, 3, 3).',
    ),
  }),
  relative_trend: financeCommon,
  financial_trend: financeCommon,
  shareholding: financeCommon,
  peer_comparison: financeCommon,
  metric_table: financeCommon,
  event_timeline: financeCommon,
  change_list: financeCommon,
  kpi_strip: financeCommon,
  valuation_sensitivity: financeCommon,
} satisfies Partial<Record<FinanceComponent, z.ZodType>>;

export type FinanceWidgetComponent = keyof typeof FINANCE_PROPS;
export type FinancePropsMap = { [K in FinanceWidgetComponent]: z.output<(typeof FINANCE_PROPS)[K]> };
export type FinanceModelArgs = {
  [K in FinanceWidgetComponent]: { specVersion?: 1; replaces?: `w${number}`; component: K; props: FinancePropsMap[K]; snapshotRef: { snapshotId?: string; server: string; tool: string; input: Record<string, unknown>; pointer?: string } }
}[FinanceWidgetComponent];
export type FinanceItem = {
  [K in FinanceWidgetComponent]: {
    kind: 'widget';
    specVersion: 1;
    id: `w${number}`;
    rev: number;
    acceptedActions?: string[];
    component: K;
    props: FinancePropsMap[K];
    snapshot: FinanceSnapshotMap[K];
    state: 'ready' | 'empty' | 'degraded';
    source: { label: string; asOf: string };
  }
}[FinanceWidgetComponent];

const FINANCE_WIDGET_OWN = new Set(['id', 'component', '@catalogId', 'snapshot', 'visibleWhen']);

/** Optional domain widget assembly exposing the 13 `fin-ui` finance components on `render_widget`. */
export const FINANCE_WIDGET_ASSEMBLY: WidgetDomainAssembly = {
  id: FINANCE_CATALOG_ID,
  components: (Object.entries(FINANCE_PROPS) as [FinanceWidgetComponent, z.ZodType][]).map(([name, props]) => ({
    name,
    props,
    snapshotBound: true as const,
    catalogId: FINANCE_CATALOG_ID,
    catalogComponent: catalogComponentOf(name),
  })),
  toolGuidance: 'For price_trend use overlay (ma/ema/boll/none) and indicator (none/macd/rsi/kdj). For metric_compare pick 2–3 metric ids from the snapshot.',
  propsDescription: `Only metric_compare takes props.metrics (${F.COMPARE_METRICS_MIN} to ${F.COMPARE_METRICS_MAX} metric ids from the snapshot); all other finance components take display options only (no asOf, no code, no metrics, and no figures).`,
  validateSnapshot(component, props, selected, basePointer) {
    const financeComponent = component as FinanceComponent;
    const parsed = validateFinanceSnapshot(financeComponent, selected);
    if (!parsed.ok) {
      return refuseWidget(
        'SNAPSHOT_INVALID',
        'schema-mismatch',
        parsed.issues.map(({ path, keyword, message }) => ({
          pointer: basePointer + pointerOf(path),
          keyword,
          message,
        })),
      );
    }
    if (financeComponent === 'metric_compare') {
      const { metrics } = parsed.value as FinanceSnapshotMap['metric_compare'];
      const requested = (props as { readonly metrics?: readonly string[] }).metrics ?? [];
      const declared = new Set(metrics.map(({ id }) => id));
      const missing = requested.filter(id => !declared.has(id));
      if (missing.length > 0) {
        return refuseWidget(
          'SNAPSHOT_INVALID',
          'schema-mismatch',
          missing.map(metric => ({
            pointer: basePointer + pointerOf(['values', metric]),
            keyword: 'missing-key',
            message: 'The props show this metric',
          })),
        );
      }
    }
    return { ok: true, value: structuredClone(parsed.value) };
  },
};

/** Full widget catalog combining core widgets + optional finance widgets. */
export const FULL_WIDGET_CATALOG: Catalog<ModelArgs> = buildWidgetCatalog([FINANCE_WIDGET_ASSEMBLY]);

const FINANCE_COMPARATOR = createNumberComparator({ extraUnits: FINANCE_NUMBER_UNITS });

function textEvidence(text: string): EvidenceNumber[] {
  return FINANCE_COMPARATOR.extractNumbers(text, { cited: true }).map(token => (
    token.unit === 'percent' ? { value: token.value, unit: 'percent' } : { value: token.value * token.scale, unit: 'plain' }
  ));
}

const FINANCE_ADAPTERS_RAW = financeAdapters({ textEvidence });

const FINANCE_DOMAIN_ADAPTERS: Readonly<Record<string, ReportDomainAdapter>> = Object.fromEntries(
  (Object.keys(CATALOG_COMPONENTS) as CatalogComponent[]).map(component => {
    const adapter = FINANCE_ADAPTERS_RAW[component] as unknown as {
      validateSnapshot: ReportDomainAdapter['validateSnapshot'];
      deriveStatus(snapshot: unknown): ReturnType<ReportDomainAdapter['deriveStatus']>;
      extractEvidence(snapshot: unknown): readonly EvidenceNumber[];
      subjectCodes(snapshot: unknown): readonly string[];
    };
    return [component, {
      validateSnapshot: raw => adapter.validateSnapshot(raw),
      deriveStatus: snapshot => adapter.deriveStatus(snapshot),
      extractEvidence: snapshot => adapter.extractEvidence(snapshot),
      subjectCodes: snapshot => adapter.subjectCodes(snapshot),
      ...(component === 'KpiStrip' ? { headline: kpiHeadline }
        : component === 'FigureChip' ? { headline: figureChipHeadline }
        : {}),
    }];
  }),
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** A figure chip snapshot's own headline figure (ADR-0090 D5), admitted by fin-ui's contract. */
export function figureChipHeadline(snapshot: unknown): FigureChipSnapshot | undefined {
  const checked = validateFinanceSnapshot('figure_chip', snapshot);
  return checked.ok ? checked.value : undefined;
}

/**
 * A KPI strip's one headline figure (ADR-0090 D5): the item that carries the change (a quote's last price), else the
 * only item. A strip of several items without a change has none: it is a table of numbers, not one figure.
 */
export function kpiHeadline(snapshot: unknown): FigureChipSnapshot | undefined {
  if (!isRecord(snapshot) || !Array.isArray(snapshot.items) || !isText(snapshot.asOf)) return undefined;
  const items = snapshot.items.filter(isRecord);
  const item = items.find(each => each.change !== undefined) ?? (items.length === 1 ? items[0] : undefined);
  if (item === undefined || typeof item.value !== 'number' || !Number.isFinite(item.value) || !isText(item.kind)) return undefined;
  const rawSubject = isRecord(snapshot.subject) ? snapshot.subject : undefined;
  const subject = isText(rawSubject?.code) && isText(rawSubject?.name)
    ? { code: rawSubject.code, name: rawSubject.name }
    : undefined;
  const label = subject?.name ?? (isText(item.label) ? item.label : undefined);
  if (label === undefined) return undefined;
  const rawChange = isRecord(item.change) ? item.change : undefined;
  const changeKind = rawChange?.unit === 'percent' || rawChange?.unit === 'abs' || rawChange?.unit === 'pp'
    ? rawChange.unit
    : undefined;
  const change = rawChange !== undefined && changeKind !== undefined && typeof rawChange.value === 'number' && Number.isFinite(rawChange.value)
    ? { value: rawChange.value, kind: changeKind }
    : undefined;
  const candidate = {
    asOf: snapshot.asOf,
    label,
    value: item.value,
    kind: item.kind,
    ...(subject === undefined ? {} : { subject }),
    ...(item.kind === 'amount' && isText(snapshot.unit) ? { unit: snapshot.unit } : {}),
    ...((item.kind === 'amount' || item.kind === 'per_share') && isText(snapshot.currency) ? { currency: snapshot.currency } : {}),
    ...(change === undefined ? {} : { change }),
    ...(isText(snapshot.source) ? { source: snapshot.source } : {}),
  };
  const checked = validateFinanceSnapshot('figure_chip', candidate);
  return checked.ok ? checked.value : undefined;
}

/** The subject codes of a finance snapshot, from the bound snapshot only (ADR-068 D3.5). */
export function snapshotSubjectCodes(component: string, snapshot: unknown): readonly string[] {
  return FINANCE_DOMAIN_ADAPTERS[component]?.subjectCodes?.(snapshot) ?? [];
}

/** Bound finance series period-count exemption for `own_binding` titles (#3148). */
export const seriesPeriodExemption = createSeriesPeriodExemption(FINANCE_CATALOG_ID);

/** Builds the optional finance gen-ui configuration (catalog, adapters, finance units, subject-code & period exemptions). */
export function createFinanceGenUiConfig(): ReportGenUiConfig {
  return {
    catalogs: [{
      catalog: FINANCE_CATALOG,
      adapters: FINANCE_DOMAIN_ADAPTERS,
      rendererSupported: true,
      cardSupported: true,
      subjectExemption: subjectCodeExemption,
      scopeExemption: seriesPeriodExemption,
    }],
    numberComparator: {
      extraUnits: FINANCE_NUMBER_UNITS,
    },
  };
}

/** Finance-enabled Host gen-ui runtime (`standard` + `data` + `finance` catalogs). */
export const FINANCE_GENUI_RUNTIME: GenUiRuntime = createGenUiRuntime(createFinanceGenUiConfig());

/**
 * Finance-enabled source registry: resolves both core `data_table` widgets and the 13 `fin-ui` finance widgets
 * rendered earlier in the same Turn.
 */
export function financeWidgetSourceRegistry(store: Pick<HostStore, 'widgetSource'>): ReportSourceRegistry {
  const core = dataTableSourceRegistry(store);
  return {
    hostBoundKinds: [DATA_TABLE_WIDGET_COMPONENT, ...(Object.keys(FINANCE_PROPS) as FinanceWidgetComponent[])],
    kindClass: kind => Object.hasOwn(FINANCE_PROPS, kind) ? 'host_bound' : core.kindClass(kind),
    sourceOf: source => widgetIdOf(source.binding),
    resolve: (source, scope) => {
      if (!Object.hasOwn(FINANCE_PROPS, source.kind)) return core.resolve(source, scope);
      const widgetId = widgetIdOf(source.binding);
      if (widgetId === undefined) return { ok: false, rule: 'source_ref_binding' };
      const widget = store.widgetSource(scope.botId, widgetId, scope.clearedAt);
      if (!widget) return { ok: false, rule: 'source_ref_not_found' };
      if (widget.turnId !== scope.turnId) return { ok: false, rule: 'source_ref_other_turn' };
      if (widget.folded) return { ok: false, rule: 'source_ref_folded' };
      if (widget.component !== source.kind) return { ok: false, rule: 'source_ref_kind_mismatch' };
      const [componentId, bound] = Object.entries(widget.record.hostBoundByComponentId)[0] ?? [];
      const drawn = widget.record.components.find(component => component.id === componentId);
      const binding = bound === undefined ? undefined : widget.record.bindings[bound.bindingName];
      const expectedComponent = catalogComponentOf(source.kind as FinanceComponent);
      if (drawn === undefined || binding === undefined || bound?.catalogId !== FINANCE_CATALOG_ID || drawn.component !== expectedComponent) {
        return { ok: false, rule: 'source_ref_kind_mismatch' };
      }
      return {
        ok: true,
        value: {
          source: widgetId,
          catalogId: FINANCE_CATALOG_ID,
          component: drawn.component,
          props: Object.fromEntries(Object.entries(drawn).filter(([key]) => !FINANCE_WIDGET_OWN.has(key))),
          snapshot: binding.snapshotRoot,
          // SAFETY: a `snapshotRef` is part of the JSON arguments of `render_widget`.
          request: widget.request as JsonValue | null,
        },
      };
    },
    rerun: async () => ({ kind: 'unavailable' }),
  };
}

/** Complete optional finance `ReportExtensions` for finance-enabled desktop Host assemblies. */
export const financeReportExtensions: ((store: HostStore) => ReportExtensions) & {
  readonly widgetAssembly: WidgetDomainAssembly;
} = Object.assign(
  function financeReportExtensions(store: HostStore): ReportExtensions {
    return {
      registry: financeWidgetSourceRegistry(store),
      outlet: hostStoreOutlet(store),
      genui: createFinanceGenUiConfig(),
      widgetAssembly: FINANCE_WIDGET_ASSEMBLY,
    };
  },
  { widgetAssembly: FINANCE_WIDGET_ASSEMBLY },
);
