import {
  createNumberComparator, createPresentationPolicy, DEFAULT_LAYOUT_COMPONENTS, createReportNumberCheckHook,
  HostSurfaceItem, registerCatalog, snapshotValidatorKey,
  type BindingResolver, type CheckTextHook, type DomainComponentAdapter, type HostItemConfig, type HostItemRecord,
  type NumberCheckScope, type NumberComparator, type NumberExemptionPredicate, type Presentation,
  type PresentationPolicy, type RegisteredCatalog, type RendererReadEnvelope,
} from '@aimpact-inc/gen-ui-host';
import { redactSecrets } from '@byok-sdk/protocol';
import { REPORT_LIMITS } from '@byok-sdk/protocol/report-layout';
import { WIDGET_LIMITS } from '../../widgets/limits.ts';
import type { PreparedStoredCard, ReportGenUiConfig } from '../reports/extensions.ts';
import { CORE_DESKTOP_CATALOGS, STANDARD_CATALOG_ID } from './catalogs.ts';
import { DATA_CATALOG_ID, DATA_TABLE_ADAPTER, DATA_TABLE_COMPONENT } from './data-catalog.ts';
import { CORE_RENDERER_CATALOG_IDS } from './wire.ts';

/**
 * The core gen-ui item configuration of the desktop Host (ADR-068 D2-D6, #3216): standard + built-in Host-bound
 * generic `DataTable` catalog (`aimpact-inc/byok/data/v1`), exact Host-typed identifier exemption, generic number
 * comparator, and the app's `checkText`. Zero `fin-ui` / `@aimpact-inc/fin-ui-spec` imports — optional domain catalogs
 * (such as `finance-assembly.ts`) compose through `createGenUiRuntime(config)`.
 */

const IDENT_CHAR = /[A-Za-z0-9_-]/;
const CURRENCY_PREFIX = /[$¥€£]/;

/**
 * Exempts a numeric token ONLY when it lies inside an exact identifier string emitted by a Host-typed `identifier`
 * column of the cited/bound snapshot(s), with non-identifier boundaries on both sides.
 *
 * Unlike a global hyphen-regex heuristic, bound `CTR-1001` passes while uncited `CTR-1002`, negative amounts `-1001`,
 * superstrings `CTR-10010` / `XCTR-1001`, decimals `CTR-1001.5`, and units `CTR-1001%` remain strictly enforced.
 */
export function exactIdentifierExemption(identifiers: readonly string[]): NumberExemptionPredicate {
  const unique = [...new Set(identifiers.map(id => id.trim()).filter(id => id.length > 0))];
  if (unique.length === 0) return () => false;
  return (input) => {
    const full = `${input.before}${input.text}${input.after}`;
    const start = input.before.length;
    const end = start + input.text.length;
    for (const id of unique) {
      if (id.length < input.text.length) continue;
      const minPos = Math.max(0, end - id.length);
      const maxPos = Math.min(start, full.length - id.length);
      let searchFrom = minPos;
      while (searchFrom <= maxPos) {
        const pos = full.indexOf(id, searchFrom);
        if (pos === -1 || pos > maxPos) break;
        const idEnd = pos + id.length;
        if (pos <= start && idEnd >= end) {
          const prev = pos > 0 ? full[pos - 1]! : '';
          const next = idEnd < full.length ? full[idEnd]! : '';
          const leftOk = prev === '' || (!IDENT_CHAR.test(prev) && prev !== '.' && !CURRENCY_PREFIX.test(prev));
          const rightOk = next === '' || (!IDENT_CHAR.test(next) && next !== '.');
          if (leftOk && rightOk) return true;
        }
        searchFrom = pos + 1;
      }
    }
    return false;
  };
}

/** Core generic comparator (zero finance-specific units or global regex exemptions). */
const CORE_COMPARATOR = createNumberComparator();

const CORE_ADAPTERS: ReadonlyMap<string, DomainComponentAdapter> = new Map([
  [snapshotValidatorKey(DATA_CATALOG_ID, DATA_TABLE_COMPONENT), {
    validateSnapshot: raw => DATA_TABLE_ADAPTER.validateSnapshot(raw),
    deriveStatus: (snapshot, ctx) => DATA_TABLE_ADAPTER.deriveStatus(snapshot, ctx),
    extractEvidence: snapshot => DATA_TABLE_ADAPTER.extractEvidence(snapshot),
  }],
]);

const CORE_IDENTIFIER_EXTRACTORS: ReadonlyMap<string, (snapshot: unknown) => readonly string[]> = new Map([
  [snapshotValidatorKey(DATA_CATALOG_ID, DATA_TABLE_COMPONENT), snapshot => DATA_TABLE_ADAPTER.boundIdentifiers(snapshot)],
]);

/** Credential shapes only, the same shapes that `redactSecrets` removes from a task failure reason. */
export const checkText: CheckTextHook = ({ text }) =>
  redactSecrets(text) === text ? { ok: true } : { ok: false, reason: 'credential' };

/** The desktop catalog policy (ADR-068 D4): no free input, no media and no filter in a card. */
const CARD_EXCLUDED = new Set(['TextField', 'Image', 'Video', 'AudioPlayer', 'FilterBar']);
const CORE_CARD_COMPONENTS: readonly string[] = [
  ...[...CORE_DESKTOP_CATALOGS.get(STANDARD_CATALOG_ID)!.components.keys()]
    .filter(name => !CARD_EXCLUDED.has(name))
    .map(name => `${STANDARD_CATALOG_ID}#${name}`),
  `${DATA_CATALOG_ID}#${DATA_TABLE_COMPONENT}`,
];

function cardPolicy(allowedComponents: ReadonlySet<string>): PresentationPolicy {
  return createPresentationPolicy('card', {
    allowedComponents,
    limits: { maxHostBoundBlocks: 1, maxPayloadBytes: WIDGET_LIMITS.itemBytes, maxRevsPerItem: WIDGET_LIMITS.revsPerWidget },
  });
}

function reportPolicy(requireReadyBlock: boolean): PresentationPolicy {
  return createPresentationPolicy('report', {
    reportRoles: { layout: new Set([...DEFAULT_LAYOUT_COMPONENTS, 'UpgradeRequired']) },
    limits: {
      maxHostBoundBlocks: REPORT_LIMITS.maxSources,
      maxPayloadBytes: REPORT_LIMITS.maxPayloadBytes,
      maxFilters: REPORT_LIMITS.maxFilters,
      maxFilterOptions: REPORT_LIMITS.maxFilterOptions,
      maxRevsPerItem: WIDGET_LIMITS.revsPerReport,
      maxAttemptsPerBlock: REPORT_LIMITS.maxAttemptsPerBlock,
      requireReadyBlock,
    },
  });
}

const REPORT_POLICY_REQUIRED = reportPolicy(true);
const REPORT_POLICY_OPTIONAL = reportPolicy(false);

/** Per-Turn quotas stay with the store, which persists them; these are the per-item limits for the core runtime. */
export const POLICIES: Readonly<Record<Presentation, PresentationPolicy>> = {
  card: cardPolicy(new Set(CORE_CARD_COMPONENTS)),
  report: REPORT_POLICY_REQUIRED,
};

/** The source id that the desktop resolver gives every snapshot it admits: a data tool result of the calling task. */
export const TASK_OBSERVATION_SOURCE = 'task-observation';

export interface ItemConfigOptions {
  /** Override `requireReadyBlock` for one report submission (false for pure narrative `sources: []`). */
  readonly requireReadyBlock?: boolean;
}

export type RestoreCardResult =
  | {
      readonly ok: true;
      readonly item: HostSurfaceItem;
      readForRenderer(catalogIds?: ReadonlySet<string>): RendererReadEnvelope;
    }
  | Extract<ReturnType<typeof HostSurfaceItem.restore>, { readonly ok: false }>;

export interface GenUiRuntime {
  readonly comparator: NumberComparator;
  readonly rendererCatalogIds: ReadonlySet<string>;
  subjectCodes(catalogId: string, component: string, snapshot: unknown): readonly string[];
  boundIdentifiers(catalogId: string, component: string, snapshot: unknown): readonly string[];
  /** The bound snapshot's one headline figure, if its domain adapter gives one (ADR-0090 D5). */
  headline(catalogId: string, component: string, snapshot: unknown): object | undefined;
  itemConfig(itemId: string, presentation: Presentation, resolver: BindingResolver, options?: ItemConfigOptions): HostItemConfig;
  /** Restores a stored card record through `HostSurfaceItem.restore`, applying any catalog read-degradation hooks. */
  restoreCard(itemId: string, record: unknown, resolver: BindingResolver): RestoreCardResult;
}

/**
 * Builds one resolved gen-ui runtime by combining the core desktop catalogs (`standard` + `aimpact-inc/byok/data/v1`)
 * with any optional domain catalogs, adapters, and number comparator configuration supplied by `ReportExtensions.genui`.
 */
export function createGenUiRuntime(config?: ReportGenUiConfig): GenUiRuntime {
  const catalogs = new Map<string, RegisteredCatalog>(CORE_DESKTOP_CATALOGS);
  const adapters = new Map<string, DomainComponentAdapter>(CORE_ADAPTERS);
  const subjectExtractors = new Map<string, (snapshot: unknown) => readonly string[]>();
  const identifierExtractors = new Map<string, (snapshot: unknown) => readonly string[]>(CORE_IDENTIFIER_EXTRACTORS);
  const headlines = new Map<string, (snapshot: unknown) => object | undefined>();
  const rendererCatalogIds = new Set<string>(CORE_RENDERER_CATALOG_IDS);
  const cardComponents = new Set<string>(CORE_CARD_COMPONENTS);
  const subjectExemptionBuilders: { readonly catalogId: string; readonly build: (subjects: readonly string[]) => NumberExemptionPredicate }[] = [];
  const scopeExemptionHooks: ((scope: NumberCheckScope) => NumberExemptionPredicate | undefined)[] = [];
  const cardRestorePreparers: ((record: HostItemRecord) => PreparedStoredCard | undefined)[] = [];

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
    if (entry.subjectExemption !== undefined) {
      subjectExemptionBuilders.push({ catalogId: catalog.catalogId, build: entry.subjectExemption });
    }
    if (entry.scopeExemption !== undefined) {
      scopeExemptionHooks.push(entry.scopeExemption);
    }
    if (entry.prepareStoredCard !== undefined) {
      cardRestorePreparers.push(entry.prepareStoredCard);
    }
    // Every component of a card-supported catalog, also a leaf without an adapter (dev-ui's passive cards bind no snapshot).
    if (entry.cardSupported === true) {
      for (const component of catalog.components.keys()) cardComponents.add(`${catalog.catalogId}#${component}`);
    }
    for (const [component, adapter] of Object.entries(entry.adapters)) {
      const key = snapshotValidatorKey(catalog.catalogId, component);
      adapters.set(key, {
        validateSnapshot: raw => adapter.validateSnapshot(raw),
        deriveStatus: (snapshot, ctx) => adapter.deriveStatus(snapshot, ctx),
        extractEvidence: snapshot => adapter.extractEvidence(snapshot),
      });
      if (adapter.subjectCodes !== undefined) subjectExtractors.set(key, adapter.subjectCodes);
      if (adapter.boundIdentifiers !== undefined) identifierExtractors.set(key, adapter.boundIdentifiers);
      if (adapter.headline !== undefined) headlines.set(key, adapter.headline);
    }
  }

  const subjectCodes = (catalogId: string, component: string, snapshot: unknown): readonly string[] =>
    subjectExtractors.get(snapshotValidatorKey(catalogId, component))?.(snapshot) ?? [];

  const boundIdentifiers = (catalogId: string, component: string, snapshot: unknown): readonly string[] =>
    identifierExtractors.get(snapshotValidatorKey(catalogId, component))?.(snapshot) ?? [];

  const headline = (catalogId: string, component: string, snapshot: unknown): object | undefined =>
    headlines.get(snapshotValidatorKey(catalogId, component))?.(snapshot);

  const extraNumber = config?.numberComparator;
  const comparator = extraNumber === undefined
    ? CORE_COMPARATOR
    : createNumberComparator({
        ...(extraNumber.extraUnits === undefined ? {} : { extraUnits: extraNumber.extraUnits }),
        ...(extraNumber.extraScrubPatterns === undefined ? {} : { extraScrubPatterns: extraNumber.extraScrubPatterns }),
        ...(extraNumber.isExempt === undefined ? {} : { isExempt: extraNumber.isExempt }),
      });

  const numberCheck = createReportNumberCheckHook({
    comparator,
    exemptionForScope: (scope) => {
      const predicates: NumberExemptionPredicate[] = [];
      const identifiers = scope.sourceBlocks.flatMap(block =>
        boundIdentifiers(block.catalogId, block.componentType, block.snapshotRoot),
      );
      if (identifiers.length > 0) predicates.push(exactIdentifierExemption(identifiers));
      for (const { catalogId, build } of subjectExemptionBuilders) {
        const codes = scope.sourceBlocks
          .filter(block => block.catalogId === catalogId)
          .flatMap(block => subjectCodes(block.catalogId, block.componentType, block.snapshotRoot));
        if (codes.length > 0) predicates.push(build(codes));
      }
      for (const hook of scopeExemptionHooks) {
        const predicate = hook(scope);
        if (predicate !== undefined) predicates.push(predicate);
      }
      if (predicates.length === 0) return undefined;
      return input => predicates.some(predicate => predicate(input));
    },
  });

  const resolvedCardPolicy = cardComponents.size === CORE_CARD_COMPONENTS.length
    ? POLICIES.card
    : cardPolicy(cardComponents);
  const defaultRequireReadyBlock = config?.requireReadyBlock ?? true;

  const buildItemConfig: GenUiRuntime['itemConfig'] = (itemId, presentation, resolver, options) => {
    const policy = presentation === 'card'
      ? resolvedCardPolicy
      : (options?.requireReadyBlock ?? defaultRequireReadyBlock)
        ? REPORT_POLICY_REQUIRED
        : REPORT_POLICY_OPTIONAL;
    return {
      itemId,
      defaultCatalogId: STANDARD_CATALOG_ID,
      standardCatalogId: STANDARD_CATALOG_ID,
      catalogs,
      adapters,
      policy,
      profileEnabled: true,
      resolver,
      trustedSources: new Set([TASK_OBSERVATION_SOURCE]),
      checkText,
      numberComparator: numberCheck,
    };
  };

  return {
    comparator,
    rendererCatalogIds,
    subjectCodes,
    boundIdentifiers,
    headline,
    itemConfig: buildItemConfig,
    restoreCard(itemId, record, resolver) {
      let current = record;
      const projectors: ((envelope: RendererReadEnvelope) => RendererReadEnvelope)[] = [];
      if (cardRestorePreparers.length > 0 && typeof current === 'object' && current !== null) {
        for (const prepare of cardRestorePreparers) {
          const prepared = prepare(current as HostItemRecord);
          if (prepared !== undefined) {
            current = prepared.record;
            projectors.push(prepared.projectSurface);
          }
        }
      }
      const restored = HostSurfaceItem.restore(buildItemConfig(itemId, 'card', resolver), current);
      if (!restored.ok) return restored;
      return {
        ok: true,
        item: restored.item,
        readForRenderer(catalogIds = rendererCatalogIds) {
          const envelope = restored.item.readForRenderer(catalogIds);
          return projectors.reduce((surface, project) => project(surface), envelope);
        },
      };
    },
  };
}

/** Default no-finance desktop gen-ui runtime (zero `fin-ui` loaded). */
export const DEFAULT_GENUI_RUNTIME: GenUiRuntime = createGenUiRuntime();

export function itemConfig(itemId: string, presentation: Presentation, resolver: BindingResolver, options?: ItemConfigOptions): HostItemConfig {
  return DEFAULT_GENUI_RUNTIME.itemConfig(itemId, presentation, resolver, options);
}
