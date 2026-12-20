// npm-style range matching for manifest `engines`, without an OR operator
// (the manifest schema admits no `|`). Ranges join comparators with spaces.

interface Version {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
}

type Operator = '<' | '<=' | '>' | '>=' | '=';
interface Comparator {
  readonly operator: Operator;
  readonly version: Version;
}

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const PARTIAL = /^(0|[1-9]\d*|[xX*])(?:\.(0|[1-9]\d*|[xX*]))?(?:\.(0|[1-9]\d*|[xX*]))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const COMPARATOR = /^(<=|>=|<|>|=|~|\^)?(.*)$/u;
const WILD = new Set(['x', 'X', '*']);

function prerelease(text: string | undefined): readonly (string | number)[] {
  return text === undefined ? [] : text.split('.').map(part => (/^\d+$/u.test(part) ? Number(part) : part));
}

/** Parse an exact SemVer version; `undefined` when it is not one. */
export function parseVersion(text: string): Version | undefined {
  const match = VERSION.exec(text);
  if (match === null) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: prerelease(match[4]) };
}

function compareIdentifiers(a: string | number, b: string | number): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'number') return -1;
  if (typeof b === 'number') return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareVersions(a: Version, b: Version): number {
  const core = a.major - b.major || a.minor - b.minor || a.patch - b.patch;
  if (core !== 0) return core;
  if (a.prerelease.length === 0 || b.prerelease.length === 0) return b.prerelease.length - a.prerelease.length;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index++) {
    if (index >= a.prerelease.length) return -1;
    if (index >= b.prerelease.length) return 1;
    const order = compareIdentifiers(a.prerelease[index]!, b.prerelease[index]!);
    if (order !== 0) return order;
  }
  return 0;
}

const v = (major: number, minor: number, patch: number, pre: readonly (string | number)[] = []): Version =>
  ({ major, minor, patch, prerelease: pre });
const FLOOR = [0] as const;

interface Partial {
  readonly major?: number;
  readonly minor?: number;
  readonly patch?: number;
  readonly prerelease: readonly (string | number)[];
}

function parsePartial(text: string): Partial | undefined {
  const match = PARTIAL.exec(text);
  if (match === null) return undefined;
  const parts = [match[1], match[2], match[3]].map(part => (part === undefined || WILD.has(part) ? undefined : Number(part)));
  // A wildcard cannot be followed by a number (`1.x.3`).
  if ((parts[0] === undefined && (parts[1] !== undefined || parts[2] !== undefined)) || (parts[1] === undefined && parts[2] !== undefined)) {
    return undefined;
  }
  return { major: parts[0], minor: parts[1], patch: parts[2], prerelease: prerelease(match[4]) };
}

function desugar(operator: string | undefined, p: Partial): Comparator[] | undefined {
  const { major, minor, patch, prerelease: pre } = p;
  if (major === undefined) return operator === '<' || operator === '>' ? [{ operator: '<', version: v(0, 0, 0, FLOOR) }] : [];
  const lower = v(major, minor ?? 0, patch ?? 0, pre);
  const nextMajor = v(major + 1, 0, 0, FLOOR);
  const nextMinor = v(major, (minor ?? 0) + 1, 0, FLOOR);
  switch (operator) {
    case undefined:
    case '=':
      if (minor === undefined) return [{ operator: '>=', version: lower }, { operator: '<', version: nextMajor }];
      if (patch === undefined) return [{ operator: '>=', version: lower }, { operator: '<', version: nextMinor }];
      return [{ operator: '=', version: lower }];
    case '>':
      if (minor === undefined) return [{ operator: '>=', version: nextMajor }];
      if (patch === undefined) return [{ operator: '>=', version: nextMinor }];
      return [{ operator: '>', version: lower }];
    case '>=':
      return [{ operator: '>=', version: lower }];
    case '<':
      return [{ operator: '<', version: patch === undefined ? v(major, minor ?? 0, 0, FLOOR) : lower }];
    case '<=':
      if (minor === undefined) return [{ operator: '<', version: nextMajor }];
      if (patch === undefined) return [{ operator: '<', version: nextMinor }];
      return [{ operator: '<=', version: lower }];
    case '~':
      return [{ operator: '>=', version: lower }, { operator: '<', version: minor === undefined ? nextMajor : nextMinor }];
    case '^': {
      let upper: Version;
      if (major > 0 || minor === undefined) upper = nextMajor;
      else if (minor > 0 || patch === undefined) upper = nextMinor;
      else upper = v(0, 0, (patch ?? 0) + 1, FLOOR);
      return [{ operator: '>=', version: lower }, { operator: '<', version: upper }];
    }
    default:
      return undefined;
  }
}

/** Parse a range into its comparators; `undefined` when it cannot be read. */
export function parseRange(range: string): readonly Comparator[] | undefined {
  const tokens = range.trim().split(/\s+/u).filter(token => token.length > 0);
  if (tokens.length === 0) return undefined;
  const hyphen = tokens.indexOf('-');
  if (hyphen !== -1) {
    if (tokens.length !== 3 || hyphen !== 1) return undefined;
    const from = parsePartial(tokens[0]!);
    const to = parsePartial(tokens[2]!);
    if (from === undefined || to === undefined) return undefined;
    const low = desugar('>=', from);
    const high = desugar('<=', to);
    return low === undefined || high === undefined ? undefined : [...low, ...high];
  }
  const comparators: Comparator[] = [];
  for (const token of tokens) {
    const match = COMPARATOR.exec(token)!;
    const partial = parsePartial(match[2]!);
    if (partial === undefined) return undefined;
    const desugared = desugar(match[1], partial);
    if (desugared === undefined) return undefined;
    comparators.push(...desugared);
  }
  return comparators;
}

function test(comparator: Comparator, version: Version): boolean {
  const order = compareVersions(version, comparator.version);
  switch (comparator.operator) {
    case '<': return order < 0;
    case '<=': return order <= 0;
    case '>': return order > 0;
    case '>=': return order >= 0;
    case '=': return order === 0;
  }
}

/**
 * Whether `version` satisfies `range`, with npm's rule that a prerelease only
 * matches a range naming a prerelease of the same major.minor.patch.
 * `undefined` when either cannot be read.
 */
export function satisfiesRange(version: string, range: string): boolean | undefined {
  const parsed = parseVersion(version);
  const comparators = parseRange(range);
  if (parsed === undefined || comparators === undefined) return undefined;
  if (!comparators.every(comparator => test(comparator, parsed))) return false;
  if (parsed.prerelease.length === 0) return true;
  return comparators.some(({ version: bound }) => bound.prerelease.length > 0
    && bound.major === parsed.major && bound.minor === parsed.minor && bound.patch === parsed.patch);
}
