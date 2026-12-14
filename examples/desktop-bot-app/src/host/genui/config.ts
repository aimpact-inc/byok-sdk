import {
  CATALOG_COMPONENTS, FINANCE_NUMBER_UNITS, financeAdapters, subjectCodeExemption, type CatalogComponent, type EvidenceNumber,
} from '@aimpact-inc/fin-ui-spec/adapters';
import {
  createNumberComparator, createPresentationPolicy, DEFAULT_LAYOUT_COMPONENTS, createReportNumberCheckHook, registerCatalog,
  snapshotValidatorKey,
  type BindingResolver, type CheckTextHook, type DomainComponentAdapter, type HostItemConfig, type NumberComparator,
  type NumberExemptionPredicate, type Presentation, type PresentationPolicy, type RegisteredCatalog,
} from '@aimpact-inc/gen-ui-host';
import { redactSecrets } from '@byok-sdk/protocol';
import { REPORT_LIMITS } from '@byok-sdk/protocol/report-layout';
import { WIDGET_LIMITS } from '../../widgets/limits.ts';
import type { ReportGenUiConfig } from '../reports/extensions.ts';
import { DESKTOP_CATALOGS, FINANCE_CATALOG_ID, STANDARD_CATALOG_ID } from './catalogs.ts';
import { seriesPeriodExemption } from './series-period-exemption.ts';
import { RENDERER_CATALOG_IDS } from './wire.ts';

/**
 * The gen-ui item configuration of the desktop Host (ADR-068 D2-D6): one policy per presentation, the finance adapters,
 * optional product-supplied domain report catalogs/adapters, the number comparator, and the app's `checkText`. Each call
 * supplies only its item id and its binding resolver.
 */

/**
 * Exempts ASCII-hyphenated record identifiers such as `CTR-1001`, `DEMO-01`, and `CTR-2026-01` whose `-<digits>` segment
 * gen-ui's token regex otherwise parses as a negative integer (`sign = '-'`), matching gen-ui's own skip of `CTR1001` /
 * `CTR_1001`. Real negative numbers (`-1001`, `ARR -1001`, `YoY-5%`, `ARR-5.2`, `ARR-1,000`, `PE-15x`, `同比-5`, `100-50`,
 * and Unicode minus `CTR−1001`) remain strictly enforced.
 */
const HYPHENATED_ID_PREFIX = /(?:^|[^A-Za-z0-9_-])[A-Za-z][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)*$/;

export const isHyphenatedIdentifierToken: NumberExemptionPredicate = input =>
  input.integer
  && input.signed
  && input.unit === 'none'
  && input.text === `-${input.digits}`
  && HYPHENATED_ID_PREFIX.test(input.before);

/** The finance comparator: gen-ui's generic one with fin-ui's units (`bn`, `亿`, `倍`, ...) and hyphenated-ID exemption. */
const COMPARATOR = createNumberComparator({
  extraUnits: FINANCE_NUMBER_UNITS,
  isExempt: isHyphenatedIdentifierToken,
});

/** The numbers a line of data-tool text shows, read with the same comparator that checks a narrative quoting it. */
function textEvidence(text: string): EvidenceNumber[] {
  return COMPARATOR.extractNumbers(text, { cited: true }).map(token => (
    token.unit === 'percent' ? { value: token.value, unit: 'percent' } : { value: token.value * token.scale, unit: 'plain' }
  ));
}

const FINANCE = financeAdapters({ textEvidence });
const financeAdapter = (component: string) =>
  Object.hasOwn(CATALOG_COMPONENTS, component) ? FINANCE[component as CatalogComponent] as unknown as {
    validateSnapshot: DomainComponentAdapter['validateSnapshot'];
    deriveStatus(snapshot: unknown): ReturnType<DomainComponentAdapter['deriveStatus']>;
    extractEvidence(snapshot: unknown): readonly EvidenceNumber[];
    subjectCodes(snapshot: unknown): readonly string[];
  } : undefined;

const ADAPTERS: ReadonlyMap<string, DomainComponentAdapter> = new Map(Object.keys(CATALOG_COMPONENTS).map(component => {
  const adapter = financeAdapter(component)!;
  return [snapshotValidatorKey(FINANCE_CATALOG_ID, component), {
    validateSnapshot: raw => adapter.validateSnapshot(raw),
    deriveStatus: snapshot => adapter.deriveStatus(snapshot),
    extractEvidence: snapshot => adapter.extractEvidence(snapshot),
  }];
}));

/** The subject codes of a finance snapshot, from the bound snapshot only (ADR-068 D3.5). */
export function snapshotSubjectCodes(component: string, snapshot: unknown): readonly string[] {
  return financeAdapter(component)?.subjectCodes(snapshot) ?? [];
}

/** Credential shapes only, the same shapes that `redactSecrets` removes from a task failure reason. */
export const checkText: CheckTextHook = ({ text }) =>
  redactSecrets(text) === text ? { ok: true } : { ok: false, reason: 'credential' };

/** The desktop catalog policy (ADR-068 D4): no free input, no media and no filter in a card. */
const CARD_EXCLUDED = new Set(['TextField', 'Image', 'Video', 'AudioPlayer', 'FilterBar']);
const CARD_COMPONENTS = new Set([
  ...[...DESKTOP_CATALOGS.get(STANDARD_CATALOG_ID)!.components.keys()].filter(name => !CARD_EXCLUDED.has(name)).map(name => `${STANDARD_CATALOG_ID}#${name}`),
  ...Object.keys(CATALOG_COMPONENTS).map(name => `${FINANCE_CATALOG_ID}#${name}`),
]);

function reportPolicy(requireReadyBlock: boolean): PresentationPolicy {
  return createPresentationPolicy('report', {
    // A block whose stored snapshot a catalog no longer accepts stays in its report as the standard `UpgradeRequired`
    // (store migration to schema 18); the report translator itself never writes one.
    reportRoles: { layout: new Set([...DEFAULT_LAYOUT_COMPONENTS, 'UpgradeRequired']) },
    limits: {
      maxHostBoundBlocks: REPORT_LIMITS.maxBlocks,
      maxPayloadBytes: REPORT_LIMITS.maxPayloadBytes,
      maxFilters: REPORT_LIMITS.maxFilters,
      maxFilterOptions: REPORT_LIMITS.maxFilterOptions,
      maxRevsPerItem: WIDGET_LIMITS.revsPerReport,
      maxAttemptsPerBlock: REPORT_LIMITS.maxAttemptsPerBlock,
      requireReadyBlock,
    },
  });
}

/** Per-Turn quotas stay with the store, which persists them; these are the per-item limits. */
export const POLICIES: Readonly<Record<Presentation, PresentationPolicy>> = {
  card: createPresentationPolicy('card', {
    allowedComponents: CARD_COMPONENTS,
    limits: { maxHostBoundBlocks: 1, maxPayloadBytes: WIDGET_LIMITS.itemBytes, maxRevsPerItem: WIDGET_LIMITS.revsPerWidget },
  }),
  report: reportPolicy(true),
};

/** The source id that the desktop resolver gives every snapshot it admits: a data tool result of the calling task. */
export const TASK_OBSERVATION_SOURCE = 'task-observation';

export interface GenUiRuntime {
  readonly comparator: NumberComparator;
  readonly rendererCatalogIds: ReadonlySet<string>;
  subjectCodes(catalogId: string, component: string, snapshot: unknown): readonly string[];
  itemConfig(itemId: string, presentation: Presentation, resolver: BindingResolver): HostItemConfig;
}

/**
 * Builds one resolved gen-ui runtime by combining the desktop Host's standard + finance catalogs with any optional
 * domain report catalogs, adapters, and number comparator configuration supplied by `ReportExtensions.genui`.
 */
export function createGenUiRuntime(config?: ReportGenUiConfig): GenUiRuntime {
  const catalogs = new Map<string, RegisteredCatalog>(DESKTOP_CATALOGS);
  const adapters = new Map<string, DomainComponentAdapter>(ADAPTERS);
  const subjectExtractors = new Map<string, (snapshot: unknown) => readonly string[]>();
  const rendererCatalogIds = new Set<string>(RENDERER_CATALOG_IDS);

  for (const entry of config?.catalogs ?? []) {
    const registered = registerCatalog(entry.catalog, { profileEnabled: true });
    if (!registered.ok) {
      throw new Error(`A custom report catalog does not register: ${registered.errors.map(error => error.code).join(', ')}`);
    }
    const { catalog } = registered;
    if (catalogs.has(catalog.catalogId)) {
      throw new Error(`Custom report catalog ${JSON.stringify(catalog.catalogId)} collides with an already registered catalog`);
    }
    catalogs.set(catalog.catalogId, catalog);
    if (entry.rendererSupported === true) rendererCatalogIds.add(catalog.catalogId);
    for (const [component, adapter] of Object.entries(entry.adapters)) {
      const key = snapshotValidatorKey(catalog.catalogId, component);
      adapters.set(key, {
        validateSnapshot: raw => adapter.validateSnapshot(raw),
        deriveStatus: (snapshot, ctx) => adapter.deriveStatus(snapshot, ctx),
        extractEvidence: snapshot => adapter.extractEvidence(snapshot),
      });
      if (adapter.subjectCodes !== undefined) subjectExtractors.set(key, adapter.subjectCodes);
    }
  }

  const subjectCodes = (catalogId: string, component: string, snapshot: unknown): readonly string[] => {
    const custom = subjectExtractors.get(snapshotValidatorKey(catalogId, component));
    if (custom !== undefined) return custom(snapshot);
    return catalogId === FINANCE_CATALOG_ID ? snapshotSubjectCodes(component, snapshot) : [];
  };

  const extraNumber = config?.numberComparator;
  const comparator = extraNumber === undefined
    ? COMPARATOR
    : createNumberComparator({
        extraUnits: [...FINANCE_NUMBER_UNITS, ...(extraNumber.extraUnits ?? [])],
        ...(extraNumber.extraScrubPatterns === undefined ? {} : { extraScrubPatterns: extraNumber.extraScrubPatterns }),
        isExempt: input => isHyphenatedIdentifierToken(input) || (extraNumber.isExempt?.(input) ?? false),
      });

  const numberCheck = createReportNumberCheckHook({
    comparator,
    exemptionForScope: scope => {
      const isSubjectCode = subjectCodeExemption(
        scope.sourceBlocks.flatMap(block => subjectCodes(block.catalogId, block.componentType, block.snapshotRoot)),
      );
      const isSeriesPeriod = seriesPeriodExemption(scope);
      return isSeriesPeriod === undefined ? isSubjectCode : input => isSubjectCode(input) || isSeriesPeriod(input);
    },
  });

  const policies: Readonly<Record<Presentation, PresentationPolicy>> = config?.requireReadyBlock === undefined || config.requireReadyBlock === true
    ? POLICIES
    : { card: POLICIES.card, report: reportPolicy(false) };

  return {
    comparator,
    rendererCatalogIds,
    subjectCodes,
    itemConfig(itemId, presentation, resolver) {
      return {
        itemId,
        defaultCatalogId: STANDARD_CATALOG_ID,
        standardCatalogId: STANDARD_CATALOG_ID,
        catalogs,
        adapters,
        policy: policies[presentation],
        profileEnabled: true,
        resolver,
        trustedSources: new Set([TASK_OBSERVATION_SOURCE]),
        checkText,
        numberComparator: numberCheck,
      };
    },
  };
}

export const DEFAULT_GENUI_RUNTIME: GenUiRuntime = createGenUiRuntime();

export function itemConfig(itemId: string, presentation: Presentation, resolver: BindingResolver): HostItemConfig {
  return DEFAULT_GENUI_RUNTIME.itemConfig(itemId, presentation, resolver);
}
