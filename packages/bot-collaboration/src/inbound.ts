import { json, type CollaborationState } from './model.js';
import type { Json } from './rules/turn.js';
import { inboundDisposition, inboundDispositions, type InboundDisposition } from './rules/inbound.js';

/** The Host UI read (#1229): every recorded inbound human message and its current destination, oldest first. */
export function inboundDispositionsOf(state: CollaborationState): InboundDisposition[] {
  return inboundDispositions(state);
}
/**
 * One projection id per destination transition. The id names the destination, so a projection value never changes and
 * the K4 outbox can hold every transition without an identity conflict.
 */
export function inboundProjection(disposition: InboundDisposition): { id: string; value: Json } {
  const id = disposition.disposition === 'filtered'
    ? `inbound:${disposition.id}:filtered:${disposition.code}`
    : `inbound:${disposition.id}:${disposition.disposition}:${disposition.turnId}`;
  return { id, value: json(disposition) };
}
/**
 * Publishes the current destination of each message. `project` is idempotent for an unchanged destination.
 * When `options.skipProjected` is true (used by `syncTail` on bounded row slices, `GK4B3-009`), rows that already
 * projected a terminal disposition are skipped, and newly terminal dispositions stamp `row.projectedDisposition`
 * so completed inbounds drop off the `open_disposition` index without re-scanning history.
 */
export function projectInboundDispositions(
  state: CollaborationState,
  emit: (id: string, value: Json) => void,
  options?: { readonly skipProjected?: boolean },
): void {
  if (!options?.skipProjected) {
    for (const disposition of inboundDispositionsOf(state)) {
      const projection = inboundProjection(disposition);
      emit(projection.id, projection.value);
    }
    return;
  }
  const inbounds = state.channel?.inbounds;
  if (!inbounds) return;
  const rows = Object.values(inbounds)
    .filter(row => row.projectedDisposition === undefined && (row.filtered !== undefined || row.root !== undefined))
    .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const row of rows) {
    const disposition = inboundDisposition(state, row);
    const projection = inboundProjection(disposition);
    emit(projection.id, projection.value);
    if (disposition.disposition !== 'coalesced') {
      row.projectedDisposition = disposition.disposition;
    }
  }
}
