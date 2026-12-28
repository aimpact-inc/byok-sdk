import { type InputImageBlobRef } from '@byok-sdk/wire';
import { InputImagesSchema } from '@byok-sdk/wire/internal';
import { canonical, hash } from '@byok-sdk/kernel';
import { frame } from './frame.js';
import { botStoppedSince } from './team.js';
import { ThreadError } from './threads.js';
import { utf8ByteLength } from './utf8.js';

/**
 * Input coalescing as pure rules (#606 R2). Each function changes only the input rows that the caller
 * gives, does no I/O and takes `now` from the caller. The Host gives the facts of each Bot. It adds one
 * user Turn for each returned sealed batch, in the returned order, before any other Turn.
 */
/** Authority hierarchy: `'outside' < 'bot' < 'owner'` (Settled #17, Improvement #12). */
export type Authority = 'outside' | 'bot' | 'owner';
/** One durable record per user input while input coalescing is in use. `key` is the caller's input key. */
export interface UserInput extends InputFields { bytes: number; receivedAt: number; batchId: string }
export type SealReason = 'idle' | 'window' | 'items' | 'bytes' | 'images' | 'boundary' | 'key_changed' | 'cancel' | 'policy_off' | 'archived'
  /** ADR-057 D4a: the owner closed the batch's thread. The batch is discarded: no Turn answers its inputs. */
  | 'thread_closed'
  /** Settled #14 / GK4B3-003: the Bot stopped after this batch opened; withdrawn without runnable work. */
  | 'bot_stopped';
/**
 * `id` is the first input's id and the batch Turn id. `key` is the coalescing key.
 * `request` and `images` hold the rendered input while the batch is open; sealing moves them into the batch Turn.
 * `bytes` is its UTF-8 size, framing included. `revision` is the last projected revision: 1 is open, 2 is sealed.
 */
export interface InputBatch {
  id: string; botId: string; threadId: string; key: string; inputIds: string[]; bytes: number;
  openedAt: number; sealAt: number; state: 'open' | 'sealed'; sealReason?: SealReason; request?: string;
  images?: readonly InputImageBlobRef[]; revision?: 1 | 2;
  /** Bot stop generation active when this batch opened (GK4B3-003; absent before first stop). */
  botEpoch?: number;
}
/** Values that apply when `BotOptions.coalesce` is present (owner ruling on #551). */
export const COALESCE_DEFAULTS = { windowMs: 10_000, maxItems: 8, maxBytes: 8192 } as const;
export interface CoalescePolicy { windowMs: number; maxItems: number; maxBytes: number }
export interface InputFields {
  id: string; key: string; botId: string; threadId: string; request: string; images?: readonly InputImageBlobRef[]; sender: string; authority: Authority;
}
/** Validate image refs at K8 ingress and pass the parsed value into the rules. */
export function validateInputImages<T extends Pick<InputFields, 'images'>>(input: T): T {
  const { images } = input;
  return images === undefined ? input : { ...input, images: InputImagesSchema.parse(images) };
}
/** The input rows that the rules read and change. Both maps appear at the first coalesced input. */
export interface CoalesceState { inputs?: Record<string, UserInput>; inputBatches?: Record<string, InputBatch> }
/**
 * Facts of one (Bot, thread) for input coalescing (ADR-057 D3, D7).
 * `busy`: this thread has a Turn that is neither concluded nor blocked.
 * `configKey`: the values that identify the Bot configuration; inputs merge only while they stay the same.
 * A Bot without facts counts as archived.
 */
export interface BotFacts { busy: boolean; configKey: readonly string[]; archived: boolean; stoppedAt?: number; stopEpoch?: number }
/** Per-(Bot, thread) coalescing facts lookup supplied by the Host. */
export type ThreadCoalesceFacts = (botId: string, threadId: string) => BotFacts | undefined;
/** A sealed batch becomes one user Turn with these fields. Neither changes after this. */
export interface BatchTurn {
  id: string; botId: string; threadId: string; request: string; images?: readonly InputImageBlobRef[]; authority: Authority; inputIds: string[];
}
/**
 * `id` is the Turn that answers the input. With `turn`, the Host adds the input's own Turn with this id,
 * after the Turns of `sealed`. Without it, `id` is a batch id.
 */
export interface Admission { id: string; turn: boolean; sealed: BatchTurn[] }

/** Construction check. `maxBytes` is at most a quarter of the ContextPack budget, so a merged Request always fits it. */
export function coalescePolicy(options: Partial<CoalescePolicy>, contextMaxBytes: number): CoalescePolicy {
  const policy: CoalescePolicy = { windowMs: options.windowMs ?? COALESCE_DEFAULTS.windowMs,
    maxItems: options.maxItems ?? COALESCE_DEFAULTS.maxItems, maxBytes: options.maxBytes ?? COALESCE_DEFAULTS.maxBytes };
  const check = (name: keyof CoalescePolicy, min: number, max: number) => {
    if (!Number.isSafeInteger(policy[name]) || policy[name] < min || policy[name] > max) throw new Error(`coalesce.${name} must be an integer from ${min} to ${max}`);
  };
  check('windowMs', 1000, 60_000);
  check('maxItems', 2, 16);
  check('maxBytes', 1024, Math.floor(contextMaxBytes / 4));
  return policy;
}
/**
 * Inputs merge when Bot, thread, sender, and authority match (Settled #2: Bot model/profile
 * changes do not split coalescing because the Turn reads config when it starts).
 */
function coalesceKey({ botId, threadId, sender, authority }: InputFields): string {
  return hash(['input-batch', botId, threadId, sender, authority]);
}
/** A sealed batch is a queued Turn, so its Bot is busy after the seal. */
function busyAfterSeal(bot: BotFacts | undefined): BotFacts | undefined {
  return bot && { ...bot, busy: true };
}
/**
 * One input stays raw text. Several inputs are framed once each, in arrival order, after one notice line. A batch has one
 * authority, so the notice names its author: the owner, or the Host for its own text.
 */
export function batchRequest(inputs: readonly UserInput[]): string {
  if (inputs.length === 1) return inputs[0]!.request;
  const author = inputs[0]!.authority === 'owner' ? 'owner' : 'Host';
  return [`The ${author} sent ${inputs.length} messages while you were busy. Read them in order and answer them together.`,
    ...inputs.map((input, index) => frame(`message ${index + 1}/${inputs.length}`, { inputId: input.id, receivedAt: input.receivedAt }, input.request)),
  ].join('\n');
}
/** A (Bot, thread) has at most one open input batch (D4). */
function openInputBatch(state: CoalesceState, botId: string, threadId: string): InputBatch | undefined {
  return Object.values(state.inputBatches ?? {}).find(batch => batch.botId === botId && batch.threadId === threadId && batch.state === 'open');
}
function sealInputBatch(state: CoalesceState, batch: InputBatch, reason: SealReason): BatchTurn {
  const { request, images } = batch;
  if (batch.state !== 'open' || request === undefined) throw new Error('Input batch is already sealed');
  batch.state = 'sealed'; batch.sealReason = reason; delete batch.request; delete batch.images;
  const { authority } = state.inputs![batch.id]!;
  return { id: batch.id, botId: batch.botId, threadId: batch.threadId, request, authority, inputIds: [...batch.inputIds],
    ...(images === undefined ? {} : { images }) };
}
function batchStoppedSince(bot: Pick<BotFacts, 'stoppedAt' | 'stopEpoch'> | undefined, batch: Pick<InputBatch, 'openedAt' | 'botEpoch'>): boolean {
  return botStoppedSince(bot, batch.openedAt, batch.botEpoch);
}
function withdrawBatch(batch: InputBatch): void {
  batch.state = 'sealed'; batch.sealReason = 'bot_stopped'; delete batch.request; delete batch.images;
}
/**
 * Boundary rule (ADR-057 D3, D7): before any other new Turn of a thread, seal that thread's open input batch so the
 * thread keeps arrival order without disturbing other threads of the same Bot. Pre-stop batches are withdrawn instead.
 */
export function sealAtBoundary(
  state: CoalesceState,
  botId: string,
  threadId: string,
  bot?: Pick<BotFacts, 'stoppedAt' | 'stopEpoch'>,
): BatchTurn[] {
  const sealed: BatchTurn[] = [];
  for (const batch of Object.values(state.inputBatches ?? {})
    .filter(candidate => candidate.botId === botId && candidate.threadId === threadId && candidate.state === 'open')
    .sort((a, b) => a.openedAt - b.openedAt)) {
    if (batchStoppedSince(bot, batch)) {
      withdrawBatch(batch);
      continue;
    }
    sealed.push(sealInputBatch(state, batch, 'boundary'));
  }
  return sealed;
}
function dueSealReason(state: CoalesceState, batch: InputBatch, bot: BotFacts | undefined, policy: CoalescePolicy | undefined, now: number): SealReason | undefined {
  const first = state.inputs![batch.id]!;
  return !policy ? 'policy_off' : !bot || bot.archived ? 'archived'
    : coalesceKey(first) !== batch.key ? 'key_changed'
    : now >= batch.sealAt ? 'window' : !bot.busy ? 'idle' : undefined;
}
function sealIfDue(state: CoalesceState, batch: InputBatch, bot: BotFacts | undefined, policy: CoalescePolicy | undefined, now: number): BatchTurn | undefined {
  if (batchStoppedSince(bot, batch)) {
    withdrawBatch(batch);
    return undefined;
  }
  const reason = dueSealReason(state, batch, bot, policy, now);
  return reason && sealInputBatch(state, batch, reason);
}
/**
 * Runs first in each Host sync. The window counts from the first input; later inputs never extend it.
 * `busy` is evaluated per `(botId, threadId)` (ADR-057 D3, D7).
 */
export function sealDueBatches(state: CoalesceState, factsOf: ThreadCoalesceFacts, policy: CoalescePolicy | undefined, now: number): BatchTurn[] {
  const facts = new Map<string, BotFacts | undefined>();
  const sealed: BatchTurn[] = [];
  for (const batch of Object.values(state.inputBatches ?? {})) {
    if (batch.state !== 'open') continue;
    const key = `${batch.botId}\0${batch.threadId}`;
    const current = facts.has(key) ? facts.get(key) : factsOf(batch.botId, batch.threadId);
    const turn = sealIfDue(state, batch, current, policy, now);
    if (turn) { sealed.push(turn); facts.set(key, busyAfterSeal(current)); }
    else facts.set(key, current);
  }
  return sealed;
}
/**
 * Admit one user input before the Host queues it. `facts.turn` is a Turn that already has the input's id,
 * from a time without coalescing. Without a policy, or with such a Turn, the input keeps its own Turn.
 */
export function admitUserInput(
  state: CoalesceState,
  input: InputFields,
  facts: { bot?: BotFacts; turn?: Pick<InputFields, 'request' | 'images'>; queueSlots?: { readonly used: number; readonly limit: number } },
  policy: CoalescePolicy | undefined,
  now: number,
  options?: { readonly coalesce?: false },
): Admission {
  const prior = state.inputs?.[input.id], original = prior ?? facts.turn;
  if (original && (original.request !== input.request || canonical(original.images) !== canonical(input.images))) {
    throw new Error('Input identity conflict');
  }
  if (prior) return { id: prior.batchId, turn: false, sealed: [] };
  let withdrawnSlots = 0;
  const assertCanReserveSlot = () => {
    if (!facts.turn && facts.queueSlots && (facts.queueSlots.used - withdrawnSlots) >= facts.queueSlots.limit) {
      throw new ThreadError('queue_full', `Thread queue reached limit of ${facts.queueSlots.limit} items`);
    }
  };
  let bot = facts.bot, open = openInputBatch(state, input.botId, input.threadId);
  // GK4B3-003: withdraw any pre-stop open batch before admitting post-resume input so cross-generation membership is impossible and its slot releases atomically.
  if (open && batchStoppedSince(bot, open)) {
    withdrawBatch(open);
    withdrawnSlots += 1;
    open = undefined;
  }
  if (options?.coalesce === false) {
    assertCanReserveSlot();
    return { id: input.id, turn: true, sealed: facts.turn ? [] : sealAtBoundary(state, input.botId, input.threadId, bot) };
  }
  const sealed: BatchTurn[] = [];
  const dueReason = open && dueSealReason(state, open, bot, policy, now);
  if (dueReason) {
    // Sealing `open` transfers its 1 slot to a Turn (net 0); the incoming input needs 1 additional slot.
    assertCanReserveSlot();
    sealed.push(sealInputBatch(state, open!, dueReason));
    bot = busyAfterSeal(bot);
    open = undefined;
  }
  if (!policy || facts.turn) {
    assertCanReserveSlot();
    return { id: input.id, turn: true, sealed };
  }
  const row: UserInput = { ...input, bytes: utf8ByteLength(input.request), receivedAt: now, batchId: input.id };
  const key = coalesceKey(input);
  if (open) {
    let reason: SealReason | undefined = open.key !== key ? 'key_changed' : open.inputIds.length >= policy.maxItems ? 'items' : undefined;
    if (!reason) {
      const member = { ...row, batchId: open.id };
      const members = [...open.inputIds.map(id => state.inputs![id]!), member];
      const request = batchRequest(members);
      // Settled #3: byte cap counts message bodies only, never framing overhead.
      const bytes = members.reduce((sum, item) => sum + item.bytes, 0);
      const images = open.images && row.images ? [...open.images, ...row.images] : open.images ?? row.images;
      if (bytes > policy.maxBytes) reason = 'bytes';
      else if (open.images && row.images && !InputImagesSchema.safeParse(images).success) reason = 'images';
      else {
        // Joining an already-reserved open batch consumes 0 additional queue slots.
        state.inputs![member.id] = member;
        open.inputIds.push(member.id); open.request = request; open.bytes = bytes;
        if (images !== undefined) open.images = images;
        return { id: open.id, turn: false, sealed };
      }
    }
    // Cannot join `open`; sealing `open` keeps load constant and opening a new batch needs 1 additional slot.
    assertCanReserveSlot();
    sealed.push(sealInputBatch(state, open, reason)); bot = busyAfterSeal(bot);
  } else {
    assertCanReserveSlot();
  }
  (state.inputs ??= {})[row.id] = row;
  const batch: InputBatch = { id: row.id, botId: row.botId, threadId: row.threadId, key, inputIds: [row.id], bytes: row.bytes,
    openedAt: now, sealAt: now + policy.windowMs, state: 'open', request: batchRequest([row]),
    ...(row.images === undefined ? {} : { images: row.images }),
    ...(bot?.stopEpoch === undefined ? {} : { botEpoch: bot.stopEpoch }) };
  (state.inputBatches ??= {})[batch.id] = batch;
  // An idle Agent takes the first input at once, with the same Turn id and Request as without coalescing.
  if (!bot!.busy) sealed.push(sealInputBatch(state, batch, 'idle'));
  return { id: batch.id, turn: false, sealed };
}
/** D4a: `closeThread` discards the open batch of the thread. Its inputs get no Turn; the projection shows why. */
export function discardThreadBatch(state: CoalesceState, threadId: string): void {
  for (const batch of Object.values(state.inputBatches ?? {})) {
    if (batch.threadId !== threadId || batch.state !== 'open') continue;
    batch.state = 'sealed'; batch.sealReason = 'thread_closed'; delete batch.request; delete batch.images;
  }
}
/** `id` is a batch id or a member input id. An open batch seals first, so the whole batch cancels. */
export function sealBatchForCancel(state: CoalesceState, id: string): { id: string; sealed?: BatchTurn } {
  const input = state.inputs?.[id];
  if (!input) return { id };
  const batch = state.inputBatches![input.batchId]!;
  return batch.state === 'open' ? { id: batch.id, sealed: sealInputBatch(state, batch, 'cancel') } : { id: batch.id };
}
