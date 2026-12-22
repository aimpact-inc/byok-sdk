import {
  validateValueAgainstSchema,
  type AdmissionError, type CatalogDefinition, type HostItemRecord, type JsonSchema,
} from '@aimpact-inc/gen-ui-host';
import {
  CODE_SAMPLE_SUMMARY_TOTAL_KEY, codeSampleLimit, crossFieldIssues, DEV_CATALOG_ID, readDevLeaf, verificationIssues,
  type DevLeafIssue,
} from '../../widgets/dev-leaf.ts';
import { isPlainObject } from '../../widgets/spec.ts';
import type { PreparedStoredCard, ReportDomainCatalog, ReportExtensions, ReportExtensionsFactory } from '../reports/extensions.ts';
import type { HostStore } from '../store/store.ts';
import { registerDesktopCatalog } from './catalogs.ts';
import catalogDocument from './dev-ui.catalog.json' with { type: 'json' };
import pin from './dev-ui.catalog.pin.json' with { type: 'json' };

/**
 * Single optional Host dev-ui assembly (#3405, leaf catalog proposal §3.2): the ONLY Host module that reads the dev-ui
 * catalog (`dev-ui.catalog.json`, a byte-pinned copy of dev-ui's `src/catalog.json`; `dev-ui.catalog.pin.json` states the
 * pin). The Host cannot import the NSH package, so it reads the same definition from this copy.
 *
 * A build without dev-ui never imports this file, as a no-finance build never imports `finance-assembly.ts`. This product
 * turns it on by wrapping its report extensions in `withDevAssembly` in `extensions/host.ts`, beside the NSH app's
 * `registerDevUiPlugin()`; a fork drops both calls to omit it.
 *
 * dev-ui components are passive leaves that bind no snapshot, so they are never verified evidence. A card shows where its
 * data came from; a verified figure needs a fin-ui snapshot component.
 */

export { DEV_CATALOG_ID };
export type { DevLeafIssue };

const registered = registerDesktopCatalog(catalogDocument, 'dev-ui');
if (registered.catalogId !== DEV_CATALOG_ID) {
  throw new Error('The pinned dev-ui catalog does not carry the dev-ui catalog id');
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const member of Object.values(value)) deepFreeze(member);
  }
  return value;
}

/** The catalog definition, read-only: the one source of every dev-ui schema on this Host. */
export const DEV_UI_CATALOG: CatalogDefinition = deepFreeze(structuredClone(registered.definition));

/** The dev-ui release the pinned catalog comes from. */
export const DEV_UI_VERSION: string = pin.version;

/** The components this Host's dev-ui catalog provides. */
export const DEV_COMPONENTS: ReadonlySet<string> = new Set(registered.components.keys());

const schemaOf = (component: string): JsonSchema | undefined => registered.components.get(component)?.schema;

const DEV_CODE_SAMPLE_CAP = codeSampleLimit(DEV_UI_CATALOG);
const COMPONENT_META_KEYS = new Set(['id', 'component', '@catalogId', 'visibleWhen']);

function leafPropsOf(component: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(component).filter(([key]) => !COMPONENT_META_KEYS.has(key)));
}

/**
 * Applies the shared `readDevLeaf` summary rule before `HostSurfaceItem.restore` re-validates a stored card (#3425):
 * an over-cap `CodeSample` (stored before the 65,536-character cap) is shortened to its plain-text excerpt for
 * validation and projected with `summarizedCharacters` on the renderer surface, without mutating the stored record.
 * Other props and sibling blocks remain intact so invalid stored records still fail closed.
 */
function prepareStoredDevCard(record: HostItemRecord): PreparedStoredCard | undefined {
  if (!isPlainObject(record) || !Array.isArray(record.components)) return undefined;
  const summarizedCharacters = new Map<string, number>();
  const components = record.components.map(component => {
    if (!isPlainObject(component) || typeof component.id !== 'string') return component;
    const catalogId = component['@catalogId'] ?? record.defaultCatalogId;
    if (catalogId !== DEV_CATALOG_ID || component.component !== 'CodeSample') return component;
    const reading = readDevLeaf('CodeSample', leafPropsOf(component), DEV_CODE_SAMPLE_CAP);
    if (reading.kind !== 'summary') return component;
    summarizedCharacters.set(component.id, reading.characters);
    return { ...component, sourceCode: reading.excerpt };
  });
  if (summarizedCharacters.size === 0) return undefined;
  return {
    record: { ...record, components },
    projectSurface(envelope) {
      if (envelope.kind !== 'surface') return envelope;
      const surface = envelope.createSurface.createSurface;
      const projected = surface.components.map(component => {
        const catalogId = component['@catalogId'] ?? surface.catalogId;
        if (catalogId !== DEV_CATALOG_ID || component.component !== 'CodeSample') return component;
        const total = summarizedCharacters.get(component.id);
        return total === undefined ? component : { ...component, [CODE_SAMPLE_SUMMARY_TOTAL_KEY]: total };
      });
      return {
        ...envelope,
        createSurface: {
          ...envelope.createSurface,
          createSurface: { ...surface, components: projected },
        },
      };
    },
  };
}

/**
 * The registration data for `render_widget` and `dynamic_report.v2`: one gen-ui runtime draws both, so the catalog
 * registers once. Cards admit its components; reports refuse them (gen-ui's report presentation takes no passive leaf),
 * so a dev-ui card never backs a report source or its number checks. No adapters: nothing is bound to a snapshot.
 */
export const DEV_GENUI_CATALOG: ReportDomainCatalog = {
  catalog: DEV_UI_CATALOG,
  adapters: {},
  rendererSupported: true,
  cardSupported: true,
  prepareStoredCard: prepareStoredDevCard,
};

/** Adds the dev-ui catalog to a product's report extensions, keeping its registry, outlet and widget assembly. */
export function withDevAssembly(factory: ReportExtensionsFactory): ReportExtensionsFactory {
  const composed = (store: HostStore): ReportExtensions => {
    const base = factory(store);
    return { ...base, genui: { ...base.genui, catalogs: [...(base.genui?.catalogs ?? []), DEV_GENUI_CATALOG] } };
  };
  return factory.widgetAssembly === undefined ? composed : Object.assign(composed, { widgetAssembly: factory.widgetAssembly });
}

/**
 * gen-ui's schema messages carry the props' own numbers and keys; each becomes a reason with only the schema's words.
 * A message this list does not know becomes the generic reason so prop content is never echoed.
 */
const SCHEMA_REASONS: readonly (readonly [RegExp, (match: RegExpMatchArray) => string])[] = [
  [/^Missing required property /, () => 'is required'],
  [/^Unexpected property /, () => 'is not a property of this component'],
  [/^Expected type ([a-z]+)\b/, match => `must be of type ${match[1]}`],
  [/^Expected const /, () => 'must be the value the catalog fixes'],
  [/^Expected one of /, () => 'is not one of the allowed values'],
  [/^String shorter than minLength (\d+)$/, match => `must have at least ${match[1]} characters`],
  [/^String longer than maxLength (\d+)$/, match => `must have at most ${match[1]} characters`],
  [/^Array shorter than minItems (\d+)$/, match => `must have at least ${match[1]} items`],
  [/^Array longer than maxItems (\d+)$/, match => `must have at most ${match[1]} items`],
];

function schemaReason(error: AdmissionError): string {
  for (const [pattern, reason] of SCHEMA_REASONS) {
    const match = error.message.match(pattern);
    if (match !== null) return reason(match);
  }
  return 'does not match the catalog schema';
}

export type DevLeafCheck =
  | { readonly ok: true; readonly value: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly issues: readonly [DevLeafIssue, ...DevLeafIssue[]] };

const refused = (issues: readonly DevLeafIssue[]): DevLeafCheck | undefined => {
  const [first, ...rest] = issues;
  return first === undefined ? undefined : { ok: false, issues: [first, ...rest] };
};

/**
 * The Host pre-check of one new dev-ui leaf (proposal §3.2 item 1, §3.4): dispatch by `component` first, then that
 * component's own schema with the catalog's root `$defs` (never the whole catalog as one validator), then the evidence
 * rule and the cross-field rules. `props` are the leaf's props without `component`. Issues name the component, a JSON
 * Pointer and a reason, never the props' content. An accepted leaf is a private copy.
 */
export function checkDevLeaf(component: string, props: unknown): DevLeafCheck {
  const schema = schemaOf(component);
  if (schema === undefined) return { ok: false, issues: [{ component, pointer: '', reason: 'is not a component of the dev-ui catalog' }] };
  const leaf = isPlainObject(props) ? { component, ...props } : props;
  const claims = verificationIssues(component, props);
  const claimed = new Set(claims.map(issue => issue.pointer));
  const schemaIssues = validateValueAgainstSchema(leaf, schema, DEV_UI_CATALOG, '')
    .filter(error => !claimed.has(error.pointer))
    .map(error => ({ component, pointer: error.pointer, reason: schemaReason(error) }));
  // The cross-field rules read a shape the schema accepted.
  const issues = claims.length > 0 || schemaIssues.length > 0 ? [...claims, ...schemaIssues] : crossFieldIssues(component, props);
  // The schemas admit only an object, so accepted props are one.
  return refused(issues) ?? { ok: true, value: structuredClone(props as Readonly<Record<string, unknown>>) };
}
