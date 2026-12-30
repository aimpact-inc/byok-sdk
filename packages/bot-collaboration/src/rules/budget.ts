/**
 * What the work that follows from one request may use.
 *
 * The first turn of a request is its root. Every turn that work of the root causes is charged to it, so a Bot
 * cannot escape a limit by starting more turns.
 */
import type { RunId } from '@byok-sdk/kernel';
import type { ThreadId, TurnId } from '../ids.js';
import { Refused, UnfitError } from './decision.js';
import type { Audience } from './messaging.js';
import type { Reports } from './report.js';

/** The spending of one root. */
export interface Root {
  readonly id: TurnId;
  /**
   * The work came to the main thread, which hears how other threads end their part of it. It has no part in
   * what the owner says to another thread, or in what a routine does.
   */
  readonly ofMain: boolean;
  readonly audience: Audience;
  /** Without the runs that still work. See {@link spentBy}. */
  readonly spent: Spent;
  /**
   * The runs that have not ended, and when a device took each of them. A run counts from then on, not while
   * it waits for its device.
   */
  readonly running: readonly { readonly run: RunId; readonly since: number }[];
  /** The owner's own limits for this root. */
  readonly limits: Limits;
  /** Threads that work of the root opened. */
  readonly opened: number;
  /** Messages that the main thread sent to other threads in work of the root. */
  readonly messages: number;
  /** How often each thread went on by itself. */
  readonly continued: readonly { readonly thread: ThreadId; readonly times: number }[];
  /** What the main thread has not heard yet. See the command `report`. */
  readonly reports: Reports | null;
  /** The last turn that told the main thread about this root. */
  readonly toldIn: TurnId | null;
}

export interface Spent {
  readonly ms: number;
  readonly tokens: number;
}

/** `null` is no limit here. Make one with {@link toLimits}. */
export interface Limits {
  /** More than 0. */
  readonly ms: number | null;
  /** 0 is allowed: a product that shares one limit between roots gives a root what is left. */
  readonly tokens: number | null;
}

/** Two hours of work and any number of tokens. */
export const DEFAULT_LIMITS: Limits = Object.freeze({ ms: 2 * 60 * 60 * 1000, tokens: null });

/** What a run used. The Host reports it only for a run that worked. */
export interface Usage {
  /** `null` when the runtime does not measure it. The time since the device took the run counts then. */
  readonly ms: number | null;
  readonly tokens: number;
}

/** @throws {UnfitError} for a limit that is no whole number, for one below 0 and for 0 milliseconds. */
export function toLimits({ ms, tokens }: Limits): Limits {
  if (ms !== null && !(Number.isSafeInteger(ms) && ms > 0)) throw new UnfitError('ms is out of range');
  if (tokens !== null && !(Number.isSafeInteger(tokens) && tokens >= 0)) throw new UnfitError('tokens is out of range');
  return { ms, tokens };
}

export function newRoot(id: TurnId, ofMain: boolean, audience: Audience): Root {
  return {
    id,
    ofMain,
    audience,
    spent: { ms: 0, tokens: 0 },
    running: [],
    limits: { ms: null, tokens: null },
    opened: 0,
    messages: 0,
    continued: [],
    reports: null,
    toldIn: null,
  };
}

/** Everything used up to `now`, including the time of the runs that still work. */
export function spentBy(root: Root, now: number): Spent {
  return {
    ms: root.running.reduce((ms, { since }) => ms + elapsed(since, now), root.spent.ms),
    tokens: root.spent.tokens,
  };
}

/** Whether the root may start no more work. `defaults` hold where the owner set nothing. */
export function isExhausted(root: Root, defaults: Limits, now: number): boolean {
  const spent = spentBy(root, now);
  const ms = root.limits.ms ?? defaults.ms;
  const tokens = root.limits.tokens ?? defaults.tokens;
  return (ms !== null && spent.ms >= ms) || (tokens !== null && spent.tokens >= tokens);
}

/** The row after a device took the run. */
export function claimRun(root: Root, run: RunId, now: number): Root {
  return { ...root, running: [...root.running.filter(other => other.run !== run), { run, since: now }] };
}

/** The row after the run ended. `usage` is `null` for a run that never worked, and that costs nothing. */
export function settleRun(root: Root, run: RunId, usage: Usage | null, now: number): Root {
  const claimed = root.running.find(other => other.run === run);
  const running = root.running.filter(other => other.run !== run);
  if (usage === null) return { ...root, running };
  const ms = usage.ms ?? (claimed ? elapsed(claimed.since, now) : 0);
  return { ...root, running, spent: { ms: root.spent.ms + ms, tokens: root.spent.tokens + usage.tokens } };
}

/** @throws {Refused} when this is another root. */
export function checkRoot(root: Root, id: TurnId): void {
  if (root.id !== id) throw new Refused('wrong_row');
}

/** The clock of this Host can be behind the one that wrote `since`. */
function elapsed(since: number, now: number): number {
  return Math.max(0, now - since);
}
