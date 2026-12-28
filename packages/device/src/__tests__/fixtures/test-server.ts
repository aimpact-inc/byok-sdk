import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { onTestFailed, TestRunner } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createPublicKey, randomUUID, verify as edVerify } from 'node:crypto';
import { type Envelope, createEnvelope, parseMessage } from '@byok-sdk/wire';
import { BYOK_CAPABILITIES_PATH, TASK_CONTEXT_CAPABILITY } from '@byok-sdk/wire/internal';
import { NONCE_SIGNING_DOMAIN } from '../../daemon/device-keys';
import { TEST_ACTIVITY_INGRESS } from './activity-ingress';
import { E2eeTestHost } from './e2ee-test-host';

interface Waiter {
  predicate: (envelope: Envelope) => boolean;
  resolve: (envelope: Envelope) => void;
}

interface DeviceAuthState {
  deviceId: string;
  tenantId: string;
  publicKeyBase64Url: string;
  accessToken: string;
  revoked: boolean;
}

interface StoredBlob {
  blobId: string;
  contentType: string;
  contentHash: string;
  size: number;
  bytes?: Buffer;
}

/**
 * In-process stand-in for a SaaS server: serves the `/byok/*` HTTP surface
 * (pair v2, challenge/token renewal, blobs, long-poll events) and records
 * every envelope for assertions.
 *
 * Auth is genuinely enforced (real Ed25519 signature verification on
 * `/byok/token` and every other
 * authed endpoint) so client-side auth-manager tests exercise real
 * round-trips rather than a server that rubber-stamps everything.
 */
export class TestServer {
  readonly received: Envelope[] = [];
  /** Every HTTP request this server has handled, in order — lets tests assert e.g. "a /byok/token call happened" without caring about response bodies. */
  readonly httpRequests: Array<{ method: string; pathname: string }> = [];
  /** Every `/byok/pair` body received, verbatim — the only place a test can assert what the client actually PUT ON THE WIRE (e.g. an optional field omitted rather than sent as undefined). */
  readonly pairRequests: Array<Record<string, unknown>> = [];
  private waiters: Waiter[] = [];
  /** The E2EE member routes (#654 E2c-2); a test plays the web client through it. */
  readonly e2ee = new E2eeTestHost({
    bearerDevice: (req) => {
      const token = bearerToken(req.headers.authorization);
      return token === undefined ? undefined : this.deviceByToken(token);
    },
    device: (deviceId) => this.devicesById.get(deviceId),
  });

  private readonly devicesById = new Map<string, DeviceAuthState>();
  private readonly pairingTenantIds = new Map<string, string>();
  private readonly pendingNonces = new Map<string, string>(); // nonce -> deviceId
  private readonly blobs = new Map<string, StoredBlob>();
  private readonly blobReservations = new Map<string, string>();
  /**
   * M4 Phase 4 (version-negotiation drill): ONE ordered queue for the next
   * long-poll response's `events` array — typed pushes (`pushLongPollEvent`)
   * and raw/untyped pushes (`pushRawLongPollEvent`) both append here, in
   * call order, so a test can interleave known and unrecognized-shape
   * entries and have the response preserve that exact order (two separate
   * queues merged at response time could not do this: everything from one
   * queue would always precede everything from the other, regardless of
   * push order).
   */
  private pendingLongPollEntries: unknown[] = [];
  private longPollCursor = 0;
  private readonly retainUnackedLongPoll: boolean;

  private deviceSeq = 0;
  private tokenSeq = 0;
  private blobSeq = 0;
  private seqCounter = 0;
  private tokenTtlMs = 60 * 60 * 1000;
  /** One-shot gate that holds the next `/byok/pair` handler open — see `blockNextPair`. */
  private pairGate: Promise<void> | undefined;
  /** One-shot gate that holds the next `/byok/challenge` handler open for auth-shutdown coverage. */
  private challengeGate: Promise<void> | undefined;
  /** One-shot hold on a `/byok/messages` response — see `holdNextMessagesResponse`. */
  private messagesHold: { predicate: (envelope: Envelope) => boolean; gate: Promise<void> } | undefined;
  private readonly messagesHoldReleases = new Set<() => void>();
  private failEventsPolls = false;
  private failMessagesSends = false;
  private rejectHello = false;
  private outboundRefusal: ((envelope: Envelope) => string | undefined) | undefined;
  private failBlobUploads = false;
  private blobUploadHold: Promise<void> | undefined;
  /** Blob content PUTs that reached a hold (see {@link holdBlobUploads}). */
  blobUploadsHeld = 0;
  /** Blob content PUTs refused by {@link setFailBlobUploads}. */
  blobUploadsFailed = 0;
  private blobCreateRefusal: number | undefined;
  /** Blob creates answered by {@link refuseBlobCreates}. */
  blobCreatesRefused = 0;
  private blobUploadRefusal: number | undefined;
  /** Blob content PUTs answered by {@link refuseBlobUploads}. */
  blobUploadsRefused = 0;
  private dropNextBlobFinalizeResponse = false;
  /**
   * The ADR-010 declaration `GET /byok/capabilities` serves.
   *
   * Deliberately NOT `presence.hints`: a fixture that declared it would start
   * the presence heartbeat under every daemon test that uses this server, which
   * is a behavior change none of them asked for. `host-mcp-task-context` is here
   * because the task lane's deployment-level channel (contract §8.1) is now a
   * gate on the task path — without it every task-assertion test would be
   * asserting against a deployment that withheld the capability.
   *
   * `undefined` models a deployment that serves no declaration at all (404),
   * which is what every deployment looked like to this fixture before.
   */
  private capabilityResponseGate: Promise<void> | undefined;
  /** `GET /byok/capabilities` requests that reached this server, counted before the response gate. */
  capabilityRequests = 0;

  /** Answer this many `GET /byok/capabilities` requests with 503 first. */
  failCapabilityReads = 0;

  setCapabilityResponseGate(gate: Promise<void> | undefined): void {
    this.capabilityResponseGate = gate;
  }

  private capabilityDeclaration: unknown = {
    schema: 'byok-capabilities-v1',
    version: 1,
    capabilities: [TASK_CONTEXT_CAPABILITY],
  };

  private constructor(private readonly httpServer: http.Server, options?: { retainUnackedLongPoll?: boolean }) {
    this.retainUnackedLongPoll = options?.retainUnackedLongPoll ?? false;
  }

  static async start(options?: { retainUnackedLongPoll?: boolean }): Promise<TestServer> {
    const httpServer = http.createServer();
    const server = new TestServer(httpServer, options);

    httpServer.on('request', (req, res) => {
      void server.handleRequest(req, res);
    });

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    return server;
  }

  get url(): string {
    const addr = this.httpServer.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}`;
  }

  // --- test controls ---------------------------------------------------

  /** How long a freshly (re)minted access token is valid for — controls `expiresIn` on `/byok/pair` and `/byok/token`, plus their absolute `refreshHint` / `expiresAt`. */
  setTokenTtlMs(ms: number): void {
    this.tokenTtlMs = ms;
  }

  /** Test-only authenticated pairing-code projection for re-pair replacement coverage. */
  setPairingTenantId(pairingCode: string, tenantId: string): void {
    this.pairingTenantIds.set(pairingCode, tenantId);
  }

  /**
   * Replace the ADR-010 declaration this deployment serves. `undefined` makes
   * `GET /byok/capabilities` 404 — a deployment with no declaration at all.
   */
  setCapabilityDeclaration(declaration: unknown): void {
    this.capabilityDeclaration = declaration;
  }

  /** Return 500 from every events poll while true, without changing auth. */
  setFailEventsPolls(fail: boolean): void {
    this.failEventsPolls = fail;
  }

  /** Return 503 from every `POST /byok/messages` while true: the server is unreachable for sends, the handshake included. */
  setFailMessagesSends(fail: boolean): void {
    this.failMessagesSends = fail;
  }

  /** Answer every `conn.hello` with `rejected` (and record it), as a server refusing this device's handshake would. */
  setRejectHello(reject: boolean): void {
    this.rejectHello = reject;
  }

  /** Answer each outbound for which `refuse` returns a reason with `rejected` and that reason (and record it), until `undefined`. */
  setOutboundRefusal(refuse: ((envelope: Envelope) => string | undefined) | undefined): void {
    this.outboundRefusal = refuse;
  }

  /** Make every blob content PUT fail with a 500 while `true` — used to test the client's handling of an upload failure (finding F7). */
  setFailBlobUploads(fail: boolean): void {
    this.failBlobUploads = fail;
  }

  /** Answer every blob create with this HTTP status (a quota or size refusal) until `undefined`. */
  refuseBlobCreates(status: number | undefined): void {
    this.blobCreateRefusal = status;
  }

  /** Answer every blob content PUT with this HTTP status (an expired signed URL) until `undefined`. */
  refuseBlobUploads(status: number | undefined): void {
    this.blobUploadRefusal = status;
  }

  /** Hold every blob content PUT, after its body arrived, until the returned function runs. */
  holdBlobUploads(): () => void {
    let release!: () => void;
    this.blobUploadHold = new Promise<void>((resolve) => { release = resolve; });
    return () => {
      this.blobUploadHold = undefined;
      release();
    };
  }

  /** Commit finalize, then drop the first response to exercise same-key replay. */
  dropNextFinalizeResponse(): void {
    this.dropNextBlobFinalizeResponse = true;
  }

  /** Mark a device revoked: its next authenticated request gets a 401 (protocol §6.3). */
  revokeDevice(deviceId: string): void {
    const device = this.devicesById.get(deviceId);
    if (device) device.revoked = true;
  }

  /**
   * Test hook: make the NEXT `/byok/pair` request hang inside its handler until
   * the returned release function is called. Lets a test hold an in-progress
   * `daemon.pair()` open — and thus occupy the client's lifecycle-mutation
   * queue — deterministically, so a `stop()`/`unpair()` queued behind it can be
   * observed while the predecessor is still running. One-shot: cleared once it
   * fires. Off by default; no existing test is affected.
   */
  blockNextPair(): () => void {
    let release!: () => void;
    this.pairGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return release;
  }

  /** Hold the next challenge after its request body was received, until the returned release function is called. */
  blockNextChallenge(): () => void {
    let release!: () => void;
    this.challengeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return release;
  }

  /**
   * Test hook: hold the response to the next `/byok/messages` batch that
   * carries an envelope matching `predicate`, until the returned release
   * function is called. The batch is still recorded first, so `waitFor`
   * resolves; only the HTTP acceptance is held, which is what the daemon
   * treats as transport confirmation. Lets a test observe local state that
   * must hold strictly before that confirmation. One-shot; `close()` releases
   * a hold that is still open.
   */
  holdNextMessagesResponse(predicate: (envelope: Envelope) => boolean): () => void {
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    const release = () => {
      this.messagesHoldReleases.delete(release);
      resolveGate();
    };
    this.messagesHoldReleases.add(release);
    this.messagesHold = { predicate, gate };
    return release;
  }

  isRevoked(deviceId: string): boolean {
    return this.devicesById.get(deviceId)?.revoked ?? false;
  }

  /** Simulate a server-side token rotation the client doesn't know about yet: the device's *old* cached token stops being valid (e.g. WS/blob calls using it now get a 401) until it renews via challenge/token. */
  rotateDeviceToken(deviceId: string): string {
    const device = this.devicesById.get(deviceId);
    if (!device) throw new Error(`unknown device: ${deviceId}`);
    device.accessToken = this.mintToken();
    return device.accessToken;
  }

  currentAccessToken(deviceId: string): string | undefined {
    return this.devicesById.get(deviceId)?.accessToken;
  }

  private appendLongPollEntry(entry: unknown): void {
    const seq = typeof entry === 'object' && entry !== null ? (entry as { seq?: unknown }).seq : undefined;
    if (this.retainUnackedLongPoll && typeof seq === 'number' && Number.isSafeInteger(seq)) {
      const existing = this.pendingLongPollEntries.findIndex(
        (candidate) => typeof candidate === 'object' && candidate !== null && (candidate as { seq?: unknown }).seq === seq,
      );
      if (existing >= 0) {
        this.pendingLongPollEntries[existing] = entry;
      } else {
        this.pendingLongPollEntries.push(entry);
      }
    } else {
      this.pendingLongPollEntries.push(entry);
    }
    if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq > this.longPollCursor) {
      this.longPollCursor = seq;
    }
  }

  /** Queue an envelope for the next long-poll `GET /byok/events` response (protocol §8) — appended to the single ordered `pendingLongPollEntries` queue (see its own doc comment for why order matters). */
  pushLongPollEvent(envelope: Envelope): void {
    this.appendLongPollEntry(envelope);
  }

  /**
   * M4 Phase 4 (version-negotiation drill): queue a RAW, untyped value into
   * the next long-poll response's `events` array — bypassing `Envelope`'s
   * type checking entirely. `pushLongPollEvent` above can't express a wire
   * payload the current `@byok-sdk/protocol` package doesn't recognize at all
   * (e.g. a hypothetical future minor server's new message type) since its
   * parameter is typed as the real, frozen `Envelope` union; this is the
   * escape hatch for simulating exactly that scenario against the client's
   * real long-poll transport. Appended to the SAME ordered queue
   * `pushLongPollEvent` uses, so a test can freely interleave typed and raw
   * pushes and have the response preserve that exact call order.
   */
  pushRawLongPollEvent(raw: unknown): void {
    this.appendLongPollEntry(raw);
  }

  /** The content currently stored for a blob (undefined until the presigned PUT lands). */
  blobContent(blobId: string): Buffer | undefined {
    return this.blobs.get(blobId)?.bytes;
  }

  /** Directly register a blob as already existing (e.g. a large instruction the SaaS backend produced out-of-band) — bypasses the create+upload round trip, which is only relevant for *this device's own* uploads. */
  seedBlob(blobId: string, content: string | Buffer, contentType: string): void {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    this.blobs.set(blobId, { blobId, contentType, contentHash: `sha256:seeded-${blobId}`, size: bytes.length, bytes });
  }

  /** Queue a server-to-daemon envelope for the next long-poll response. */
  send(envelope: Envelope): void {
    this.pushLongPollEvent(envelope);
  }

  /**
   * Resolves with the first received envelope matching `predicate`. It has no
   * deadline of its own: the test timeout is the only bound, so host load
   * cannot fail a wait whose envelope is still on its way. On test timeout or
   * cancellation, Vitest aborts its signal and this rejects with the predicate
   * and received envelopes. A failed test also prints that diagnostic.
   */
  async waitFor(predicate: (envelope: Envelope) => boolean): Promise<Envelope> {
    const existing = this.received.find(predicate);
    if (existing) return existing;
    const signal = TestRunner.getCurrentTest()!.context.signal;
    const unmatched = (): string => {
      const arrived = this.received.map((envelope) =>
        envelope.task_id === undefined ? envelope.type : `${envelope.type}(${envelope.task_id})`);
      return `TestServer.waitFor: no envelope matched ${predicate.toString()}; received: ${arrived.join(', ') || '(none)'}`;
    };
    if (signal.aborted) throw new Error(unmatched());
    let settled = false;
    // Capture before teardown can send more envelopes.
    let failure: string | undefined;
    onTestFailed(() => {
      if (!settled) console.error(failure ?? unmatched());
    });
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        predicate,
        resolve: (envelope) => {
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(envelope);
        },
      };
      const onAbort = (): void => {
        failure = unmatched();
        this.waiters = this.waiters.filter(entry => entry !== waiter);
        reject(new Error(failure));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  async close(): Promise<void> {
    // Drop any outstanding waits when the owning test closes its server.
    this.waiters = [];
    // A held response keeps its connection open, and http.Server#close waits for it.
    for (const release of this.messagesHoldReleases) release();
    // Released handlers still need a turn to write their responses, so only idle
    // sockets close now. A connected socket that never sent a request would hold
    // close() until the server's headers timeout; the fallback force-closes it.
    await new Promise<void>((resolve) => {
      const forceTimer = setTimeout(() => this.httpServer.closeAllConnections(), 250);
      forceTimer.unref();
      this.httpServer.close(() => {
        clearTimeout(forceTimer);
        resolve();
      });
      this.httpServer.closeIdleConnections();
    });
  }

  /** Per-connection monotonic counter for the redelivery `seq` (protocol §1.2) — shared across every server->daemon envelope type, matching the wire's single per-device sequence space. Tests constructing their own S->D envelopes (`task.offer`/`task.approve`/`task.reject`/`task.cancel`/`task.steer`) must call this too, so `seq` stays strictly increasing across the whole connection. */
  nextSeq(): number {
    this.seqCounter += 1;
    return this.seqCounter;
  }

  /** Record a daemon-to-server envelope received by `POST /byok/messages`. */
  private recordReceivedEnvelope(envelope: Envelope): void {
    this.received.push(envelope);
    const matched = this.waiters.filter((w) => w.predicate(envelope));
    this.waiters = this.waiters.filter((w) => !matched.includes(w));
    for (const waiter of matched) waiter.resolve(envelope);
  }

  // --- HTTP -----------------------------------------------------------------

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://internal');
    const method = req.method ?? 'GET';
    this.httpRequests.push({ method, pathname: url.pathname });

    try {
      if (method === 'POST' && url.pathname === '/byok/pair') return void this.handlePair(req, res);
      if (method === 'POST' && url.pathname === '/byok/challenge') return void (await this.handleChallenge(req, res));
      if (method === 'POST' && url.pathname === '/byok/token') return void (await this.handleToken(req, res));
      if (method === 'POST' && url.pathname === '/byok/blobs') return void (await this.handleCreateBlob(req, res));
      if (method === 'POST' && /^\/byok\/blobs\/[^/]+\/finalize$/.test(url.pathname)) {
        return void this.handleFinalizeBlob(req, res, url.pathname.split('/')[3] ?? '');
      }
      if (method === 'GET' && /^\/byok\/blobs\/[^/]+\/url$/.test(url.pathname)) {
        return void this.handleBlobUrl(req, res, url.pathname.split('/')[3] ?? '');
      }
      if (method === 'GET' && url.pathname === BYOK_CAPABILITIES_PATH) {
        this.capabilityRequests += 1;
        await this.capabilityResponseGate;
        // Public by design (a client reads it before it holds a credential), so
        // no authorization check here — same as the real hosted route.
        if (this.failCapabilityReads > 0) {
          this.failCapabilityReads -= 1;
          return void res.writeHead(503).end();
        }
        if (this.capabilityDeclaration === undefined) return void res.writeHead(404).end();
        return void res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify(this.capabilityDeclaration));
      }
      if (url.pathname.startsWith('/byok/e2ee/') && await this.e2ee.handle(req, res, url)) return;
      if (method === 'GET' && url.pathname === '/byok/events') return void (await this.handleEventsPoll(req, res));
      if (method === 'POST' && url.pathname === '/byok/messages') return void (await this.handleMessagesSend(req, res));
      if (method === 'PUT' && url.pathname.startsWith('/_test/blob-upload/')) {
        return void (await this.handleBlobUpload(req, res, url.pathname.slice('/_test/blob-upload/'.length)));
      }
      if (method === 'GET' && url.pathname.startsWith('/_test/blob-download/')) {
        return void this.handleBlobDownload(res, url.pathname.slice('/_test/blob-download/'.length));
      }
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(err) }));
      return;
    }

    res.writeHead(404).end();
  }

  private async handlePair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as {
      pairingCode: string;
      deviceName: string;
      devicePublicKey: string;
      machineId?: string;
    };
    this.pairRequests.push({ ...body });
    const tenantId = this.pairingTenantIds.get(body.pairingCode) ?? 'tenant-test';
    // Test hook (see `blockNextPair`): hold this handler open until released so
    // a test can keep `daemon.pair()` in flight, occupying the lifecycle queue.
    if (this.pairGate) {
      const gate = this.pairGate;
      this.pairGate = undefined;
      await gate;
    }

    let device = [...this.devicesById.values()].find((d) => d.publicKeyBase64Url === body.devicePublicKey);
    if (device) {
      device.revoked = false;
      device.tenantId = tenantId;
      device.accessToken = this.mintToken();
    } else {
      this.deviceSeq += 1;
      device = {
        deviceId: `device-${this.deviceSeq}`,
        tenantId,
        publicKeyBase64Url: body.devicePublicKey,
        accessToken: this.mintToken(),
        revoked: false,
      };
      this.devicesById.set(device.deviceId, device);
    }

    respondJson(res, 200, {
      deviceId: device.deviceId,
      tenantId: device.tenantId,
      accessToken: device.accessToken,
      refreshHint: new Date(Date.now() + this.tokenTtlMs).toISOString(),
      expiresIn: this.tokenTtlSeconds(),
    });
  }

  private async handleChallenge(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as { deviceId: string };
    if (this.challengeGate) {
      const gate = this.challengeGate;
      this.challengeGate = undefined;
      await gate;
    }
    const device = this.devicesById.get(body.deviceId);
    if (!device || device.revoked) {
      respondJson(res, 401, { error: 'invalid or revoked device', code: 'device_not_registered' });
      return;
    }
    const nonce = randomUUID();
    this.pendingNonces.set(nonce, device.deviceId);
    respondJson(res, 200, { nonce });
  }

  private async handleToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJsonBody(req)) as { deviceId: string; nonce: string; signature: string };
    const device = this.devicesById.get(body.deviceId);
    if (!device || device.revoked) {
      respondJson(res, 401, { error: 'invalid or revoked device', code: 'device_not_registered' });
      return;
    }
    const nonceOwner = this.pendingNonces.get(body.nonce);
    this.pendingNonces.delete(body.nonce); // single-use regardless of outcome
    if (nonceOwner !== body.deviceId || !this.verifySignature(device, body.nonce, body.signature)) {
      respondJson(res, 401, { error: 'invalid nonce or signature' });
      return;
    }

    device.accessToken = this.mintToken();
    respondJson(res, 200, {
      accessToken: device.accessToken,
      expiresAt: new Date(Date.now() + this.tokenTtlMs).toISOString(),
      expiresIn: this.tokenTtlSeconds(),
    });
  }

  /** `expiresIn` is whole positive seconds on the wire. */
  private tokenTtlSeconds(): number {
    return Math.max(1, Math.ceil(this.tokenTtlMs / 1000));
  }

  private verifySignature(device: DeviceAuthState, nonce: string, signatureBase64Url: string): boolean {
    try {
      const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: device.publicKeyBase64Url }, format: 'jwk' });
      // S1 (GAP-004): domain-separated, exactly like the real server — this
      // stub enforces the same contract rather than accepting whatever the
      // daemon happens to send, so a client that dropped the prefix fails
      // here too instead of passing against a lenient fake.
      return edVerify(
        null,
        Buffer.from(NONCE_SIGNING_DOMAIN + nonce, 'utf8'),
        publicKey,
        Buffer.from(signatureBase64Url, 'base64url'),
      );
    } catch {
      return false;
    }
  }

  private async handleCreateBlob(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.requireBearer(req, res)) return;
    const reservationId = req.headers['idempotency-key'];
    if (typeof reservationId !== 'string' || reservationId.length === 0) {
      respondJson(res, 400, { error: 'Idempotency-Key header is required' });
      return;
    }
    const body = (await readJsonBody(req)) as { size: number; contentType: string; contentHash: string };
    if (this.blobCreateRefusal !== undefined) {
      this.blobCreatesRefused += 1;
      respondJson(res, this.blobCreateRefusal, { error: 'simulated blob refusal' });
      return;
    }
    const existingBlobId = this.blobReservations.get(reservationId);
    if (existingBlobId !== undefined) {
      respondJson(res, 200, {
        blobId: existingBlobId,
        uploadUrl: `/_test/blob-upload/${existingBlobId}`,
      });
      return;
    }
    this.blobSeq += 1;
    const blobId = `blob-${this.blobSeq}`;
    this.blobs.set(blobId, { blobId, contentType: body.contentType, contentHash: body.contentHash, size: body.size });
    this.blobReservations.set(reservationId, blobId);
    // Origin-relative, deliberately NOT `${this.url}/...` — matches the real
    // reference `LocalDiskBlobStore` (packages/server/src/blob-store.ts),
    // which mints relative content URLs. An M1-4 e2e run against a real
    // server caught `BlobClient` calling bare `fetch(uploadUrl)` on exactly
    // this shape, which Node's fetch rejects outright (no base to resolve a
    // relative URL against) — silently swallowed by task-runner.ts's
    // best-effort artifact-upload error handling, so no task ever failed;
    // the blob just never actually uploaded. Kept absolute here would mask
    // that class of bug again.
    respondJson(res, 200, { blobId, uploadUrl: `/_test/blob-upload/${blobId}` });
  }

  private handleFinalizeBlob(req: IncomingMessage, res: ServerResponse, blobId: string): void {
    if (!this.requireBearer(req, res)) return;
    const reservationId = req.headers['idempotency-key'];
    if (
      typeof reservationId !== 'string' ||
      this.blobReservations.get(reservationId) !== blobId ||
      this.blobs.get(blobId)?.bytes === undefined
    ) {
      respondJson(res, 422, { error: 'storage_integrity_mismatch' });
      return;
    }
    if (this.dropNextBlobFinalizeResponse) {
      this.dropNextBlobFinalizeResponse = false;
      req.socket.destroy();
      return;
    }
    res.writeHead(204).end();
  }

  private handleBlobUrl(req: IncomingMessage, res: ServerResponse, blobId: string): void {
    if (!this.requireBearer(req, res)) return;
    if (!this.blobs.has(blobId)) {
      respondJson(res, 404, { error: 'unknown blob' });
      return;
    }
    respondJson(res, 200, { downloadUrl: `/_test/blob-download/${blobId}` }); // see uploadUrl comment above
  }

  private async handleBlobUpload(req: IncomingMessage, res: ServerResponse, blobId: string): Promise<void> {
    const blob = this.blobs.get(blobId);
    if (!blob) {
      res.writeHead(404).end();
      return;
    }
    if (this.failBlobUploads) {
      this.blobUploadsFailed += 1;
      await readRawBody(req); // drain so the client's PUT doesn't hang on a full send buffer
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'simulated upload failure' }));
      return;
    }
    if (this.blobUploadRefusal !== undefined) {
      this.blobUploadsRefused += 1;
      await readRawBody(req);
      respondJson(res, this.blobUploadRefusal, { error: 'simulated upload refusal' });
      return;
    }
    const bytes = await readRawBody(req);
    const hold = this.blobUploadHold;
    if (hold !== undefined) {
      this.blobUploadsHeld += 1;
      await hold;
    }
    blob.bytes = bytes;
    res.writeHead(200).end();
  }

  private handleBlobDownload(res: ServerResponse, blobId: string): void {
    const blob = this.blobs.get(blobId);
    if (!blob || !blob.bytes) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': blob.contentType }).end(blob.bytes);
  }

  /** Selects a scripted page without treating the read-ahead cursor as an ACK. */
  private async handleEventsPoll(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.requireBearer(req, res)) return;
    if (this.failEventsPolls) {
      respondJson(res, 500, { error: 'simulated events poll failure' });
      return;
    }
    const query = new URL(req.url ?? '/', 'http://internal').searchParams;
    const ackedCursor = Number(query.get('cursor') ?? 0);
    const requestedCursor = Number(query.get('afterSeq') ?? query.get('cursor') ?? 0);
    const entries: unknown[] = [];
    const retained: unknown[] = [];
    let pageCursor = this.retainUnackedLongPoll ? requestedCursor : this.longPollCursor;
    for (const entry of this.pendingLongPollEntries) {
      const seq = typeof entry === 'object' && entry !== null ? (entry as { seq?: unknown }).seq : undefined;
      const numericSeq = typeof seq === 'number' && Number.isSafeInteger(seq) ? seq : undefined;
      if (this.retainUnackedLongPoll) {
        if (numericSeq !== undefined && numericSeq <= ackedCursor) continue;
        if (numericSeq === undefined || numericSeq > requestedCursor) {
          entries.push(entry);
          if (numericSeq !== undefined && numericSeq > pageCursor) pageCursor = numericSeq;
        }
        if (numericSeq !== undefined) retained.push(entry);
      } else if (numericSeq === undefined || numericSeq > requestedCursor) {
        entries.push(entry);
      } else {
        retained.push(entry);
      }
    }
    // afterSeq may be ahead of the durable cursor. Preserve excluded retries
    // for the client's rewind, as a real mailbox read would do.
    // Unless `retainUnackedLongPoll` is set, returned entries stay one-shot.
    this.pendingLongPollEntries = retained;
    // Not re-validated here — this response is hand-serialized exactly like
    // the real server's `EventsPollResponse`, so a raw entry queued via
    // `pushRawLongPollEvent` rides along unchanged, the same way a genuinely
    // future message type would arrive from a real future server.
    respondJson(res, 200, {
      events: entries,
      cursor: pageCursor,
      ingress: TEST_ACTIVITY_INGRESS,
    });
  }

  /** `POST /byok/messages`: the daemon's outbound send path. */
  private async handleMessagesSend(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.requireBearer(req, res)) return;
    if (this.failMessagesSends) {
      respondJson(res, 503, { error: 'unavailable' });
      return;
    }
    const body = (await readJsonBody(req)) as { messages?: unknown };
    const rawMessages = Array.isArray(body.messages) ? body.messages : [];
    let accepted = 0;
    let rejected = 0;
    let handshake = false;
    const outcomes: Array<{ id: string; outcome: 'accepted' | 'rejected'; reason?: string }> = [];
    let holdGate: Promise<void> | undefined;
    for (const raw of rawMessages) {
      let envelope: Envelope;
      try {
        envelope = parseMessage(raw);
      } catch {
        continue; // malformed entry — mirrors the real server's schema-validation gate
      }
      this.recordReceivedEnvelope(envelope);
      if (envelope.type === 'conn.hello' && this.rejectHello) {
        rejected += 1;
        outcomes.push({ id: envelope.id, outcome: 'rejected', reason: 'not_permitted' });
        continue;
      }
      const refusal = this.outboundRefusal?.(envelope);
      if (refusal !== undefined) {
        rejected += 1;
        outcomes.push({ id: envelope.id, outcome: 'rejected', reason: refusal });
        continue;
      }
      accepted += 1;
      outcomes.push({ id: envelope.id, outcome: 'accepted' });
      if (envelope.type === 'conn.hello') handshake = true;
      if (this.messagesHold?.predicate(envelope)) {
        holdGate = this.messagesHold.gate;
        this.messagesHold = undefined;
      }
    }
    // Test hook (see `holdNextMessagesResponse`): recorded above, acceptance held here.
    if (holdGate) await holdGate;
    // Like the hosted cloud: a handshake's answer carries the ingress; every
    // answer carries outcomes (wire v3).
    respondJson(res, 200, {
      accepted,
      outcomes,
      ...(rejected > 0 ? { rejected } : {}),
      ...(handshake ? { ingress: TEST_ACTIVITY_INGRESS } : {}),
    });
  }

  private requireBearer(req: IncomingMessage, res: ServerResponse): boolean {
    const token = bearerToken(req.headers.authorization);
    const device = token ? this.deviceByToken(token) : undefined;
    if (!device || device.revoked) {
      respondJson(res, 401, { error: 'invalid or revoked token' });
      return false;
    }
    return true;
  }

  private deviceByToken(token: string): DeviceAuthState | undefined {
    return [...this.devicesById.values()].find((d) => d.accessToken === token);
  }

  private mintToken(): string {
    this.tokenSeq += 1;
    return `token-${this.tokenSeq}`;
  }
}

function bearerToken(header: string | undefined): string | undefined {
  return header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
}

function respondJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const raw = await readRawBody(req);
  return raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
}
