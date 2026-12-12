import { validateSnapshot as validateFinanceSnapshot } from '@aimpact-inc/fin-ui-spec';
import type { ResultIssue } from '@byok-sdk/protocol';
import type { z } from 'zod';
import { WIDGET_LIMITS } from './limits.ts';
import { isPlainObject, type Catalog, type FinanceModelArgs, type FinanceSnapshotMap, type ModelArgs } from './spec.ts';
import type { WidgetErrorCode, WidgetFailure, WidgetOutcome } from './types.ts';

/**
 * The single validation of a `render_widget` call (ADR-053 D3, D5 rule 4, D6). Both steps are pure. Finding the
 * referenced tool result, the quotas and the `replaces` target need Host state and belong to the caller.
 */

function pointerOf(path: readonly PropertyKey[]): string {
  return path.map(token => `/${String(token).replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');
}

function refuse(error: WidgetErrorCode, reason: string, issues: ResultIssue[]): { ok: false; failure: WidgetFailure } {
  return { ok: false, failure: { error, reason, issues: issues.slice(0, WIDGET_LIMITS.issues), truncated: issues.length > WIDGET_LIMITS.issues } };
}

/** The JSON Schema keyword for a zod issue, or the rule name of a cross-member check. */
function keywordOf(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case 'invalid_type': return 'type';
    case 'invalid_value': return 'enum';
    case 'invalid_union': return issue.discriminator === undefined ? 'anyOf' : 'enum';
    case 'invalid_format': return issue.format === 'regex' ? 'pattern' : 'format';
    case 'too_big': return issue.origin === 'string' ? 'maxLength' : issue.origin === 'array' ? 'maxItems' : 'maximum';
    case 'too_small': return issue.origin === 'string' ? 'minLength' : issue.origin === 'array' ? 'minItems' : 'minimum';
    case 'custom': return String(issue.params?.keyword);
    default: return issue.code;
  }
}

function issuesOf(error: z.ZodError, base = ''): ResultIssue[] {
  return error.issues.flatMap(issue => issue.code === 'unrecognized_keys'
    ? issue.keys.map(key => ({ pointer: base + pointerOf([...issue.path, key]), keyword: 'additionalProperties', message: 'Unrecognized key' }))
    : [{ pointer: base + pointerOf(issue.path), keyword: keywordOf(issue), message: issue.message }]);
}

/**
 * Whether `Buffer.byteLength(JSON.stringify(value)) > cap`, for any value that `JSON.parse` can produce.
 * `JSON.stringify` overflows the call stack on nesting that fits in the arguments cap, so this keeps its own stack.
 * Each lower bound is checked before any work that grows with the value. The exception is listing one object's own
 * keys, which JavaScript cannot do in part.
 */
function exceeds(value: unknown, cap: number): boolean {
  let remaining = cap;
  const pending = [value];
  while (pending.length > 0) {
    const node = pending.pop();
    if (typeof node === 'string') {
      // Two quotes, and at least one byte for each UTF-16 unit.
      if (node.length + 2 > remaining) return true;
      remaining -= Buffer.byteLength(JSON.stringify(node));
    } else if (Array.isArray(node)) {
      // Two brackets, the commas, and at least one byte for each member.
      if (node.length > 0 && 2 * node.length + 1 > remaining) return true;
      remaining -= Math.max(2, node.length + 1);
      for (const member of node) pending.push(member);
    } else if (typeof node === 'object' && node !== null) {
      const keys = Object.keys(node);
      remaining -= Math.max(2, keys.length + 1);
      for (const key of keys) {
        // Two quotes, a colon, and at least one byte for the member.
        if (key.length + 4 > remaining) return true;
        remaining -= Buffer.byteLength(JSON.stringify(key)) + 1;
        pending.push((node as Record<string, unknown>)[key]);
      }
    } else {
      // `null` is 4 bytes. A non-finite number becomes `null`, and `jsonFault` then refuses it.
      remaining -= typeof node === 'boolean' || Number.isFinite(node) ? String(node).length : 4;
    }
    if (remaining < 0) return true;
  }
  return false;
}

function tooLarge(what: string, cap: number) {
  return refuse('WIDGET_TOO_LARGE', 'over-cap', [{ pointer: '', keyword: 'over-cap', message: `The ${what} is over the cap of ${cap} bytes of JSON` }]);
}

/**
 * The first place where a value is not JSON data, such as a `Date` or the `Infinity` that `JSON.parse` makes of
 * `1e999`, or nests too deep. It descends no further than the limit. Every value passes this check before zod, which
 * recurses, sees it.
 */
function jsonFault(value: unknown, base = '', path: readonly string[] = []): ResultIssue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return undefined;
  const pointer = base + pointerOf(path);
  if (!Array.isArray(value) && !isPlainObject(value)) return { pointer, keyword: 'not-plain-json', message: 'Not a JSON value' };
  if (path.length === WIDGET_LIMITS.jsonDepth) {
    return { pointer, keyword: 'too-deep', message: `Nests JSON deeper than ${WIDGET_LIMITS.jsonDepth} levels` };
  }
  for (const [key, child] of Object.entries(value)) {
    const fault = jsonFault(child, base, [...path, key]);
    if (fault) return fault;
  }
  return undefined;
}

/** Checks the arguments of one call against a catalog. Arguments over the byte cap are not inspected further. */
export function validateWidgetArgs<Args extends ModelArgs>(args: unknown, catalog: Catalog<Args>): WidgetOutcome<Args> {
  if (exceeds(args, WIDGET_LIMITS.argsBytes)) return tooLarge('arguments object', WIDGET_LIMITS.argsBytes);
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return refuse('WIDGET_INVALID', 'schema-mismatch', [{ pointer: '', keyword: 'type', message: 'The arguments must be an object' }]);
  }
  const component = 'component' in args ? args.component : undefined;
  if (typeof component !== 'string') {
    return refuse('WIDGET_INVALID', 'schema-mismatch', [{ pointer: '/component', keyword: 'type', message: 'component must be a string' }]);
  }
  const schema = catalog.argsSchemas.get(component);
  if (!schema) {
    return refuse('WIDGET_UNKNOWN_COMPONENT', 'unknown-component', [{ pointer: '/component', keyword: 'enum', message: 'Not a component of the Host catalog' }]);
  }

  const fault = jsonFault(args);
  if (fault) return refuse('WIDGET_INVALID', fault.keyword, [fault]);
  const parsed = schema.safeParse(args);
  // A copy, because a record schema returns its input object. `structuredClone` keeps an own `__proto__` key as a key.
  return parsed.success ? { ok: true, value: structuredClone(parsed.data) } : refuse('WIDGET_INVALID', 'schema-mismatch', issuesOf(parsed.error));
}

const isPointer = (pointer: string): boolean => (pointer === '' || pointer.startsWith('/')) && !/~(?![01])/.test(pointer);

/** Follows a well-formed RFC 6901 pointer. `undefined`, which is not a JSON value, means that it selects nothing. */
function select(document: unknown, pointer: string): unknown {
  let node = document;
  for (const raw of pointer.split('/').slice(1)) {
    const token = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (node === null || typeof node !== 'object' || !Object.hasOwn(node, token)) return undefined;
    if (Array.isArray(node) && !/^(?:0|[1-9][0-9]*)$/.test(token)) return undefined;
    node = (node as Record<string, unknown>)[token];
  }
  return node;
}

/**
 * The snapshot a finance call binds: the value `snapshotRef.pointer` selects in the tool result, checked against the
 * component's fin-ui schema and its props, as a copy that shares no object with the result.
 */
export function validateSnapshot(args: FinanceModelArgs, payload: unknown): WidgetOutcome<FinanceSnapshotMap[FinanceModelArgs['component']]> {
  const base = args.snapshotRef.pointer ?? '';
  if (!isPointer(base)) {
    // The text is not echoed: a malformed pointer is not a valid issue pointer.
    return refuse('SNAPSHOT_INVALID', 'pointer-malformed', [{ pointer: '', keyword: 'pointer', message: 'snapshotRef.pointer is not a JSON Pointer' }]);
  }
  const selected = select(payload, base);
  if (selected === undefined) {
    return refuse('SNAPSHOT_INVALID', 'pointer-not-found', [{ pointer: base, keyword: 'pointer', message: 'snapshotRef.pointer selects nothing in the tool result' }]);
  }
  // Only the selected value, so a pointer can reach a valid part of a deep result. No snapshot schema nests deeper than 4.
  const fault = jsonFault(selected, base);
  if (fault) return refuse('SNAPSHOT_INVALID', fault.keyword, [fault]);
  const parsed = validateFinanceSnapshot(args.component, selected);
  if (!parsed.ok) {
    return refuse('SNAPSHOT_INVALID', 'schema-mismatch', parsed.issues.map(({ path, keyword, message }) => ({ pointer: base + pointerOf(path), keyword, message })));
  }
  if (args.component === 'metric_compare') {
    const { metrics } = parsed.value as FinanceSnapshotMap['metric_compare'];
    const declared = new Set(metrics.map(({ id }) => id));
    const missing = args.props.metrics.filter(id => !declared.has(id));
    if (missing.length > 0) {
      return refuse('SNAPSHOT_INVALID', 'schema-mismatch', missing.map(metric => ({
        pointer: base + pointerOf(['values', metric]), keyword: 'missing-key', message: 'The props show this metric',
      })));
    }
  }
  // fin-ui's validator returns the input itself; the Host keeps its own copy.
  return { ok: true, value: structuredClone(parsed.value) };
}
