import type { ReportErrorCode } from '../reports/layout/report-layout.ts';
import type { BaseComponent, BasePropsMap, ISODate, WidgetItemId } from './spec.ts';

/** What the Host writes for a widget and answers to the model (ADR-053 D6, D7.1). Zero `fin-ui` imports. */

interface ItemCommon {
  kind: 'widget';
  specVersion: 1;
  id: WidgetItemId;
  /** Host-stamped: 1 for a new widget, one more for each `replaces`. */
  rev: number;
  /** The actionIds whose submission is confirmed; present when there is at least one. */
  acceptedActions?: string[];
}

export type BaseItem = {
  [K in BaseComponent]: ItemCommon & {
    component: K;
    props: BasePropsMap[K];
    snapshot: null;
    state: 'ready' | 'partial' | 'empty';
    /** Only for a `table` in state `partial`. */
    page?: { shown: number; total: number };
  }
}[BaseComponent];

export interface DomainItem extends ItemCommon {
  component: string;
  props: Readonly<Record<string, unknown>>;
  snapshot: unknown;
  state: 'ready' | 'empty' | 'degraded';
  source: { label: string; asOf: ISODate };
}

export type HostItem = BaseItem | DomainItem;

/** The `structuredContent` of an accepted call. */
export interface RenderWidgetResult {
  id: WidgetItemId;
  rev: number;
}

export type WidgetErrorCode =
  | 'WIDGET_INVALID'
  | 'WIDGET_TOO_LARGE'
  | 'WIDGET_UNKNOWN_COMPONENT'
  | 'WIDGET_TURN_LIMIT'
  | 'WIDGET_NOT_FOUND'
  | 'WIDGET_TASK_INACTIVE'
  | 'SNAPSHOT_REF_UNRESOLVED'
  | 'SNAPSHOT_REF_AMBIGUOUS'
  | 'SNAPSHOT_REF_UNAVAILABLE'
  | 'SNAPSHOT_INVALID';

/**
 * Report tool refusals use L1's report codes and the Host's turn, visibility and task checks.
 */
export type ReportToolErrorCode =
  | ReportErrorCode
  | 'REPORT_NOT_FOUND'
  | 'REPORT_TURN_LIMIT'
  | 'WIDGET_TASK_INACTIVE';

/** One place in the arguments that a tool refuses, as the model reads it. */
export interface ToolIssue {
  readonly pointer: string;
  readonly keyword: string;
  readonly message: string;
}

/**
 * The body of a refused call of the widget toolset, returned with `isError: true`; the shape of a `submit_result`
 * rejection (ADR-053 D6).
 */
export interface ToolFailure<E extends string> {
  error: E;
  reason: string;
  /** Pointers go into the arguments, except for `SNAPSHOT_INVALID`, where they go into the referenced tool result. */
  issues: ToolIssue[];
  /** True when issues beyond the limit were dropped. */
  truncated: boolean;
}

export type ToolOutcome<T, E extends string> = { ok: true; value: T } | { ok: false; failure: ToolFailure<E> };

export type WidgetFailure = ToolFailure<WidgetErrorCode>;
export type WidgetOutcome<T> = ToolOutcome<T, WidgetErrorCode>;
export type ReportToolOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; failure: ToolFailure<Exclude<ReportToolErrorCode, 'REPORT_REV_CONFLICT'>> | (ToolFailure<'REPORT_REV_CONFLICT'> & { currentRev: number }) };
