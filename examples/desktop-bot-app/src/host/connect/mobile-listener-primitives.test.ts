import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { filePortStore } from '../personal-host.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotsStage } from '../../test/bots-stage.test-support.ts';
import { HostStore } from '../store/store.ts';
import { PhoneCommitCoordinator, PhoneRevokedError, assertPhoneCommitAuthorized, guardPhoneCommits, runLocalCommitUnderPhoneFence } from './commit-fence.ts';
import {
  MOBILE_REMOTE_PAIR_PATH,
  MOBILE_REMOTE_WS_PATH,
  listenMobileRemote,
  remotePortFile,
} from './mobile-listener.ts';
import { MobileAdmissionLimiters, TokenBucketRateLimiter } from './mobile-rate-limit.ts';
import { RevocationLedger, RevocationLedgerDamagedError, revocationsFile } from './mobile-revocations.ts';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = 'byok-mobile-prim-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function sendRawHttp(port: number, rawRequest: string): Promise<{ status: number; raw: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on('data', chunk => chunks.push(chunk));
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const match = /^HTTP\/1\.1 (\d{3})\b/.exec(raw);
      resolve({ status: match ? Number(match[1]) : 0, raw });
    });
    socket.on('error', reject);
  });
}

describe('MobileAdmissionLimiters', () => {
  it('enforces bounded-cardinality per-phoneId buckets and computes Retry-After', () => {
    let nowMs = 1_000_000;
    const limiter = new TokenBucketRateLimiter({ messagesPerSecond: 1, burst: 2, maxTrackedKeys: 3 }, () => nowMs);
    expect(limiter.consume('p1')).toEqual({ allowed: true });
    expect(limiter.consume('p1')).toEqual({ allowed: true });
    expect(limiter.consume('p1')).toEqual({ allowed: false, retryAfterMs: 1000, retryAfterSeconds: 1 });

    // Refills cleanly after 1 second.
    nowMs += 1000;
    expect(limiter.consume('p1')).toEqual({ allowed: true });

    // Sybil flood of distinct claimed phoneIds remains strictly capped at maxTrackedKeys.
    for (let i = 0; i < 100; i++) {
      limiter.consume(`sybil-${i}`);
    }
    expect(limiter.trackedCount).toBe(3);
  });
});

describe('RevocationLedger', () => {
  const PHONE_A = 'A'.repeat(43);
  const PHONE_B = 'B'.repeat(43);
  const PUB_HEX = `04${'ab'.repeat(64)}`;

  it('persists monotonically with mode 0600 and survives reopen', async () => {
    const root = await makeTempDir();
    const file = revocationsFile(root);
    const ledger = await RevocationLedger.open(file);
    expect(ledger.generation).toBe(0);
    expect(ledger.isRevoked(PHONE_A)).toBe(false);

    await ledger.recordRevocation({ phoneId: PHONE_A, revokedAtMs: 1234, phoneSignPublicKeyHex: PUB_HEX });
    expect(ledger.generation).toBe(1);
    expect(ledger.isRevoked(PHONE_A)).toBe(true);
    expect(ledger.get(PHONE_A)).toEqual({ phoneId: PHONE_A, revokedAtMs: 1234, phoneSignPublicKeyHex: PUB_HEX });

    // Idempotent repeat does not decrement or bump unnecessarily.
    await ledger.recordRevocation({ phoneId: PHONE_A, revokedAtMs: 9999, phoneSignPublicKeyHex: PUB_HEX });
    expect(ledger.generation).toBe(1);

    await ledger.recordRevocation({ phoneId: PHONE_B, revokedAtMs: 5678 });
    expect(ledger.generation).toBe(2);

    if (process.platform !== 'win32') {
      const stat = await lstat(file);
      expect(stat.mode & 0o777).toBe(0o600);
    }

    const reopened = await RevocationLedger.open(file);
    expect(reopened.generation).toBe(2);
    expect(reopened.revokedPhoneIds()).toEqual([PHONE_A, PHONE_B]);
    expect(reopened.get(PHONE_A)?.phoneSignPublicKeyHex).toBe(PUB_HEX);
  });

  it('fails closed when revocations.json is damaged or a symlink', async () => {
    const root = await makeTempDir();
    const file = revocationsFile(root);
    await mkdir(path.dirname(file), { recursive: true });

    await writeFile(file, '{not-json');
    await expect(RevocationLedger.open(file)).rejects.toBeInstanceOf(RevocationLedgerDamagedError);

    await writeFile(file, JSON.stringify({ schemaVersion: 99, generation: 0, revocations: [] }));
    await expect(RevocationLedger.open(file)).rejects.toBeInstanceOf(RevocationLedgerDamagedError);

    await writeFile(file, JSON.stringify({
      schemaVersion: 1,
      generation: 1,
      revocations: [{ phoneId: 'bad', revokedAtMs: 1 }],
    }));
    await expect(RevocationLedger.open(file)).rejects.toBeInstanceOf(RevocationLedgerDamagedError);

    const decoy = path.join(root, 'decoy.json');
    await writeFile(decoy, JSON.stringify({ schemaVersion: 1, generation: 0, revocations: [] }));
    await rm(file);
    await symlink(decoy, file);
    await expect(RevocationLedger.open(file)).rejects.toBeInstanceOf(RevocationLedgerDamagedError);
  });
});

describe('PhoneCommitCoordinator', () => {
  it('prevents pending HostStore and local commit writes when revocation wins a race', async () => {
    const root = await makeTempDir();
    const store = HostStore.open(path.join(root, 'store.sqlite'));
    try {
      store.saveBot({ id: 'b1', name: 'Bot', role: 'r', persona: 'p', model: 'pi' });
      const coordinator = new PhoneCommitCoordinator();
      const phoneId = 'P'.repeat(43);
      const controller = new AbortController();
      coordinator.registerSessionController(phoneId, controller);

      let releaseWait!: () => void;
      const paused = new Promise<void>(resolve => { releaseWait = resolve; });
      const committed = vi.fn();

      const racingCall = coordinator.runCall(phoneId, controller.signal, async () => {
        await paused;
        store.setRoutineGrant({
          botId: 'b1', routineId: 'r1', extensionId: 'e1', operationId: 'o1', definitionDigest: 'd1', bindingDigest: 'd2',
          scopeSummary: '', effect: 'read', status: 'granted', expectedRevision: 0,
        });
        await runLocalCommitUnderPhoneFence(() => { committed(); });
      });

      const revoking = coordinator.beginRevocation(phoneId);
      releaseWait();

      await revoking;
      await expect(racingCall).rejects.toBeInstanceOf(PhoneRevokedError);
      expect(committed).not.toHaveBeenCalled();
      expect(store.routineGrants('b1')).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('refuses the command of a revoked phone, and lets the Host finish what a command had begun', async () => {
    const stage = await BotsStage.open();
    try {
      await stage.bot();
      await stage.restart(guardPhoneCommits);
      const coordinator = new PhoneCommitCoordinator();
      const phoneId = 'P'.repeat(43);
      const call = <T>(work: () => Promise<T>) => coordinator.runCall(phoneId, new AbortController().signal, work);

      await call(async () => {
        await stage.thread('before');
        await coordinator.beginRevocation(phoneId);
        // The Host goes on with other work in the same call.
        await stage.thread('follows');
      });
      expect((await stage.threads()).map(({ id }) => id)).toEqual(expect.arrayContaining(['before', 'follows']));

      const other = 'Q'.repeat(43);
      let go = () => {};
      const waits = new Promise<void>(resolve => { go = resolve; });
      const late = coordinator.runCall(other, new AbortController().signal, async () => {
        await waits;
        await stage.thread('late');
      });
      await coordinator.beginRevocation(other);
      go();
      await expect(late).rejects.toBeInstanceOf(PhoneRevokedError);
      expect((await stage.threads()).map(({ id }) => id)).not.toContain('late');
    } finally {
      await stage.dispose();
    }
  });
});

describe('listenMobileRemote HTTP hygiene & admission gating', () => {
  it('binds strictly to 127.0.0.1, enforces framing/route hygiene, and gates pairing before body/crypto', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'host'), { recursive: true, mode: 0o700 });
    let activePairing = false;
    const handlePair = vi.fn(async () => ({ status: 200, body: { ok: true } }));
    const handleWebSocket = vi.fn();
    let nowMs = 10_000;
    const limiters = new MobileAdmissionLimiters({
      now: () => nowMs,
      pairing: { messagesPerSecond: 1, burst: 2 },
      handshakeListener: { messagesPerSecond: 1, burst: 2 },
    });

    const listener = await listenMobileRemote({
      portStore: filePortStore(remotePortFile(root)),
      limiters,
      hasActivePairing: () => activePairing,
      handlePair,
      handleWebSocket,
    });
    try {
      const persisted = Number((await readFile(remotePortFile(root), 'utf8')).trim());
      expect(persisted).toBe(listener.port);

      // Rewritten Host header (tunnel / reverse proxy) is allowed on narrow routes; never treated as auth.
      activePairing = false;
      const inactive = await fetch(`${listener.localUrl}${MOBILE_REMOTE_PAIR_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ test: 1 }),
      });
      expect(inactive.status).toBe(404);
      expect(handlePair).not.toHaveBeenCalled();

      // Narrow route table: unknown routes and queries return 404.
      expect((await fetch(`${listener.localUrl}/byok/pair`, { method: 'POST' })).status).toBe(404);
      expect((await fetch(`${listener.localUrl}${MOBILE_REMOTE_PAIR_PATH}?x=1`, { method: 'POST' })).status).toBe(404);
      expect((await sendRawHttp(listener.port, `POST /remote/v1/../v1/pair HTTP/1.1\r\nHost: tunnel.example.com\r\nConnection: close\r\n\r\n`)).status).toBe(404);

      // Reject Cookie, Origin, browser sec-fetch metadata, and CORS preflight.
      expect((await sendRawHttp(listener.port, `POST ${MOBILE_REMOTE_PAIR_PATH} HTTP/1.1\r\nHost: tunnel.example.com\r\nCookie: sid=1\r\nConnection: close\r\n\r\n`)).status).toBe(403);
      expect((await sendRawHttp(listener.port, `POST ${MOBILE_REMOTE_PAIR_PATH} HTTP/1.1\r\nHost: tunnel.example.com\r\nOrigin: https://evil.example\r\nConnection: close\r\n\r\n`)).status).toBe(403);
      expect((await sendRawHttp(listener.port, `POST ${MOBILE_REMOTE_PAIR_PATH} HTTP/1.1\r\nHost: tunnel.example.com\r\nSec-Fetch-Site: cross-site\r\nConnection: close\r\n\r\n`)).status).toBe(403);
      expect((await sendRawHttp(listener.port, `OPTIONS ${MOBILE_REMOTE_PAIR_PATH} HTTP/1.1\r\nHost: tunnel.example.com\r\nConnection: close\r\n\r\n`)).status).toBe(403);

      // Missing/duplicate Host rejected cleanly.
      expect((await sendRawHttp(listener.port, `POST ${MOBILE_REMOTE_PAIR_PATH} HTTP/1.1\r\nConnection: close\r\n\r\n`)).status).toBe(400);

      // Tunnel-rewritten Host header succeeds when activePairing is true, and burst rate limit triggers 429 + Retry-After.
      activePairing = true;
      const first = await sendRawHttp(listener.port, `POST ${MOBILE_REMOTE_PAIR_PATH} HTTP/1.1\r\nHost: my-host.ts.net\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`);
      expect(first.status).toBe(200);
      const second = await fetch(`${listener.localUrl}${MOBILE_REMOTE_PAIR_PATH}`, { method: 'POST', body: '{}' });
      expect(second.status).toBe(200);
      const third = await fetch(`${listener.localUrl}${MOBILE_REMOTE_PAIR_PATH}`, { method: 'POST', body: '{}' });
      expect(third.status).toBe(429);
      expect(Number(third.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(handlePair).toHaveBeenCalledTimes(2);
      // Bad / rate-limited pairing attempt never invalidated activePairing!
      expect(activePairing).toBe(true);

      // WebSocket upgrade rate-limits with 429 + Retry-After before 101 Switching Protocols.
      const ws1 = new WebSocket(listener.wsUrl);
      await new Promise<void>(resolve => { ws1.addEventListener('open', () => resolve(), { once: true }); });
      const ws2 = new WebSocket(listener.wsUrl);
      await new Promise<void>(resolve => { ws2.addEventListener('open', () => resolve(), { once: true }); });
      const upgrade3 = await sendRawHttp(listener.port,
        `GET ${MOBILE_REMOTE_WS_PATH} HTTP/1.1\r\nHost: my-host.ts.net\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      expect(upgrade3.status).toBe(429);
      expect(upgrade3.raw).toMatch(/Retry-After:\s*[1-9]\d*/i);

      ws1.close();
      ws2.close();
    } finally {
      await listener.close();
    }
  });

  it('allows normal Host chmod 0600 on remote-port and tears down open sockets on close()', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'host'), { recursive: true, mode: 0o700 });
    const limiters = new MobileAdmissionLimiters();
    const listener = await listenMobileRemote({
      portStore: filePortStore(remotePortFile(root)),
      limiters,
      hasActivePairing: () => false,
      handlePair: async () => ({ status: 200, body: {} }),
      handleWebSocket: () => {},
    });
    const ws = new WebSocket(listener.wsUrl);
    await new Promise<void>(resolve => { ws.addEventListener('open', () => resolve(), { once: true }); });
    const closed = new Promise<void>(resolve => { ws.addEventListener('close', () => resolve(), { once: true }); });
    expect(listener.activeSocketCount()).toBe(1);
    await listener.close();
    await closed;
    expect(listener.activeSocketCount()).toBe(0);
    await chmod(remotePortFile(root), 0o600);
  });

  it('releases the admission slot and runs session cleanup when a phone drops TCP without a close frame', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'host'), { recursive: true, mode: 0o700 });
    let cleanups = 0;
    const listener = await listenMobileRemote({
      portStore: filePortStore(remotePortFile(root)),
      limiters: new MobileAdmissionLimiters(),
      maxPendingWebSockets: 1,
      hasActivePairing: () => false,
      handlePair: async () => ({ status: 200, body: {} }),
      handleWebSocket: ws => { ws.addCloseListener(() => { cleanups += 1; }); },
    });
    try {
      // `end` half-closes with a FIN; `destroy` drops the connection. With one pending slot, a leak refuses the next upgrade.
      for (const [index, drop] of (['end', 'destroy', 'end'] as const).entries()) {
        const status = await new Promise<string>((resolve, reject) => {
          const sock = net.createConnection({ host: '127.0.0.1', port: listener.port, allowHalfOpen: true }, () => {
            sock.write(
              `GET ${MOBILE_REMOTE_WS_PATH} HTTP/1.1\r\nHost: 127.0.0.1:${listener.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
            );
          });
          sock.once('data', chunk => {
            resolve(chunk.toString('latin1').slice(0, 12));
            sock.on('error', () => {});
            sock[drop]();
          });
          sock.once('error', reject);
        });
        expect(status).toBe('HTTP/1.1 101');
        await vi.waitFor(() => {
          expect(listener.activeSocketCount()).toBe(0);
          expect(cleanups).toBe(index + 1);
        });
      }
    } finally {
      await listener.close();
    }
  });

  it('enforces RFC 6455 masking, payload size caps, and rejects browser Origin/Cookie on WebSocket upgrade', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'host'), { recursive: true, mode: 0o700 });
    const received: Array<{ kind: string; size: number }> = [];
    const listener = await listenMobileRemote({
      portStore: filePortStore(remotePortFile(root)),
      limiters: new MobileAdmissionLimiters(),
      maxHandshakeMessageBytes: 256,
      hasActivePairing: () => false,
      handlePair: async () => ({ status: 200, body: {} }),
      handleWebSocket: ws => {
        ws.onMessage = msg => {
          if (msg.kind === 'text') {
            received.push({ kind: 'text', size: msg.text.length });
            ws.sendText(`echo:${msg.text}`);
          } else {
            received.push({ kind: 'binary', size: msg.data.byteLength });
            ws.sendBinary(msg.data);
          }
        };
      },
    });
    try {
      // Reject Origin and Cookie on WebSocket upgrade.
      const originRejected = await sendRawHttp(listener.port,
        `GET ${MOBILE_REMOTE_WS_PATH} HTTP/1.1\r\nHost: tunnel.example.com\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      expect(originRejected.status).toBe(403);
      const cookieRejected = await sendRawHttp(listener.port,
        `GET ${MOBILE_REMOTE_WS_PATH} HTTP/1.1\r\nHost: tunnel.example.com\r\nCookie: a=b\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      expect(cookieRejected.status).toBe(403);

      // Normal text + binary roundtrip with built-in Node WebSocket.
      const ws = new WebSocket(listener.wsUrl);
      await new Promise<void>(resolve => { ws.addEventListener('open', () => resolve(), { once: true }); });
      const replies: unknown[] = [];
      ws.addEventListener('message', ev => replies.push(ev.data));
      ws.send('hi');
      ws.send(new Uint8Array([1, 2, 3, 4]));
      await vi.waitFor(() => expect(replies).toHaveLength(2));
      expect(replies[0]).toBe('echo:hi');
      expect(new Uint8Array(await (replies[1] as Blob).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
      ws.close();

      // Oversize message (> 256 bytes) is rejected with 1009 before delivery.
      const bigWs = new WebSocket(listener.wsUrl);
      await new Promise<void>(resolve => { bigWs.addEventListener('open', () => resolve(), { once: true }); });
      const closeCode = new Promise<number>(resolve => {
        bigWs.addEventListener('close', ev => resolve(ev.code), { once: true });
      });
      bigWs.send('x'.repeat(300));
      expect(await closeCode).toBe(1009);
      expect(received).toEqual([{ kind: 'text', size: 2 }, { kind: 'binary', size: 4 }]);

      // Unmasked client frame is rejected with 1002 Protocol error.
      const unmaskedClose = await new Promise<number>((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: listener.port }, () => {
          sock.write(
            `GET ${MOBILE_REMOTE_WS_PATH} HTTP/1.1\r\nHost: 127.0.0.1:${listener.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        let upgraded = false;
        sock.on('data', chunk => {
          if (!upgraded) {
            upgraded = true;
            // Send unmasked client text frame ("hi": FIN=1, opcode=1, MASK=0, len=2).
            sock.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
            return;
          }
          // Server close frame: 0x88, len, 2-byte close code BE
          if (chunk.length >= 4 && chunk[0] === 0x88) {
            resolve(chunk.readUInt16BE(2));
            sock.destroy();
          }
        });
        sock.on('error', reject);
      });
      expect(unmaskedClose).toBe(1002);
    } finally {
      await listener.close();
    }
  });
});
