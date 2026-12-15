import {
  createClientDirectChannelSession,
  createPairingRequest,
  decodeQrPairingPayload,
  generatePhoneIdentityKeyRecord,
  isDirectChannelError,
  openPhoneIdentityKeys,
  verifyPairingConfirmation,
  type ClientDirectChannelSession,
  type ClientKeyStore,
  type PairedHostRecord,
  type RevocationNoticeMessage,
} from "@byok-sdk/core/direct-channel";
import {
  MOBILE_REMOTE_WS_PATH,
  type MobileEventPushFrame,
  type MobileHostOutboundFrame,
  type MobileRpcReplyFrame,
  type MobileRpcRequestFrame,
  type PhoneCallResult,
  type PhoneMethodParams,
  type PhoneRemoteMethod,
  type RemoteBridgeEvent,
} from "@byok-sdk/example-desktop-bot-app/phone-contract";
import { mobileKeychain } from "../platform/keychain.ts";
import {
  assertPairedOrigin,
  assertPhoneRemoteMethod,
  isTransportError,
  parseSecureHostUrl,
  TransportError,
} from "./origin-gate.ts";
import {
  forgetStoredPairing,
  loadStoredPairing,
  saveVerifiedPairing,
  type StoredPairing,
} from "./pairing-store.ts";

export { isTransportError } from "./origin-gate.ts";

/** Narrow WebSocket contract so production uses NSH's global `WebSocket` and tests inject mock Hosts. */
export interface DirectSocket {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onOpen: (() => void) | null;
  onMessage: ((data: string | Uint8Array) => void) | null;
  onClose: ((event: { readonly code: number; readonly reason: string; readonly wasClean: boolean }) => void) | null;
  onError: ((event: unknown) => void) | null;
}

export type DirectSocketFactory = (url: string) => DirectSocket;
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type TransportEvent =
  | { readonly kind: "bridge"; readonly event: RemoteBridgeEvent }
  | { readonly kind: "connected"; readonly sessionId: string }
  | { readonly kind: "disconnected"; readonly reason: string; readonly edgeAuthBlocked: boolean }
  | { readonly kind: "revoked"; readonly notice: RevocationNoticeMessage };

export interface MobileTransportOptions {
  readonly keychain?: ClientKeyStore;
  readonly fetchFn?: FetchLike;
  readonly socketFactory?: DirectSocketFactory;
  readonly now?: () => number;
}

export interface MobileTransport {
  loadPairing(): Promise<PairedHostRecord | null>;
  getPairedHost(): PairedHostRecord | null;
  isConnected(): boolean;
  pairWithQr(qrText: string, phoneLabel: string): Promise<PairedHostRecord>;
  connect(): Promise<void>;
  disconnect(): void;
  unpair(): Promise<void>;
  call<M extends PhoneRemoteMethod>(method: M, params?: PhoneMethodParams<M>): Promise<PhoneCallResult<M>>;
  subscribe(listener: (event: TransportEvent) => void): () => void;
  /** Low-level gated request helper exposed for negative origin/scheme verification tests. */
  gatedFetch(url: string, init?: RequestInit): Promise<Response>;
  /** Low-level gated socket helper exposed for negative origin/scheme verification tests. */
  gatedOpenSocket(url: string): DirectSocket;
}

/**
 * Validates a pairing link with the same decoder and origin gate as `pairWithQr` and returns the
 * Host address it names, so a link handed over by another app is shown before any request is sent.
 */
export async function pairingLinkHostAddress(qrText: string): Promise<string> {
  const qr = await decodeQrPairingPayload(qrText.trim());
  qr.pairingSecret.fill(0);
  const parsedHost = parseSecureHostUrl(qr.hostUrl);
  return `${new URL(parsedHost.origin).host}${parsedHost.basePath}`;
}

async function normalizeBinaryMessage(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof data === "object" && data !== null && "arrayBuffer" in data && typeof (data as Blob).arrayBuffer === "function") {
    return new Uint8Array(await (data as Blob).arrayBuffer());
  }
  return null;
}

function createNativeDirectSocket(url: string): DirectSocket {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  let incomingQueue: Promise<void> = Promise.resolve();

  const adapter: DirectSocket = {
    onOpen: null,
    onMessage: null,
    onClose: null,
    onError: null,
    send(data) {
      ws.send(data);
    },
    close(code, reason) {
      try {
        ws.close(code, reason);
      } catch {
        // Ignore close errors on already-closed sockets.
      }
    },
  };

  ws.addEventListener("open", () => adapter.onOpen?.());
  ws.addEventListener("message", (event) => {
    const raw = (event as unknown as { data: unknown }).data;
    incomingQueue = incomingQueue.then(async () => {
      if (typeof raw === "string") {
        adapter.onMessage?.(raw);
        return;
      }
      const bytes = await normalizeBinaryMessage(raw);
      if (bytes !== null) {
        adapter.onMessage?.(bytes);
      }
    }).catch(() => {
      adapter.close(1002, "decode_failed");
    });
  });
  ws.addEventListener("error", (event) => adapter.onError?.(event));
  ws.addEventListener("close", (event) => {
    const closeEv = event as { code?: number; reason?: string; wasClean?: boolean };
    incomingQueue = incomingQueue.finally(() => {
      adapter.onClose?.({
        code: typeof closeEv.code === "number" ? closeEv.code : 1006,
        reason: typeof closeEv.reason === "string" ? closeEv.reason : "",
        wasClean: Boolean(closeEv.wasClean),
      });
    });
  });

  return adapter;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Single paired-Host transport module (ADR-0079 D3/D4/D6):
 * - Gates every outbound HTTP/WS call strictly to the exact paired Host origin (`https:`/`wss:` only).
 * - Authenticates Host against its QR-pinned P-256 public keys via `@byok-sdk/core/direct-channel`.
 * - Enforces the revocation forget rule: forgets Keychain pairing ONLY on a Host-authenticated
 *   `revocation_notice` or explicit `unpair()`, never on edge `401`/`403`.
 * - Never auto-resends in-flight RPCs across disconnects.
 */
export function createMobileTransport(options: MobileTransportOptions = {}): MobileTransport {
  const keychain = options.keychain ?? mobileKeychain;
  const fetchFn: FetchLike = options.fetchFn ?? ((input, init) => fetch(input, init));
  const socketFactory: DirectSocketFactory = options.socketFactory ?? createNativeDirectSocket;
  const now = options.now ?? (() => Date.now());

  let stored: StoredPairing | null = null;
  let pairedOrigin: string | null = null;
  let activeSocket: DirectSocket | null = null;
  let activeSession: ClientDirectChannelSession | null = null;
  let activeGeneration = 0;
  let pendingConnectReject: ((error: Error) => void) | null = null;
  let sendQueue: Promise<void> = Promise.resolve();
  let nextRpcId = 1;
  const pendingRpc = new Map<string | number, {
    resolve: (result: PhoneCallResult) => void;
    reject: (error: Error) => void;
  }>();
  const listeners = new Set<(event: TransportEvent) => void>();

  function emit(event: TransportEvent): void {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures.
      }
    }
  }

  function rejectAllPending(error: Error): void {
    for (const entry of pendingRpc.values()) {
      entry.reject(error);
    }
    pendingRpc.clear();
  }

  function teardownConnection(
    code?: number,
    reason?: string,
    options: { readonly rejectConnect?: boolean } = {},
  ): void {
    activeGeneration += 1;
    const sock = activeSocket;
    const dc = activeSession;
    const rejectConnect = options.rejectConnect === false ? null : pendingConnectReject;
    activeSocket = null;
    activeSession = null;
    if (options.rejectConnect !== false) {
      pendingConnectReject = null;
    }
    sendQueue = Promise.resolve();
    if (sock) {
      sock.onOpen = null;
      sock.onMessage = null;
      sock.onClose = null;
      sock.onError = null;
      sock.close(code, reason);
    }
    dc?.close();
    const lost = new TransportError("connection_lost", "Connection closed before Host confirmed");
    rejectAllPending(lost);
    rejectConnect?.(lost);
  }

  async function doGatedFetch(url: string, allowedOrigin: string, init?: RequestInit): Promise<Response> {
    assertPairedOrigin(url, allowedOrigin, "https:");
    return fetchFn(url, { ...init, redirect: init?.redirect ?? "error" });
  }

  function doGatedSocket(url: string, allowedOrigin: string): DirectSocket {
    assertPairedOrigin(url, allowedOrigin, "wss:");
    return socketFactory(url);
  }

  /**
   * Probes `GET <paired-host>/remote/v1/ws` when a WebSocket fails before activation so the UI
   * can distinguish an unauthenticated edge `401`/`403` (e.g. expired Cloudflare Access) from
   * generic offline. The real Host responds `426 Upgrade Required`; NEVER deletes pairing here.
   */
  async function probeEdgeAuthBlock(hostUrl: string, origin: string): Promise<boolean> {
    try {
      const parsed = parseSecureHostUrl(hostUrl);
      const probeUrl = `${parsed.origin}${parsed.basePath}${MOBILE_REMOTE_WS_PATH}`;
      const response = await doGatedFetch(probeUrl, origin, {
        method: "GET",
        redirect: "manual",
      });
      return response.status === 401
        || response.status === 403
        || response.status === 302
        || response.status === 303
        || response.status === 307;
    } catch {
      return false;
    }
  }

  async function handleVerifiedRevocation(notice: RevocationNoticeMessage): Promise<void> {
    teardownConnection(4403, "revoked");
    stored = null;
    pairedOrigin = null;
    await forgetStoredPairing(keychain);
    emit({ kind: "revoked", notice });
  }

  return {
    async loadPairing(): Promise<PairedHostRecord | null> {
      const loaded = await loadStoredPairing(keychain);
      if (loaded === null) {
        stored = null;
        pairedOrigin = null;
        return null;
      }
      const parsed = parseSecureHostUrl(loaded.pairedHost.hostUrl);
      stored = loaded;
      pairedOrigin = parsed.origin;
      return loaded.pairedHost;
    },

    getPairedHost(): PairedHostRecord | null {
      return stored?.pairedHost ?? null;
    },

    isConnected(): boolean {
      return activeSocket !== null && activeSession !== null && activeSession.state === "active";
    },

    gatedFetch(url: string, init?: RequestInit): Promise<Response> {
      if (pairedOrigin === null) {
        return Promise.reject(new TransportError("not_paired", "No paired Host configured"));
      }
      return doGatedFetch(url, pairedOrigin, init);
    },

    gatedOpenSocket(url: string): DirectSocket {
      if (pairedOrigin === null) {
        throw new TransportError("not_paired", "No paired Host configured");
      }
      return doGatedSocket(url, pairedOrigin);
    },

    async pairWithQr(qrText: string, phoneLabel: string): Promise<PairedHostRecord> {
      const trimmed = qrText.trim();
      const qr = await decodeQrPairingPayload(trimmed);
      const parsedHost = parseSecureHostUrl(qr.hostUrl);
      const cleanLabel = phoneLabel.trim().slice(0, 64) || "Mobile Remote";

      // Fresh phone static keypair per pairing; NOT written to Keychain until Host confirmation verifies.
      const phoneKeyRecord = await generatePhoneIdentityKeyRecord();
      const phoneKeys = await openPhoneIdentityKeys(phoneKeyRecord);
      const { request, pending } = await createPairingRequest({
        qr,
        phoneKeys,
        phoneLabel: cleanLabel,
        issuedAtMs: now(),
      });

      let response: Response;
      try {
        response = await doGatedFetch(parsedHost.pairUrl, parsedHost.origin, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
          redirect: "manual",
        });
      } catch (cause) {
        if (isTransportError(cause)) throw cause;
        throw new TransportError("connection_lost", "Cannot reach Host", { cause });
      }

      if (response.status === 302 || response.status === 303 || response.status === 307 || response.status === 401) {
        throw new TransportError("edge_auth_required", "Check tunnel access", { httpStatus: response.status });
      }
      if (response.status === 404) {
        throw new TransportError("pairing_inactive", "Start pairing on desktop first", { httpStatus: 404 });
      }
      if (response.status === 410) {
        throw new TransportError("pairing_expired", "Pairing code expired", { httpStatus: 410 });
      }
      if (response.status === 409) {
        throw new TransportError("pairing_conflict", "Pairing code already used", { httpStatus: 409 });
      }
      if (response.status === 429) {
        throw new TransportError("rate_limited", "Too many attempts; try shortly", { httpStatus: 429 });
      }

      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }

      if (response.status === 403) {
        const hostErr = isPlainObject(body) && typeof body.error === "string" ? body.error : null;
        if (hostErr === null) {
          throw new TransportError("edge_auth_required", "Check tunnel access", { httpStatus: 403 });
        }
        throw new TransportError("pairing_rejected", "Pairing rejected by Host", { httpStatus: 403 });
      }
      if (!response.ok) {
        throw new TransportError("pairing_rejected", `Host returned HTTP ${response.status}`, { httpStatus: response.status });
      }
      if (!isPlainObject(body) || !("confirmation" in body)) {
        throw new TransportError("pairing_rejected", "Invalid pairing confirmation response");
      }

      // Verify Host signature + AEAD decryption BEFORE touching M7 Keychain (ADR-0079 D3/D4).
      const verified = await verifyPairingConfirmation({
        pending,
        confirmation: body.confirmation,
      });

      teardownConnection(1000, "repaired");
      stored = await saveVerifiedPairing(keychain, phoneKeyRecord, verified.pairedHost);
      pairedOrigin = parsedHost.origin;
      return verified.pairedHost;
    },

    async connect(): Promise<void> {
      if (stored === null) {
        await this.loadPairing();
      }
      const current = stored;
      if (current === null) {
        throw new TransportError("not_paired", "No paired Host");
      }
      const parsedHost = parseSecureHostUrl(current.pairedHost.hostUrl);
      pairedOrigin = parsedHost.origin;

      // Discard any prior dead or open socket and open a fresh ephemeral handshake (ADR-0079 D7).
      teardownConnection(1000, "reconnect");

      const generation = activeGeneration;
      const dc = createClientDirectChannelSession({
        pairedHost: current.pairedHost,
        phoneKeys: current.phoneKeys,
      });
      const socket = doGatedSocket(parsedHost.wsUrl, parsedHost.origin);
      activeSocket = socket;
      activeSession = dc;

      return new Promise<void>((resolveConnect, rejectConnect) => {
        let settled = false;
        let recvQueue: Promise<void> = Promise.resolve();
        let revokedInSession = false;

        const finishReject = (err: Error) => {
          if (settled) return;
          settled = true;
          if (pendingConnectReject === finishReject) {
            pendingConnectReject = null;
          }
          rejectConnect(err);
        };
        const finishResolve = () => {
          if (settled) return;
          settled = true;
          if (pendingConnectReject === finishReject) {
            pendingConnectReject = null;
          }
          resolveConnect();
        };
        pendingConnectReject = finishReject;

        socket.onMessage = (data) => {
          if (generation !== activeGeneration) return;
          recvQueue = recvQueue.then(async () => {
            if (generation !== activeGeneration || activeSession !== dc) return;

            if (typeof data === "string") {
              let msg: unknown;
              try {
                msg = JSON.parse(data);
              } catch (cause) {
                throw new TransportError("protocol_error", "Malformed Host handshake JSON", { cause });
              }

              if (dc.state === "awaiting_challenge") {
                // Include phoneSignPublicKey so a Host whose revocation ledger lacks the cached key
                // can still verify phoneAuthSig and issue a signed revocation_notice.
                const hello = await dc.acceptChallenge({
                  challenge: msg,
                  includePhoneSignPublicKey: true,
                });
                if (generation !== activeGeneration) return;
                socket.send(JSON.stringify(hello));
                return;
              }

              if (dc.state === "awaiting_server_hello") {
                const outcome = await dc.acceptServerMessage(msg);
                if (generation !== activeGeneration) return;
                if (outcome.kind === "revoked") {
                  revokedInSession = true;
                  await handleVerifiedRevocation(outcome.notice);
                  finishReject(new TransportError("revoked", "This phone was revoked on desktop"));
                  return;
                }
                socket.send(JSON.stringify(outcome.clientConfirm));
                return;
              }

              if (dc.state === "awaiting_activation") {
                if (isPlainObject(msg) && msg.type === "revocation_notice") {
                  const verifiedNotice = await dc.verifySessionRevocationNotice(msg);
                  if (generation !== activeGeneration) return;
                  revokedInSession = true;
                  await handleVerifiedRevocation(verifiedNotice);
                  finishReject(new TransportError("revoked", "This phone was revoked on desktop"));
                  return;
                }
                await dc.acceptActivation(msg);
                if (generation !== activeGeneration) return;
                const sessionId = dc.sessionId ?? "";
                emit({ kind: "connected", sessionId });
                finishResolve();
                return;
              }

              if (dc.state === "active") {
                if (isPlainObject(msg) && msg.type === "revocation_notice") {
                  const verifiedNotice = await dc.verifySessionRevocationNotice(msg);
                  if (generation !== activeGeneration) return;
                  revokedInSession = true;
                  await handleVerifiedRevocation(verifiedNotice);
                  return;
                }
                throw new TransportError("protocol_error", "Unexpected text frame on active encrypted channel");
              }
              return;
            }

            if (dc.state !== "active") {
              throw new TransportError("protocol_error", "Binary frame received before activation");
            }

            const frame = await dc.openJson<MobileHostOutboundFrame>(data);
            if (generation !== activeGeneration) return;
            if (!isPlainObject(frame) || typeof frame.kind !== "string") {
              throw new TransportError("protocol_error", "Invalid decrypted Host frame");
            }
            if (frame.kind === "event") {
              emit({ kind: "bridge", event: (frame as unknown as MobileEventPushFrame).event });
              return;
            }
            if (frame.kind === "rpc_result") {
              const reply = frame as unknown as MobileRpcReplyFrame;
              const entry = pendingRpc.get(reply.id);
              if (entry) {
                pendingRpc.delete(reply.id);
                entry.resolve(reply.result);
              }
            }
          }).catch((error) => {
            if (generation !== activeGeneration) return;
            const err = isTransportError(error)
              ? error
              : isDirectChannelError(error)
                ? new TransportError("handshake_failed", error.message, { cause: error })
                : new TransportError("protocol_error", error instanceof Error ? error.message : String(error), { cause: error });
            // Failed verification or protocol error closes the socket WITHOUT deleting Keychain pairing.
            teardownConnection(1008, "protocol_error", { rejectConnect: false });
            emit({ kind: "disconnected", reason: err.message, edgeAuthBlocked: false });
            finishReject(err);
          });
        };

        socket.onClose = (closeEvent) => {
          if (generation !== activeGeneration) return;
          recvQueue = recvQueue.finally(async () => {
            if (revokedInSession || generation !== activeGeneration) return;
            const wasActive = dc.state === "active";
            teardownConnection(undefined, undefined, { rejectConnect: false });
            const postTeardownGen = activeGeneration;

            const edgeAuthBlocked = !wasActive
              ? (closeEvent.reason === "edge_auth_401"
                || closeEvent.reason === "edge_auth_403"
                || await probeEdgeAuthBlock(current.pairedHost.hostUrl, parsedHost.origin))
              : false;

            const reason = edgeAuthBlocked
              ? "Check tunnel access"
              : (closeEvent.reason || "Connection lost");
            if (postTeardownGen === activeGeneration) {
              emit({ kind: "disconnected", reason, edgeAuthBlocked });
            }
            finishReject(
              new TransportError(
                edgeAuthBlocked ? "edge_auth_required" : "connection_lost",
                reason,
              ),
            );
          });
        };

        socket.onError = () => {
          // Wait for `onClose` to finalize teardown and probe edge auth status.
        };
      });
    },

    disconnect(): void {
      teardownConnection(1000, "background");
    },

    async unpair(): Promise<void> {
      teardownConnection(1000, "unpaired");
      stored = null;
      pairedOrigin = null;
      await forgetStoredPairing(keychain);
    },

    async call<M extends PhoneRemoteMethod>(
      method: M,
      params?: PhoneMethodParams<M>,
    ): Promise<PhoneCallResult<M>> {
      const checkedMethod = assertPhoneRemoteMethod(method, params);
      const sock = activeSocket;
      const dc = activeSession;
      const generation = activeGeneration;
      if (sock === null || dc === null || dc.state !== "active") {
        throw new TransportError("not_connected", "Not connected to Host");
      }
      if (dc.maxFramesPerKey > 0 && dc.sendSeq >= dc.maxFramesPerKey - 1) {
        teardownConnection(1000, "rekey");
        throw new TransportError("connection_lost", "Session rekey required");
      }

      const id = nextRpcId++;
      const frame: MobileRpcRequestFrame = params === undefined
        ? { kind: "rpc", id, method: checkedMethod }
        : { kind: "rpc", id, method: checkedMethod, params };

      return new Promise<PhoneCallResult<M>>((resolve, reject) => {
        pendingRpc.set(id, {
          resolve: resolve as (result: PhoneCallResult) => void,
          reject,
        });

        sendQueue = sendQueue.then(async () => {
          if (generation !== activeGeneration || activeSession !== dc || dc.state !== "active") {
            throw new TransportError("connection_lost", "Connection lost before send");
          }
          const sealed = await dc.sealJson(frame);
          if (generation !== activeGeneration || activeSocket !== sock || dc.state !== "active") {
            throw new TransportError("connection_lost", "Connection lost before send");
          }
          sock.send(sealed);
        }).catch((error) => {
          const entry = pendingRpc.get(id);
          if (entry) {
            pendingRpc.delete(id);
            entry.reject(
              isTransportError(error)
                ? error
                : new TransportError("connection_lost", error instanceof Error ? error.message : String(error), { cause: error }),
            );
          }
        });
      });
    },

    subscribe(listener: (event: TransportEvent) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
