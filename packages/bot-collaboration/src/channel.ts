import { hash } from '@byok-sdk/server/execution-core';

/** A sender that the channel adapter took from authenticated platform data (docs/host-im-adapter.md R2). */
export interface Principal { id: string; kind: 'human' | 'bot' }
export interface Conversation { kind: 'direct' | 'group'; id: string }
export interface ReplyRoute {
  kind: 'reply'; channel: string; inboundId: string; token: string; expiresAt: number;
}
export interface PushRoute {
  kind: 'push'; id: string; conversation: Conversation; channel: string; target: string;
  optedInBy: string; optedInAt: number; revokedAt?: number;
}
/**
 * `staged`: a Bot reply accepted before its Turn outcome committed (#1762). No sender takes it. The outcome transaction
 * promotes it to `pending`; a Turn whose intent concludes otherwise rejects it as `outcome_not_applied`.
 */
export type DeliveryState = 'staged' | 'pending' | 'sending' | 'accepted' | 'rejected' | 'unknown';
/** Structured `needs_you` IM notification payload for an executor thread (ADR-057 D10 R9). */
export interface ThreadNeedsYouNotice {
  readonly threadId: string;
  readonly title: string;
  readonly reason: string;
  readonly link: string;
}
/** `turnId` is the Turn that queued the delivery. Retention keeps the delivery with that Turn's root. */
export interface Delivery {
  id: string; taskId: string; turnId: string; messageId: string; body: string;
  conversation: Conversation; channel: string;
  route: { kind: 'reply'; inboundId: string } | { kind: 'push'; pushRouteId: string };
  state: DeliveryState; attempts: number; nextAttemptAt?: number;
  platformMessageId?: string; code?: string; resendOf?: string;
  /** Replacement delivery id set atomically by `resendUnknown` so superseded originals drop off actionable indexes (`GK4B4-006`). */
  supersededBy?: string;
  /** Next scheduled readback cursor timestamp for an `unknown` delivery (`GK4B5-002`) so unresolved readbacks progress fairly. */
  nextReadbackAt?: number;
  /** Present on executor thread `needs_you` notifications (ADR-057 D10 R9). */
  notice?: ThreadNeedsYouNotice;
}
/** A rejection is authoritative. An exception leaves delivery acceptance unknown. */
export interface ChannelPort {
  send(input: { deliveryId: string; route: ReplyRoute | PushRoute; body: string }, signal: AbortSignal): Promise<
    | { result: 'accepted'; platformMessageId: string }
    | { result: 'rejected'; code: string; retryable: boolean; retryAfterMs?: number }>;
  readback?(deliveryId: string): Promise<'accepted' | 'absent' | 'unsupported'>;
}
export interface ChannelOptions {
  port: ChannelPort;
  /** Verified platform bot principal ids. These ids are scoped to their channel. */
  self?: Record<string, readonly string[]>;
  /** Business send deadline. The default is 15 seconds. */
  sendTimeoutMs?: number;
  /**
   * ADR-057 D10 R9: the app link of a thread. The IM channel carries only each Bot's `main` thread plus `needs_you`
   * notifications (title, reason, link) for executor threads; normal per-Turn executor replies are never sent to IM.
   * Absent: non-`main` threads send nothing to the channel.
   */
  threadLink?: (threadId: string) => string;
}
/**
 * Optional last argument of the owner APIs. Its length tells an omitted principal
 * from a given `undefined`, because JavaScript applies a default parameter to both.
 */
export type PrincipalArg = [principal?: Principal];
/**
 * One inbound IM message after the adapter's translation. The adapter maps the platform chat
 * to a Host conversation: a Bot id for `direct`, a platform conversation id for `group`.
 */
export interface InboundMessage {
  channel: string; platformMessageId: string;
  conversation: Conversation;
  /** Absent when the adapter cannot verify the sender. */
  sender?: Principal;
  text: string;
  replyRoute?: ReplyRoute;
  deliveryId?: string;
  receivedAt?: number;
}
/** Echo candidates only reconcile exact delivery identities. They never create input. */
export type InboundClass = 'unverified_sender' | 'echo' | 'bot_audit' | 'owner_input' | 'not_owner' | 'group_unsupported';

/** A principal needs a non-empty id and a known kind. */
export function verified(sender: Principal | undefined): sender is Principal {
  return typeof sender?.id === 'string' && sender.id.length > 0 && (sender.kind === 'human' || sender.kind === 'bot');
}
/** Only the human principal with the owner id. A bot account never has owner authority. */
export function isOwner(principal: Principal, owner: string): boolean {
  return principal.kind === 'human' && principal.id === owner;
}
/** The guide's §3 order. The first match wins. */
export function classifyInbound(message: InboundMessage, owner: string, self?: Record<string, readonly string[]>): InboundClass {
  const sender = message.sender;
  if (!verified(sender)) return 'unverified_sender';
  if (message.conversation.kind === 'group') return 'group_unsupported';
  const selfBots = self && Object.hasOwn(self, message.channel) ? self[message.channel] : undefined;
  if (sender.kind === 'bot' && selfBots?.includes(sender.id)) return 'echo';
  if (sender.kind === 'bot') return 'bot_audit';
  return isOwner(sender, owner) ? 'owner_input' : 'not_owner';
}
/** A redelivered platform event maps to the same input. A platform message id can be unique only within one chat. */
export function inboundKey(message: InboundMessage): string {
  return hash([message.channel, message.conversation.kind, message.conversation.id, message.platformMessageId]);
}
