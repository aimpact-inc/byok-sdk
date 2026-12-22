/**
 * The dev-ui leaf rules that the Host and the NSH renderer share (leaf catalog proposal §3.2, §3.4, §3.5, #3405):
 * the evidence rule, the cross-field rules a JSON Schema cannot state, and how a stored leaf reads. Pure and
 * QuickJS-portable, so both sides give one answer for one input.
 *
 * Imported only by the two optional dev assemblies (`src/host/genui/dev-assembly.ts` and
 * `nsh-app/src/features/conversation/genui/dev-assembly.tsx`). The schemas and their caps are not stated here: each side
 * reads them from its dev-ui catalog (the Host its pinned copy, the NSH app the package's own).
 */

export const DEV_CATALOG_ID = 'aimpact-inc/nsh-dev-ui/dev/v1' as const;

/** One reason a leaf's props are refused. */
export interface DevLeafIssue {
  readonly component: string;
  /** JSON Pointer into the leaf's props (`''` is the props themselves). */
  readonly pointer: string;
  /** Why, in words that never repeat the props' own text or numbers. */
  readonly reason: string;
}

/**
 * Props by which a card would claim the Host verified its figures: a snapshot binding (`snapshot`, `snapshotRef`) or a
 * verified mark. A dev-ui card shows where its data came from and is never verified; a verified figure needs a fin-ui
 * snapshot component the Host binds to the same task's `snapshotRef`.
 */
const VERIFICATION_CLAIM_KEYS = ['verified', 'snapshot', 'snapshotRef'] as const;

export const VERIFICATION_CLAIM_REASON = 'cannot mark a plugin card as verified: a verified figure needs a fin-ui snapshot component';

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The evidence rule (proposal §3.2 item 2): a refusal for each verification claim the props carry. */
export function verificationIssues(component: string, props: unknown): DevLeafIssue[] {
  if (!isRecord(props)) return [];
  return VERIFICATION_CLAIM_KEYS
    .filter(key => Object.hasOwn(props, key))
    .map(key => ({ component, pointer: `/${key}`, reason: VERIFICATION_CLAIM_REASON }));
}

const DUPLICATE_ID = 'repeats an id used earlier in this list';

/** An issue for each item whose `id` an earlier item of the same list already used. */
function duplicateIds(component: string, items: unknown, at: string): DevLeafIssue[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const issues: DevLeafIssue[] = [];
  items.forEach((item, index) => {
    if (!isRecord(item) || typeof item.id !== 'string') return;
    if (seen.has(item.id)) issues.push({ component, pointer: `${at}/${index}/id`, reason: DUPLICATE_ID });
    seen.add(item.id);
  });
  return issues;
}

/** `MetricCards`: unique metric ids; `values` may be left out, and when present holds at least two finite numbers. */
function metricCardsIssues(props: Readonly<Record<string, unknown>>): DevLeafIssue[] {
  const component = 'MetricCards';
  const issues = duplicateIds(component, props.stats, '/stats');
  if (!Array.isArray(props.stats)) return issues;
  props.stats.forEach((stat, index) => {
    if (!isRecord(stat) || stat.values === undefined) return;
    const at = `/stats/${index}/values`;
    if (!Array.isArray(stat.values) || stat.values.length < 2) {
      issues.push({ component, pointer: at, reason: 'needs at least two numbers to draw a trend' });
      return;
    }
    stat.values.forEach((value, point) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) issues.push({ component, pointer: `${at}/${point}`, reason: 'must be a finite number' });
    });
  });
  return issues;
}

/** `StructuredDetails`: section ids unique among the sections, row ids unique within their section. */
function structuredDetailsIssues(props: Readonly<Record<string, unknown>>): DevLeafIssue[] {
  const component = 'StructuredDetails';
  const issues = duplicateIds(component, props.sections, '/sections');
  if (!Array.isArray(props.sections)) return issues;
  props.sections.forEach((section, index) => {
    if (isRecord(section)) issues.push(...duplicateIds(component, section.rows, `/sections/${index}/rows`));
  });
  return issues;
}

const CROSS_FIELD: Readonly<Record<string, (props: Readonly<Record<string, unknown>>) => DevLeafIssue[]>> = {
  MetricCards: metricCardsIssues,
  StructuredDetails: structuredDetailsIssues,
};

/**
 * The cross-field rules of proposal §3.4 for `component`. They read the props defensively: the NSH renderer runs them
 * on props no schema has checked, and the Host runs them after its schema check.
 */
export function crossFieldIssues(component: string, props: unknown): DevLeafIssue[] {
  const rules = Object.hasOwn(CROSS_FIELD, component) ? CROSS_FIELD[component] : undefined;
  return rules === undefined || !isRecord(props) ? [] : rules(props);
}

/** Every refusal of the rules both sides apply without a schema: the evidence rule, then the cross-field rules. */
export function devLeafIssues(component: string, props: unknown): DevLeafIssue[] {
  return [...verificationIssues(component, props), ...crossFieldIssues(component, props)];
}

/** The new-input cap on `CodeSample.sourceCode`, as `catalog` states it: one source, the catalog. */
export function codeSampleLimit(catalog: unknown): number {
  const components = isRecord(catalog) ? catalog.components : undefined;
  const sample = isRecord(components) ? components.CodeSample : undefined;
  const properties = isRecord(sample) ? sample.properties : undefined;
  const sourceCode = isRecord(properties) ? properties.sourceCode : undefined;
  const limit = isRecord(sourceCode) ? sourceCode.maxLength : undefined;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
    throw new Error('The dev-ui catalog states no CodeSample sourceCode cap');
  }
  return limit;
}

/** How many characters a stored sample's plain-text summary keeps. */
export const CODE_SAMPLE_EXCERPT_CHARACTERS = 2000;

/**
 * Total character count attached by Host restore when summarizing an over-cap stored `CodeSample` (#3425).
 * `dev-ui.catalog.json` closes `CodeSample` (`additionalProperties: false`), so new input and stored records
 * cannot supply this field; only the Host's restore projection attaches it after `HostSurfaceItem.restore`
 * validates the excerpt.
 */
export const CODE_SAMPLE_SUMMARY_TOTAL_KEY = 'summarizedCharacters' as const;

/** A string's length as JSON Schema counts it: Unicode code points, not UTF-16 units. */
function characterCount(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function firstCharacters(text: string, count: number): string {
  let end = 0;
  let taken = 0;
  for (const character of text) {
    if (taken === count) break;
    end += character.length;
    taken += 1;
  }
  return text.slice(0, end);
}

/** How a renderer draws one stored dev-ui leaf. */
export type DevLeafReading =
  /** As the dev-ui leaf. */
  | { readonly kind: 'leaf' }
  /** A `CodeSample` over the cap: its first characters as plain text, and its whole length for the note on the rest. */
  | { readonly kind: 'summary'; readonly excerpt: string; readonly characters: number }
  /** Refused by the evidence or a cross-field rule: the block's notice instead of the leaf. */
  | { readonly kind: 'notice'; readonly issues: readonly [DevLeafIssue, ...DevLeafIssue[]] };

/**
 * How a stored dev-ui leaf reads (proposal §3.2, §3.4, §3.5, #3425): the rules the Host pre-check also applies give
 * the notice; a `CodeSample` stored before the cap existed (dev-ui 0.7.0 had none) and over `codeSampleCap` reads as a
 * plain-text summary, where new input over it is refused. Never changes the stored props.
 *
 * Pass `{ allowProjected: true }` on the renderer side so a `CodeSample` already shortened by Host restore carries its
 * original length into the same summary reading; Host restore leaves `allowProjected` false so stored records on disk
 * cannot spoof the field.
 */
export function readDevLeaf(
  component: string,
  props: unknown,
  codeSampleCap: number,
  options?: { readonly allowProjected?: boolean },
): DevLeafReading {
  const [first, ...rest] = devLeafIssues(component, props);
  if (first !== undefined) return { kind: 'notice', issues: [first, ...rest] };
  if (component !== 'CodeSample' || !isRecord(props) || typeof props.sourceCode !== 'string') return { kind: 'leaf' };
  if (options?.allowProjected === true) {
    const total = props[CODE_SAMPLE_SUMMARY_TOTAL_KEY];
    if (typeof total === 'number' && Number.isInteger(total) && total > codeSampleCap) {
      return { kind: 'summary', excerpt: firstCharacters(props.sourceCode, CODE_SAMPLE_EXCERPT_CHARACTERS), characters: total };
    }
  }
  const characters = characterCount(props.sourceCode);
  return characters <= codeSampleCap
    ? { kind: 'leaf' }
    : { kind: 'summary', excerpt: firstCharacters(props.sourceCode, CODE_SAMPLE_EXCERPT_CHARACTERS), characters };
}
