/** Work that a Bot starts by itself at planned times. */
import type { RoutineScheduleFields } from '@byok-sdk/wire';
import type { BotId, ThreadId, TurnId } from '../ids.js';
import type { Authority } from './turn.js';

/** Routines of one Bot that have not ended. */
export const OPEN_ROUTINES_MAX = 8;
/** The characters (code points) of a {@link Prompt}. */
export const PROMPT_MAX_CHARS = 500;

export interface Routine {
  /** Of its thread too. */
  readonly id: ThreadId;
  readonly bot: BotId;
  readonly createdAt: number;
  readonly lifecycle: Lifecycle;
  /** Something has checked it: the contract of a result, or the `Schedule` of the Host. */
  readonly schedule: RoutineScheduleFields;
  readonly prompt: Prompt;
  /** The lowest of all whose words the prompt and the times are. */
  readonly authority: Authority;
  /** When it starts next. `null` when it is paused or has ended. */
  readonly next: number | null;
  /** The latest time that has passed. */
  readonly last: PassedStart | null;
}

/** What every start of a routine is asked: 1 to 500 characters that are not all blank. */
export type Prompt = string & { readonly __byokPrompt: unique symbol };

/**
 * - `paused`: it makes up for nothing that it misses.
 * - `ended`: final.
 */
export type Lifecycle = 'active' | 'paused' | 'ended';

/** A planned time that is over. */
export interface PassedStart {
  readonly planned: number;
  readonly became: BecameOfStart;
}

/** What a planned time started. */
export type BecameOfStart =
  | { readonly kind: 'turn'; readonly turn: TurnId; readonly isLate: boolean }
  /** It started nothing, for example because the Bot is paused. `why` is for a person. */
  | { readonly kind: 'nothing'; readonly why: string };

/** What to do with a routine whose time has come. */
export type RoutineDue =
  /** It starts for this time. */
  | { readonly kind: 'start'; readonly start: PlannedStart }
  /** All that it missed is too old. */
  | { readonly kind: 'too_old' };

export interface PlannedStart {
  readonly planned: number;
  readonly isLate: boolean;
}

/**
 * The routines of a Bot that have not ended. Everybody who opens or ends one writes this row, so two at the same
 * time cannot go over {@link OPEN_ROUTINES_MAX}.
 */
export interface OpenRoutines {
  readonly bot: BotId;
  readonly routines: readonly ThreadId[];
}

/** A change of a routine. It holds for the next start. What runs goes on as it began. */
export type RoutineEdit =
  /** `null` leaves a part as it is. */
  | { readonly kind: 'change'; readonly schedule: RoutineScheduleFields | null; readonly prompt: Prompt | null }
  | { readonly kind: 'pause' }
  /** From now on. What it missed is over. */
  | { readonly kind: 'resume' }
  | { readonly kind: 'end' };
