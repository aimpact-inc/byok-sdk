import {
  DEFAULT_ACTIVITY_CAPACITY,
  ACTIVITY_TERMINAL_TTL_MS,
} from './activity.js';
import { ByokCloudError } from './errors.js';

export const DEFAULT_BOARD_CHANNEL_MAX_BYTES = 128;
export const DEFAULT_BOARD_TITLE_MAX_BYTES = 512;
export { DEFAULT_ACTIVITY_CAPACITY } from './activity.js';
export const DEFAULT_ACTIVITY_TTL_MS = ACTIVITY_TERMINAL_TTL_MS;
export const DEFAULT_PRESENCE_TTL_MS = 90_000;
export const DEFAULT_PRESENCE_MINIMUM_INTERVAL_MS = 5_000;
export const DEFAULT_PRESENCE_DETAIL_MAX_BYTES = 512;

const encoder = new TextEncoder();

export interface ActivityBounds {
  readonly maxEvents: number;
  readonly maxBytes: number;
  readonly capacity: number;
  readonly ttlMs: number;
}

/**
 * The deployment's default activity limits. The device surface advertises the
 * effective `maxEvents`/`maxBytes` as `ingress` (events pages and accepted
 * handshake answers); daemons have no default of their own.
 */
export const DEFAULT_ACTIVITY_BOUNDS: ActivityBounds = {
  maxEvents: 50,
  maxBytes: 65536,
  capacity: DEFAULT_ACTIVITY_CAPACITY,
  ttlMs: DEFAULT_ACTIVITY_TTL_MS,
};

export function assertBoardLabels(
  channel: string,
  title: string,
  limits: { readonly channelMaxBytes: number; readonly titleMaxBytes: number },
): void {
  if (channel.length === 0 || encoder.encode(channel).length > limits.channelMaxBytes) {
    throw new ByokCloudError(
      'coordination_input_invalid',
      `Board channel must contain 1..${limits.channelMaxBytes} UTF-8 bytes.`,
    );
  }
  if (title.length === 0 || encoder.encode(title).length > limits.titleMaxBytes) {
    throw new ByokCloudError(
      'coordination_input_invalid',
      `Board title must contain 1..${limits.titleMaxBytes} UTF-8 bytes.`,
    );
  }
}

/**
 * The page bound on {@link TaskAttemptStore.list}. Fail-closed rather than
 * defaulted or clamped: a caller that asks for `0`, `-1`, `2.5`, or `Infinity`
 * has a bug, and answering it with a silently substituted limit hides that bug
 * behind a plausible page. Enforced in the STORE rather than only at the
 * façade, because the port is reachable directly by a host composition.
 */
export function assertTaskAttemptListLimit(limit: number, active?: true): void {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new ByokCloudError(
      'coordination_input_invalid',
      `Task attempt list limit must be a positive integer; received ${String(limit)}.`,
    );
  }
  if (active !== undefined && active !== true) {
    throw new ByokCloudError('coordination_input_invalid', 'Task attempt active filter must be true or absent.');
  }
}
