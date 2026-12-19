/**
 * Host-side orchestrator for direct-channel mobile remote control (ADR-0079, #3091):
 * - Stores Host static P-256 signing & KEM private keys strictly in `SecretStore` (`platformSecretStore`).
 * - Stores paired phone public keys & non-secret metadata in `HostStore`.
 * - Persists monotonic revocations outside `host/` at `<hostStorageRoot>/remote/revocations.json`.
 * - Enforces mandatory pre-crypto/pre-store admission rate limits, active-QR atomic single-use redemption,
 *   PoP-gated revocation privacy, and linearized commit fences over `createPhoneRemoteBridge`.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { filePortStore } from '@byok-sdk/bot-collaboration/personal-host';
import {
  DIRECT_CHANNEL_MAX_WIRE_FRAME_BYTES,
  createHostDirectChannelSession,
  encodeQrPairingPayload,
  extractClaimedPhoneId,
  generateHostStaticKeyRecord,
  generatePairingSecret,
  isDirectChannelError,
  openHostStaticKeys,
  redeemPairingRequest,
  type HostStaticKeys,
} from '@byok-sdk/core/direct-channel';
import type { SecretStore } from '@byok-sdk/keys';
import { BridgeError, bridgeCallFailure } from '../../bridge/protocol.ts';
import type { HostStore } from '../store/store.ts';
import { PhoneCommitCoordinator, PhoneRevokedError, assertPhoneCommitAuthorized } from './commit-fence.ts';
import { remoteHostKeyIdFile, remoteHostSecretName } from './mobile-custody.ts';
import { listenMobileRemote, remotePortFile, type MobileRemoteListener } from './mobile-listener.ts';
import { MobileAdmissionLimiters, type MobileAdmissionLimiterOptions } from './mobile-rate-limit.ts';
import { RevocationLedger, RevocationLedgerDamagedError, revocationsFile } from './mobile-revocations.ts';
import type { MobileWebSocketConnection, WebSocketMessage } from './mobile-ws.ts';
import { sanitizePhoneCallResult } from './phone-sanitize.ts';
import {
  createPhoneRemoteBridge,
  type PhoneRemoteBridgeHost,
  type PhoneRemoteMethod,
  type RemoteBridgeHost,
} from './remote-bridge.ts';
import type { ConnectChange, MobileRemoteActivePairingView, MobileRemoteView } from './types.ts';

const DEFAULT_PAIRING_TTL_MS = 10 * 60 * 1000;
const HANDSHAKE_IDLE_TIMEOUT_MS = 15_000;
const REQUEST_ID_MAX_LEN = 128;

export interface MobileRemoteOptions {
  readonly secrets?: Pick<SecretStore<string>, 'get' | 'set' | 'delete'>;
  readonly limiters?: MobileAdmissionLimiterOptions;
  readonly portRange?: { readonly min: number; readonly maxExclusive: number };
  readonly pairingTtlMs?: number;
  readonly maxClockSkewMs?: number;
  readonly maxChallengeAgeMs?: number;
  readonly maxFramesPerKey?: number;
  readonly deviceName?: string;
  readonly now?: () => number;
}

export interface MobileRemoteServiceDeps {
  readonly productId: string;
  readonly productName: string;
  readonly releaseVersion: string;
  readonly hostStorageRoot: string;
  readonly store: HostStore;
  readonly secrets: Pick<SecretStore<string>, 'get' | 'set' | 'delete'>;
  readonly changed: () => void;
  readonly shutdownSignal?: AbortSignal;
  readonly options?: MobileRemoteOptions;
}

interface ActivePairing {
  readonly pairingId: string;
  readonly hostUrl: string;
  readonly qrPayload: string;
  readonly pairingSecret: Uint8Array;
  readonly createdAt: number;
  readonly expiresAt: number;
  redeemed: boolean;
}

interface ActiveSession {
  readonly phoneId: string;
  readonly ws: MobileWebSocketConnection;
  readonly abort: AbortController;
  readonly session: ReturnType<typeof createHostDirectChannelSession>;
  unsubscribeBridge?: () => void;
  sendQueue: Promise<unknown>;
  closed: boolean;
}

const bytesToHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, 'hex'));
}

function normalizeHttpsUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024 || /[\u0000-\u001f\u007f\s]/u.test(raw)) {
    throw new BridgeError('invalid_params', 'hostUrl must be a valid https:// URL without whitespace');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new BridgeError('invalid_params', 'hostUrl is not a valid URL');
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.length === 0) {
    throw new BridgeError('invalid_params', 'hostUrl must use the https: scheme');
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw new BridgeError('invalid_params', 'hostUrl must not include credentials, query parameters, or fragments');
  }
  const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/u, '');
  return `${parsed.origin}${cleanPath}`;
}

function isRpcRequest(raw: unknown): raw is { readonly kind: 'rpc'; readonly id: string | number; readonly method: string; readonly params?: unknown } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (obj.kind !== 'rpc') return false;
  if (typeof obj.method !== 'string' || obj.method.length === 0 || obj.method.length > 128) return false;
  if (typeof obj.id === 'string') return obj.id.length > 0 && obj.id.length <= REQUEST_ID_MAX_LEN;
  return typeof obj.id === 'number' && Number.isSafeInteger(obj.id);
}

/**
 * Wraps desktop `RemoteBridgeHost` handlers so phone-originated calls abort if their
 * pairing was revoked before handler execution or before returning a result.
 */
export function guardRemoteHandlers<T extends Record<string, (params: unknown) => unknown>>(handlers: T): T {
  const guarded = {} as Record<string, (params: unknown) => unknown>;
  for (const [name, handler] of Object.entries(handlers)) {
    guarded[name] = async (params: unknown) => {
      assertPhoneCommitAuthorized();
      const value = await handler(params);
      assertPhoneCommitAuthorized();
      return value;
    };
  }
  return guarded as T;
}

export class MobileRemoteService {
  readonly #deps: MobileRemoteServiceDeps;
  readonly #secrets: Pick<SecretStore<string>, 'get' | 'set' | 'delete'>;
  readonly #now: () => number;
  readonly #pairingTtlMs: number;
  readonly #limiters: MobileAdmissionLimiters;
  readonly #commitCoordinator = new PhoneCommitCoordinator();
  readonly #sessionsByPhone = new Map<string, Set<ActiveSession>>();
  readonly #pendingSockets = new Set<MobileWebSocketConnection>();

  #remoteBridge: RemoteBridgeHost | undefined;
  #revocations: RevocationLedger | undefined;
  #damaged: string | undefined;
  #hostKeys: HostStaticKeys | undefined;
  #listener: MobileRemoteListener | undefined;
  #activePairing: ActivePairing | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;

  constructor(deps: MobileRemoteServiceDeps) {
    this.#deps = deps;
    this.#secrets = deps.options?.secrets ?? deps.secrets;
    this.#now = deps.options?.now ?? Date.now;
    this.#pairingTtlMs = deps.options?.pairingTtlMs ?? DEFAULT_PAIRING_TTL_MS;
    this.#limiters = new MobileAdmissionLimiters({
      now: this.#now,
      ...deps.options?.limiters,
    });
  }

  /**
   * Loads the monotonic revocation ledger first (failing closed if damaged while remote control is enabled),
   * prunes any resurrected paired phones after S1 `restoreSnapshot`, and starts the `127.0.0.1` listener only
   * if remote control is enabled.
   */
  async start(remoteBridge: RemoteBridgeHost): Promise<void> {
    this.#remoteBridge = remoteBridge;
    const work = this.#queue.then(async () => {
      if (this.#closed) return;
      await this.#loadRevocations();
      if (this.#damaged !== undefined || !this.#revocations) return;

      this.#commitCoordinator.markRevoked(this.#revocations.revokedPhoneIds());
      this.#deps.store.pruneRevokedRemotePhones(this.#revocations.revokedPhoneIds());

      if (this.#deps.store.mobileRemoteEnabled()) {
        try {
          await this.#ensureListening();
        } catch {
          // Only ledger damage is terminal. The view reports enabled but not listening, and turning remote
          // control on again retries the start and returns its error.
          this.#hostKeys = undefined;
          await this.#stopListener();
        }
      }
    });
    this.#queue = work.then(() => {}, () => {});
    await work;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#clearActivePairing();
    await this.#queue;
    await this.#teardownSessionsAndListener();
    this.#hostKeys = undefined;
    this.#remoteBridge = undefined;
  }

  view(): MobileRemoteView {
    const active = this.#currentActivePairing();
    const activePairing: MobileRemoteActivePairingView | null = active === undefined
      ? null
      : {
          pairingId: active.pairingId,
          hostUrl: active.hostUrl,
          qrPayload: active.qrPayload,
          createdAt: active.createdAt,
          expiresAt: active.expiresAt,
        };
    const phones = this.#deps.store.remotePhones().map(phone => ({
      phoneId: phone.phoneId,
      label: phone.label,
      pairedAt: phone.pairedAt,
      lastSeenAt: phone.lastSeenAt,
      connected: (this.#sessionsByPhone.get(phone.phoneId)?.size ?? 0) > 0,
    }));
    return {
      enabled: this.#deps.store.mobileRemoteEnabled(),
      listening: this.#listener !== undefined,
      port: this.#listener?.port ?? null,
      localUrl: this.#listener?.localUrl ?? null,
      hostKeyId: this.#hostKeys?.hostKeyId ?? null,
      activePairing,
      phones,
      ...(this.#damaged === undefined ? {} : { damaged: this.#damaged }),
    };
  }

  setEnabled(enabled: boolean): Promise<ConnectChange<MobileRemoteView>> {
    const work = this.#queue.then(async (): Promise<ConnectChange<MobileRemoteView>> => {
      if (this.#closed) {
        return { ok: false, code: 'mobile_unavailable', message: 'Host remote service is closed' };
      }
      if (enabled) {
        if (this.#revocations === undefined && this.#damaged === undefined) {
          await this.#loadRevocations();
        }
        if (this.#damaged !== undefined || !this.#revocations) {
          return {
            ok: false,
            code: 'mobile_revocation_damaged',
            message: this.#damaged ?? 'Remote revocation ledger is damaged',
          };
        }
        if (!this.#remoteBridge) {
          return { ok: false, code: 'mobile_unavailable', message: 'Remote bridge is not bound yet' };
        }
        this.#commitCoordinator.markRevoked(this.#revocations.revokedPhoneIds());
        this.#deps.store.pruneRevokedRemotePhones(this.#revocations.revokedPhoneIds());
        try {
          await this.#ensureListening();
          this.#deps.store.setMobileRemoteEnabled(true);
        } catch (error) {
          await this.#stopListener();
          return {
            ok: false,
            code: 'mobile_unavailable',
            message: error instanceof Error ? error.message : 'Could not start remote listener',
          };
        }
      } else {
        this.#deps.store.setMobileRemoteEnabled(false);
        this.#clearActivePairing();
        await this.#teardownSessionsAndListener();
        this.#hostKeys = undefined;
      }
      this.#deps.changed();
      return this.view();
    });
    this.#queue = work.then(() => {}, () => {});
    return work;
  }

  startPairing(rawHostUrl: string): Promise<ConnectChange<MobileRemoteView>> {
    const hostUrl = normalizeHttpsUrl(rawHostUrl);
    const work = this.#queue.then(async (): Promise<ConnectChange<MobileRemoteView>> => {
      if (this.#closed) {
        return { ok: false, code: 'mobile_unavailable', message: 'Host remote service is closed' };
      }
      if (this.#damaged !== undefined) {
        return { ok: false, code: 'mobile_revocation_damaged', message: this.#damaged };
      }
      if (!this.#listener || !this.#hostKeys) {
        return { ok: false, code: 'mobile_disabled', message: 'Turn on mobile remote control before pairing a phone' };
      }

      const pairingSecret = generatePairingSecret();
      let qrPayload: string;
      try {
        qrPayload = await encodeQrPairingPayload({
          hostUrl,
          hostSignPublicKey: this.#hostKeys.signingPublicKey,
          hostKemPublicKey: this.#hostKeys.kemPublicKey,
          hostKeyId: this.#hostKeys.hostKeyId,
          pairingSecret,
        });
      } catch (error) {
        pairingSecret.fill(0);
        if (isDirectChannelError(error)) {
          throw new BridgeError('invalid_params', error.message);
        }
        throw error;
      }

      this.#clearActivePairing();
      const createdAt = this.#now();
      this.#activePairing = {
        pairingId: randomUUID(),
        hostUrl,
        qrPayload,
        pairingSecret,
        createdAt,
        expiresAt: createdAt + this.#pairingTtlMs,
        redeemed: false,
      };
      this.#deps.changed();
      return this.view();
    });
    this.#queue = work.then(() => {}, () => {});
    return work;
  }

  cancelPairing(): Promise<ConnectChange<MobileRemoteView>> {
    const work = this.#queue.then(async (): Promise<ConnectChange<MobileRemoteView>> => {
      if (this.#activePairing !== undefined) {
        this.#clearActivePairing();
        this.#deps.changed();
      }
      return this.view();
    });
    this.#queue = work.then(() => {}, () => {});
    return work;
  }

  revokePhone(phoneId: string): Promise<ConnectChange<MobileRemoteView>> {
    const work = this.#queue.then(async (): Promise<ConnectChange<MobileRemoteView>> => {
      if (this.#closed) {
        return { ok: false, code: 'mobile_unavailable', message: 'Host remote service is closed' };
      }
      if (this.#revocations === undefined && this.#damaged === undefined) {
        await this.#loadRevocations();
      }
      if (this.#damaged !== undefined || !this.#revocations) {
        return {
          ok: false,
          code: 'mobile_revocation_damaged',
          message: this.#damaged ?? 'Remote revocation ledger is damaged',
        };
      }
      const existing = this.#deps.store.remotePhone(phoneId);
      const alreadyRevoked = this.#revocations.get(phoneId);
      if (existing === undefined && alreadyRevoked === undefined) {
        return { ok: false, code: 'mobile_phone_not_found', message: 'Paired phone does not exist' };
      }

      // Linearize with any in-flight mutation commit at the committing authority before persisting.
      await this.#commitCoordinator.beginRevocation(phoneId);
      const revokedAtMs = this.#now();
      await this.#revocations.recordRevocation({
        phoneId,
        revokedAtMs,
        ...(existing?.signPubHex === undefined ? {} : { phoneSignPublicKeyHex: existing.signPubHex }),
      });
      this.#deps.store.deleteRemotePhone(phoneId);

      const sessions = this.#sessionsByPhone.get(phoneId);
      if (sessions !== undefined) {
        this.#sessionsByPhone.delete(phoneId);
        for (const active of [...sessions]) {
          await this.#revokeActiveSession(active, revokedAtMs);
        }
      }
      this.#deps.changed();
      return this.view();
    });
    this.#queue = work.then(() => {}, () => {});
    return work;
  }

  async #loadRevocations(): Promise<void> {
    try {
      this.#revocations = await RevocationLedger.open(revocationsFile(this.#deps.hostStorageRoot));
      this.#damaged = undefined;
    } catch (error) {
      this.#revocations = undefined;
      if (error instanceof RevocationLedgerDamagedError) {
        this.#damaged = error.message;
        return;
      }
      this.#damaged = error instanceof Error ? error.message : String(error);
    }
  }

  async #ensureHostKeys(): Promise<HostStaticKeys> {
    if (this.#hostKeys !== undefined) return this.#hostKeys;
    const secretName = remoteHostSecretName(this.#deps.productId);
    const existingRaw = await this.#secrets.get(secretName);
    const hostDir = path.join(this.#deps.hostStorageRoot, 'host');
    const remoteDir = path.join(this.#deps.hostStorageRoot, 'remote');
    await mkdir(hostDir, { recursive: true, mode: 0o700 });
    await mkdir(remoteDir, { recursive: true, mode: 0o700 });

    let keys: HostStaticKeys;
    if (existingRaw === undefined) {
      const record = await generateHostStaticKeyRecord();
      keys = await openHostStaticKeys(record);
      await this.#secrets.set(secretName, JSON.stringify(record));
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(existingRaw);
      } catch (error) {
        throw new Error('Stored Host remote-control keys are damaged', { cause: error });
      }
      keys = await openHostStaticKeys(parsed);
    }
    await writeFile(remoteHostKeyIdFile(this.#deps.hostStorageRoot), `${keys.hostKeyId}\n`, { mode: 0o600 });
    this.#hostKeys = keys;
    return keys;
  }

  async #ensureListening(): Promise<void> {
    await this.#ensureHostKeys();
    if (this.#listener !== undefined) return;
    await mkdir(path.join(this.#deps.hostStorageRoot, 'host'), { recursive: true, mode: 0o700 });
    this.#listener = await listenMobileRemote({
      portStore: filePortStore(remotePortFile(this.#deps.hostStorageRoot)),
      limiters: this.#limiters,
      hasActivePairing: () => this.#currentActivePairing() !== undefined,
      handlePair: body => this.#handlePair(body),
      handleWebSocket: ws => this.#handleWebSocket(ws),
      ...(this.#deps.options?.portRange === undefined ? {} : { portRange: this.#deps.options.portRange }),
      ...(this.#deps.shutdownSignal === undefined ? {} : { signal: this.#deps.shutdownSignal }),
    });
  }

  async #stopListener(): Promise<void> {
    const listener = this.#listener;
    this.#listener = undefined;
    await listener?.close();
  }

  async #teardownSessionsAndListener(): Promise<void> {
    for (const sessions of [...this.#sessionsByPhone.values()]) {
      for (const active of [...sessions]) {
        this.#closeActiveSession(active, 1001, 'remote_disabled');
      }
    }
    this.#sessionsByPhone.clear();
    for (const ws of [...this.#pendingSockets]) {
      ws.close(1001, 'remote_disabled');
    }
    this.#pendingSockets.clear();
    await this.#stopListener();
  }

  #clearActivePairing(): void {
    const active = this.#activePairing;
    this.#activePairing = undefined;
    if (active !== undefined) {
      active.redeemed = true;
      active.pairingSecret.fill(0);
    }
  }

  #currentActivePairing(): ActivePairing | undefined {
    const active = this.#activePairing;
    if (active === undefined) return undefined;
    if (active.redeemed || this.#now() > active.expiresAt) {
      this.#clearActivePairing();
      return undefined;
    }
    return active;
  }

  async #handlePair(rawBody: unknown): Promise<{ status: number; body: unknown }> {
    const pairing = this.#currentActivePairing();
    if (pairing === undefined) {
      return { status: 404, body: { error: 'pairing_inactive' } };
    }
    const hostKeys = this.#hostKeys;
    const revocations = this.#revocations;
    if (!hostKeys || !revocations || !this.#listener || this.#closed) {
      return { status: 503, body: { error: 'remote_unavailable' } };
    }

    const secretSnapshot = new Uint8Array(pairing.pairingSecret);
    let result: Awaited<ReturnType<typeof redeemPairingRequest>>;
    try {
      result = await redeemPairingRequest({
        request: rawBody,
        hostKeys,
        activeQr: {
          hostUrl: pairing.hostUrl,
          pairingSecret: secretSnapshot,
          expiresAtMs: pairing.expiresAt,
        },
        hostMetadata: {
          productId: this.#deps.productId,
          productName: this.#deps.productName,
          deviceName: this.#deps.options?.deviceName ?? os.hostname(),
          releaseVersion: this.#deps.releaseVersion,
        },
        nowMs: this.#now(),
        ...(this.#deps.options?.maxClockSkewMs === undefined ? {} : { maxClockSkewMs: this.#deps.options.maxClockSkewMs }),
        commitPairing: async commit => {
          if (
            this.#closed
            || this.#listener === undefined
            || this.#activePairing !== pairing
            || pairing.redeemed
            || this.#now() > pairing.expiresAt
          ) {
            return { ok: false, reason: 'pairing_inactive' };
          }
          if (revocations.isRevoked(commit.phoneId) || this.#commitCoordinator.isFenced(commit.phoneId)) {
            return { ok: false, reason: 'phone_revoked' };
          }
          pairing.redeemed = true;
          this.#activePairing = undefined;
          pairing.pairingSecret.fill(0);
          const committedAtMs = this.#now();
          try {
            this.#deps.store.registerRemotePhone({
              phoneId: commit.phoneId,
              signPubHex: bytesToHex(commit.phoneSignPublicKey),
              label: commit.phoneLabel,
              trustMode: commit.trustMode,
              pairedAt: commit.pairedAtMs,
            });
          } catch {
            return { ok: false, reason: 'store_failed' };
          }
          return { ok: true, committedAtMs };
        },
      });
    } finally {
      secretSnapshot.fill(0);
    }

    if (result.ok) {
      this.#deps.changed();
      return { status: 200, body: { confirmation: result.confirmation } };
    }
    if (result.reason === 'pairing_expired') {
      if (this.#activePairing === pairing) {
        this.#clearActivePairing();
        this.#deps.changed();
      }
      return { status: 410, body: { error: result.reason } };
    }
    if (result.reason === 'pairing_commit_rejected') {
      return { status: 409, body: { error: result.reason } };
    }
    // Never invalidate an active QR on bad/invalid pairing attempts.
    return { status: 403, body: { error: result.reason } };
  }

  #handleWebSocket(ws: MobileWebSocketConnection): void {
    const hostKeys = this.#hostKeys;
    const revocations = this.#revocations;
    const remoteBridge = this.#remoteBridge;
    if (!hostKeys || !revocations || !remoteBridge || !this.#listener || this.#closed) {
      ws.close(1013, 'unavailable');
      return;
    }

    const dcSession = createHostDirectChannelSession({ hostKeys });
    const sessionAbort = new AbortController();
    let unregisterController: (() => void) | undefined;
    let activeSession: ActiveSession | undefined;
    let phoneBridge: PhoneRemoteBridgeHost | undefined;
    let activated = false;
    let recvQueue: Promise<void> = Promise.resolve();

    this.#pendingSockets.add(ws);
    const handshakeTimer = setTimeout(() => {
      if (!activated) ws.close(1008, 'handshake_timeout');
    }, HANDSHAKE_IDLE_TIMEOUT_MS);
    handshakeTimer.unref();

    const cleanup = () => {
      clearTimeout(handshakeTimer);
      this.#pendingSockets.delete(ws);
      sessionAbort.abort();
      unregisterController?.();
      unregisterController = undefined;
      if (activeSession !== undefined) {
        activeSession.closed = true;
        activeSession.unsubscribeBridge?.();
        activeSession.unsubscribeBridge = undefined;
        const set = this.#sessionsByPhone.get(activeSession.phoneId);
        if (set !== undefined) {
          set.delete(activeSession);
          if (set.size === 0) this.#sessionsByPhone.delete(activeSession.phoneId);
        }
        activeSession = undefined;
        if (!this.#closed) this.#deps.changed();
      }
      dcSession.close();
    };
    ws.addCloseListener(cleanup);

    const enqueueEncrypted = (payload: unknown): void => {
      const target = activeSession;
      if (!target || target.closed || ws.closed) return;
      const sendWork = target.sendQueue.then(async () => {
        if (
          target.closed
          || ws.closed
          || target.abort.signal.aborted
          || revocations.isRevoked(target.phoneId)
          || this.#commitCoordinator.isFenced(target.phoneId)
          || dcSession.state !== 'active'
        ) {
          return;
        }
        const normalized = JSON.parse(JSON.stringify(payload)) as unknown;
        const sealed = await dcSession.sealJson(normalized);
        if (
          target.closed
          || ws.closed
          || target.abort.signal.aborted
          || revocations.isRevoked(target.phoneId)
          || this.#commitCoordinator.isFenced(target.phoneId)
        ) {
          return;
        }
        ws.sendBinary(sealed);
      });
      target.sendQueue = sendWork.catch(() => {
        if (!target.closed && !ws.closed) ws.close(1008, 'session_closed');
      });
    };

    const processMessage = async (msg: WebSocketMessage): Promise<void> => {
      if (ws.closed || this.#closed) return;

      if (dcSession.state === 'awaiting_client_hello') {
        if (msg.kind !== 'text') {
          ws.close(1002, 'expected_text');
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(msg.text);
        } catch {
          ws.close(1008, 'handshake_rejected');
          return;
        }

        // Pre-crypto & pre-store syntax validation + per-claimed-phoneId rate limit.
        const claimedPhoneId = extractClaimedPhoneId(parsed);
        if (claimedPhoneId === null) {
          ws.close(1008, 'handshake_rejected');
          return;
        }
        const rate = this.#limiters.consumeHandshakePhone(claimedPhoneId);
        if (!rate.allowed) {
          ws.close(4429, 'rate_limit_exceeded');
          return;
        }

        const outcome = await dcSession.acceptClientHello({
          clientHello: parsed,
          nowMs: this.#now(),
          ...(this.#deps.options?.maxChallengeAgeMs === undefined ? {} : { maxChallengeAgeMs: this.#deps.options.maxChallengeAgeMs }),
          ...(this.#deps.options?.maxFramesPerKey === undefined ? {} : { maxFramesPerKey: this.#deps.options.maxFramesPerKey }),
          lookupPhone: async phoneId => {
            if (revocations.isRevoked(phoneId) || this.#commitCoordinator.isFenced(phoneId)) {
              const entry = revocations.get(phoneId);
              return {
                status: 'revoked',
                revokedAtMs: entry?.revokedAtMs ?? this.#now(),
                ...(entry?.phoneSignPublicKeyHex === undefined ? {} : { phoneSignPublicKey: hexToBytes(entry.phoneSignPublicKeyHex) }),
              };
            }
            const stored = this.#deps.store.remotePhone(phoneId);
            if (stored === undefined) return { status: 'unknown' };
            return { status: 'active', phoneSignPublicKey: hexToBytes(stored.signPubHex) };
          },
        });

        if (!outcome.ok) {
          ws.close(1008, 'handshake_rejected');
          return;
        }
        if (outcome.kind === 'revocation_notice') {
          ws.sendText(JSON.stringify(outcome.notice));
          ws.close(4403, 'revoked');
          return;
        }
        ws.sendText(JSON.stringify(outcome.serverHello));
        return;
      }

      if (dcSession.state === 'awaiting_client_confirm') {
        if (msg.kind !== 'text') {
          ws.close(1002, 'expected_text');
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(msg.text);
        } catch {
          ws.close(1008, 'handshake_rejected');
          return;
        }

        const outcome = await dcSession.acceptClientConfirm({
          clientConfirm: parsed,
          registerAndCheckFence: async ({ phoneId }) => {
            if (this.#closed || this.#listener === undefined) {
              return { allowed: false };
            }
            if (revocations.isRevoked(phoneId) || this.#commitCoordinator.isFenced(phoneId)) {
              return { allowed: false, revokedAtMs: revocations.get(phoneId)?.revokedAtMs ?? this.#now() };
            }
            if (this.#deps.store.remotePhone(phoneId) === undefined) {
              return { allowed: false };
            }
            unregisterController = this.#commitCoordinator.registerSessionController(phoneId, sessionAbort);
            if (sessionAbort.signal.aborted) {
              return { allowed: false, revokedAtMs: revocations.get(phoneId)?.revokedAtMs ?? this.#now() };
            }
            activeSession = {
              phoneId,
              ws,
              abort: sessionAbort,
              session: dcSession,
              sendQueue: Promise.resolve(),
              closed: false,
            };
            let set = this.#sessionsByPhone.get(phoneId);
            if (set === undefined) {
              set = new Set();
              this.#sessionsByPhone.set(phoneId, set);
            }
            set.add(activeSession);
            return { allowed: true };
          },
        });

        if (!outcome.ok) {
          ws.close(1008, 'handshake_rejected');
          return;
        }
        if (outcome.kind === 'revocation_notice') {
          ws.sendText(JSON.stringify(outcome.notice));
          ws.close(4403, 'revoked');
          return;
        }

        activated = true;
        clearTimeout(handshakeTimer);
        this.#pendingSockets.delete(ws);
        ws.setMaxMessageBytes(DIRECT_CHANNEL_MAX_WIRE_FRAME_BYTES);
        const sessionPhoneId = activeSession!.phoneId;
        this.#deps.store.touchRemotePhoneSeen(sessionPhoneId, this.#now());

        // Activation message MUST precede any encrypted application frame.
        ws.sendText(JSON.stringify(outcome.serverActivate));
        phoneBridge = createPhoneRemoteBridge(remoteBridge, sessionAbort.signal);
        activeSession!.unsubscribeBridge = phoneBridge.subscribe(event => {
          enqueueEncrypted({ kind: 'event', event });
        });
        this.#deps.changed();
        return;
      }

      if (dcSession.state !== 'active' || activeSession === undefined || phoneBridge === undefined) {
        ws.close(1008, 'not_active');
        return;
      }
      if (msg.kind !== 'binary') {
        ws.close(1002, 'expected_binary');
        return;
      }
      const phoneId = activeSession.phoneId;
      if (revocations.isRevoked(phoneId) || this.#commitCoordinator.isFenced(phoneId) || sessionAbort.signal.aborted) {
        ws.close(4403, 'revoked');
        return;
      }

      // Mandatory per-phoneId frame bucket BEFORE AEAD decryption.
      const frameRate = this.#limiters.consumeAuthenticatedFrame(phoneId);
      if (!frameRate.allowed) {
        ws.close(4429, 'rate_limit_exceeded');
        return;
      }

      let decoded: unknown;
      try {
        decoded = await dcSession.openJson(msg.data);
      } catch {
        if (
          !activeSession
          || activeSession.closed
          || ws.closed
          || sessionAbort.signal.aborted
          || revocations.isRevoked(phoneId)
          || this.#commitCoordinator.isFenced(phoneId)
        ) {
          return;
        }
        ws.close(1008, 'invalid_frame');
        return;
      }
      if (!isRpcRequest(decoded)) {
        ws.close(1008, 'invalid_rpc');
        return;
      }

      const activePhoneBridge = phoneBridge;
      void this.#commitCoordinator.runCall(phoneId, sessionAbort.signal, () =>
        activePhoneBridge.call(decoded.method as PhoneRemoteMethod, decoded.params as never, { signal: sessionAbort.signal }),
      ).then(
        result => {
          if (revocations.isRevoked(phoneId) || this.#commitCoordinator.isFenced(phoneId) || sessionAbort.signal.aborted) {
            return;
          }
          enqueueEncrypted({ kind: 'rpc_result', id: decoded.id, method: decoded.method, result });
        },
        error => {
          if (
            error instanceof PhoneRevokedError
            || revocations.isRevoked(phoneId)
            || this.#commitCoordinator.isFenced(phoneId)
            || sessionAbort.signal.aborted
          ) {
            return;
          }
          const failure = bridgeCallFailure(error);
          enqueueEncrypted({
            kind: 'rpc_result',
            id: decoded.id,
            method: decoded.method,
            result: sanitizePhoneCallResult(decoded.method as PhoneRemoteMethod, {
              ok: false,
              code: failure.code,
              message: failure.message,
            }),
          });
        },
      );
    };

    ws.onMessage = msg => {
      recvQueue = recvQueue.then(() => processMessage(msg)).catch(() => {
        if (!activeSession?.closed && !ws.closed) ws.close(1008, 'protocol_error');
      });
    };

    ws.sendText(JSON.stringify(dcSession.createChallenge(this.#now())));
  }

  async #revokeActiveSession(active: ActiveSession, revokedAtMs: number): Promise<void> {
    active.closed = true;
    active.abort.abort(new PhoneRevokedError());
    active.unsubscribeBridge?.();
    active.unsubscribeBridge = undefined;
    try {
      if (active.session.state === 'active' || active.session.state === 'awaiting_client_confirm') {
        const notice = await active.session.issueRevocationNotice(revokedAtMs);
        active.ws.sendText(JSON.stringify(notice));
      } else {
        active.session.close();
      }
    } catch {
      active.session.close();
    }
    active.ws.close(4403, 'revoked');
  }

  #closeActiveSession(active: ActiveSession, code: number, reason: string): void {
    active.closed = true;
    active.abort.abort();
    active.unsubscribeBridge?.();
    active.unsubscribeBridge = undefined;
    active.session.close();
    active.ws.close(code, reason);
  }
}
