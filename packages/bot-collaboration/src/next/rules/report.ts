/**
 * How the main thread hears about the work of the other threads.
 *
 * A thread keeps the results of work which the main thread handed out until it has nothing more to do for the
 * same root. Then it leaves a note in that root. After a short time one turn of the main thread takes all notes
 * of the root, so several threads that finish together cost one run. Notes of different roots stay apart: each
 * root pays for its own turn.
 */
import type { BotId, TurnId } from '../ids.js';
import type { Authority } from './turn.js';

/** From the first note until the main thread gets a turn. */
export const REPORT_MS = 3_000;

/** Turns of other threads that the main thread has not heard of. */
export interface Reports {
  readonly bot: BotId;
  /** In the order in which they ended. */
  readonly turns: readonly TurnId[];
  /** The lowest of the turns. */
  readonly authority: Authority;
  /** When the first of them ended. */
  readonly since: number;
  /** When the main thread gets a turn. */
  readonly dueAt: number;
}

/** A result that waits in its thread while the thread goes on with work for the same root. */
export interface Untold {
  readonly root: TurnId;
  readonly turn: TurnId;
  readonly authority: Authority;
  readonly at: number;
}
