import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentId, installationId } from '@byok-sdk/kernel';
import { Home } from '@byok-sdk/host';
import {
  AGENT_HOME_PROJECTION_STATE_FILE,
  AgentHomeBusyError,
  AgentHomeLayout,
  AgentHomeLeaseManager,
  AgentHomeManager,
  createAgentHomeProjectionConsumer,
} from '../agent-home';
import { type Daemon } from '../daemon/create-daemon';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { CursorStore } from '../daemon/cursor-store';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { now, submitAgentRun, waitForConclusion, waitForPhase } from './fixtures/agent-run';
import { startRealServer, waitForConnected, type RealServerHandle } from './fixtures/real-server';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

const roots: string[] = [];
const daemons: Daemon[] = [];
const servers: RealServerHandle[] = [];
const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-agent-home-projection-'));
  roots.push(root);
  return root;
}

function desired(revision: string, projectionHash = HASH_A, requestId = '00000000-0000-4000-8000-000000000001') {
  return {
    requestId,
    agentRef: { agentId: 'agent-one', profileRevision: revision },
    projectionHash,
    projection: { schemaVersion: 'host.opaque.v1', displayName: `Agent ${revision}` },
  } as const;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(daemons.splice(0).map((daemon) => daemon.stop()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

const AGENT = agentId('agent-one');
/** Gives the device a text for its agent, and returns the agent that an offer names from then on. */
const giveHome = async ({ host }: RealServerHandle, deviceId: string, text: string) => {
  const { home } = await host.runs.giveHome(host.tenant, installationId(deviceId), AGENT, text, now());
  return { agentId: AGENT, profileRevision: String(home.revision) };
};
const readHome = async ({ host }: RealServerHandle, deviceId: string) =>
  (await Home.load(host.runs.store, host.tenant, installationId(deviceId), AGENT))!.home;

/** The projection is the only message that the device ever had, and no run is open. */
async function expectOnlyMessage({ host }: RealServerHandle, deviceId: string): Promise<void> {
  expect(await host.runs.store.delivered(host.tenant, installationId(deviceId))).toBe(1);
  expect(await host.runs.store.deliveries(host.tenant, installationId(deviceId), 1, 1)).toEqual([]);
  expect(await host.runs.store.openRun(host.tenant, installationId(deviceId))).toBeNull();
}

describe('task-free Agent-home projection', () => {
  it('binds the hook to the canonical cwd, initializes once, preserves memory, and fsyncs ordering state', async () => {
    const root = await makeRoot();
    const applied: string[] = [];
    const manager = new AgentHomeManager({
      hostStorageRoot: root,
      projection: createAgentHomeProjectionConsumer(async ({ cwd, projection, projectionHash }) => {
        applied.push(cwd);
        await fs.writeFile(path.join(cwd, 'profile.json'), JSON.stringify({ projection, projectionHash }), 'utf8');
      }),
    });

    await expect(manager.project(desired('1'))).resolves.toBe('applied');
    const home = path.join(await fs.realpath(root), 'agents', 'agent-one');
    expect(applied).toEqual([home]);
    expect(await fs.readFile(path.join(home, 'MEMORY.md'), 'utf8')).toBe('');
    expect((await fs.stat(path.join(home, 'notes'))).isDirectory()).toBe(true);
    await fs.writeFile(path.join(home, 'MEMORY.md'), 'keep me\n', 'utf8');

    await expect(manager.project(desired('1'))).resolves.toBe('idempotent');
    expect(applied).toEqual([home, home]);
    expect(await fs.readFile(path.join(home, 'MEMORY.md'), 'utf8')).toBe('keep me\n');
    const state = JSON.parse(
      await fs.readFile(path.join(home, '.byok', AGENT_HOME_PROJECTION_STATE_FILE), 'utf8'),
    ) as { agentRef: { profileRevision: string }; projectionHash: string };
    expect(state).toMatchObject({ agentRef: { profileRevision: '1' }, projectionHash: HASH_A });
  });

  it('re-applies exact desired state but keeps stale/conflict requests out of the hook', async () => {
    const root = await makeRoot();
    const calls: string[] = [];
    const manager = new AgentHomeManager({
      hostStorageRoot: root,
      projection: createAgentHomeProjectionConsumer(({ projectionHash }) => {
        calls.push(projectionHash);
      }),
    });

    await expect(manager.project(desired('7'))).resolves.toBe('applied');
    await expect(manager.project(desired('7', HASH_A, '00000000-0000-4000-8000-000000000002')))
      .resolves.toBe('idempotent');
    await expect(manager.project(desired('7', HASH_B, '00000000-0000-4000-8000-000000000003')))
      .resolves.toBe('conflict');
    await expect(manager.project(desired('6', HASH_B, '00000000-0000-4000-8000-000000000004')))
      .resolves.toBe('stale');
    await expect(manager.project(desired('8', HASH_B, '00000000-0000-4000-8000-000000000005')))
      .resolves.toBe('applied');
    expect(calls).toEqual([HASH_A, HASH_A, HASH_B]);
  });

  it('orders by (profileRevision, hostRevision) across restarts and in either delivery order', async () => {
    const root = await makeRoot();
    const calls: string[] = [];
    // A new manager per call reads the ordering record back, as after a restart.
    const open = (storageRoot = root) => new AgentHomeManager({
      hostStorageRoot: storageRoot,
      projection: createAgentHomeProjectionConsumer(({ projectionHash }) => { calls.push(projectionHash); }),
    });
    const id = (n: number) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
    const state = async (storageRoot = root) => JSON.parse(await fs.readFile(
      path.join(storageRoot, 'agents', 'agent-one', '.byok', AGENT_HOME_PROJECTION_STATE_FILE), 'utf8',
    )) as Record<string, unknown>;

    await expect(open().project(desired('3', HASH_A, id(1)))).resolves.toBe('applied');
    await expect(open().project({ ...desired('3', HASH_B, id(2)), hostRevision: 0 })).resolves.toBe('conflict');
    await expect(open().project({ ...desired('3', HASH_B, id(3)), hostRevision: 2 })).resolves.toBe('applied');
    expect(await state()).toMatchObject({ projectionHash: HASH_B, hostRevision: 2 });
    await expect(open().project({ ...desired('3', HASH_A, id(4)), hostRevision: 1 })).resolves.toBe('stale');
    await expect(open().project(desired('3', HASH_A, id(5)))).resolves.toBe('stale');
    await expect(open().project({ ...desired('3', HASH_B, id(6)), hostRevision: 2 })).resolves.toBe('idempotent');
    await expect(open().project({ ...desired('3', HASH_A, id(7)), hostRevision: 2 })).resolves.toBe('conflict');
    await expect(open().project({ ...desired('2', HASH_A, id(8)), hostRevision: 9 })).resolves.toBe('stale');
    await expect(open().project(desired('4', HASH_A, id(9)))).resolves.toBe('applied');
    expect(await state()).not.toHaveProperty('hostRevision');
    expect(calls).toEqual([HASH_A, HASH_B, HASH_B, HASH_A]);

    for (const [first, second, outcome] of [[4, 5, 'applied'], [5, 4, 'stale']] as const) {
      const other = await makeRoot();
      await expect(open(other).project({ ...desired('3', HASH_A, id(10)), hostRevision: first })).resolves.toBe('applied');
      await expect(open(other).project({ ...desired('3', HASH_B, id(11)), hostRevision: second })).resolves.toBe(outcome);
      expect(await state(other)).toMatchObject({ hostRevision: 5 });
    }
  });

  it('pre-claims one same-Agent writer while a different Agent remains independent', async () => {
    const root = await makeRoot();
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let entered!: () => void;
    const firstEntered = new Promise<void>((resolve) => { entered = resolve; });
    const manager = new AgentHomeManager({
      hostStorageRoot: root,
      projection: createAgentHomeProjectionConsumer(async ({ agentRef }) => {
        if (agentRef.agentId === 'agent-one') {
          entered();
          await firstBlocked;
        }
      }),
    });

    const first = manager.project(desired('1'));
    await firstEntered;
    await expect(manager.project(desired('2', HASH_B, '00000000-0000-4000-8000-000000000006')))
      .rejects.toBeInstanceOf(AgentHomeBusyError);
    await expect(manager.project({
      ...desired('1', HASH_A, '00000000-0000-4000-8000-000000000007'),
      agentRef: { agentId: 'agent-two', profileRevision: '1' },
    })).resolves.toBe('applied');
    releaseFirst();
    await expect(first).resolves.toBe('applied');
  });

  it('does not publish local ordering state after hook or fsync failure, so redelivery retries', async () => {
    const root = await makeRoot();
    let attempts = 0;
    const manager = new AgentHomeManager({
      hostStorageRoot: root,
      projection: createAgentHomeProjectionConsumer(async ({ cwd }) => {
        attempts += 1;
        if (attempts === 1) throw new Error('host hook failed');
        if (attempts === 2) {
          await fs.mkdir(path.join(cwd, '.byok', AGENT_HOME_PROJECTION_STATE_FILE));
        }
      }),
    });

    await expect(manager.project(desired('1'))).rejects.toThrow('host hook failed');
    await expect(manager.project(desired('1'))).rejects.toThrow(/regular file|directory|rename|EISDIR|EEXIST/);
    const home = path.join(await fs.realpath(root), 'agents', 'agent-one');
    await fs.rm(path.join(home, '.byok', AGENT_HOME_PROJECTION_STATE_FILE), { recursive: true });
    await expect(manager.project(desired('1'))).resolves.toBe('applied');
    expect(attempts).toBe(3);
  });

  it('waits for a finishing execution to release the home and refuses a live writer', async () => {
    const productId = 'agent-home-projection-finalization';
    const real = await startRealServer({ productId, longPollHoldMs: 100 });
    servers.push(real);
    const storeDir = await makeRoot();
    const hostStorageRoot = await makeRoot();
    const apply = vi.fn();
    const adapter = new StubRuntimeAdapter();
    const daemon = createTestDaemonWithAdapters({ storage: { scratchRoot: testScratchRoot() },
      localAgentRelease: { version: '0.0.0-test' },
      productName: 'Test', productId, serverUrl: real.url, storeDir,
      agentHome: { hostStorageRoot, projection: createAgentHomeProjectionConsumer(apply) },
      agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
    }, [adapter], { longPoll: { retryDelayMs: 20, idleDelayMs: 20 } });
    daemons.push(daemon);
    const { deviceId } = await daemon.pair((await real.createPairingCode()).code);
    await daemon.start();
    await vi.waitFor(() => expect(daemon.status().lifecycle).toEqual({ phase: 'running', connection: 'open' }));

    const { promise: releaseGate, resolve: releaseHome } = Promise.withResolvers<void>();
    const releaseEntered = vi.fn();
    const acquire = AgentHomeLeaseManager.prototype.acquire;
    vi.spyOn(AgentHomeLeaseManager.prototype, 'acquire').mockImplementationOnce(async function (this: AgentHomeLeaseManager, resolution) {
      const lease = await acquire.call(this, resolution);
      return { ...lease, release: async () => { releaseEntered(); await releaseGate; await lease.release(); } };
    });
    const canonicalHome = vi.spyOn(AgentHomeLayout.prototype, 'canonicalHomePath');
    const project = vi.spyOn(AgentHomeManager.prototype, 'project');
    let finishing: Awaited<ReturnType<typeof giveHome>>;
    try {
      const { run, attempt } = await submitAgentRun(real.host, { deviceId, instruction: 'Finish', agentRef: desired('1').agentRef });
      await waitForPhase(real.host, attempt, 'running');
      adapter.sessions[0]!.emit({ type: 'turn_end' });
      expect(await waitForConclusion(real.host, run)).toMatchObject({ kind: 'completed' });
      await vi.waitFor(() => expect(releaseEntered).toHaveBeenCalled());

      finishing = await giveHome(real, deviceId, 'finishing');
      // Observe admission while the base lease is still held. Include the acquire
      // path so a missing wait is observed as an early projection attempt.
      await vi.waitFor(() => expect(canonicalHome.mock.calls.some(([ref], index) =>
        ref.profileRevision === finishing.profileRevision && canonicalHome.mock.settledResults[index]?.type === 'fulfilled')
        || project.mock.calls.length > 0).toBe(true));
      expect(project).not.toHaveBeenCalled();
    } finally {
      releaseHome();
    }
    await vi.waitFor(async () => expect((await readHome(real, deviceId)).isThere).toBe(true));
    expect(apply).toHaveBeenCalledTimes(1);

    const live = await submitAgentRun(real.host, { deviceId, instruction: 'Stay live', agentRef: finishing });
    await waitForPhase(real.host, live.attempt, 'running');
    const { profileRevision } = await giveHome(real, deviceId, 'live');
    const attemptIndex = await vi.waitFor(() => {
      const index = project.mock.calls.findIndex(([payload]) => payload.agentRef.profileRevision === profileRevision);
      expect(index).toBeGreaterThanOrEqual(0);
      return index;
    });
    await expect(project.mock.results[attemptIndex]!.value).rejects.toBeInstanceOf(AgentHomeBusyError);
    expect((await readHome(real, deviceId)).waitsSince).not.toBeNull();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  // Step 4 regression: a rejected completion must leave the kernel ack behind
  // so a fresh daemon can consume the same projection row.
  it('keeps the mailbox cursor behind exact completion and redelivers after daemon restart without starting a runtime', async () => {
    const real = await startRealServer({ productId: 'agent-home-projection-test', longPollHoldMs: 200 });
    servers.push(real);
    const storeDir = await makeRoot();
    const hostStorageRoot = await makeRoot();
    const hookCwds: string[] = [];
    const projection = createAgentHomeProjectionConsumer(({ cwd }) => {
      hookCwds.push(cwd);
    });
    const adapterA = new StubRuntimeAdapter();
    const daemonA = createTestDaemonWithAdapters({ storage: { scratchRoot: testScratchRoot() },
      localAgentRelease: { version: '0.0.0-test' },
      productName: 'Test',
      productId: 'agent-home-projection-test',
      serverUrl: real.url,
      storeDir,
      agentHome: { hostStorageRoot, projection },
    }, [adapterA], {
      longPoll: { retryDelayMs: 20, idleDelayMs: 20 },
    });
    daemons.push(daemonA);
    const pairing = await real.createPairingCode();
    const record = await daemonA.pair(pairing.code);
    const nativeFetch = globalThis.fetch;
    let rejectedCompletions = 0;
    let deliveredProjection = false;
    let pollBlocked = false;
    let blockedPollAborted = false;
    const interceptedFetch: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes('/byok/agent-home-projections/')) {
        rejectedCompletions += 1;
        return new Response(JSON.stringify({ error: 'injected completion failure' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (new URL(url).pathname === '/byok/events') {
        // Install before start so even the first held poll crosses this barrier.
        // After the only mailbox row is delivered, park the next poll until stop;
        // retry/idle timing can no longer create a second attempt on daemon A.
        if (deliveredProjection) {
          const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
          if (!signal) throw new Error('Expected abortable events poll');
          return new Promise<Response>((_resolve, reject) => {
            const onAbort = () => {
              signal.removeEventListener('abort', onAbort);
              blockedPollAborted = true;
              reject(new DOMException('Test poll stopped', 'AbortError'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
            pollBlocked = true;
            if (signal.aborted) onAbort();
          });
        }
        const response = await nativeFetch(input, init);
        const page = await response.clone().json() as { events: unknown[] };
        if (page.events.length > 0) deliveredProjection = true;
        return response;
      }
      return nativeFetch(input, init);
    };
    vi.stubGlobal('fetch', interceptedFetch);
    await daemonA.start();
    // Ask only after the first real poll, and as soon as the Host knows what the device can do.
    await waitForConnected(real, record.deviceId);

    await vi.waitFor(() => giveHome(real, record.deviceId, 'who you are'), { timeout: 5_000, interval: 20 });
    await vi.waitFor(() => {
      expect(rejectedCompletions).toBe(1);
      expect(pollBlocked).toBe(true);
    });
    expect(hookCwds).toHaveLength(1);
    expect((await readHome(real, record.deviceId)).waitsSince).not.toBeNull();
    await expect(new CursorStore(storeDir).load(real.url, record.deviceId)).resolves.toBe(0);
    expect(adapterA.sessions).toHaveLength(0);
    await expectOnlyMessage(real, record.deviceId);

    await daemonA.stop();
    expect(blockedPollAborted).toBe(true);
    daemons.splice(daemons.indexOf(daemonA), 1);
    vi.unstubAllGlobals();
    const adapterB = new StubRuntimeAdapter();
    const daemonB = createTestDaemonWithAdapters({ storage: { scratchRoot: testScratchRoot() },
      localAgentRelease: { version: '0.0.0-test' },
      productName: 'Test',
      productId: 'agent-home-projection-test',
      serverUrl: real.url,
      storeDir,
      agentHome: { hostStorageRoot, projection },
    }, [adapterB], {
      longPoll: { retryDelayMs: 20, idleDelayMs: 20 },
    });
    daemons.push(daemonB);
    await daemonB.start();

    await vi.waitFor(async () => {
      expect((await readHome(real, record.deviceId)).isThere).toBe(true);
    }, { timeout: 10_000 });
    await vi.waitFor(async () => {
      // This task-free projection is the kernel mailbox's first and only row;
      // the successful retry acknowledges that same seq rather than minting
      // a second delivery position.
      expect(await new CursorStore(storeDir).load(real.url, record.deviceId)).toBe(1);
    }, { timeout: 10_000 });
    expect(hookCwds).toHaveLength(2);
    expect(hookCwds[0]).toBe(path.join(await fs.realpath(hostStorageRoot), 'agents', 'agent-one'));
    expect(adapterB.sessions).toHaveLength(0);
    await expectOnlyMessage(real, record.deviceId);
  }, 15_000);
});
