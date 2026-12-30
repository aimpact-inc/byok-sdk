import { FRESH_DAEMON_EGRESS, FRESH_OFFER } from './fixtures/fresh-offer';
import { freshTestAgentRef, testAgentHomeConfig } from './fixtures/test-agent';
import { createTestDeviceStore } from './fixtures/device-credentials';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type Envelope,
  VERSION,
  createEnvelope,
  decodeEnvelope,
  encodeEnvelope,
} from '@byok-sdk/wire';
import { type DaemonConfig } from '../daemon/create-daemon';
import { AuthManager } from '../daemon/auth-manager';
import { SqliteLocalTaskJournal, openJournalWithFaultsForTests } from '../daemon/journal/sqlite-journal';
import { journalHash, type LocalTerminalRecord } from '../daemon/journal/journal';
import { CursorStore } from '../daemon/cursor-store';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from './fixtures/test-server';
import { now, submitAgentRun, terminalBytes, waitForConclusion } from './fixtures/agent-run';
import { startRealCloud } from './fixtures/real-cloud';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const fn of cleanup.reverse()) await fn(); cleanup.length = 0; });
async function config(serverUrl: string): Promise<DaemonConfig> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'byok-terminal-boundaries-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return { serverUrl, productId: 'terminal-boundaries', productName: 'Terminal boundaries',
    localAgentRelease: { version: '0.0.0-test' },
    storeDir: path.join(root, 'store'), storage: { journal: { maxRecordBytes: 2048 } } };
}
/** Access tokens live only in the daemon's memory (#2045): the test exchanges its own from the stored enrollment. */
async function deviceToken(cfg: DaemonConfig): Promise<string> {
  const auth = new AuthManager({ serverUrl: cfg.serverUrl, store: createTestDeviceStore(cfg.storeDir!, undefined, cfg.productId) });
  await auth.loadExisting();
  try {
    return await auth.getValidAccessToken();
  } finally {
    await auth.stop();
  }
}
async function post(url: string, token: string, envelope: Envelope) {
  const response = await fetch(`${url}/byok/messages`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ messages: [envelope] }) });
  expect(response.status).toBe(200);
  const body = await response.json() as { accepted: number };
  expect(body.accepted).toBe(1);
}
/** The offer as the device receives it. */
async function polledOffer(url: string, token: string) {
  const response = await fetch(`${url}/byok/events?cursor=0`, { headers: { authorization: `Bearer ${token}` } });
  const { events } = await response.json() as { events: unknown[] };
  const envelope = decodeEnvelope(JSON.stringify(events[0]));
  if (envelope.type !== 'task.offer' || envelope.seq === undefined) throw new Error(`the first message is ${envelope.type}, not an offer`);
  return { envelope, seq: envelope.seq };
}

describe('terminal durability and actual harness boundaries', () => {
  it('R1: retries the original decline after SQLite rollback even when admission becomes available', async () => {
    const server = await TestServer.start({ retainUnackedLongPoll: true }); cleanup.push(() => server.close());
    const cfg = await config(server.url);
    const adapter = new StubRuntimeAdapter();
    let available = false;
    vi.spyOn(adapter, 'detect').mockImplementation(async () => available
      ? { kind: 'available', version: '0.0.0' } : { kind: 'not-found' });
    let fail = true;
    const journal = openJournalWithFaultsForTests({ storeDir: cfg.storeDir! }, { faults: { onStep(step) {
      if (step === 'terminal:before-commit' && fail) throw new Error('injected EIO before commit');
    } } });
    const candidates: LocalTerminalRecord[] = [];
    const write = journal.recordTerminal.bind(journal);
    vi.spyOn(journal, 'recordTerminal').mockImplementation(async record => { candidates.push(record); return write(record); });
    const daemon = createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(), agentEgress: FRESH_DAEMON_EGRESS,  ...cfg, storage: { ...cfg.storage, scratchRoot: testScratchRoot() } }, [adapter], { journal, longPoll: { retryDelayMs: 10, idleDelayMs: 10 } });
    cleanup.push(async () => { fail = false; await daemon.stop(); await journal.close(); });
    await daemon.pair('pairing-code');
    const record = (await createTestDeviceStore(cfg.storeDir!, undefined, cfg.productId).credentials.read())!;
    await daemon.start();
    const identity = { tenantId: record.tenantId, deviceId: record.deviceId, productId: cfg.productId };
    const seq = server.nextSeq();
    const offer = createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(),  instruction: 'run once', ...FRESH_OFFER }, { taskId: 'pending-decline', seq });
    server.send(offer);
    await vi.waitFor(() => expect(candidates.length).toBeGreaterThan(0));
    expect((await journal.readTask('pending-decline', identity))?.localState).toBe('received');
    const first = candidates[0]!.bytes;
    expect(decodeEnvelope(first).type).toBe('task.decline');
    available = true;
    const previousWrites = candidates.length;
    server.send(offer);
    await vi.waitFor(() => expect(candidates.length).toBeGreaterThan(previousWrites));
    expect(adapter.startCalls).toHaveLength(0);
    expect(await new CursorStore(cfg.storeDir!).load(server.url, record.deviceId)).toBe(0);
    fail = false; server.send(offer);
    const terminal = await server.waitFor(e => e.type === 'task.decline');
    expect(encodeEnvelope(terminal)).toBe(first);
    await vi.waitFor(async () => {
      server.send(offer); // Retry after any still-in-flight failed delivery settles.
      expect(await new CursorStore(cfg.storeDir!).load(server.url, record.deviceId)).toBe(seq);
    });
    expect(candidates.every(candidate => candidate.bytes === first)).toBe(true);
    expect(adapter.startCalls).toHaveLength(0);
  });

  it('R1: sends a terminal whose commit failed during stop after the next start in the same process', async () => {
    const server = await TestServer.start(); cleanup.push(() => server.close());
    const cfg = await config(server.url);
    const adapter = new StubRuntimeAdapter();
    let fail = false;
    const journal = openJournalWithFaultsForTests({ storeDir: cfg.storeDir! }, { faults: { onStep(step) {
      if (step === 'terminal:before-commit' && fail) throw new Error('injected EIO before commit');
    } } });
    const candidates: LocalTerminalRecord[] = [];
    const write = journal.recordTerminal.bind(journal);
    vi.spyOn(journal, 'recordTerminal').mockImplementation(async record => { candidates.push(record); return write(record); });
    const daemon = createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(), agentEgress: FRESH_DAEMON_EGRESS,  ...cfg, storage: { ...cfg.storage, scratchRoot: testScratchRoot() } }, [adapter], { journal, longPoll: { retryDelayMs: 10, idleDelayMs: 10 } });
    cleanup.push(async () => { fail = false; await daemon.stop().catch(() => undefined); await journal.close(); });
    await daemon.pair('pairing-code');
    await daemon.start();
    const taskId = 'queued-past-stop';
    server.send(createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(),  instruction: 'run once', ...FRESH_OFFER }, { taskId, seq: server.nextSeq() }));
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
    fail = true;
    adapter.sessions[0]!.emit({ type: 'progress', text: 'the real result' });
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(candidates.some(record => record.taskId === taskId)).toBe(true));
    const stopError = await daemon.stop().then(() => undefined, (error: unknown) => error);
    expect(stopError).toBeDefined();
    expect(daemon.status().pendingTerminalCommits).toBe(1);

    fail = false;
    await daemon.start();
    await vi.waitFor(() => expect(daemon.status().pendingTerminalCommits).toBe(0), { timeout: 4000 });
    const isTerminal = (e: Envelope) => e.task_id === taskId && ['task.complete', 'task.fail', 'task.decline', 'task.cancelled'].includes(e.type);
    const terminal = await server.waitFor(isTerminal);
    expect(terminal.payload).toMatchObject({ summary: 'the real result' });
    expect(server.received.filter(isTerminal).map(e => e.type)).toEqual(['task.complete']);
  });

  for (const explicit of [false, true]) {
    for (const claimed of [false, true]) {
      it(`R2: SQLite recovery custom explicit=${explicit} cloudClaimed=${claimed}`, async () => {
        const cloud = await startRealCloud({ productId: 'terminal-boundaries' }); cleanup.push(() => cloud.close());
        const cfg = await config(cloud.url);
        const adapter = new StubRuntimeAdapter('acme-harness');
        const daemon = createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },  ...cfg, storage: { ...cfg.storage, scratchRoot: testScratchRoot() } }, [adapter]); cleanup.push(() => daemon.stop());
        const pairing = await cloud.createPairingCode();
        await daemon.pair(pairing.code);
        const device = (await createTestDeviceStore(cfg.storeDir!, undefined, cfg.productId).credentials.read())!;
        const accessToken = await deviceToken(cfg);
        await post(cloud.url, accessToken, createEnvelope('conn.hello', {
          deviceId: device.deviceId, productId: cfg.productId, protocolVersions: [VERSION],
          capabilities: ['custom-harness', 'agent-home-contract'], harnesses: [{ id: 'acme-harness', capabilities: { ...adapter.descriptor.capabilities, selectionModes: ['device-default'], effort: false } }],
        }));
        // Never run, only recovered from the crash image: the offer names the harness or lets the device pick.
        const agentRef = freshTestAgentRef();
        const { run, attempt: taskId } = await submitAgentRun(cloud, {
          deviceId: device.deviceId, instruction: 'interrupted', agentRef, session: { mode: 'resume', sessionRef: 'interrupted-session' },
          target: explicit ? { lane: 'harness', harnessId: 'acme-harness', selection: { mode: 'device-default' } } : { lane: 'auto' },
        });
        const offer = await polledOffer(cloud.url, accessToken);
        const journal = new SqliteLocalTaskJournal({ storeDir: cfg.storeDir! });
        const bytes = encodeEnvelope(offer.envelope);
        await journal.appendEnvelope({ identity: { tenantId: device.tenantId, productId: cfg.productId, deviceId: device.deviceId },
          taskId, envelopeId: offer.envelope.id, seq: offer.seq, bytes, bytesHash: journalHash(bytes),
          opensTask: true, receivedAt: new Date().toISOString() });
        await journal.recordAdmission({ taskId, admitted: true, claimedRuntime: 'acme-harness', decidedAt: new Date().toISOString() });
        if (claimed) await post(cloud.url, accessToken, createEnvelope('task.claim', { deviceId: device.deviceId, executor: { id: 'acme-harness' }, agentRef }, { taskId }));
        await journal.close(); // Persisted crash image; no graceful task finalization.
        await daemon.start();
        expect(await waitForConclusion(cloud, run, 4000)).toEqual({ kind: 'failed', reason: 'interrupted' });
        const terminal = decodeEnvelope((await terminalBytes(cloud, taskId))!);
        expect(terminal.payload).toMatchObject({ reason: 'daemon_interrupted', executor: { id: 'acme-harness' }, retryable: false,
          recovery: { kind: 'daemon_interrupted', offerId: offer.envelope.id } });
        // An unclaimed recovery settles the attempt without making its harness the executor.
        expect((await cloud.runs.attempt(cloud.tenant, taskId))?.phase).toMatchObject({
          phase: 'settled', settlement: { by: 'installation', executor: claimed ? 'acme-harness' : null, report: { kind: 'interrupted' } },
        });
        expect(adapter.startCalls).toHaveLength(0);
      });
    }
  }
  it('R3: oversized custom terminal accepted by the Host', async () => {
    const cloud = await startRealCloud({ productId: 'terminal-boundaries' }); cleanup.push(() => cloud.close());
    const cfg = await config(cloud.url);
    const adapter = new StubRuntimeAdapter('acme-harness');
    const daemon = createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },  ...cfg, storage: { ...cfg.storage, scratchRoot: testScratchRoot() } }, [adapter]); cleanup.push(() => daemon.stop());
    const device = await daemon.pair((await cloud.createPairingCode()).code); await daemon.start();
    await vi.waitFor(async () => expect((await cloud.app.listDevices(cloud.tenant))[0]?.harnesses?.[0]?.id).toBe('acme-harness'));
    const { run, attempt } = await submitAgentRun(cloud, { deviceId: device.deviceId, instruction: 'large result', harness: 'acme-harness' });
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
    adapter.sessions[0]!.emit({ type: 'progress', text: 'x'.repeat(8192) });
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    expect(await waitForConclusion(cloud, run, 4000)).toEqual({ kind: 'failed', reason: 'terminal_result_too_large' });
    expect(decodeEnvelope((await terminalBytes(cloud, attempt))!).payload).toMatchObject({ reason: 'terminal_result_too_large', retryable: false, executor: { id: 'acme-harness' } });
    expect(adapter.startCalls).toHaveLength(1);
  });
});

it('R1/R6: committed decline settles its failed receipt after cancellation filters the offer', async () => {
  const cloud = await startRealCloud({ productId: 'terminal-boundaries', eventsPageLimit: 2, longPollHoldMs: 20, rereadMs: 5 });
  cleanup.push(() => cloud.close());
  const cfg = await config(cloud.url);
  const adapter = new StubRuntimeAdapter();
  let available = false, fail = true;
  vi.spyOn(adapter, 'detect').mockImplementation(async () => available ? { kind: 'available', version: '0.0.0' } : { kind: 'not-found' });
  const journal = openJournalWithFaultsForTests({ storeDir: cfg.storeDir! }, { faults: { onStep(step) {
    if (step === 'terminal:before-commit' && fail) throw new Error('injected EIO');
  } } });
  const candidates: LocalTerminalRecord[] = [];
  const recordTerminal = journal.recordTerminal.bind(journal);
  vi.spyOn(journal, 'recordTerminal').mockImplementation(async record => { candidates.push(record); return recordTerminal(record); });
  const daemon = createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },  ...cfg, storage: { ...cfg.storage, scratchRoot: testScratchRoot() } }, [adapter], { journal, longPoll: { retryDelayMs: 5, idleDelayMs: 5 } });
  cleanup.push(async () => { fail = false; await daemon.stop(); await journal.close(); });
  const device = await daemon.pair((await cloud.createPairingCode()).code);
  // Both offers precede the daemon's first poll, so the capability snapshot fresh Agent admission reads is posted by hand.
  await post(cloud.url, await deviceToken(cfg), createEnvelope('conn.hello', {
    deviceId: device.deviceId, productId: cfg.productId, protocolVersions: [VERSION],
    harnesses: [{ id: 'pi', capabilities: { selectionModes: ['device-default', 'byok-profile'], effort: true } }, { id: 'claude', capabilities: { selectionModes: ['device-default', 'subscription'], effort: true } }, { id: 'codex', capabilities: { selectionModes: ['device-default', 'subscription'], effort: true } }],
    capabilities: ['agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session', 'terminal-projection-selection'],
  }));
  const a = await submitAgentRun(cloud, { deviceId: device.deviceId, instruction: 'declined while temporarily unavailable' });
  const b = await submitAgentRun(cloud, { deviceId: device.deviceId, instruction: 'second offer' });
  await daemon.start();
  await vi.waitFor(() => expect(candidates.some(record => record.taskId === a.attempt)).toBe(true));
  const first = candidates.find(record => record.taskId === a.attempt)!.bytes;
  await cloud.runs.cancel(cloud.tenant, a.run, 'filter failed offer', now());
  available = true;
  expect(await new CursorStore(cfg.storeDir!).load(cloud.url, device.deviceId)).toBe(0);
  fail = false;
  await vi.waitFor(async () => expect(await new CursorStore(cfg.storeDir!).load(cloud.url, device.deviceId)).toBe(3), { timeout: 3500 });
  expect(await terminalBytes(cloud, a.attempt)).toBe(first);
  expect(candidates.filter(record => record.taskId === a.attempt).every(record => record.bytes === first)).toBe(true);
  expect(adapter.startCalls).toHaveLength(0);
  expect(await waitForConclusion(cloud, b.run)).toMatchObject({ kind: 'declined' });
});
