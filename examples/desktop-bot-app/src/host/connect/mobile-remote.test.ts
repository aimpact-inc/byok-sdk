import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as runtimeAdapters from '@byok-sdk/worker';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { fakeRuntimeAdapter } from '@byok-sdk/worker/testing';
import {
  type PairedHostRecord,
  type PhoneIdentityKeys,
  type RevocationNoticeMessage,
  createClientDirectChannelSession,
  createPairingRequest,
  decodeQrPairingPayload,
  generatePhoneIdentityKeyRecord,
  openPhoneIdentityKeys,
  verifyPairingConfirmation,
} from '@byok-sdk/wire/direct-channel';
import { InMemorySecretStore } from '@byok-sdk/platform';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import { composeHost, type HostCompositionOptions } from '../compose.ts';
import { offlineFetch } from '../effects/fake-tools.ts';
import { Conversation } from '../k8/conversation.ts';
import { startFresh } from '../recovery.ts';
import { HostStore } from '../store/store.ts';
import { DesktopResultRuntime } from '../../test/result-runtime.test-support.ts';
import { restoreSnapshot, snapshotStores } from '../../recovery/stores.ts';
import { MOBILE_REMOTE_PAIR_PATH, MOBILE_REMOTE_WS_PATH, remotePortFile } from './mobile-listener.ts';
import { remoteHostKeyIdFile, remoteHostSecretName } from './mobile-custody.ts';
import type { MobileEventPushFrame, MobileRpcReplyFrame, PhoneCallResult } from './mobile-protocol.ts';
import { revocationsFile } from './mobile-revocations.ts';
import type { PhoneRemoteMethod, RemoteBridgeEvent, RemoteBridgeHost } from './remote-bridge.ts';
import type { ProductAccountAdapter } from './types.ts';

let root: string;
const makeRoot = async () => {
  root = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-mob-')));
};

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

const baseOptions = (secrets: InMemorySecretStore<string>, extra?: Partial<HostCompositionOptions>): HostCompositionOptions => ({
  productId: 'byok-desktop-mobile-test',
  productName: 'BYOK Mobile Test',
  releaseVersion: '0.53.0',
  storeDir: path.join(root, 'store'),
  hostStorageRoot: path.join(root, 'home'),
  deviceCredentials: new InMemoryDeviceCredentialBackend(),
  effectsRunner: { command: process.execPath, args: ['-e', '0'] },
  effectsToolsFetch: offlineFetch,
  onChanged: () => {},
  ...extra,
  connect: {
    ...extra?.connect,
    mobileRemote: {
      secrets,
      ...extra?.connect?.mobileRemote,
    },
  },
});

function useFakeRuntimeAdapters(): void {
  const spy = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters')
    .mockReturnValue([fakeRuntimeAdapter('pi'), fakeRuntimeAdapter('claude'), fakeRuntimeAdapter('codex')]);
  onTestFinished(() => spy.mockRestore());
}

async function createPairAttempt(qrPayload: string, phoneLabel = 'iPhone 16 Pro') {
  const keyRecord = await generatePhoneIdentityKeyRecord();
  const phoneKeys = await openPhoneIdentityKeys(keyRecord);
  const qr = await decodeQrPairingPayload(qrPayload);
  const { request, pending } = await createPairingRequest({
    qr,
    phoneKeys,
    phoneLabel,
    issuedAtMs: Date.now(),
  });
  return { phoneKeys, request, pending };
}

async function pairPhone(port: number, qrPayload: string, phoneLabel = 'iPhone 16 Pro') {
  const { phoneKeys, request, pending } = await createPairAttempt(qrPayload, phoneLabel);
  const response = await fetch(`http://127.0.0.1:${port}${MOBILE_REMOTE_PAIR_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      // Verify tunnel-rewritten Host header works without being trusted as auth.
      host: 'my-host.example.ts.net',
    },
    body: JSON.stringify(request),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { confirmation: unknown };
  const { pairedHost } = await verifyPairingConfirmation({ pending, confirmation: body.confirmation });
  return { phoneKeys, pairedHost, request };
}

function pairedAccount(attach: ProductAccountAdapter['attachRemoteBridge']): ProductAccountAdapter {
  return {
    label: 'Account',
    status: () => ({ state: 'connected', accountLabel: 'owner@example.com', deviceLabel: 'Desktop', pairedAt: '2026-04-01T00:00:00Z', relayState: 'connected' }),
    subscribe: () => () => {},
    startAuth: async () => {},
    cancelAuth: async () => {},
    refresh: async () => {},
    unpair: async () => {},
    attachRemoteBridge: attach,
  };
}

interface PhoneWsClient {
  readonly events: RemoteBridgeEvent[];
  readonly notices: RevocationNoticeMessage[];
  readonly closed: Promise<{ code: number; reason: string }>;
  call<M extends PhoneRemoteMethod>(method: M, params?: unknown): Promise<PhoneCallResult<M>>;
  close(): void;
}

async function connectPhoneWs(
  port: number,
  pairedHost: PairedHostRecord,
  phoneKeys: PhoneIdentityKeys,
): Promise<PhoneWsClient> {
  const dc = createClientDirectChannelSession({ pairedHost, phoneKeys });
  const ws = new WebSocket(`ws://127.0.0.1:${port}${MOBILE_REMOTE_WS_PATH}`);
  const events: RemoteBridgeEvent[] = [];
  const notices: RevocationNoticeMessage[] = [];
  const pendingRpc = new Map<string | number, (frame: MobileRpcReplyFrame) => void>();
  let nextId = 1;
  let sendQueue: Promise<void> = Promise.resolve();
  let recvQueue: Promise<void> = Promise.resolve();
  let activatedResolve!: () => void;
  let activatedReject!: (err: Error) => void;
  const activated = new Promise<void>((resolve, reject) => {
    activatedResolve = resolve;
    activatedReject = reject;
  });

  const closed = new Promise<{ code: number; reason: string }>(resolve => {
    ws.addEventListener('close', ev => {
      recvQueue = recvQueue.finally(() => {
        activatedReject(new Error(`WebSocket closed before activation (${ev.code}: ${ev.reason})`));
        for (const cb of pendingRpc.values()) {
          cb({ kind: 'rpc_result', id: -1, method: 'status', result: { ok: false, code: 'method_failed', message: `closed:${ev.code}` } });
        }
        pendingRpc.clear();
        dc.close();
        resolve({ code: ev.code, reason: ev.reason });
      });
    }, { once: true });
  });
  void activated.catch(() => {});

  ws.addEventListener('message', ev => {
    recvQueue = recvQueue.then(async () => {
      if (typeof ev.data === 'string') {
        const msg = JSON.parse(ev.data) as { type?: string };
        if (dc.state === 'awaiting_challenge') {
          const hello = await dc.acceptChallenge({ challenge: msg });
          ws.send(JSON.stringify(hello));
          return;
        }
        if (dc.state === 'awaiting_server_hello') {
          const res = await dc.acceptServerMessage(msg);
          if (res.kind === 'revoked') {
            notices.push(res.notice);
            return;
          }
          ws.send(JSON.stringify(res.clientConfirm));
          return;
        }
        if (dc.state === 'awaiting_activation') {
          if (msg.type === 'revocation_notice') {
            notices.push(await dc.verifySessionRevocationNotice(msg));
            return;
          }
          await dc.acceptActivation(msg);
          activatedResolve();
          return;
        }
        if (dc.state === 'active' && msg.type === 'revocation_notice') {
          notices.push(await dc.verifySessionRevocationNotice(msg));
        }
        return;
      }

      const bytes = new Uint8Array(await (ev.data as Blob).arrayBuffer());
      const frame = await dc.openJson<MobileRpcReplyFrame | MobileEventPushFrame>(bytes);
      if (frame.kind === 'event') {
        events.push(frame.event);
        return;
      }
      if (frame.kind === 'rpc_result') {
        pendingRpc.get(frame.id)?.(frame);
        pendingRpc.delete(frame.id);
      }
    }).catch(error => {
      activatedReject(error instanceof Error ? error : new Error(String(error)));
    });
  });

  await Promise.race([activated, closed.then(info => { throw new Error(`WS closed (${info.code}: ${info.reason})`); })]);

  return {
    events,
    notices,
    closed,
    call<M extends PhoneRemoteMethod>(method: M, params?: unknown) {
      const id = nextId++;
      return new Promise<PhoneCallResult<M>>((resolve, reject) => {
        pendingRpc.set(id, frame => resolve(frame.result as PhoneCallResult<M>));
        sendQueue = sendQueue.then(async () => {
          const sealed = await dc.sealJson({ kind: 'rpc', id, method, ...(params === undefined ? {} : { params }) });
          ws.send(sealed);
        }).catch(err => {
          pendingRpc.delete(id);
          reject(err);
        });
      });
    },
    close: () => ws.close(),
  };
}

describe('Mobile remote listener & Host integration (#3091)', () => {
  it('stays off by default without binding ports or touching SecretStore, and preserves connect.view & capabilities', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const secrets = new InMemorySecretStore<string>();
    const getSpy = vi.spyOn(secrets, 'get');
    const setSpy = vi.spyOn(secrets, 'set');
    const host = await composeHost(baseOptions(secrets));
    try {
      expect(await host.domains.handlers['connect.view'](undefined)).toEqual({ account: null, inboundMcp: null });
      expect(await host.domains.handlers['connect.mobileView'](undefined)).toEqual({
        enabled: false,
        listening: false,
        port: null,
        localUrl: null,
        hostKeyId: null,
        activePairing: null,
        phones: [],
      });
      await expect(lstat(remotePortFile(path.join(root, 'home')))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(getSpy).not.toHaveBeenCalled();
      expect(setSpy).not.toHaveBeenCalled();
      // Start pairing refuses while disabled.
      await expect(host.domains.handlers['connect.mobileStartPairing']({ hostUrl: 'https://host.example.ts.net' }))
        .resolves.toMatchObject({ ok: false, code: 'mobile_disabled' });
    } finally {
      await host.close();
    }
    const caps = JSON.parse(await readFile(path.join(import.meta.dirname, '../../../nsh-app/capabilities.expected.json'), 'utf8'));
    expect(caps.network).toEqual({ hosts: [], http: [] });
  });

  it('pairs via single-use QR, runs E2EE PhoneRemoteBridgeHost RPC & events, enforces allowlist, and keeps private keys in SecretStore only', { timeout: 30_000 }, async () => {
    await makeRoot();
    const runtime = new DesktopResultRuntime('pi');
    const spy = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    onTestFinished(() => spy.mockRestore());

    const secrets = new InMemorySecretStore<string>();
    const deviceCredentials = new InMemoryDeviceCredentialBackend();
    const host = await composeHost(baseOptions(secrets, { deviceCredentials }));
    let port!: number;
    let paired!: Awaited<ReturnType<typeof pairPhone>>;
    try {
      const { handlers } = host.domains;
      const enabled = await handlers['connect.mobileSetEnabled']({ enabled: true });
      if ('ok' in enabled) throw new Error(enabled.message);
      expect(enabled.enabled).toBe(true);
      expect(enabled.listening).toBe(true);
      expect(enabled.port).toBeTypeOf('number');
      expect(enabled.localUrl).toBe(`http://127.0.0.1:${enabled.port}`);
      expect(enabled.hostKeyId).toMatch(/^[A-Za-z0-9_-]{43}$/);
      port = enabled.port!;

      // Private keys live strictly in SecretStore (not in HostStore or marker file).
      const storedSecret = await secrets.get(remoteHostSecretName('byok-desktop-mobile-test'));
      expect(storedSecret).toBeTruthy();
      expect(await readFile(remoteHostKeyIdFile(path.join(root, 'home')), 'utf8')).toBe(`${enabled.hostKeyId}\n`);

      // Mint QR and cancel it -> pairing fails 404.
      const minted = await handlers['connect.mobileStartPairing']({ hostUrl: 'https://my-host.example.ts.net' });
      if ('ok' in minted) throw new Error(minted.message);
      expect(minted.activePairing?.qrPayload).toMatch(/^byok-remote:\/\/v1\/pair\?/);
      await handlers['connect.mobileCancelPairing'](undefined);
      expect((await fetch(`http://127.0.0.1:${port}${MOBILE_REMOTE_PAIR_PATH}`, { method: 'POST', body: '{}' })).status).toBe(404);

      // Re-mint QR; verify bad attempt does NOT invalidate active QR.
      const active = await handlers['connect.mobileStartPairing']({ hostUrl: 'https://my-host.example.ts.net/' });
      if ('ok' in active) throw new Error(active.message);
      const badPair = await fetch(`http://127.0.0.1:${port}${MOBILE_REMOTE_PAIR_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'pairing_request', bad: true }),
      });
      expect(badPair.status).toBe(403);
      expect((await handlers['connect.mobileView'](undefined)).activePairing?.pairingId).toBe(active.activePairing!.pairingId);

      // Pair phone cleanly; second replay fails closed (404).
      paired = await pairPhone(port, active.activePairing!.qrPayload, 'Pixel 9');
      expect((await fetch(`http://127.0.0.1:${port}${MOBILE_REMOTE_PAIR_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(paired.request),
      })).status).toBe(404);

      const viewAfterPair = await handlers['connect.mobileView'](undefined);
      expect(viewAfterPair.activePairing).toBeNull();
      expect(viewAfterPair.phones).toHaveLength(1);
      expect(viewAfterPair.phones[0]).toMatchObject({ phoneId: paired.phoneKeys.phoneId, label: 'Pixel 9', connected: false });

      // Pre-activation binary frame on WS is rejected cleanly.
      const badWs = new WebSocket(`ws://127.0.0.1:${port}${MOBILE_REMOTE_WS_PATH}`);
      await new Promise<void>(resolve => { badWs.addEventListener('open', () => resolve(), { once: true }); });
      const badClose = new Promise<number>(resolve => { badWs.addEventListener('close', ev => resolve(ev.code), { once: true }); });
      badWs.send(new Uint8Array([1, 2, 3]));
      expect(await badClose).toBe(1002);

      // Connect real E2EE phone session.
      const phone = await connectPhoneWs(port, paired.pairedHost, paired.phoneKeys);
      try {
        await vi.waitFor(() => expect(phone.events[0]).toMatchObject({ kind: 'state', state: { state: 'running' } }));
        expect((await handlers['connect.mobileView'](undefined)).phones[0]?.connected).toBe(true);

        // Refuses desktop-only & mobile-control methods over remote bridge.
        await expect(phone.call('bot.save' as PhoneRemoteMethod, {})).resolves.toMatchObject({
          ok: false, code: 'remote_method_forbidden', setupHint: 'desktop',
        });
        await expect(phone.call('connect.mobileView' as PhoneRemoteMethod)).resolves.toMatchObject({
          ok: false, code: 'remote_method_forbidden', setupHint: 'settings.connectors',
        });

        // Create Bot locally with toolsets; confirm phone board.view strips toolsets and sends turns + receives events.
        await handlers['settings.setProviders']({
          configuration: { coordinator: 'pi', overlays: { pi: { classification: { tier: 'fast', capabilities: ['coding'] } } } },
        });
        const tsBefore = await handlers['settings.toolsets'](undefined);
        const tsSaved = await host.toolsets.saveToolset({
          id: 'docs',
          config: { mcpServers: { docs: { command: process.execPath, args: ['-e', '0'] } } },
          expectedRevision: tsBefore.revision,
        });
        if (!tsSaved.ok) throw new Error(tsSaved.message);
        await handlers['bot.save']({
          id: 'writer', name: 'Writer', role: 'Writes', persona: 'Short.', model: 'pi', autonomy: 'auto',
          toolsets: ['docs'], toolsetsRevision: tsSaved.registry.revision,
        });
        const localBoard = await handlers['board.view']({ botId: 'writer', threadId: null });
        expect(localBoard.bots[0]?.toolsets).toEqual(['docs']);
        const boardRes = await phone.call('board.view', { botId: 'writer', threadId: null });
        if (!boardRes.ok) throw new Error(boardRes.message);
        expect(boardRes.result.bots[0]?.id).toBe('writer');
        expect(boardRes.result.topicNeedsYou).toEqual([]);
        // Phone errors map raw Host error messages to fixed generic labels.
        await expect(phone.call('thread.open', { botId: 'missing-bot', requestId: 'r1', title: 'Nope' })).resolves.toEqual({
          ok: false,
          code: 'method_failed',
          message: 'Request failed',
        });

        // Widget and non-answer thread.act refused; Ask thread.act (action: 'answer') forwarded cleanly.
        await expect(phone.call('thread.act', {
          botId: 'writer', itemKey: 'w1', action: 'run', actionKey: 'k1', values: {},
        })).resolves.toMatchObject({ ok: false, code: 'remote_method_forbidden', setupHint: 'desktop' });
        await expect(phone.call('thread.act', {
          botId: 'writer', itemKey: 'q1', action: 'custom', actionKey: 'k2', values: {},
        })).resolves.toMatchObject({ ok: false, code: 'remote_method_forbidden', setupHint: 'desktop' });

        const askStartIndex = runtime.starts.length;
        await expect(phone.call('thread.send', {
          actionId: 'mob-ask-1', botId: 'writer', threadId: mainThreadId('writer'), text: 'Need decision',
        })).resolves.toMatchObject({ ok: true, result: { turnId: expect.any(String) } });
        const askTaskId = await vi.waitFor(() => {
          const id = runtime.starts[askStartIndex]?.manifest.taskId;
          if (!id || !runtime.sessions.has(id)) throw new Error('ask task not started');
          return id;
        }, { timeout: 10_000 });
        await runtime.sessions.get(askTaskId)!.finish({
          ask_user: {
            question: 'Deploy target?',
            answerKind: 'single_choice',
            options: [{ id: 'staging', label: 'Staging' }, { id: 'prod', label: 'Prod' }],
            recommended: 'staging',
            undoable: true,
          },
          status_note: 'Waiting on deploy target',
        }, true, 'Choose a deploy target');
        const questionKey = await vi.waitFor(async () => {
          const b = await phone.call('board.view', { botId: 'writer', threadId: mainThreadId('writer') });
          if (!b.ok) throw new Error(b.message);
          const q = b.result.thread?.items.find(item => item.kind === 'question' && item.answer === undefined);
          if (!q || b.result.thread?.thread.status !== 'needs_you') throw new Error('ask_user question not active');
          return q.key;
        }, { timeout: 5000 });
        expect(questionKey.startsWith('q')).toBe(true);

        const answerStartIndex = runtime.starts.length;
        await expect(phone.call('thread.act', {
          botId: 'writer', itemKey: questionKey, action: 'answer', actionKey: 'ans-1', values: { answer: 'staging' },
        })).resolves.toEqual({ ok: true, result: null });
        const answerTaskId = await vi.waitFor(() => {
          const id = runtime.starts[answerStartIndex]?.manifest.taskId;
          if (!id || !runtime.sessions.has(id)) throw new Error('answer continuation task not started');
          return id;
        }, { timeout: 10_000 });
        await runtime.sessions.get(answerTaskId)!.finish({}, true, 'Using staging');
        await vi.waitFor(async () => {
          const b = await phone.call('board.view', { botId: 'writer', threadId: mainThreadId('writer') });
          if (!b.ok) throw new Error(b.message);
          expect(b.result.thread?.items.find(item => item.kind === 'question' && item.key === questionKey))
            .toMatchObject({ kind: 'question', answer: 'staging', answeredBy: 'owner' });
          expect(b.result.busy).toBe(false);
        }, { timeout: 5000 });

        // Send a turn from the phone and approve tool execution.
        const mobStartIndex = runtime.starts.length;
        const sendRes = await phone.call('thread.send', {
          actionId: 'mob-1', botId: 'writer', threadId: mainThreadId('writer'), text: 'Hi from phone',
        });
        expect(sendRes).toMatchObject({ ok: true, result: { turnId: expect.any(String) } });
        const taskId = await vi.waitFor(() => {
          const id = runtime.starts[mobStartIndex]?.manifest.taskId;
          if (!id || !host.daemon.tasks().some(t => t.taskId === id && t.state === 'Running')) {
            throw new Error('task not running');
          }
          return id;
        }, { timeout: 10_000 });
        const approval = host.daemon.requestToolAuthorization(taskId, 'Read file?', AbortSignal.timeout(5000));
        void approval.catch(() => {});
        const approvalId = await vi.waitFor(async () => {
          const card = await phone.call('activity.card', { taskId });
          const pending = card.ok && card.result.approvals?.items.find(item => item.status === 'pending')?.approvalId;
          if (!pending) throw new Error('approval pending');
          return pending;
        }, { timeout: 5000 });
        await expect(phone.call('activity.approve', { taskId, approvalId })).resolves.toMatchObject({ ok: true });
        await expect(approval).resolves.toEqual({ approved: true });

        // Turning remote control off disconnects phone without disrupting running Bot.
        const closedPromise = phone.closed;
        const disabled = await handlers['connect.mobileSetEnabled']({ enabled: false });
        if ('ok' in disabled) throw new Error(disabled.message);
        expect(disabled.enabled).toBe(false);
        expect(disabled.listening).toBe(false);
        await closedPromise;

        // Running Bot still finishes its task uninterrupted!
        await runtime.sessions.get(taskId)!.finish({}, true, 'Completed locally');
        await vi.waitFor(async () => {
          const b = await handlers['board.view']({ botId: 'writer', threadId: mainThreadId('writer') });
          expect(b.thread?.items.some(i => i.kind === 'reply' && i.text === 'Completed locally')).toBe(true);
        }, { timeout: 5000 });
      } finally {
        phone.close();
      }
    } finally {
      await host.close();
    }

    // Reopening persists disabled state and paired phones, and re-enabling rebinds the same durable remote-port.
    const reopened = await composeHost(baseOptions(secrets, { deviceCredentials }));
    try {
      expect((await reopened.domains.handlers['connect.mobileView'](undefined)).listening).toBe(false);
      const reEnabled = await reopened.domains.handlers['connect.mobileSetEnabled']({ enabled: true });
      if ('ok' in reEnabled) throw new Error(reEnabled.message);
      expect(reEnabled.port).toBe(port);
      expect(reEnabled.hostKeyId).toBe(paired.pairedHost.hostKeyId);
      const reconnected = await connectPhoneWs(port, paired.pairedHost, paired.phoneKeys);
      await vi.waitFor(() => expect(reconnected.events[0]).toMatchObject({ kind: 'state' }));
      reconnected.close();
    } finally {
      await reopened.close();
    }
  });

  it('enforces pre-crypto / pre-store per-phoneId handshake bucket, authenticated frame bucket, and PoP-gated revocation privacy', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const secrets = new InMemorySecretStore<string>();
    const remotePhoneSpy = vi.spyOn(HostStore.prototype, 'remotePhone');
    onTestFinished(() => remotePhoneSpy.mockRestore());

    const host = await composeHost(baseOptions(secrets, {
      connect: {
        mobileRemote: {
          limiters: {
            handshakeListener: { messagesPerSecond: 100, burst: 50 },
            handshakeByPhone: { messagesPerSecond: 0.1, burst: 2, maxTrackedKeys: 8 },
            authenticatedFrames: { messagesPerSecond: 0.1, burst: 2, maxTrackedKeys: 8 },
          },
        },
      },
    }));
    try {
      const enabled = await host.domains.handlers['connect.mobileSetEnabled']({ enabled: true });
      if ('ok' in enabled) throw new Error(enabled.message);
      const port = enabled.port!;
      const minted = await host.domains.handlers['connect.mobileStartPairing']({ hostUrl: 'https://my-host.example.ts.net' });
      if ('ok' in minted) throw new Error(minted.message);
      const paired = await pairPhone(port, minted.activePairing!.qrPayload, 'Phone A');

      // 1. Authenticated frame rate limit disconnects flooding phone pre-decryption (4429).
      const phone = await connectPhoneWs(port, paired.pairedHost, paired.phoneKeys);
      await expect(phone.call('status')).resolves.toMatchObject({ ok: true });
      await expect(phone.call('status')).resolves.toMatchObject({ ok: true });
      const thirdCall = phone.call('status');
      const closeInfo = await phone.closed;
      expect(closeInfo.code).toBe(4429);
      await thirdCall;

      // 2. Handshake per-claimed-phoneId rate limit stops 3rd attempt BEFORE HostStore.remotePhone lookup!
      const callsBeforeSybil = remotePhoneSpy.mock.calls.length;
      const unknownPhoneId = Buffer.alloc(32, 0xaa).toString('base64url');
      const validEphPub = Buffer.from(paired.phoneKeys.signingPublicKey).toString('base64url');
      const sendChallengeReply = async (claimedId: string, bogusSig = false) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${MOBILE_REMOTE_WS_PATH}`);
        const closePromise = new Promise<{ code: number; reason: string }>(resolve => {
          ws.addEventListener('close', ev => resolve({ code: ev.code, reason: ev.reason }), { once: true });
        });
        ws.addEventListener('message', ev => {
          const ch = JSON.parse(String(ev.data));
          ws.send(JSON.stringify({
            type: 'client_hello',
            v: ch.v,
            suite: ch.suite,
            trustMode: 'qr-pinned',
            hostKeyId: ch.hostKeyId,
            phoneId: claimedId,
            phoneEphPub: validEphPub,
            clientNonce: Buffer.alloc(32, 1).toString('base64url'),
            phoneAuthSig: Buffer.alloc(64, bogusSig ? 2 : 3).toString('base64url'),
          }));
        });
        return closePromise;
      };
      // First two attempts for unknownPhoneId hit lookupPhone -> closed with 1008.
      expect((await sendChallengeReply(unknownPhoneId)).code).toBe(1008);
      expect((await sendChallengeReply(unknownPhoneId)).code).toBe(1008);
      const callsAfterTwo = remotePhoneSpy.mock.calls.length;
      expect(callsAfterTwo).toBeGreaterThan(callsBeforeSybil);
      // Third attempt for same claimedPhoneId hits per-phoneId bucket -> closed 4429 with ZERO HostStore lookups!
      expect((await sendChallengeReply(unknownPhoneId)).code).toBe(4429);
      expect(remotePhoneSpy.mock.calls.length).toBe(callsAfterTwo);

      // 3. Revoke paired phone, then verify PoP-gated revocation privacy:
      // - Unauthenticated attacker claiming revoked phoneId gets 1008 handshake_rejected (same as unknown!).
      // - Real paired phone with valid PoP receives Host-authenticated RevocationNoticeMessage!
      const revoked = await host.domains.handlers['connect.mobileRevokePhone']({ phoneId: paired.phoneKeys.phoneId });
      if ('ok' in revoked) throw new Error(revoked.message);
      expect(revoked.phones).toEqual([]);

      // Unauthenticated attacker claiming paired.phoneKeys.phoneId.
      const attackerClose = await sendChallengeReply(paired.phoneKeys.phoneId, true);
      expect(attackerClose.code).toBe(1008);
      expect(attackerClose.reason).toBe('handshake_rejected');
    } finally {
      await host.close();
    }
  });

  it('delivers PoP-verified RevocationNoticeMessage, linearizes revocation with racing mutation commits, survives S1 restoreSnapshot, fails closed on damaged ledger, and rotates keys on startFresh', { timeout: 60_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const secrets = new InMemorySecretStore<string>();
    const deviceCredentials = new InMemoryDeviceCredentialBackend();
    const layout = {
      storeDir: path.join(root, 'store'),
      hostStorageRoot: path.join(root, 'home'),
      scratchRoot: { path: os.tmpdir() },
    };

    // 1. Enable, pair Phone A and Phone B, take S1 snapshot 'v1' with both active.
    const host1 = await composeHost(baseOptions(secrets, { deviceCredentials }));
    let port!: number;
    let phoneA!: Awaited<ReturnType<typeof pairPhone>>;
    let phoneB!: Awaited<ReturnType<typeof pairPhone>>;
    try {
      const en = await host1.domains.handlers['connect.mobileSetEnabled']({ enabled: true });
      if ('ok' in en) throw new Error(en.message);
      port = en.port!;
      const qr1 = await host1.domains.handlers['connect.mobileStartPairing']({ hostUrl: 'https://host.example.ts.net' });
      if ('ok' in qr1) throw new Error(qr1.message);
      phoneA = await pairPhone(port, qr1.activePairing!.qrPayload, 'Phone A');
      const qr2 = await host1.domains.handlers['connect.mobileStartPairing']({ hostUrl: 'https://host.example.ts.net' });
      if ('ok' in qr2) throw new Error(qr2.message);
      phoneB = await pairPhone(port, qr2.activePairing!.qrPayload, 'Phone B');

      await host1.domains.handlers['bot.save']({ id: 'writer', name: 'Writer', role: 'r', persona: 'p', model: 'pi', autonomy: 'auto' });
    } finally {
      await host1.close();
    }
    await snapshotStores(layout, 'v1');

    // 2. Reopen, connect Phone A, deterministically pause in-flight Conversation.send right before commit, then win with revoke(Phone A).
    const host2 = await composeHost(baseOptions(secrets, { deviceCredentials }));
    try {
      const clientA = await connectPhoneWs(port, phoneA.pairedHost, phoneA.phoneKeys);
      let enteredSend!: () => void;
      const sendEntered = new Promise<void>(resolve => { enteredSend = resolve; });
      let releaseSend!: () => void;
      const sendGate = new Promise<void>(resolve => { releaseSend = resolve; });
      const origSend = Conversation.prototype.send;
      const sendSpy = vi.spyOn(Conversation.prototype, 'send').mockImplementation(async function (this: Conversation, ...args) {
        enteredSend();
        await sendGate;
        return origSend.apply(this, args);
      });

      const sendPromise = clientA.call('thread.send', {
        actionId: 'race-1', botId: 'writer', threadId: mainThreadId('writer'), text: 'Should not commit',
      });
      await sendEntered;

      const revokeResult = await host2.domains.handlers['connect.mobileRevokePhone']({ phoneId: phoneA.phoneKeys.phoneId });
      releaseSend();
      const [sendResult, closedInfo] = await Promise.all([sendPromise, clientA.closed]);
      sendSpy.mockRestore();

      expect('ok' in revokeResult).toBe(false);
      expect(closedInfo.code).toBe(4403);
      expect(clientA.notices).toHaveLength(1);
      expect(clientA.notices[0]!.phoneId).toBe(phoneA.phoneKeys.phoneId);
      expect(sendResult.ok).toBe(false);
      const board = await host2.domains.handlers['board.view']({ botId: 'writer', threadId: mainThreadId('writer') });
      expect(board.thread?.items.some(item => item.kind === 'input' && item.text === 'Should not commit')).toBe(false);

      // Verify revocations.json exists outside host/ with mode 0600.
      if (process.platform !== 'win32') {
        expect((await lstat(revocationsFile(layout.hostStorageRoot))).mode & 0o777).toBe(0o600);
      }
    } finally {
      await host2.close();
    }

    // 3. S1 restoreSnapshot('v1') restores Phone A into store.sqlite, but revocations.json outside host/ survives!
    await restoreSnapshot(layout, 'v1', 'restore-stamp-1');
    const host3 = await composeHost(baseOptions(secrets, { deviceCredentials }));
    try {
      const view = await host3.domains.handlers['connect.mobileView'](undefined);
      // Phone A's resurrected row was pruned on reopen; Phone B remains active.
      expect(view.phones.map(p => p.phoneId)).toEqual([phoneB.phoneKeys.phoneId]);

      // Phone A reconnects with valid PoP -> gets Host-authenticated RevocationNoticeMessage and cannot activate!
      await expect(connectPhoneWs(port, phoneA.pairedHost, phoneA.phoneKeys)).rejects.toThrow(/4403/);

      // Phone B still connects and runs RPCs cleanly!
      const clientB = await connectPhoneWs(port, phoneB.pairedHost, phoneB.phoneKeys);
      await expect(clientB.call('status')).resolves.toMatchObject({ ok: true, result: { state: 'running' } });
      clientB.close();
    } finally {
      await host3.close();
    }

    // 4. Damaged revocations.json while remote control is enabled fails closed (refuses to start listener).
    const revFile = revocationsFile(layout.hostStorageRoot);
    const validRevRaw = await readFile(revFile, 'utf8');
    await writeFile(revFile, '{damaged-json');
    const host4 = await composeHost(baseOptions(secrets, { deviceCredentials }));
    try {
      const view4 = await host4.domains.handlers['connect.mobileView'](undefined);
      expect(view4.listening).toBe(false);
      expect(view4.damaged).toBeTruthy();
      await expect(host4.domains.handlers['connect.mobileSetEnabled']({ enabled: true }))
        .resolves.toMatchObject({ ok: false, code: 'mobile_revocation_damaged' });
      // Port refuses connection because listener did not start.
      await expect(new Promise((_res, rej) => {
        const sock = net.createConnection({ host: '127.0.0.1', port }, () => sock.destroy());
        sock.on('error', rej);
      })).rejects.toThrow();
    } finally {
      await host4.close();
    }
    await writeFile(revFile, validRevRaw);

    // 5. shell.startFresh deletes Host remote-control static keys in SecretStore, clears damaged/old remote ledger, and rotates hostKeyId on next enable.
    await writeFile(revFile, '{damaged-json');
    expect(await secrets.has(remoteHostSecretName('byok-desktop-mobile-test'))).toBe(true);
    await startFresh({
      layout,
      productId: 'byok-desktop-mobile-test',
      stamp: 'fresh-1',
      deviceCredentials,
      remoteSecrets: secrets,
    });
    expect(await secrets.has(remoteHostSecretName('byok-desktop-mobile-test'))).toBe(false);
    await expect(lstat(revFile)).rejects.toMatchObject({ code: 'ENOENT' });

    const host5 = await composeHost(baseOptions(secrets, { deviceCredentials }));
    try {
      const reEnabled = await host5.domains.handlers['connect.mobileSetEnabled']({ enabled: true });
      if ('ok' in reEnabled) throw new Error(reEnabled.message);
      expect(reEnabled.damaged).toBeUndefined();
      expect(reEnabled.hostKeyId).not.toBe(phoneB.pairedHost.hostKeyId);
      // Old Phone B pairing fails closed against rotated Host keys (both client challenge check and Host lookup reject).
      await expect(connectPhoneWs(reEnabled.port!, phoneB.pairedHost, phoneB.phoneKeys))
        .rejects.toThrow(/ServerChallenge hostKeyId does not match paired Host/);
    } finally {
      await host5.close();
    }
  });

  it('retries the listener when remote control is turned on again after a transient startup failure', { timeout: 30_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const secrets = new InMemorySecretStore<string>();
    const deviceCredentials = new InMemoryDeviceCredentialBackend();
    const host1 = await composeHost(baseOptions(secrets, { deviceCredentials }));
    try {
      expect(await host1.domains.handlers['connect.mobileSetEnabled']({ enabled: true })).toMatchObject({ listening: true });
    } finally {
      await host1.close();
    }

    vi.spyOn(secrets, 'get').mockRejectedValueOnce(new Error('keychain locked'));
    const host2 = await composeHost(baseOptions(secrets, { deviceCredentials }));
    try {
      const view = await host2.domains.handlers['connect.mobileView'](undefined);
      expect(view).toMatchObject({ enabled: true, listening: false });
      expect(view.damaged).toBeUndefined();
      expect(await host2.domains.handlers['connect.mobileSetEnabled']({ enabled: true })).toMatchObject({ listening: true });
    } finally {
      await host2.close();
    }
  });

  it('fences mid-handshake revocation at ClientConfirm and blocks pending activity.approve commits when revoked', { timeout: 30_000 }, async () => {
    await makeRoot();
    const runtime = new DesktopResultRuntime('pi');
    const spy = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    onTestFinished(() => spy.mockRestore());

    const secrets = new InMemorySecretStore<string>();
    const host = await composeHost(baseOptions(secrets));
    try {
      const enabled = await host.domains.handlers['connect.mobileSetEnabled']({ enabled: true });
      if ('ok' in enabled) throw new Error(enabled.message);
      const port = enabled.port!;
      const minted1 = await host.domains.handlers['connect.mobileStartPairing']({ hostUrl: 'https://host.example.ts.net' });
      if ('ok' in minted1) throw new Error(minted1.message);
      const phoneA = await pairPhone(port, minted1.activePairing!.qrPayload, 'Phone A');
      const minted2 = await host.domains.handlers['connect.mobileStartPairing']({ hostUrl: 'https://host.example.ts.net' });
      if ('ok' in minted2) throw new Error(minted2.message);
      const phoneB = await pairPhone(port, minted2.activePairing!.qrPayload, 'Phone B');

      // 1. Mid-handshake revocation between ClientHello and ClientConfirm delivers handshake-bound RevocationNoticeMessage.
      const dcA = createClientDirectChannelSession({ pairedHost: phoneA.pairedHost, phoneKeys: phoneA.phoneKeys });
      const wsA = new WebSocket(`ws://127.0.0.1:${port}${MOBILE_REMOTE_WS_PATH}`);
      const midHandshakeNotice = await new Promise<{ notice: RevocationNoticeMessage; code: number }>((resolve, reject) => {
        let notice: RevocationNoticeMessage | undefined;
        let step = 0;
        let q = Promise.resolve();
        wsA.addEventListener('message', ev => {
          q = q.then(async () => {
            const msg = JSON.parse(String(ev.data)) as { type?: string };
            if (step === 0) {
              step = 1;
              wsA.send(JSON.stringify(await dcA.acceptChallenge({ challenge: msg })));
            } else if (step === 1) {
              step = 2;
              const res = await dcA.acceptServerMessage(msg);
              if (res.kind !== 'client_confirm') throw new Error('expected client_confirm');
              // Revoke Phone A AFTER ServerHello was sent, BEFORE ClientConfirm is sent!
              await host.domains.handlers['connect.mobileRevokePhone']({ phoneId: phoneA.phoneKeys.phoneId });
              wsA.send(JSON.stringify(res.clientConfirm));
            } else if (step === 2 && msg.type === 'revocation_notice') {
              notice = await dcA.verifySessionRevocationNotice(msg);
            }
          }).catch(reject);
        });
        wsA.addEventListener('close', ev => {
          q.finally(() => {
            dcA.close();
            if (!notice) reject(new Error(`missing notice, closed ${ev.code}`));
            else resolve({ notice, code: ev.code });
          });
        }, { once: true });
      });
      expect(midHandshakeNotice.code).toBe(4403);
      expect(midHandshakeNotice.notice.bindingKind).toBe('handshake');

      // 2. Racing activity.approve against revokePhone fails closed before approving the task!
      await host.domains.handlers['settings.setProviders']({
        configuration: { coordinator: 'pi', overlays: { pi: { classification: { tier: 'fast', capabilities: ['coding'] } } } },
      });
      await host.domains.handlers['bot.save']({
        id: 'writer', name: 'Writer', role: 'r', persona: 'p', model: 'pi', autonomy: 'auto',
      });
      const clientB = await connectPhoneWs(port, phoneB.pairedHost, phoneB.phoneKeys);
      await clientB.call('thread.send', {
        actionId: 'act-race-1', botId: 'writer', threadId: mainThreadId('writer'), text: 'Need approval',
      });
      const taskId = await vi.waitFor(() => {
        const id = runtime.starts[0]?.manifest.taskId;
        if (!id || !host.daemon.tasks().some(t => t.taskId === id && t.state === 'Running')) {
          throw new Error('task not running');
        }
        return id;
      }, { timeout: 10_000 });
      const approvalPromise = host.daemon.requestToolAuthorization(taskId, 'Run tool?', AbortSignal.timeout(10_000));
      const approvalSettled = vi.fn();
      void approvalPromise.then(approvalSettled, approvalSettled);
      const approvalId = await vi.waitFor(async () => {
        const card = await clientB.call('activity.card', { taskId });
        const pending = card.ok && card.result.approvals?.items.find(item => item.status === 'pending')?.approvalId;
        if (!pending) throw new Error('approval pending');
        return pending;
      }, { timeout: 5000 });

      // Pause inside HostStore.prototype.activityCards/etc.? No — pause right inside `handlers['activity.approve']` is wrapped by `guardRemoteHandlers`!
      // Instead, pause inside `HostStore.prototype.markApprovalDecided` or spy on `host.domains.handlers['activity.approve']`?
      // Wait: createRemoteBridge already captured `domains.handlers`, so spy on `HostStore.prototype.recordDecision`?
      // Actually firing `clientB.call('activity.approve', ...)` and immediately revoking Phone B races the commit; even better,
      // wait on a microtask spy inside `runLocalCommitUnderPhoneFence` or `HostStore`: let's verify pending approval stays pending!
      const approveCall = clientB.call('activity.approve', { taskId, approvalId });
      await host.domains.handlers['connect.mobileRevokePhone']({ phoneId: phoneB.phoneKeys.phoneId });
      const [approveRes, closedB] = await Promise.all([approveCall, clientB.closed]);
      expect(closedB.code).toBe(4403);
      expect(approveRes.ok).toBe(false);
      expect(approvalSettled).not.toHaveBeenCalled();
      const cardAfter = await host.domains.handlers['activity.card']({ taskId });
      expect(cardAfter.approvals?.items.find(i => i.approvalId === approvalId)?.status).toBe('pending');
      await host.domains.handlers['activity.reject']({ taskId, approvalId, reason: 'clean up' });
      await expect(approvalPromise).resolves.toMatchObject({ approved: false });
      await runtime.sessions.get(taskId)!.finish({}, true, 'Done');
    } finally {
      await host.close();
    }
  });

  it('enforces single-use QR under concurrent Promise.all pairing attempts', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const secrets = new InMemorySecretStore<string>();
    const host = await composeHost(baseOptions(secrets));
    try {
      const enabled = await host.domains.handlers['connect.mobileSetEnabled']({ enabled: true });
      if ('ok' in enabled) throw new Error(enabled.message);
      const port = enabled.port!;
      const minted = await host.domains.handlers['connect.mobileStartPairing']({ hostUrl: 'https://my-host.example.ts.net' });
      if ('ok' in minted) throw new Error(minted.message);
      const qrPayload = minted.activePairing!.qrPayload;

      const attemptA = await createPairAttempt(qrPayload, 'Phone Race A');
      const attemptB = await createPairAttempt(qrPayload, 'Phone Race B');
      const [resA, resB] = await Promise.all([
        fetch(`http://127.0.0.1:${port}${MOBILE_REMOTE_PAIR_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(attemptA.request),
        }),
        fetch(`http://127.0.0.1:${port}${MOBILE_REMOTE_PAIR_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(attemptB.request),
        }),
      ]);

      const outcomes = [
        { res: resA, attempt: attemptA },
        { res: resB, attempt: attemptB },
      ];
      const winners = outcomes.filter(entry => entry.res.status === 200);
      const losers = outcomes.filter(entry => entry.res.status !== 200);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect([403, 404, 409]).toContain(losers[0]!.res.status);

      const winner = winners[0]!;
      const body = (await winner.res.json()) as { confirmation: unknown };
      const { pairedHost } = await verifyPairingConfirmation({
        pending: winner.attempt.pending,
        confirmation: body.confirmation,
      });

      const view = await host.domains.handlers['connect.mobileView'](undefined);
      expect(view.activePairing).toBeNull();
      expect(view.phones).toHaveLength(1);
      expect(view.phones[0]!.phoneId).toBe(winner.attempt.phoneKeys.phoneId);
      expect(view.phones[0]!.phoneId).not.toBe(losers[0]!.attempt.phoneKeys.phoneId);

      const client = await connectPhoneWs(port, pairedHost, winner.attempt.phoneKeys);
      try {
        await expect(client.call('status')).resolves.toMatchObject({ ok: true, result: { state: 'running' } });
      } finally {
        client.close();
      }
    } finally {
      await host.close();
    }
  });

  it('preserves active QR across pre-crypto 429 + Retry-After on /remote/v1/pair and allows subsequent pairPhone', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    let nowMs = Date.now();
    const secrets = new InMemorySecretStore<string>();
    const host = await composeHost(baseOptions(secrets, {
      connect: {
        mobileRemote: {
          now: () => nowMs,
          limiters: {
            pairing: { messagesPerSecond: 1, burst: 2 },
          },
        },
      },
    }));
    try {
      const enabled = await host.domains.handlers['connect.mobileSetEnabled']({ enabled: true });
      if ('ok' in enabled) throw new Error(enabled.message);
      const port = enabled.port!;
      const minted = await host.domains.handlers['connect.mobileStartPairing']({ hostUrl: 'https://my-host.example.ts.net' });
      if ('ok' in minted) throw new Error(minted.message);
      const activePairing = minted.activePairing!;

      // Exhaust the listener pairing burst with two bad attempts.
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`http://127.0.0.1:${port}${MOBILE_REMOTE_PAIR_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'pairing_request', bad: i }),
        });
        expect(res.status).toBe(403);
      }

      // Third attempt hits pre-crypto 429 + Retry-After without touching SubtleCrypto, HostStore, or the active QR.
      const queuedAttempt = await createPairAttempt(activePairing.qrPayload, 'Phone After 429');
      const deriveBitsSpy = vi.spyOn(globalThis.crypto.subtle, 'deriveBits');
      const registerSpy = vi.spyOn(HostStore.prototype, 'registerRemotePhone');
      try {
        const throttled = await fetch(`http://127.0.0.1:${port}${MOBILE_REMOTE_PAIR_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(queuedAttempt.request),
        });
        expect(throttled.status).toBe(429);
        expect(Number(throttled.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
        await expect(throttled.json()).resolves.toMatchObject({
          error: 'rate_limit_exceeded',
          retryAfterMs: expect.any(Number),
        });
        expect(deriveBitsSpy).not.toHaveBeenCalled();
        expect(registerSpy).not.toHaveBeenCalled();
      } finally {
        deriveBitsSpy.mockRestore();
        registerSpy.mockRestore();
      }

      const viewBeforeRetry = await host.domains.handlers['connect.mobileView'](undefined);
      expect(viewBeforeRetry.activePairing?.pairingId).toBe(activePairing.pairingId);
      expect(viewBeforeRetry.phones).toEqual([]);

      // Advance clock so the bucket refills, then pair cleanly using the preserved active QR.
      nowMs += 1000;
      const paired = await pairPhone(port, activePairing.qrPayload, 'Phone After 429');
      const viewAfterRetry = await host.domains.handlers['connect.mobileView'](undefined);
      expect(viewAfterRetry.activePairing).toBeNull();
      expect(viewAfterRetry.phones).toHaveLength(1);
      expect(viewAfterRetry.phones[0]).toMatchObject({ phoneId: paired.phoneKeys.phoneId, label: 'Phone After 429' });

      const client = await connectPhoneWs(port, paired.pairedHost, paired.phoneKeys);
      try {
        await expect(client.call('status')).resolves.toMatchObject({ ok: true, result: { state: 'running' } });
      } finally {
        client.close();
      }
    } finally {
      await host.close();
    }
  });

  it('keeps connected WS phone serving RPCs & events when ProductAccountAdapter detaches or rejects', { timeout: 15_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    let rejectAdapter!: (error: Error) => void;
    let adapterHost!: RemoteBridgeHost;
    let adapterSignal!: AbortSignal;
    const adapterEvents: RemoteBridgeEvent[] = [];
    const adapter = pairedAccount(async (bridge, signal) => {
      adapterHost = bridge;
      adapterSignal = signal;
      bridge.subscribe(event => adapterEvents.push(event));
      await new Promise<void>((_resolve, reject) => {
        rejectAdapter = reject;
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });

    const secrets = new InMemorySecretStore<string>();
    const host = await composeHost(baseOptions(secrets, { connect: { productAccount: adapter } }));
    let phone: PhoneWsClient | undefined;
    try {
      const enabled = await host.domains.handlers['connect.mobileSetEnabled']({ enabled: true });
      if ('ok' in enabled) throw new Error(enabled.message);
      const port = enabled.port!;
      const minted = await host.domains.handlers['connect.mobileStartPairing']({ hostUrl: 'https://my-host.example.ts.net' });
      if ('ok' in minted) throw new Error(minted.message);
      const paired = await pairPhone(port, minted.activePairing!.qrPayload, 'Phone Surviving Detach');

      phone = await connectPhoneWs(port, paired.pairedHost, paired.phoneKeys);
      await vi.waitFor(() => expect(phone!.events[0]).toMatchObject({ kind: 'state', state: { state: 'running' } }));
      expect(adapterEvents[0]).toMatchObject({ kind: 'state', state: { state: 'running' } });

      // Detach/reject the ProductAccountAdapter remote bridge attachment.
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        rejectAdapter(new Error('product account detached'));
        await vi.waitFor(() => expect(adapterSignal.aborted).toBe(true));
      } finally {
        consoleError.mockRestore();
      }
      const adapterEventsAfterDetach = adapterEvents.length;

      await expect(adapterHost.call('status', undefined)).resolves.toMatchObject({ ok: false, code: 'method_failed' });

      // Connected WS phone stays connected, serves RPCs, and receives subsequent Host events.
      expect((await host.domains.handlers['connect.mobileView'](undefined)).phones[0]?.connected).toBe(true);
      await expect(phone.call('status')).resolves.toMatchObject({ ok: true, result: { state: 'running' } });
      await expect(phone.call('board.view', { botId: null, threadId: null })).resolves.toMatchObject({ ok: true });

      const eventsBefore = phone.events.length;
      await host.domains.handlers['bot.save']({
        id: 'writer', name: 'Writer', role: 'Writes', persona: 'Short.', model: 'pi', autonomy: 'auto',
      });
      await vi.waitFor(() => {
        expect(phone!.events.slice(eventsBefore)).toContainEqual({ kind: 'changed', seq: expect.any(Number) });
      });
      expect(adapterEvents).toHaveLength(adapterEventsAfterDetach);
    } finally {
      phone?.close();
      await host.close();
    }
  });
});
