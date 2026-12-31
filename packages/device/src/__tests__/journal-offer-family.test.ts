import { testAgentHomeConfig } from './fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { type Envelope, VERSION, encodeEnvelope } from '@byok-sdk/wire';
import { EnvelopeSchema, MESSAGE_TYPES } from '@byok-sdk/wire/internal';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHomeManager } from '../agent-home';
import { AgentSessionHandoffStore } from '../daemon/agent-session-handoff-store';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { type Daemon, type DaemonConfig } from '../daemon/create-daemon';
import { CursorStore } from '../daemon/cursor-store';
import { JOURNAL_DB_FILENAME, DEFAULT_JOURNAL_BUSY_TIMEOUT_MS } from '../daemon/journal/sqlite-journal';
import { openJournalDatabase } from '@byok-sdk/store/sqlite';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from './fixtures/test-server';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

// Independent completeness oracle: the declared wire family is one type, and
// the cases below are the variants its payload can take. Payloads still pass
// the real EnvelopeSchema.
const offerTypes = MESSAGE_TYPES.filter((type) => type.startsWith('task.offer'));
const agentRef = { agentId: 'journal-family-agent', profileRevision: 'r1' };
const RESUME = { mode: 'resume', sessionRef: 'resume-session' } as const;
const SEALING = { scopeId: 'journal-family-scope', epoch: 1, categories: ['task-output'] } as const;
const PREPARED_AGENT_MEMORY = 'none';

interface OfferCase {
  readonly name: string;
  readonly payload: Record<string, unknown>;
  /** The fixture's daemon declines this variant instead of starting it. */
  readonly declined: boolean;
}

/**
 * One case per variant of the old offer family: resume (the old
 * `task.offer_for_agent`), resume with egress, fresh, prepared, and the three
 * sealed forms (sealed resume, sealed resume with egress, sealed fresh).
 *
 * The declined variants are not a gap in the journal contract; they ARE the
 * journal contract for a declined offer, which is why the first test still
 * runs for every one of them: the durable `journal_task` row and the
 * redelivery absorption are what an acknowledged offer owes regardless of
 * whether it was admitted. The second test needs a started task to interrupt,
 * so it enumerates the rest.
 *
 * - resume names a toolset this device has not configured. The daemon does not
 *   advertise `toolset-selection`, so the advertised-flag check declines it
 *   `offer_capability_missing` before any adapter is picked.
 * - prepared names a preparation record on a daemon configured with no
 *   `inputPreparation` section at all. The daemon does not advertise
 *   `agent-input-preparation-v9`, so the advertised-flag check declines it
 *   `offer_capability_missing` before any adapter is picked.
 * - Each sealed variant (#654) seals only the task output here, so its
 *   instruction stays plaintext; this daemon does not advertise
 *   `sealed-content-v2`, so the advertised-flag check declines it through
 *   the sealed decline path (the closed code `sealed_key_unavailable` only
 *   to a server that accepts it).
 */
const offerCases: readonly OfferCase[] = [
  { name: 'resume', payload: { instruction: 'journal lifecycle', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef, session: RESUME, requiredToolsets: ['test-missing'] }, declined: true },
  { name: 'resume+egress', payload: { instruction: 'journal lifecycle', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef, session: RESUME, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY }, declined: false },
  { name: 'fresh', payload: { instruction: 'journal lifecycle', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef, session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY }, declined: false },
  {
    // The one offer that carries no instruction: the request is already inside
    // the frozen envelope the referenced record retained.
    name: 'prepared',
    payload: {
      target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef, session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      agentMemory: PREPARED_AGENT_MEMORY,
      preparation: { reference: 'journal-family-record', requestDigest: 'journal-family-request-digest' },
    },
    declined: true,
  },
  { name: 'sealed resume', payload: { instruction: 'journal lifecycle', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef, session: RESUME, sealing: SEALING }, declined: true },
  { name: 'sealed resume+egress', payload: { instruction: 'journal lifecycle', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef, session: RESUME, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY, sealing: SEALING }, declined: true },
  { name: 'sealed fresh', payload: { instruction: 'journal lifecycle', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef, session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY, sealing: SEALING }, declined: true },
];

/**
 * Observation budget for this file's eventual-state polls: the durable cursor
 * and journal rows they read back are written by the daemon's own inbound
 * chain, which has to complete a long-poll cycle (`idleDelayMs` default
 * 250ms), a real SQLite admission and a cursor save before the polled-for
 * value can exist. `vi.waitFor`'s own default budget is 1000ms, which is a
 * vitest default, not a latency contract this file states or tests.
 *
 * This constant widens the TEST's observation window for those polls. It is
 * not evidence about production timing and it is not a fix for any production
 * timing behaviour: nothing here asserts that the daemon must reach the polled
 * state within any particular wall-clock bound, and no production default
 * changes with it. A poll whose state never arrives still fails, inside this
 * budget and well inside the suite's 10s `testTimeout`.
 */
const EVENTUAL_STATE_BUDGET_MS = 4_000;

let daemon: Daemon | undefined;
let server: TestServer;
let root: string;

afterEach(async () => {
  await daemon?.stop(); daemon = undefined;
  await server?.close();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

function rows(storeDir: string, sql: string): Record<string, unknown>[] {
  const db = openJournalDatabase(path.join(storeDir, JOURNAL_DB_FILENAME), DEFAULT_JOURNAL_BUSY_TIMEOUT_MS);
  try { return db.prepare(sql).all() as Record<string, unknown>[]; }
  finally { db.close(); }
}

async function setup(offerCase: OfferCase) {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-147-'));
  server = await TestServer.start();
  const storeDir = path.join(root, 'store');
  const hostStorageRoot = path.join(root, 'home');
  const config: DaemonConfig = {
    localAgentRelease: { version: '0.0.0-test' }, productName: 'Journal test', productId: 'journal-test',
    serverUrl: server.url, storeDir,
    agentHome: { hostStorageRoot },
    agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
  };
  if (offerCase.payload.session === RESUME) {
    const manager = new AgentHomeManager({ hostStorageRoot });
    const binding = await manager.prepare(agentRef);
    try {
      await new AgentSessionHandoffStore().record({ agentRef, taskId: 'prior-task', sessionRef: 'resume-session', runtimeId: 'pi', cwd: binding.resolution.canonicalHome, leaseId: 'prior-lease' });
    } finally { await binding.lease.release(); }
  }
  const adapter = new StubRuntimeAdapter('pi');
  daemon = createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(),  storage: { scratchRoot: testScratchRoot() }, ...(config) }, [adapter]);
  const device = await daemon.pair('pair-code');
  await daemon.start();
  const seq = server.nextSeq();
  const envelope: Envelope = EnvelopeSchema.parse({ v: VERSION, id: randomUUID(), ts: new Date().toISOString(), type: 'task.offer', task_id: 'task-147', seq, payload: offerCase.payload });
  server.send(envelope);
  await vi.waitFor(async () => expect(await new CursorStore(storeDir).load(server.url, device.deviceId)).toBe(seq), EVENTUAL_STATE_BUDGET_MS);
  return { config, adapter, storeDir, envelope, device };
}

describe('issue #147 protocol offer family through real hosted SQLite journal', () => {
  it('declares one offer type, so the cases below are the variants of its payload', () => {
    expect(offerTypes).toEqual(['task.offer']);
  });

  it.each(offerCases)('$name task.offer has one durable journal_task at cursor acknowledgement and absorbs redelivery', async (offerCase) => {
    const { storeDir, envelope, adapter, device } = await setup(offerCase);
    expect(rows(storeDir, 'SELECT task_id FROM journal_task')).toEqual([{ task_id: 'task-147' }]);
    server.send(envelope);
    // A later acknowledged frame proves the duplicate has passed the ordered inbound chain.
    const laterSeq = server.nextSeq();
    server.send({ ...envelope, id: randomUUID(), seq: laterSeq });
    await vi.waitFor(async () => expect(await new CursorStore(storeDir).load(server.url, device.deviceId)).toBe(laterSeq), EVENTUAL_STATE_BUDGET_MS);
    await vi.waitFor(() => expect(rows(storeDir, 'SELECT count(*) AS n FROM journal_envelope WHERE task_id IS NOT NULL')[0]?.n).toBe(2), EVENTUAL_STATE_BUDGET_MS);
    expect(rows(storeDir, 'SELECT task_id FROM journal_task')).toHaveLength(1);
    expect(adapter.startCalls).toHaveLength(offerCase.declined ? 0 : 1);
  });

  it.each(offerCases.filter((offerCase) => !offerCase.declined))('$name task.offer records the exact interrupted terminal before transport confirmation on restart', async (offerCase) => {
    const { config, adapter, storeDir } = await setup(offerCase);
    await server.waitFor((e) => e.type === 'task.started' && e.task_id === 'task-147');
    expect(rows(storeDir, 'SELECT task_id, recovery_marker FROM journal_task')).toEqual([{ task_id: 'task-147', recovery_marker: null }]);
    // Capture a real SQLite-consistent crash boundary after ack and before terminal.
    // Graceful stop would create a terminal; restore this snapshot to exercise
    // startup against exactly the acknowledged, unfinished state instead.
    const snapshot = path.join(root, 'interrupted.db');
    const db = openJournalDatabase(path.join(storeDir, JOURNAL_DB_FILENAME), DEFAULT_JOURNAL_BUSY_TIMEOUT_MS);
    try { db.prepare('VACUUM INTO ?').run(snapshot); } finally { db.close(); }
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await server.waitFor((e) => e.type === 'task.complete' && e.task_id === 'task-147');
    expect(rows(storeDir, 'SELECT task_id, terminal_type FROM journal_terminal')).toEqual([{ task_id: 'task-147', terminal_type: 'complete' }]);
    await daemon!.stop(); daemon = undefined;
    await fs.copyFile(snapshot, path.join(storeDir, JOURNAL_DB_FILENAME));
    const restartedAdapter = new StubRuntimeAdapter('pi');
    // Startup queues the recovered terminal before the connection opens, so its
    // POST can be accepted (and confirmed locally) before start() returns. Hold
    // that acceptance so the read below sees the row strictly before confirmation.
    const releaseConfirmation = server.holdNextMessagesResponse((event) => event.type === 'task.fail' && event.task_id === 'task-147');
    daemon = createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(),  storage: { scratchRoot: testScratchRoot() }, ...(config) }, [restartedAdapter]);
    await daemon.start();
    const interrupted = await server.waitFor((event) => event.type === 'task.fail' && event.task_id === 'task-147');
    const recovered = rows(storeDir, 'SELECT recovery_marker FROM journal_task');
    expect(recovered).toHaveLength(1);
    expect(JSON.parse(String(recovered[0]!.recovery_marker))).toMatchObject({ disposition: 'interrupted' });
    expect(rows(storeDir, 'SELECT task_id, terminal_type, bytes, payload_hash, truth_state FROM journal_terminal')).toEqual([{
      task_id: 'task-147', terminal_type: 'failed', bytes: encodeEnvelope(interrupted),
      payload_hash: expect.stringMatching(/^sha256:/), truth_state: 'pending',
    }]);
    releaseConfirmation();
    await vi.waitFor(() => expect(rows(storeDir, 'SELECT truth_state FROM journal_terminal')).toEqual([{ truth_state: 'confirmed' }]), EVENTUAL_STATE_BUDGET_MS);
    expect(restartedAdapter.startCalls).toHaveLength(0);
  });
});
