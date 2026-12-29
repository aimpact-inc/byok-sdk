import { ByokCloudError } from './errors.js';

export const DEFAULT_BOARD_CHANNEL_MAX_BYTES = 128;
export const DEFAULT_BOARD_TITLE_MAX_BYTES = 512;
export const DEFAULT_PRESENCE_TTL_MS = 90_000;
export const DEFAULT_PRESENCE_MINIMUM_INTERVAL_MS = 5_000;
export const DEFAULT_PRESENCE_DETAIL_MAX_BYTES = 512;

const encoder = new TextEncoder();

export interface ActivityBounds {
  readonly maxEvents: number;
  readonly maxBytes: number;
}

/**
 * The deployment's default activity ingress limits. The device surface
 * advertises `maxEvents`/`maxBytes` as `ingress` (events pages and accepted
 * handshake answers); daemons have no default of their own.
 */
export const DEFAULT_ACTIVITY_BOUNDS: ActivityBounds = {
  maxEvents: 50,
  maxBytes: 65536,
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
