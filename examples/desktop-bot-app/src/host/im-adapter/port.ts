/**
 * How a message of the owner's robots leaves this computer. `outbox.ts` keeps every message until the platform said what
 * became of it, so a port sends once and never tries again by itself.
 */

/** Where the messages go. The owner switched it on, and `revokedAt` is there after he switched it off. */
export interface PushRoute {
  readonly id: string;
  readonly conversation: { readonly kind: 'direct' | 'group'; readonly id: string };
  readonly channel: string;
  /** Who gets it, as the platform calls that person or chat. */
  readonly target: string;
  readonly optedInBy: string;
  /** Epoch ms. */
  readonly optedInAt: number;
  readonly revokedAt?: number;
}

export interface ChannelPort {
  /**
   * Sends one message. `deliveryId` is the same for each try, so a platform that knows it sends only once. When it
   * throws, nobody knows whether the message arrived; `rejected` is only for a clear no.
   */
  send(input: { readonly deliveryId: string; readonly route: PushRoute; readonly body: string }, signal: AbortSignal): Promise<
    | { readonly result: 'accepted'; readonly platformMessageId: string }
    | { readonly result: 'rejected'; readonly code: string; readonly retryable: boolean; readonly retryAfterMs?: number }>;
  /** Asks the platform for a message about which nobody knows. */
  readback?(deliveryId: string): Promise<'accepted' | 'absent' | 'unsupported'>;
}
