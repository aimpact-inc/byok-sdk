import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleepWithAbort } from 'node:timers/promises';
import type { ChannelPort, PushRoute } from '@byok-sdk/bot-collaboration/host-kit';
import {
  IM_ROBOT_PUSH_CHANNELS,
  type ImPushDeliveryResult,
  type ImPushDeliveryState,
  type ImPushDeliverySummary,
  type ImPushRouteView,
  type ImPushView,
  type ImRobotPushChannel,
} from '../../bridge/domains/im-push.ts';
import { writeJsonAtomically } from '../settings/atomic-json.ts';

const SCHEMA_VERSION = 1;
const MAX_ATTEMPTS = 3;
const MAX_RETRY_WAIT_MS = 60_000;
const DEFAULT_SEND_TIMEOUT_MS = 15_000;
const MAX_RETAINED_FINAL_DELIVERIES = 256;
const OWNER_CONVERSATION = Object.freeze({ kind: 'direct', id: 'owner-notifications' } as const);

interface StoredPushRoute {
  readonly id: string;
  readonly channel: ImRobotPushChannel;
  readonly optedInBy: string;
  readonly optedInAt: number;
  revokedAt?: number;
}

interface StoredDelivery {
  readonly deliveryId: string;
  readonly channel: ImRobotPushChannel;
  readonly routeId: string;
  readonly body: string;
  state: ImPushDeliveryState;
  attempts: number;
  nextAttemptAt?: number;
  platformMessageId?: string;
  code?: string;
  readonly resendOf?: string;
  readonly createdAt: number;
  updatedAt: number;
}

interface PersistedOutbox {
  readonly schemaVersion: 1;
  seq: number;
  activeRouteId: string | null;
  routes: Record<string, StoredPushRoute>;
  deliveries: Record<string, StoredDelivery>;
}

export interface ImPushDeliveryChannel {
  resolveTarget(signal: AbortSignal): Promise<string | undefined>;
  readonly port: ChannelPort;
}

export interface ImPushOutboxOptions {
  readonly file: string;
  readonly now?: () => number;
  readonly sendTimeoutMs?: number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly shutdownSignal?: AbortSignal;
  readonly changed?: () => void;
}

export interface DeliverInput {
  readonly channel: ImRobotPushChannel;
  readonly deliveryId: string;
  readonly text: string;
  /** R4: only `'final'` content may leave the Host. Drafts and activity frames are rejected without platform I/O. */
  readonly contentKind?: 'final' | 'draft' | 'activity';
  readonly resolveTarget: (signal: AbortSignal) => Promise<string | undefined>;
  readonly port: ChannelPort;
}

function isChannel(value: unknown): value is ImRobotPushChannel {
  return typeof value === 'string' && (IM_ROBOT_PUSH_CHANNELS as readonly string[]).includes(value);
}

function isDeliveryState(value: unknown): value is ImPushDeliveryState {
  return value === 'pending' || value === 'sending' || value === 'accepted' || value === 'rejected' || value === 'unknown';
}

function emptyMap<V>(): Record<string, V> {
  return Object.create(null) as Record<string, V>;
}

function emptyState(): PersistedOutbox {
  return { schemaVersion: SCHEMA_VERSION, seq: 0, activeRouteId: null, routes: emptyMap(), deliveries: emptyMap() };
}

function parsePersistedOutbox(raw: string, file: string): PersistedOutbox {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`IM push outbox ${file} is not valid JSON`, { cause: error });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`IM push outbox ${file} must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== SCHEMA_VERSION || typeof obj.seq !== 'number' || !Number.isSafeInteger(obj.seq) || obj.seq < 0) {
    throw new Error(`IM push outbox ${file} has unsupported schemaVersion or sequence`);
  }
  if (obj.activeRouteId !== null && typeof obj.activeRouteId !== 'string') {
    throw new Error(`IM push outbox ${file} has invalid activeRouteId`);
  }
  if (typeof obj.routes !== 'object' || obj.routes === null || Array.isArray(obj.routes)) {
    throw new Error(`IM push outbox ${file} has invalid routes`);
  }
  if (typeof obj.deliveries !== 'object' || obj.deliveries === null || Array.isArray(obj.deliveries)) {
    throw new Error(`IM push outbox ${file} has invalid deliveries`);
  }
  const routes: Record<string, StoredPushRoute> = emptyMap();
  for (const [id, entry] of Object.entries(obj.routes as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`IM push outbox ${file} has malformed route ${id}`);
    }
    const route = entry as Record<string, unknown>;
    if (route.id !== id || !isChannel(route.channel) || typeof route.optedInBy !== 'string' || typeof route.optedInAt !== 'number') {
      throw new Error(`IM push outbox ${file} has invalid route ${id}`);
    }
    routes[id] = {
      id,
      channel: route.channel,
      optedInBy: route.optedInBy,
      optedInAt: route.optedInAt,
      ...(typeof route.revokedAt === 'number' ? { revokedAt: route.revokedAt } : {}),
    };
  }
  const deliveries: Record<string, StoredDelivery> = emptyMap();
  for (const [id, entry] of Object.entries(obj.deliveries as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`IM push outbox ${file} has malformed delivery ${id}`);
    }
    const row = entry as Record<string, unknown>;
    if (
      row.deliveryId !== id
      || !isChannel(row.channel)
      || typeof row.routeId !== 'string'
      || typeof row.body !== 'string'
      || !isDeliveryState(row.state)
      || typeof row.attempts !== 'number'
      || !Number.isSafeInteger(row.attempts)
      || row.attempts < 0
      || typeof row.createdAt !== 'number'
      || typeof row.updatedAt !== 'number'
    ) {
      throw new Error(`IM push outbox ${file} has invalid delivery ${id}`);
    }
    deliveries[id] = {
      deliveryId: id,
      channel: row.channel,
      routeId: row.routeId,
      body: row.body,
      state: row.state,
      attempts: row.attempts,
      ...(typeof row.nextAttemptAt === 'number' ? { nextAttemptAt: row.nextAttemptAt } : {}),
      ...(typeof row.platformMessageId === 'string' ? { platformMessageId: row.platformMessageId } : {}),
      ...(typeof row.code === 'string' ? { code: row.code } : {}),
      ...(typeof row.resendOf === 'string' ? { resendOf: row.resendOf } : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    seq: obj.seq,
    activeRouteId: obj.activeRouteId,
    routes,
    deliveries,
  };
}

function routeView(route: StoredPushRoute): ImPushRouteView {
  return {
    id: route.id,
    channel: route.channel,
    optedInAt: route.optedInAt,
    ...(route.revokedAt === undefined ? {} : { revokedAt: route.revokedAt }),
  };
}

function deliverySummary(row: StoredDelivery): ImPushDeliverySummary {
  return {
    deliveryId: row.deliveryId,
    channel: row.channel,
    routeId: row.routeId,
    state: row.state,
    attempts: row.attempts,
    ...(row.platformMessageId === undefined ? {} : { platformMessageId: row.platformMessageId }),
    ...(row.code === undefined ? {} : { code: row.code }),
    ...(row.resendOf === undefined ? {} : { resendOf: row.resendOf }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function deliveryResult(row: StoredDelivery): ImPushDeliveryResult {
  const state: ImPushDeliveryResult['state'] = row.state === 'accepted'
    ? 'accepted'
    : row.state === 'rejected'
      ? 'rejected'
      : 'unknown';
  return {
    deliveryId: row.deliveryId,
    state,
    attempts: row.attempts,
    ...(row.platformMessageId === undefined ? {} : { platformMessageId: row.platformMessageId }),
    ...(row.code === undefined ? {} : { code: row.code }),
  };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return sleepWithAbort(ms, undefined, signal ? { signal } : undefined);
}

/**
 * Durable Stage A Personal Host push-route and delivery outbox (`docs/host-im-adapter.md` R1, R3, R4).
 * Persists `sending` before every platform I/O, maps interrupted `sending` rows to `unknown` on startup,
 * never auto-retries `unknown`, and bounds retryable rejections to at most 3 attempts / 60s wait.
 */
export class ImPushOutbox {
  readonly #file: string;
  readonly #now: () => number;
  readonly #sendTimeoutMs: number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #shutdownSignal?: AbortSignal;
  readonly #changed?: () => void;
  readonly #closing = new AbortController();
  readonly #inflight = new Map<string, Promise<ImPushDeliveryResult>>();
  readonly #routeAborts = new Map<string, AbortController>();
  #state: PersistedOutbox = emptyState();
  #persistQueue: Promise<void> = Promise.resolve();
  #loaded = false;

  constructor(options: ImPushOutboxOptions) {
    this.#file = options.file;
    this.#now = options.now ?? (() => Date.now());
    this.#sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#shutdownSignal = options.shutdownSignal;
    this.#changed = options.changed;
  }

  /** Loads persisted state and recovers any crash-interrupted `sending` rows to `unknown` (R3). */
  async open(): Promise<void> {
    if (this.#loaded) return;
    let raw: string | undefined;
    try {
      raw = await readFile(this.#file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.#state = raw === undefined ? emptyState() : parsePersistedOutbox(raw, this.#file);
    let recovered = false;
    const now = this.#now();
    for (const row of Object.values(this.#state.deliveries)) {
      if (row.state === 'sending') {
        row.state = 'unknown';
        row.code = 'interrupted';
        delete row.nextAttemptAt;
        row.updatedAt = now;
        recovered = true;
      }
    }
    this.#loaded = true;
    if (recovered) await this.#persist();
  }

  #assertLoaded(): void {
    if (!this.#loaded) throw new Error('ImPushOutbox must be opened before use');
  }

  #supersededIds(): Set<string> {
    const superseded = new Set<string>();
    for (const row of Object.values(this.#state.deliveries)) {
      if (row.resendOf !== undefined) superseded.add(row.resendOf);
    }
    return superseded;
  }

  #pruneFinalDeliveries(): void {
    const superseded = this.#supersededIds();
    const removable = Object.values(this.#state.deliveries)
      .filter(row => row.state === 'accepted' || row.state === 'rejected' || (row.state === 'unknown' && superseded.has(row.deliveryId)))
      .sort((a, b) => a.updatedAt - b.updatedAt);
    while (removable.length > MAX_RETAINED_FINAL_DELIVERIES) {
      const oldest = removable.shift()!;
      delete this.#state.deliveries[oldest.deliveryId];
    }
  }

  #persist(): Promise<void> {
    this.#pruneFinalDeliveries();
    const snapshot = structuredClone(this.#state);
    const write = this.#persistQueue.then(() => writeJsonAtomically(this.#file, snapshot));
    this.#persistQueue = write.catch(() => {});
    return write;
  }

  #activeRoute(): StoredPushRoute | undefined {
    const id = this.#state.activeRouteId;
    if (id === null) return undefined;
    const route = Object.hasOwn(this.#state.routes, id) ? this.#state.routes[id] : undefined;
    return route !== undefined && route.revokedAt === undefined ? route : undefined;
  }

  #routeSignal(routeId: string): AbortSignal {
    let controller = this.#routeAborts.get(routeId);
    if (controller === undefined) {
      controller = new AbortController();
      this.#routeAborts.set(routeId, controller);
    }
    const signals = [controller.signal, this.#closing.signal];
    if (this.#shutdownSignal !== undefined) signals.push(this.#shutdownSignal);
    return AbortSignal.any(signals);
  }

  view(): ImPushView {
    this.#assertLoaded();
    const active = this.#activeRoute();
    const superseded = this.#supersededIds();
    const unknownDeliveries = Object.values(this.#state.deliveries)
      .filter(row => row.state === 'unknown' && !superseded.has(row.deliveryId))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(deliverySummary);
    return {
      activeRoute: active === undefined ? null : routeView(active),
      unknownDeliveries,
    };
  }

  deliveries(): readonly ImPushDeliverySummary[] {
    this.#assertLoaded();
    return Object.values(this.#state.deliveries)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(deliverySummary);
  }

  async enablePushRoute(channel: ImRobotPushChannel, ownerPrincipal = 'owner'): Promise<ImPushView> {
    this.#assertLoaded();
    const now = this.#now();
    const current = this.#activeRoute();
    if (current !== undefined && current.channel === channel) {
      return this.view();
    }
    if (current !== undefined) {
      this.#revokeInternal(current, now);
    }
    const seq = ++this.#state.seq;
    const id = `push_${createHash('sha256').update(JSON.stringify([channel, ownerPrincipal, seq])).digest('hex').slice(0, 24)}`;
    this.#state.routes[id] = { id, channel, optedInBy: ownerPrincipal, optedInAt: now };
    this.#state.activeRouteId = id;
    await this.#persist();
    this.#changed?.();
    return this.view();
  }

  async revokePushRoute(routeId?: string): Promise<ImPushView> {
    this.#assertLoaded();
    const target = routeId === undefined
      ? this.#activeRoute()
      : Object.hasOwn(this.#state.routes, routeId)
        ? this.#state.routes[routeId]
        : undefined;
    if (target === undefined || target.revokedAt !== undefined) {
      return this.view();
    }
    this.#revokeInternal(target, this.#now());
    await this.#persist();
    this.#changed?.();
    return this.view();
  }

  async revokeChannelRoutes(channel: ImRobotPushChannel): Promise<ImPushView> {
    this.#assertLoaded();
    const now = this.#now();
    let changed = false;
    for (const route of Object.values(this.#state.routes)) {
      if (route.channel === channel && route.revokedAt === undefined) {
        this.#revokeInternal(route, now);
        changed = true;
      }
    }
    if (changed) {
      await this.#persist();
      this.#changed?.();
    }
    return this.view();
  }

  #revokeInternal(route: StoredPushRoute, now: number): void {
    route.revokedAt = now;
    if (this.#state.activeRouteId === route.id) {
      this.#state.activeRouteId = null;
    }
    this.#routeAborts.get(route.id)?.abort(new Error('route_revoked'));
    this.#routeAborts.delete(route.id);
    for (const row of Object.values(this.#state.deliveries)) {
      if (row.routeId === route.id && row.state === 'pending') {
        row.state = 'rejected';
        row.code = 'route_revoked';
        delete row.nextAttemptAt;
        row.updatedAt = now;
      }
    }
  }

  deliver(input: DeliverInput): Promise<ImPushDeliveryResult> {
    this.#assertLoaded();
    const deliveryId = input.deliveryId.trim();
    if (!deliveryId) {
      return Promise.resolve({ deliveryId: '', state: 'rejected', attempts: 0, code: 'invalid_delivery_id' });
    }
    if (input.contentKind !== undefined && input.contentKind !== 'final') {
      return Promise.resolve({ deliveryId, state: 'rejected', attempts: 0, code: 'non_final_content' });
    }
    if (!input.text.trim() || input.text.includes('\0')) {
      return Promise.resolve({ deliveryId, state: 'rejected', attempts: 0, code: 'invalid_body' });
    }

    const existingInflight = this.#inflight.get(deliveryId);
    if (existingInflight !== undefined) return existingInflight;

    const existing = Object.hasOwn(this.#state.deliveries, deliveryId) ? this.#state.deliveries[deliveryId] : undefined;
    if (existing !== undefined) {
      // Never auto-retry `unknown`, `accepted`, or `rejected` rows (R3).
      if (existing.state !== 'pending') {
        return Promise.resolve(deliveryResult(existing));
      }
      const route = Object.hasOwn(this.#state.routes, existing.routeId) ? this.#state.routes[existing.routeId] : undefined;
      if (route === undefined || route.revokedAt !== undefined) {
        existing.state = 'rejected';
        existing.code = 'route_revoked';
        delete existing.nextAttemptAt;
        existing.updatedAt = this.#now();
        return this.#persist().then(() => deliveryResult(existing));
      }
      return this.#driveDelivery(existing, route, input.resolveTarget, input.port, false);
    }

    const active = this.#activeRoute();
    if (active === undefined || active.channel !== input.channel) {
      return Promise.resolve({ deliveryId, state: 'rejected', attempts: 0, code: 'no_push_route' });
    }

    const now = this.#now();
    const row: StoredDelivery = {
      deliveryId,
      channel: input.channel,
      routeId: active.id,
      body: input.text,
      state: 'pending',
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.#state.deliveries[deliveryId] = row;
    // Register in `#inflight` synchronously before awaiting initial persistence so concurrent calls share one driver.
    return this.#driveDelivery(row, active, input.resolveTarget, input.port, true);
  }

  /**
   * Owner manual resend of an active `unknown` delivery (R3).
   * Creates a new delivery with a new logical id and `resendOf`; the old row stays `unknown` for audit only.
   */
  resendUnknown(
    originalDeliveryId: string,
    resolveChannel: (channel: ImRobotPushChannel) => ImPushDeliveryChannel | undefined,
  ): Promise<ImPushDeliveryResult> {
    this.#assertLoaded();
    const original = Object.hasOwn(this.#state.deliveries, originalDeliveryId)
      ? this.#state.deliveries[originalDeliveryId]
      : undefined;
    if (original === undefined || original.state !== 'unknown') {
      return Promise.resolve({ deliveryId: originalDeliveryId, state: 'rejected', attempts: 0, code: 'delivery_not_unknown' });
    }
    if (this.#supersededIds().has(originalDeliveryId)) {
      return Promise.resolve({ deliveryId: originalDeliveryId, state: 'rejected', attempts: 0, code: 'delivery_already_resent' });
    }
    const active = this.#activeRoute();
    if (active === undefined || active.channel !== original.channel) {
      return Promise.resolve({ deliveryId: originalDeliveryId, state: 'rejected', attempts: 0, code: 'no_push_route' });
    }
    const targetChannel = resolveChannel(original.channel);
    if (targetChannel === undefined) {
      return Promise.resolve({ deliveryId: originalDeliveryId, state: 'rejected', attempts: 0, code: 'channel_unavailable' });
    }

    const seq = ++this.#state.seq;
    const now = this.#now();
    const newId = `${original.deliveryId}:resend:${seq}`;
    const replacement: StoredDelivery = {
      deliveryId: newId,
      channel: original.channel,
      routeId: active.id,
      body: original.body,
      state: 'pending',
      attempts: 0,
      resendOf: original.deliveryId,
      createdAt: now,
      updatedAt: now,
    };
    this.#state.deliveries[newId] = replacement;
    return this.#driveDelivery(replacement, active, targetChannel.resolveTarget, targetChannel.port, true, true);
  }

  #driveDelivery(
    row: StoredDelivery,
    route: StoredPushRoute,
    resolveTarget: (signal: AbortSignal) => Promise<string | undefined>,
    port: ChannelPort,
    persistInitial: boolean,
    notifyAfterPersist = false,
  ): Promise<ImPushDeliveryResult> {
    const task = (async () => {
      if (persistInitial) {
        await this.#persist();
        if (notifyAfterPersist) this.#changed?.();
      }
      return await this.#runLoop(row, route, resolveTarget, port);
    })().finally(() => {
      this.#inflight.delete(row.deliveryId);
      this.#changed?.();
    });
    this.#inflight.set(row.deliveryId, task);
    return task;
  }

  async #runLoop(
    row: StoredDelivery,
    route: StoredPushRoute,
    resolveTarget: (signal: AbortSignal) => Promise<string | undefined>,
    port: ChannelPort,
  ): Promise<ImPushDeliveryResult> {
    const routeSignal = this.#routeSignal(route.id);
    while (row.state === 'pending') {
      if (route.revokedAt !== undefined || this.#closing.signal.aborted || this.#shutdownSignal?.aborted) {
        row.state = 'rejected';
        row.code = route.revokedAt !== undefined ? 'route_revoked' : 'host_closing';
        delete row.nextAttemptAt;
        row.updatedAt = this.#now();
        await this.#persist();
        return deliveryResult(row);
      }

      if (row.nextAttemptAt !== undefined) {
        const waitMs = row.nextAttemptAt - this.#now();
        if (waitMs > 0) {
          try {
            await this.#sleep(waitMs, routeSignal);
          } catch {
            if (route.revokedAt !== undefined) {
              row.state = 'rejected';
              row.code = 'route_revoked';
              delete row.nextAttemptAt;
              row.updatedAt = this.#now();
              await this.#persist();
            }
            return deliveryResult(row);
          }
        }
        if (route.revokedAt !== undefined) {
          row.state = 'rejected';
          row.code = 'route_revoked';
          delete row.nextAttemptAt;
          row.updatedAt = this.#now();
          await this.#persist();
          return deliveryResult(row);
        }
      }

      if (row.attempts >= MAX_ATTEMPTS) {
        row.state = 'rejected';
        row.code ??= 'attempts_exhausted';
        delete row.nextAttemptAt;
        row.updatedAt = this.#now();
        await this.#persist();
        return deliveryResult(row);
      }

      const deadline = AbortSignal.timeout(this.#sendTimeoutMs);
      const attemptSignal = AbortSignal.any([deadline, routeSignal]);
      let target: string | undefined;
      try {
        target = await resolveTarget(attemptSignal);
      } catch {
        target = undefined;
      }
      if (typeof target !== 'string' || target.trim() === '') {
        row.state = 'rejected';
        row.code = 'channel_not_connected';
        delete row.nextAttemptAt;
        row.updatedAt = this.#now();
        await this.#persist();
        return deliveryResult(row);
      }

      // R3: persist `sending` and incremented attempt count BEFORE platform I/O.
      row.state = 'sending';
      row.attempts += 1;
      delete row.nextAttemptAt;
      delete row.code;
      row.updatedAt = this.#now();
      await this.#persist();

      const pushRoute: PushRoute = {
        kind: 'push',
        id: route.id,
        conversation: OWNER_CONVERSATION,
        channel: route.channel,
        target,
        optedInBy: route.optedInBy,
        optedInAt: route.optedInAt,
        ...(route.revokedAt === undefined ? {} : { revokedAt: route.revokedAt }),
      };

      try {
        const sendPromise = port.send({ deliveryId: row.deliveryId, route: pushRoute, body: row.body }, attemptSignal);
        // Prevent unhandled rejection if a slow/non-cooperative transport rejects after abort won the race.
        sendPromise.catch(() => {});
        const result = await new Promise<Awaited<ReturnType<ChannelPort['send']>>>((resolve, reject) => {
          if (attemptSignal.aborted) {
            reject(attemptSignal.reason ?? new Error('send_aborted'));
            return;
          }
          const onAbort = () => reject(attemptSignal.reason ?? new Error('send_aborted'));
          attemptSignal.addEventListener('abort', onAbort, { once: true });
          sendPromise.then(
            value => {
              attemptSignal.removeEventListener('abort', onAbort);
              resolve(value);
            },
            error => {
              attemptSignal.removeEventListener('abort', onAbort);
              reject(error);
            },
          );
        });
        const now = this.#now();
        if (result?.result === 'accepted' && typeof result.platformMessageId === 'string' && result.platformMessageId.length > 0) {
          row.state = 'accepted';
          row.platformMessageId = result.platformMessageId;
          delete row.code;
          row.updatedAt = now;
          await this.#persist();
          return deliveryResult(row);
        }
        if (result?.result !== 'rejected' || typeof result.code !== 'string' || result.code.length === 0 || typeof result.retryable !== 'boolean') {
          row.state = 'unknown';
          row.code = 'invalid_send_result';
          row.updatedAt = now;
          await this.#persist();
          return deliveryResult(row);
        }
        row.code = result.code;
        if (!result.retryable || row.attempts >= MAX_ATTEMPTS) {
          row.state = 'rejected';
          row.updatedAt = now;
          await this.#persist();
          return deliveryResult(row);
        }
        const retryAfter = result.retryAfterMs === undefined ? 0 : result.retryAfterMs;
        if (!Number.isFinite(retryAfter) || retryAfter < 0) {
          row.state = 'rejected';
          row.code = 'invalid_retry_after';
          row.updatedAt = now;
          await this.#persist();
          return deliveryResult(row);
        }
        const wait = Math.max(retryAfter, 1_000 * 2 ** (row.attempts - 1));
        if (wait > MAX_RETRY_WAIT_MS) {
          row.state = 'rejected';
          row.updatedAt = now;
          await this.#persist();
          return deliveryResult(row);
        }
        row.state = 'pending';
        row.nextAttemptAt = now + wait;
        row.updatedAt = now;
        await this.#persist();
      } catch {
        row.state = 'unknown';
        row.code = deadline.aborted ? 'send_timeout' : 'send_failed';
        delete row.nextAttemptAt;
        row.updatedAt = this.#now();
        await this.#persist();
        return deliveryResult(row);
      }
    }
    return deliveryResult(row);
  }

  async close(): Promise<void> {
    this.#closing.abort();
    for (const controller of this.#routeAborts.values()) controller.abort();
    this.#routeAborts.clear();
    await Promise.allSettled([...this.#inflight.values()]);
    await this.#persistQueue;
  }
}
