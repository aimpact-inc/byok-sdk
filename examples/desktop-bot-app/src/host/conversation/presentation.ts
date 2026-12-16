/**
 * One answer, one object (ADR-0090, #3275): how a thread view shows the widgets and reports of each Turn. The model's
 * four tools and the stored records do not change; this is a pure projection over them, decided per Turn.
 *
 * In order, for each widget:
 * 1. One that asks the owner to decide (it sends an action) is an action card, shown at every point of its Turn.
 * 2. One a report cites belongs to that report: it shows only there (and in the Library).
 * 3. While its Turn runs, any other is still being gathered: the Turn's progress line counts it.
 * 4. Once its Turn ended, the Turn's remaining data blocks are its one object: a Turn whose model composed a report
 *    keeps them inline beside the report; otherwise one or two blocks that are each a single verified figure show as
 *    figure chips under the reply, a single block is inline, and two or more become the Turn's brief, a page of its
 *    blocks that one chip opens.
 *
 * A report of a running Turn is gathered the same way, and shows once its Turn ended. A Turn whose blocks a report of
 * an earlier Turn cites updated that report (a board's refresh, ADR-0090 D6): the report changes where it stands, and
 * the Turn shows one update line for it.
 */
import type { WidgetItemId } from '../../widgets/spec.ts';
import type { ReportItemId } from '../store/types.ts';

/** The key of a Turn's brief: `b` and its Turn's id. */
export type BriefKey = `b${string}`;
/** The key of a Turn's update line: `u` and its Turn's id. */
export type UpdateKey = `u${string}`;

/** At most this many figure chips answer a Turn; more figures are a brief. */
export const FIGURES_MAX = 2;

/**
 * How the thread view shows a widget. `action`: a card. `inline`: under its Turn's reply at its natural height.
 * `figure`: a chip of its one verified figure under its Turn's reply. `gathering`: its Turn still runs, so only the
 * Turn's progress line counts it. `absorbed`: shown only inside `in`.
 */
export type WidgetShown =
  | { readonly as: 'action' | 'inline' | 'figure' | 'gathering' }
  | { readonly as: 'absorbed'; readonly in: ReportItemId | BriefKey };

/** What the rule reads of a widget: its id, its Turn, whether it sends an action and whether it is one figure. */
export interface PresentedWidget {
  readonly key: WidgetItemId;
  readonly turnId: string;
  readonly asksOwner: boolean;
  readonly figure: boolean;
}

/** What the rule reads of a report: its id, its Turn and the widgets its sources cite, in source order. */
export interface PresentedReport {
  readonly key: ReportItemId;
  readonly turnId: string;
  readonly cites: readonly string[];
}

/** A Turn's brief: its key, its Turn and its blocks in numeric order. */
export interface Brief {
  readonly key: BriefKey;
  readonly turnId: string;
  readonly widgets: readonly WidgetItemId[];
}

/** An ended Turn that updated reports of earlier Turns: its key, its Turn and those reports in numeric order. */
export interface Update {
  readonly key: UpdateKey;
  readonly turnId: string;
  readonly reports: readonly ReportItemId[];
}

export interface Presentation {
  readonly widgets: ReadonlyMap<WidgetItemId, WidgetShown>;
  /** The reports whose Turn still runs: the progress line counts them; they show once the Turn ended. */
  readonly gatheringReports: ReadonlySet<ReportItemId>;
  /** By Turn id, how many data blocks the running Turn has gathered so far. */
  readonly gathered: ReadonlyMap<string, number>;
  readonly briefs: readonly Brief[];
  readonly updates: readonly Update[];
}

export const briefKey = (turnId: string): BriefKey => `b${turnId}`;
export const updateKey = (turnId: string): UpdateKey => `u${turnId}`;

/**
 * The presentation of one thread's widgets and reports. `widgets` and `reports` are in numeric order; `running` holds
 * the ids of the Bot's Turns that have not ended.
 */
export function present(
  widgets: readonly PresentedWidget[],
  reports: readonly PresentedReport[],
  running: ReadonlySet<string>,
): Presentation {
  const citedBy = new Map<string, PresentedReport[]>();
  for (const report of reports) {
    for (const widgetId of report.cites) {
      const list = citedBy.get(widgetId);
      if (list === undefined) citedBy.set(widgetId, [report]);
      else if (!list.includes(report)) list.push(report);
    }
  }
  const composed = new Set(reports.map(report => report.turnId));
  const shown = new Map<WidgetItemId, WidgetShown>();
  const gathered = new Map<string, number>();
  const gather = (turnId: string) => gathered.set(turnId, (gathered.get(turnId) ?? 0) + 1);
  const blocksByTurn = new Map<string, PresentedWidget[]>();
  const updated = new Map<string, Set<ReportItemId>>();
  for (const widget of widgets) {
    if (widget.asksOwner) {
      shown.set(widget.key, { as: 'action' });
      continue;
    }
    if (running.has(widget.turnId)) gather(widget.turnId);
    const citing = citedBy.get(widget.key);
    if (citing !== undefined) {
      shown.set(widget.key, { as: 'absorbed', in: citing[0]!.key });
      if (!running.has(widget.turnId)) {
        for (const report of citing) {
          if (report.turnId !== widget.turnId) {
            updated.set(widget.turnId, (updated.get(widget.turnId) ?? new Set()).add(report.key));
          }
        }
      }
    } else if (running.has(widget.turnId)) {
      shown.set(widget.key, { as: 'gathering' });
    } else {
      blocksByTurn.set(widget.turnId, [...(blocksByTurn.get(widget.turnId) ?? []), widget]);
    }
  }
  const briefs: Brief[] = [];
  for (const [turnId, blocks] of blocksByTurn) {
    if (composed.has(turnId)) {
      for (const block of blocks) shown.set(block.key, { as: 'inline' });
    } else if (blocks.length <= FIGURES_MAX && blocks.every(block => block.figure)) {
      for (const block of blocks) shown.set(block.key, { as: 'figure' });
    } else if (blocks.length === 1) {
      shown.set(blocks[0]!.key, { as: 'inline' });
    } else {
      const key = briefKey(turnId);
      briefs.push({ key, turnId, widgets: blocks.map(block => block.key) });
      for (const block of blocks) shown.set(block.key, { as: 'absorbed', in: key });
    }
  }
  const updates = [...updated].map(([turnId, keys]): Update => ({
    key: updateKey(turnId), turnId, reports: [...keys].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))),
  }));
  const gatheringReports = new Set<ReportItemId>();
  for (const report of reports) {
    if (!running.has(report.turnId)) continue;
    gatheringReports.add(report.key);
  }
  return { widgets: shown, gatheringReports, gathered, briefs, updates };
}
