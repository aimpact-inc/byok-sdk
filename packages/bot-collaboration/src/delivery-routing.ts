import type { Conclusion } from '@byok-sdk/host';
import { hash } from '@byok-sdk/kernel';
import type { CollaborationState, Turn } from './model.js';
import { turnIntentKey } from './rules/turn.js';
import { inboundKey, type Conversation, type Delivery, type InboundMessage, type PushRoute, type ReplyRoute, type ThreadNeedsYouNotice } from './channel.js';
import { deliveryId } from './delivery.js';
import { supersededDeliveryIds } from './delivery-superseded.js';
import { mainThreadId } from './rules/threads.js';

/** The intent conclusions a delivery rule reads. A K4 `LedgerState` fits; H passes its intent rows. */
export interface IntentConclusions { readonly intents: Readonly<Record<string, { readonly conclusion?: Conclusion }>> }

interface StoredInbound {
  id: string; conversation: Conversation; channel: string; sequence: number;
  /** The Turn or open input batch that answers the message. Absent on a filtered message. */
  root?: string;
  /** The classification that refused the message before any Turn (#1229 item 3). */
  filtered?: string;
  reply?: Omit<ReplyRoute, 'token'> & { token?: string };
  /** Terminal disposition already emitted to the outbox (`GK4B3-009`), allowing completed inbounds to leave `open_disposition`. */
  projectedDisposition?: 'filtered' | 'answered' | 'cancelled' | 'failed';
}
export interface ChannelState {
  inbounds: Record<string, StoredInbound>;
  pushRoutes: Record<string, PushRoute>;
  deliveries: Record<string, Delivery>;
}
export function channelState(state: CollaborationState): ChannelState {
  return state.channel ??= { inbounds: {}, pushRoutes: {}, deliveries: {} };
}
const sameConversation = (a: Conversation, b: Conversation): boolean => a.kind === b.kind && a.id === b.id;
function turnConversation(turn: Turn): Conversation { return { kind: 'direct', id: turn.botId }; }
function rootOpen(ledger: IntentConclusions, state: CollaborationState, root: string, conversation: Conversation): boolean {
  return Object.values(state.turns).some(turn => turn.root === root && sameConversation(turnConversation(turn), conversation)
    && !turn.conclusion && !ledger.intents[hash(turnIntentKey(turn))]?.conclusion && !['failed', 'delivered'].includes(turn.status))
    || Object.values(state.inputBatches ?? {}).some(batch => batch.id === root && batch.state === 'open')
    || Object.values(state.mailbox?.reports ?? {}).some(report => report.root === root && report.consumedBy === undefined && report.suppressed === undefined
      && sameConversation({ kind: 'direct', id: report.botId }, conversation));
}
/** Save with input admission, replacing a filtered row. Redelivery of an admitted input never refreshes its token. */
export function rememberInbound(state: CollaborationState, message: InboundMessage, root: string): void {
  if (typeof message.channel !== 'string' || !message.channel.trim() || typeof message.platformMessageId !== 'string' || !message.platformMessageId) throw new Error('Invalid inbound identity');
  const route = message.replyRoute;
  if (route && (route.kind !== 'reply' || route.channel !== message.channel || route.inboundId !== message.platformMessageId
    || typeof route.token !== 'string' || !route.token || !Number.isSafeInteger(route.expiresAt) || route.expiresAt < 0)) {
    throw new Error('Invalid reply route binding');
  }
  const channels = channelState(state), id = inboundKey(message);
  const prior = channels.inbounds[id];
  if (!prior || prior.filtered !== undefined) channels.inbounds[id] = { id, root, conversation: { ...message.conversation }, channel: message.channel,
    sequence: ++state.sequence, ...(route ? { reply: { ...route } } : {}) };
}
/**
 * Records a message that the Host refused before any Turn (#1229 item 3), so its disposition is visible in the Host UI.
 * An adapter identity that cannot name the message records nothing: the audit row is still the authority for it.
 */
export function rememberFilteredInbound(state: CollaborationState, message: InboundMessage, code: string): void {
  if (typeof message.channel !== 'string' || !message.channel.trim() || typeof message.platformMessageId !== 'string' || !message.platformMessageId) return;
  const channels = channelState(state), id = inboundKey(message);
  channels.inbounds[id] ??= { id, conversation: { ...message.conversation }, channel: message.channel,
    sequence: ++state.sequence, filtered: code };
}
export function enablePush(state: CollaborationState, conversation: Conversation, channel: string, target: string, owner: string, now: number): PushRoute {
  if (!conversation.id || !channel.trim() || !target.trim()) throw new Error('Invalid push route');
  const channels = channelState(state);
  for (const route of Object.values(channels.pushRoutes)) {
    if (sameConversation(route.conversation, conversation) && route.revokedAt === undefined) revokePush(state, route.id, now);
  }
  const id = hash(['push-route', conversation, channel, target, ++state.sequence]);
  const route: PushRoute = { kind: 'push', id, conversation: { ...conversation }, channel, target, optedInBy: owner, optedInAt: now };
  channels.pushRoutes[id] = route;
  return route;
}
export function revokePush(state: CollaborationState, id: string, now: number): void {
  const routes = state.channel?.pushRoutes;
  const route = routes && Object.hasOwn(routes, id) ? routes[id] : undefined;
  if (!route) throw new Error('Push route not found');
  route.revokedAt ??= now;
  for (const delivery of Object.values(state.channel!.deliveries)) {
    if (delivery.state === 'pending' && delivery.route.kind === 'push' && delivery.route.pushRouteId === id) refuseRoute(state, delivery);
  }
}
function activePush(state: CollaborationState, conversation: Conversation): PushRoute | undefined {
  return Object.values(state.channel?.pushRoutes ?? {}).find(route => route.revokedAt === undefined && sameConversation(route.conversation, conversation));
}
function insert(state: CollaborationState, input: Pick<Delivery, 'taskId' | 'turnId' | 'messageId' | 'body' | 'conversation' | 'channel' | 'route' | 'notice'>,
  staged = false): Delivery {
  const id = deliveryId(input.taskId, input.messageId, input.route);
  return channelState(state).deliveries[id] ??= { id, ...input, state: staged ? 'staged' : 'pending', attempts: 0 };
}
/**
 * ADR-057 D10 R9: queues a single `needs_you` IM notification (carrying thread title, reason and link fields) for an
 * executor thread. Returns `undefined` when `threadLink` is absent or no delivery route is active.
 */
export function queueNeedsYouNotice(ledger: IntentConclusions, state: CollaborationState, turn: Turn, taskId: string, reason: string, now: number,
  threadLink?: (threadId: string) => string): Delivery | undefined {
  const thread = turn.threadId === undefined ? undefined : state.threads[turn.threadId];
  if (!threadLink || !thread || thread.origin === 'main') {
    state.audit.push(`Delivery thread_not_main: ${taskId} needs_you:${reason}`);
    return undefined;
  }
  const link = threadLink(thread.id);
  const notice: ThreadNeedsYouNotice = { threadId: thread.id, title: thread.title, reason, link };
  const body = `${thread.title}: needs you (${reason}). ${link}`;
  return queueMainDelivery(ledger, state, { ...turn, threadId: mainThreadId(turn.botId) }, taskId, `needs-you:${turn.id}`, body, now, false, notice);
}
function queueMainDelivery(ledger: IntentConclusions, state: CollaborationState, turn: Turn, taskId: string, messageId: string, body: string, now: number,
  staged: boolean, notice?: ThreadNeedsYouNotice): Delivery | undefined {
  const conversation = turnConversation(turn), root = turn.root;
  const inbound = Object.values(state.channel?.inbounds ?? {}).filter(row => row.root === root && sameConversation(row.conversation, conversation))
    .sort((a, b) => b.sequence - a.sequence)[0];
  if (inbound?.reply?.token && inbound.reply.expiresAt > now && rootOpen(ledger, state, root, conversation)) {
    return insert(state, { taskId, turnId: turn.id, messageId, body, conversation, channel: inbound.reply.channel, route: { kind: 'reply', inboundId: inbound.id },
      ...(notice ? { notice } : {}) }, staged);
  }
  const push = activePush(state, conversation);
  if (push) return insert(state, { taskId, turnId: turn.id, messageId, body, conversation, channel: push.channel, route: { kind: 'push', pushRouteId: push.id },
    ...(notice ? { notice } : {}) }, staged);
  state.audit.push(`Delivery ${inbound?.reply ? 'reply_route_expired' : 'no_push_route'}: ${taskId} ${messageId}`);
  return undefined;
}
/**
 * Called in the content acceptance transaction. No external call or projection contains the token. A `staged` delivery
 * waits for `promoteStaged` in its Turn's outcome transaction (#1762).
 */
export function queueDelivery(ledger: IntentConclusions, state: CollaborationState, turn: Turn, taskId: string, messageId: string, body: string, now: number,
  staged = false, threadLink?: (threadId: string) => string): Delivery | undefined {
  // ADR-057 D10 R9: IM carries only `main` replies/questions and `needs_you` notifications for executor threads.
  // Normal per-Turn replies on non-`main` threads emit no IM notification (progress flows through `main`'s reports).
  if (turn.threadId !== undefined && turn.threadId !== mainThreadId(turn.botId)) {
    const reason = messageId.startsWith('question:') ? 'question' : messageId.startsWith('card:') ? 'card' : undefined;
    if (reason === undefined) {
      state.audit.push(`Delivery thread_not_main: ${taskId} ${messageId}`);
      return undefined;
    }
    return queueNeedsYouNotice(ledger, state, turn, taskId, reason, now, threadLink);
  }
  return queueMainDelivery(ledger, state, turn, taskId, messageId, body, now, staged);
}
/** The outcome transaction of task `taskId` makes its staged deliveries sendable. The only promotion (#1762). */
export function promoteStaged(state: CollaborationState, taskId: string): string[] {
  const rows = Object.values(state.channel?.deliveries ?? {}).filter(row => row.state === 'staged' && row.taskId === taskId);
  for (const row of rows) row.state = 'pending';
  return rows.map(row => row.id);
}
/**
 * Withholds staged deliveries belonging to a task whose outcome was audit-only / not applied
 * (e.g. a pre-stop Turn completing after Bot stop, `GK4B4-003`).
 */
export function withholdTaskStaged(state: CollaborationState, taskId: string): void {
  for (const row of Object.values(state.channel?.deliveries ?? {})) {
    if (row.state !== 'staged' || row.taskId !== taskId) continue;
    row.state = 'rejected';
    row.code = 'outcome_not_applied';
    state.audit.push(`Delivery outcome_not_applied: ${row.taskId} ${row.messageId}`);
  }
}
/**
 * A staged delivery whose intent concluded was not promoted by that conclusion's outcome: the Turn failed, or another task
 * generation concluded it. Its reply is withheld and stays only as an audit fact (#1762).
 */
export function withholdStaged(ledger: IntentConclusions, state: CollaborationState): void {
  for (const row of Object.values(state.channel?.deliveries ?? {})) {
    const turn = state.turns[row.turnId];
    if (row.state !== 'staged' || !ledger.intents[hash(turn ? turnIntentKey(turn) : row.turnId)]?.conclusion) continue;
    row.state = 'rejected'; row.code = 'outcome_not_applied';
    state.audit.push(`Delivery outcome_not_applied: ${row.taskId} ${row.messageId}`);
  }
}
/** A pending delivery already owns its reply slot, including across terminal settlement. */
export function deliveryRoute(state: CollaborationState, row: Delivery, now: number): ReplyRoute | PushRoute | undefined {
  if (row.route.kind === 'push') {
    const route = state.channel?.pushRoutes[row.route.pushRouteId];
    return route && route.revokedAt === undefined && sameConversation(route.conversation, row.conversation) ? structuredClone(route) : undefined;
  }
  const stored = state.channel?.inbounds[row.route.inboundId], route = stored?.reply;
  return route?.token && route.expiresAt > now && sameConversation(stored!.conversation, row.conversation)
    ? { ...route, token: route.token } : undefined;
}
/** Route expiry is certain non-delivery for a pending row. Any fallback gets its own route-bound id. */
export function refuseRoute(state: CollaborationState, row: Delivery): void {
  if (row.state !== 'pending') return;
  row.state = 'rejected'; delete row.nextAttemptAt;
  row.code = row.route.kind === 'reply' ? 'reply_route_expired' : 'push_route_revoked';
  state.audit.push(`Delivery ${row.code}: ${row.taskId} ${row.messageId}`);
  const push = row.route.kind === 'reply' ? activePush(state, row.conversation) : undefined;
  if (push) insert(state, { taskId: row.taskId, turnId: row.turnId, messageId: row.messageId, body: row.body, conversation: row.conversation,
    channel: push.channel, route: { kind: 'push', pushRouteId: push.id }, ...(row.notice ? { notice: { ...row.notice } } : {}) });
}
/**
 * A reply is sent after its Turn concluded (#1762), so an open delivery keeps its token until expiry: a staged row waits for
 * promotion, and an unknown row can return to pending after a readback.
 */
export function cleanReplyTokens(ledger: IntentConclusions, state: CollaborationState, now: number): void {
  const deliveries = state.channel?.deliveries ?? {};
  const superseded = supersededDeliveryIds(deliveries);
  const reservedInbounds = new Set<string>();
  for (const delivery of Object.values(deliveries)) {
    const { route } = delivery;
    if (
      route.kind === 'reply'
      && !superseded.has(delivery.id)
      && (delivery.state === 'staged' || delivery.state === 'pending' || delivery.state === 'sending' || delivery.state === 'unknown')
    ) {
      reservedInbounds.add(route.inboundId);
    }
  }
  // GK4B7-003: precompute open root membership once per cleanup so unreserved unexpired inbounds run in O(D + T + B + R + I).
  const openDirectRoots = new Set<string>();
  for (const turn of Object.values(state.turns)) {
    if (
      !turn.conclusion
      && turn.status !== 'failed'
      && turn.status !== 'delivered'
      && !ledger.intents[hash(turnIntentKey(turn))]?.conclusion
    ) {
      openDirectRoots.add(JSON.stringify([turn.botId, turn.root]));
    }
  }
  const openBatchRoots = new Set<string>();
  for (const batch of Object.values(state.inputBatches ?? {})) {
    if (batch.state === 'open') openBatchRoots.add(batch.id);
  }
  for (const report of Object.values(state.mailbox?.reports ?? {})) {
    if (report.consumedBy === undefined && report.suppressed === undefined) {
      openDirectRoots.add(JSON.stringify([report.botId, report.root]));
    }
  }
  for (const row of Object.values(state.channel?.inbounds ?? {})) {
    if (!row.reply?.token || row.root === undefined) continue;
    const open = openBatchRoots.has(row.root)
      || (row.conversation.kind === 'direct' && openDirectRoots.has(JSON.stringify([row.conversation.id, row.root])));
    if (now >= row.reply.expiresAt || (!reservedInbounds.has(row.id) && !open)) {
      delete row.reply.token;
    }
  }
}
/** A manual resend is an explicit owner action, not an automatic retry of the unknown row. */
export function resendUnknown(state: CollaborationState, id: string, now: number): Delivery {
  const deliveries = state.channel?.deliveries;
  const old = deliveries && Object.hasOwn(deliveries, id) ? deliveries[id] : undefined;
  if (!old || old.state !== 'unknown') throw new Error('Only an unknown delivery can be resent');
  if (supersededDeliveryIds(deliveries!).has(id)) throw new Error('Delivery has already been resent');
  const available = deliveryRoute(state, old, now) ?? activePush(state, old.conversation);
  if (!available) throw new Error('No active delivery route');
  const route: Delivery['route'] = available.kind === 'reply' ? old.route : { kind: 'push', pushRouteId: available.id };
  const nextId = deliveryId(old.taskId, old.messageId, route, String(++state.sequence));
  const row: Delivery = { id: nextId, taskId: old.taskId, turnId: old.turnId, messageId: old.messageId, body: old.body, conversation: { ...old.conversation },
    channel: available.channel, route: { ...route }, state: 'pending', attempts: 0, resendOf: old.id, ...(old.notice ? { notice: { ...old.notice } } : {}) };
  old.supersededBy = nextId;
  state.channel!.deliveries[nextId] = row;
  return row;
}
export function echoCandidates(state: CollaborationState, message: InboundMessage): Delivery[] {
  return Object.values(state.channel?.deliveries ?? {}).filter(row => row.channel === message.channel
    && sameConversation(row.conversation, message.conversation) && row.state !== 'rejected'
    && (message.deliveryId !== undefined ? row.id === message.deliveryId : row.platformMessageId === message.platformMessageId));
}
