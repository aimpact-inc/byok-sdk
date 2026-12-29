/** The places where a night of a Bot differs from its other turns. */
import type { TenantId } from '@byok-sdk/kernel';
import type { RowChange, RunStore } from '@byok-sdk/store';
import { withNightWork } from '../content/index.js';
import { type Thread, type Turn, queueOf } from '../rules/index.js';
import type { Ended } from '../store/index.js';
import type { Placed, Product } from './product.js';

const DREAM_MS = 15 * 60 * 1000;

/** What the start of a night needs beside what every start needs. */
export interface Night {
  readonly placed: Placed;
  /** The request of the turn with the work of the night. */
  readonly request: string;
  readonly maxDurationMs: number;
  /** Rows for the commit that starts the run. */
  readonly started: readonly RowChange[];
  /** Rows for the commit that ends the turn, because the night cannot start. */
  readonly skipped: readonly RowChange[];
}

/** Prepares a night whose turn is next in its thread. */
export async function nightOf(
  of: {
    readonly product: Product; readonly store: RunStore; readonly tenant: TenantId; readonly thread: Thread; readonly turn: Turn;
    /** As `requestOf` says it. */
    readonly request: string;
  },
  now: number,
): Promise<Night> {
  const { product, tenant, thread, turn } = of;
  const { placed, maxDurationMs } = await product.dreamPlacement?.(tenant, thread, null)
    ?? { placed: await product.place(tenant, thread), maxDurationMs: DREAM_MS };
  const since = queueOf(thread).find(queued => queued.turn === turn.id)?.since ?? now;
  const { text } = withNightWork(of.request, { turns: [], fromMs: since, toMs: now, maxDurationMs });
  return { placed, request: text, maxDurationMs, started: [], skipped: [] };
}

/** Rows for the commit in which a night succeeded. `report` is what the Bot replied. */
export async function nightEnded(_ended: Ended, _report: string): Promise<readonly RowChange[]> {
  return [];
}
