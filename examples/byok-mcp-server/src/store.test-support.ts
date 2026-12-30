// Test-only: the store and the runs of a Host over one SQLite file, without its HTTP side and its timer.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runs, type Work, createWebCrypto } from '@byok-sdk/host';
import { attemptId, digest, executor, installationId, runId, tenantId } from '@byok-sdk/kernel';
import type { RunStore } from '@byok-sdk/store';
import { composeFacadeStores } from '@byok-sdk/store/sqlite';
import type { AgentRef, HostOfferPlainPayload } from '@byok-sdk/wire';
import { runtimeTarget } from './model';

export const TENANT = tenantId('product:mcp-test');
/** The Agent that `tasks.dispatch` test keys run their tasks as. */
export const AGENT: Readonly<AgentRef> = { agentId: 'main', profileRevision: '1' };
/** The device capabilities that a fresh task needs. */
export const AGENT_EXECUTION_CAPABILITIES = ['agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session'];
export const policy: HostOfferPlainPayload['egressPolicy'] = {
  policyRevision: 'mcp-test-v1', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262_144 },
  reliable: { maxPendingEventsPerAgent: 16, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 16_384 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
};

/** Plain work for a device. */
export const workFor = (deviceId: string) => (taskId: string): Work => ({
  run: runId(taskId), installation: installationId(deviceId), home: { access: 'writer' }, wait: 60_000n, retry: { delays: [], failures: false },
  offer: { target: runtimeTarget('pi'), session: { mode: 'fresh' }, instruction: 'test instruction', agentRef: AGENT, egressPolicy: policy, terminalProjection: { mode: 'none' } },
});

/** A new directory for the file of a Host. */
export function newDirectory(cleanup: Array<() => void | Promise<void>>): string {
  const root = mkdtempSync(join(tmpdir(), 'mcp-')); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Opens the file as a Host does. `wrap` stands between the runs and their store. */
export async function openStore(path: string, wrap: (store: RunStore) => RunStore = store => store) {
  const opened = composeFacadeStores({ tenant: TENANT, storage: { kind: 'sqlite', path }, crypto: createWebCrypto(),
    maxBlobSizeBytes: 1024 * 1024, presenceTtlMs: 60_000, onRateLimited: () => undefined });
  const { devices, agentMessageDraft: drafts } = opened.cloud;
  const runs = new Runs(wrap(opened.runs), { devices, drafts, board: opened.core.board });
  for (const deviceId of ['dev-a', 'dev-b'].map(installationId)) {
    if (await devices.get(TENANT, deviceId)) continue;
    await devices.register(TENANT, { productId: 'mcp-test', deviceId, deviceName: deviceId, devicePublicKey: `${deviceId}-key`,
      proofKeyId: `${deviceId}-proof`, proofKeyEpoch: 1, expectedDeviceDigest: null });
    await devices.recordCapabilities(TENANT, { deviceId, capabilities: AGENT_EXECUTION_CAPABILITIES,
      harnesses: [{ id: 'pi', capabilities: { selectionModes: ['device-default'], effort: false, steer: false, resume: false, approvalInteractive: false } }] });
  }
  const pi = executor('pi');
  return {
    host: { tenant: TENANT, runs }, devices, close: () => opened.close(),
    /** The device takes the first attempt of a run. */
    claim: (run: string) => runs.report(TENANT, attemptId(`${run}.1`), { type: 'claim', by: installationId('dev-a'), executor: pi }, BigInt(Date.now())),
    /** The device says how the first attempt ended. */
    finish: (run: string, kind: 'completed' | 'cancelled' = 'completed') => runs.report(TENANT, attemptId(`${run}.1`), { type: 'settle', by: installationId('dev-a'),
      executor: pi, report: kind === 'completed' ? { kind, result: digest('sha256:a') } : { kind } }, BigInt(Date.now())),
  };
}
export type OpenStore = Awaited<ReturnType<typeof openStore>>;

type Call = () => Promise<unknown>;
/** A store with `around` in the place of each call. */
export function wrapped(store: RunStore, around: (name: PropertyKey, call: Call) => Promise<unknown>): RunStore {
  return new Proxy(store, {
    get(target, name) {
      const method: unknown = Reflect.get(target, name, target);
      return typeof method === 'function' ? (...args: unknown[]) => around(name, async () => method.apply(target, args)) : method;
    },
  });
}

/**
 * The process stops at one write: just before it, or just after it is stored. From then on nothing of
 * this process works any more.
 */
export function stopping(write: 'commit' | 'writeRows', moment: 'before' | 'after') {
  let armed = false; let stopped = false;
  const stop = () => { stopped = true; throw new Error('The process stopped.'); };
  return {
    arm: () => { armed = true; },
    wrap: (store: RunStore) => wrapped(store, async (name, call) => {
      if (stopped || armed && name === write && moment === 'before') stop();
      const result = await call();
      if (armed && name === write) stop();
      return result;
    }),
  };
}
