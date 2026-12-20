import type { ResultIssue } from '@byok-sdk/protocol';
import type { z } from 'zod';
import { validateDataTableSnapshot } from './data-table.ts';
import { WIDGET_LIMITS } from './limits.ts';
import {
  DATA_TABLE_WIDGET_COMPONENT, isPlainObject,
  type Catalog, type ModelArgs, type SnapshotModelArgs, type WidgetDomainAssembly,
} from './spec.ts';
import type { WidgetErrorCode, WidgetFailure, WidgetOutcome } from './types.ts';

/**
 * The single validation of a `render_widget` call (ADR-053 D3, D5 rule 4, D6; #3216). Both steps are pure and carry
 * zero `fin-ui` / `@aimpact-inc/fin-ui-spec` imports — optional domain assemblies (such as finance widgets) supply
 * their own snapshot validators through `assemblies`.
 */

export function pointerOf(path: readonly PropertyKey[]): string {
  return path.map(token => `/${String(token).replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');
}

export function refuseWidget(error: WidgetErrorCode, reason: string, issues: ResultIssue[]): { ok: false; failure: WidgetFailure } {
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
 */
function exceeds(value: unknown, cap: number): boolean {
  let remaining = cap;
  const pending = [value];
  while (pending.length > 0) {
    const node = pending.pop();
    if (typeof node === 'string') {
      if (node.length + 2 > remaining) return true;
      remaining -= Buffer.byteLength(JSON.stringify(node));
    } else if (Array.isArray(node)) {
      if (node.length > 0 && 2 * node.length + 1 > remaining) return true;
      remaining -= Math.max(2, node.length + 1);
      for (const member of node) pending.push(member);
    } else if (typeof node === 'object' && node !== null) {
      const keys = Object.keys(node);
      remaining -= Math.max(2, keys.length + 1);
      for (const key of keys) {
        if (key.length + 4 > remaining) return true;
        remaining -= Buffer.byteLength(JSON.stringify(key)) + 1;
        pending.push((node as Record<string, unknown>)[key]);
      }
    } else {
      remaining -= typeof node === 'boolean' || Number.isFinite(node) ? String(node).length : 4;
    }
    if (remaining < 0) return true;
  }
  return false;
}

function tooLarge(what: string, cap: number) {
  return refuseWidget('WIDGET_TOO_LARGE', 'over-cap', [{ pointer: '', keyword: 'over-cap', message: `The ${what} is over the cap of ${cap} bytes of JSON` }]);
}

/**
 * The first place where a value is not JSON data, such as a `Date` or the `Infinity` that `JSON.parse` makes of
 * `1e999`, or nests too deep. It descends no further than the limit.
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
    return refuseWidget('WIDGET_INVALID', 'schema-mismatch', [{ pointer: '', keyword: 'type', message: 'The arguments must be an object' }]);
  }
  const component = 'component' in args ? args.component : undefined;
  if (typeof component !== 'string') {
    return refuseWidget('WIDGET_INVALID', 'schema-mismatch', [{ pointer: '/component', keyword: 'type', message: 'component must be a string' }]);
  }
  const schema = catalog.argsSchemas.get(component);
  if (!schema) {
    return refuseWidget('WIDGET_UNKNOWN_COMPONENT', 'unknown-component', [{ pointer: '/component', keyword: 'enum', message: 'Not a component of the Host catalog' }]);
  }

  const fault = jsonFault(args);
  if (fault) return refuseWidget('WIDGET_INVALID', fault.keyword, [fault]);
  const parsed = schema.safeParse(args);
  // A copy, because a record schema returns its input object. `structuredClone` keeps an own `__proto__` key as a key.
  return parsed.success ? { ok: true, value: structuredClone(parsed.data) } : refuseWidget('WIDGET_INVALID', 'schema-mismatch', issuesOf(parsed.error));
}

const isPointer = (pointer: string): boolean => (pointer === '' || pointer.startsWith('/')) && !/~(?![01])/.test(pointer);

/**
 * Follows a well-formed RFC 6901 pointer. `undefined`, which is not a JSON value, means that it selects nothing. A
 * plugin card (`chat.toolview`) selects its props with the same rule.
 */
export function selectPointer(document: unknown, pointer: string): unknown {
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
 * Validates the snapshot a snapshot-bound widget call binds: selects `snapshotRef.pointer`, checks plain-JSON depth,
 * and delegates built-in `data_table` to `validateDataTableSnapshot` or optional domain components to `assemblies`.
 */
export function validateSnapshot(
  args: SnapshotModelArgs,
  payload: unknown,
  assemblies: readonly WidgetDomainAssembly[] = [],
): WidgetOutcome<unknown> {
  const base = args.snapshotRef.pointer ?? '';
  if (!isPointer(base)) {
    return refuseWidget('SNAPSHOT_INVALID', 'pointer-malformed', [{ pointer: '', keyword: 'pointer', message: 'snapshotRef.pointer is not a JSON Pointer' }]);
  }
  const selected = selectPointer(payload, base);
  if (selected === undefined) {
    return refuseWidget('SNAPSHOT_INVALID', 'pointer-not-found', [{ pointer: base, keyword: 'pointer', message: 'snapshotRef.pointer selects nothing in the tool result' }]);
  }
  const fault = jsonFault(selected, base);
  if (fault) return refuseWidget('SNAPSHOT_INVALID', fault.keyword, [fault]);

  if (args.component === DATA_TABLE_WIDGET_COMPONENT) {
    const parsed = validateDataTableSnapshot(selected);
    if (!parsed.ok) {
      return refuseWidget('SNAPSHOT_INVALID', 'schema-mismatch', parsed.issues.map(({ path, message }) => ({
        pointer: `${base}${path}`, keyword: 'schema-mismatch', message,
      })));
    }
    const requestedColumns = (args.props as { readonly columns?: readonly string[] }).columns;
    if (requestedColumns !== undefined) {
      const declared = new Set(parsed.value.columns.map(column => column.key));
      const missing = requestedColumns.filter(key => !declared.has(key));
      if (missing.length > 0) {
        return refuseWidget('SNAPSHOT_INVALID', 'schema-mismatch', missing.map(key => ({
          pointer: base + pointerOf(['columns', key]), keyword: 'missing-key', message: `The props request unknown column ${key}`,
        })));
      }
    }
    return { ok: true, value: structuredClone(parsed.value) };
  }

  for (const assembly of assemblies) {
    if (assembly.components.some(component => component.name === args.component)) {
      return assembly.validateSnapshot(args.component, args.props as Readonly<Record<string, unknown>>, selected, base);
    }
  }
  return refuseWidget('SNAPSHOT_INVALID', 'schema-mismatch', [{ pointer: base, keyword: 'unknown-component', message: 'No snapshot validator is registered for this component' }]);
}
