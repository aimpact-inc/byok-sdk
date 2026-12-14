import type { ReportError, ReportErrorCode } from '@aimpact-inc/gen-ui-host';
import type { ResultIssue } from '@byok-sdk/protocol';
import type { SourceRefRule } from '../reports/extensions.ts';
import type { ReportToolErrorCode, ReportToolOutcome, ToolFailure, WidgetErrorCode } from '../../widgets/types.ts';

/**
 * The one table from gen-ui admission codes to the codes the widget and report tools answer (#2975 O1 (b), #3216).
 * A code a tool's translator never lets through maps to `null`: meeting one is a translator defect, so it throws rather
 * than guess a code for the model. A `binding_unavailable` carries the app resolver's reason, which maps through its
 * own closed table the same way.
 */

interface Mapped<E extends string> {
  readonly error: E;
  /** The `reason` and issue keyword the model sees. */
  readonly rule: string;
  readonly message: string;
  /** gen-ui's own message names the model's text that failed, such as the unsupported number, so it is passed on. */
  readonly modelText?: true;
}

type WidgetCode = Exclude<WidgetErrorCode, 'WIDGET_TASK_INACTIVE'>;
type ReportCode = Exclude<ReportToolErrorCode, 'WIDGET_TASK_INACTIVE'>;

const WIDGET_CODES = {
  registration_data_prop: null,
  registration_numeric_prop: null,
  registration_prop_type: null,
  registration_declaration: null,
  binding_shape: null,
  binding_path: null,
  binding_template: null,
  binding_function: null,
  text_not_string: null,
  // The term is not repeated (ADR-056 D11).
  text_rejected: { error: 'WIDGET_INVALID', rule: 'forbidden_term', message: 'This text contains a term the app does not allow; rephrase it' },
  text_markup: { error: 'WIDGET_INVALID', rule: 'text_markup', message: 'This text may not contain markup' },
  accessibility_model_text: null,
  member_not_allowed: null,
  data_model_write: null,
  input_path_outside_ui: null,
  catalog_not_installed: null,
  source_untrusted: { error: 'SNAPSHOT_REF_UNAVAILABLE', rule: 'unavailable', message: 'The task cannot supply this snapshot' },
  snapshot_invalid: { error: 'SNAPSHOT_INVALID', rule: 'schema-mismatch', message: 'The data tool result did not provide a valid snapshot' },
  identity_immutable: null,
  schema_invalid: { error: 'WIDGET_INVALID', rule: 'schema-mismatch', message: 'This value is not allowed here; an empty text is not shown' },
  binding_unavailable: null,
  presentation_disallowed: null,
  limit_exceeded: { error: 'WIDGET_TOO_LARGE', rule: 'over-cap', message: 'The resolved widget is over its size cap' },
  quota_exceeded: { error: 'WIDGET_TURN_LIMIT', rule: 'revs-per-widget', message: 'This widget has reached its revision limit' },
  citation_invalid: null,
  evidence_unsupported: { error: 'WIDGET_INVALID', rule: 'unsupported_number', message: 'This text shows a number that the bound data does not' },
  stale_base_rev: null,
  filter_invalid: null,
  filter_empty_container: null,
  no_ready_block: null,
} as const satisfies Record<ReportErrorCode, Mapped<WidgetCode> | null>;

const REPORT_CODES = {
  registration_data_prop: null,
  registration_numeric_prop: null,
  registration_prop_type: null,
  registration_declaration: null,
  // L1 refuses a source mounted twice, so bindings are only shared when a patch moves a stored source to another
  // element id: gen-ui keeps a binding with the component that first drew it.
  binding_shape: { error: 'REPORT_PATCH_INVALID', rule: 'source_id_reused', message: 'A source keeps its data element; keep the element id, or use a new sourceId for the new element' },
  binding_path: null,
  binding_template: null,
  binding_function: null,
  text_not_string: null,
  text_rejected: { error: 'REPORT_SPEC_INVALID', rule: 'forbidden_term', message: 'This text contains a term the app does not allow; rephrase it' },
  text_markup: { error: 'REPORT_SPEC_INVALID', rule: 'raw_html', message: 'Markdown may not contain HTML' },
  accessibility_model_text: null,
  member_not_allowed: null,
  data_model_write: null,
  input_path_outside_ui: null,
  catalog_not_installed: null,
  source_untrusted: null,
  snapshot_invalid: { error: 'REPORT_SPEC_INVALID', rule: 'source_ref_kind_mismatch', message: 'The source snapshot is not valid for the declared component' },
  // A patch that points a mounted data element at another source: gen-ui keeps a bound component's identity (ADR-068 D3.7).
  identity_immutable: { error: 'REPORT_PATCH_INVALID', rule: 'source_replace_forbidden', message: 'A data element keeps its source; add a new element for another source' },
  schema_invalid: { error: 'REPORT_SPEC_INVALID', rule: 'schema', message: 'This value is not allowed here' },
  binding_unavailable: null,
  presentation_disallowed: null,
  limit_exceeded: { error: 'REPORT_PAYLOAD_LIMIT', rule: 'payload_limit', message: 'The report is over the payload limit' },
  quota_exceeded: { error: 'REPORT_TURN_LIMIT', rule: 'revs-per-report', message: 'This report has reached its patch revision limit' },
  citation_invalid: { error: 'REPORT_SPEC_INVALID', rule: 'unknown_source', message: 'Cite only sources of this report that show data' },
  evidence_unsupported: {
    error: 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER', rule: 'unsupported_number', modelText: true,
    // A narrative or callout draws on the sources it cites, the report title on every source, other text on none.
    message: 'No cited source shows this number or identifier. Cite the source that shows it in a narrative or callout; elsewhere move the figure into a bound table or data block, or drop it',
  },
  stale_base_rev: { error: 'REPORT_REV_CONFLICT', rule: 'rev-conflict', message: 'Read the current report and retry with its revision' },
  filter_invalid: null,
  filter_empty_container: { error: 'REPORT_SPEC_INVALID', rule: 'filter_empty_container', message: 'For some filter value this container shows no child; give every value something to show' },
  no_ready_block: { error: 'REPORT_NO_READY_BLOCK', rule: 'no_ready_block', message: 'No source of the report has ready data' },
} as const satisfies Record<ReportErrorCode, Mapped<ReportCode> | null>;

/** The resolver reasons of a widget binding: the snapshot that the service resolved before admission. */
export const WIDGET_RESOLVER_REASONS = {
  unresolved: { error: 'SNAPSHOT_REF_UNRESOLVED', rule: 'unresolved', message: 'No matching data tool result was found in this task' },
} as const satisfies Record<string, Mapped<WidgetCode>>;

/** The resolver reasons of a report binding: the source rules of the cited widget or data source. */
export const REPORT_RESOLVER_REASONS = {
  source_ref_binding: { error: 'REPORT_SPEC_INVALID', rule: 'source_ref_binding', message: 'The binding must name a valid source for this registry' },
} as const satisfies Partial<Record<SourceRefRule, Mapped<ReportCode>>>;

function mapped<E extends string>(codes: Readonly<Record<string, Mapped<E> | null>>, reasons: Readonly<Record<string, Mapped<E>>>, error: ReportError): Mapped<E> {
  if (error.code === 'binding_unavailable') {
    if (Object.hasOwn(reasons, error.message)) return reasons[error.message]!;
    throw new Error(`gen-ui refused a binding with a resolver reason this app does not map: ${error.message}`);
  }
  const entry = Object.hasOwn(codes, error.code) ? codes[error.code] : undefined;
  if (entry === undefined || entry === null) throw new Error(`gen-ui admission answered ${error.code} at ${error.pointer}, which the translator never lets through`);
  return entry;
}

/**
 * Where a gen-ui error pointer lands in the model's arguments. `components` is the submission; `pointers` is the
 * translator's side table from a component id to the argument it came from, and `fields` from a member of a component
 * to the argument of the model text it shows. A binding error points at its source.
 */
function argumentPointer(pointer: string, context: RefusalContext, bindingPointer: (name: string) => string): string {
  const component = /^\/components\/(\d+)(?:\/(.*))?$/.exec(pointer);
  if (component !== null) {
    const id = context.components[Number(component[1])]?.id;
    if (typeof id !== 'string') return '';
    const field = component[2] === undefined ? undefined : context.fields?.[id]?.[component[2]];
    return field ?? (Object.hasOwn(context.pointers, id) ? context.pointers[id]! : '');
  }
  const binding = /^\/bindings\/([^/]+)/.exec(pointer);
  return binding === null ? '' : bindingPointer(binding[1]!.replace(/~1/g, '/').replace(/~0/g, '~'));
}

const ISSUES = 20;

function failure<E extends string>(entries: readonly { entry: Mapped<E>; error: ReportError }[], pointers: readonly string[]): ToolFailure<E> {
  const issues: ResultIssue[] = entries.map(({ entry, error }, index) => ({
    pointer: pointers[index]!, keyword: entry.rule, message: entry.modelText ? `${error.message}. ${entry.message}` : entry.message,
  }));
  return { error: entries[0]!.entry.error, reason: entries[0]!.entry.rule, issues: issues.slice(0, ISSUES), truncated: issues.length > ISSUES };
}

export interface RefusalContext {
  readonly components: readonly { readonly id?: unknown }[];
  readonly pointers: Readonly<Record<string, string>>;
  readonly fields?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/** A refused card create or edit as a `render_widget` failure. Only errors of the first error's tool code are kept. */
export function widgetRefusal(errors: readonly ReportError[], context: RefusalContext): { ok: false; failure: ToolFailure<WidgetCode> } {
  const entries = errors.map(error => ({ error, entry: mapped(WIDGET_CODES, WIDGET_RESOLVER_REASONS, error) }));
  const kept = entries.filter(({ entry }) => entry.error === entries[0]!.entry.error);
  return {
    ok: false,
    failure: failure(kept, kept.map(({ error }) =>
      argumentPointer(error.pointer, context, () => '/snapshotRef'))),
  };
}

/**
 * A refused report create or edit as a report tool failure. `bindingPointer` names the argument of a source binding;
 * `currentRev` is the item's rev for `stale_base_rev`.
 */
export function reportRefusal(errors: readonly ReportError[], context: RefusalContext & { readonly bindingPointer: (sourceId: string) => string },
  currentRev: number): Extract<ReportToolOutcome<never>, { ok: false }> {
  const entries = errors.map(error => ({ error, entry: mapped(REPORT_CODES, REPORT_RESOLVER_REASONS, error) }));
  const kept = entries.filter(({ entry }) => entry.error === entries[0]!.entry.error);
  const result = failure(kept, kept.map(({ error }) =>
    argumentPointer(error.pointer, context, context.bindingPointer)));
  if (result.error === 'REPORT_REV_CONFLICT') {
    return { ok: false, failure: { ...result, error: 'REPORT_REV_CONFLICT', issues: [{ pointer: '/baseRev', keyword: 'rev-conflict', message: result.issues[0]!.message }], currentRev } };
  }
  return { ok: false, failure: result as ToolFailure<Exclude<ReportCode, 'REPORT_REV_CONFLICT'>> };
}
