import { chmod, cp, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { freezeRuntimeAdapterDescriptor } from '@byok-sdk/runtime';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { stubRuntimeDescriptor } from '@byok-sdk/runtime/testing';
import { taskId } from '@byok-sdk/host';
import { hash } from '@byok-sdk/kernel';
import { policy, template } from './k4-fixtures.test-support';
import { testProviderOptions } from './provider-options.test-support';
import { ResultStubAdapter } from './l-test-host.test-support';
import { settlingConnector, type SettlingConnector } from './card-connector.test-support';
import { stateOf } from './model';
import {
  openPersonalHost,
  personalHostPaths,
  PersonalHostPairingError,
  type PersonalHost,
  type PersonalHostOptions,
} from '../../../examples/desktop-bot-app/src/host/personal-host';

const roots: string[] = [];
const hosts = new Set<PersonalHost>();
afterEach(async () => {
  for (const host of hosts) await host.close();
  hosts.clear();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const providers = testProviderOptions().providers!;

class ReaderStubAdapter extends ResultStubAdapter {
  override readonly descriptor = freezeRuntimeAdapterDescriptor(stubRuntimeDescriptor);
}

function vacuumInto(sourcePath: string, destinationPath: string): void {
  const db = new DatabaseSync(sourcePath);
  try {
    db.exec(`VACUUM INTO '${destinationPath.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
}

async function openTestHost(
  storageRoot: string,
  credentials: InMemoryDeviceCredentialBackend | undefined,
  options: { now?: () => number; routes?: PersonalHostOptions['routes']; daemon?: PersonalHostOptions['daemon'] } = {},
) {
  const adapter = new ReaderStubAdapter();
  let connector: SettlingConnector | undefined;
  const host = await openPersonalHost({
    productId: 'personal-host-ops-test',
    productName: 'Personal Host Ops',
    releaseVersion: '0.0.0-test',
    storageRoot,
    adapters: [adapter],
    agentEgress: { policy },
    ...(credentials === undefined ? {} : { deviceCredentials: credentials }),
    ...(options.daemon === undefined ? {} : { daemon: options.daemon }),
    daemonRuntime: { longPoll: { retryDelayMs: 20, idleDelayMs: 10 } },
    server: { longPollHoldMs: 100 },
    ...(options.routes ? { routes: options.routes } : {}),
    bot: ({ deviceId, bot }) => {
      connector = settlingConnector(bot, card => ({ ok: true, externalId: card.id }));
      return { providers, botId: 'main', execution: template(deviceId), connector, dreaming: false, now: options.now };
    },
  });
  hosts.add(host);
  const finish = async (id: string, outcome: unknown = {}) => {
    await vi.waitFor(async () => {
      const intent = host.bot.core.intent(id);
      if (!intent || !adapter.sessions.has(intent.taskId)) await host.bot.drain();
      const attempt = intent ? await host.server.tasks.attempt(intent.taskId) : undefined;
      expect(intent && adapter.sessions.has(intent.taskId), JSON.stringify({
        id, turn: host.bot.snapshot().turns[id], intent: !!intent, status: attempt?.status, cause: attempt?.terminalCause,
      })).toBe(true);
    }, { timeout: 10_000 });
    await adapter.sessions.get(host.bot.core.intent(id)!.taskId)!.finish(outcome);
    await vi.waitFor(async () => {
      await host.bot.drain();
      expect(host.bot.snapshot().turns[id]?.status, JSON.stringify(host.bot.snapshot().turns[id])).toBe('succeeded');
    }, { timeout: 10_000 });
  };
  return { host, finish };
}

it('serves a custom /healthz route on loopback, forwards other paths, and stops cleanly on close', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ph-ops-health-'));
  roots.push(root);
  const { host } = await openTestHost(root, new InMemoryDeviceCredentialBackend(), {
    routes: () => request => {
      if (request.method === 'GET' && new URL(request.url).pathname === '/healthz') {
        return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
      }
      return undefined;
    },
  });

  expect(new URL(host.serverUrl).hostname).toBe('127.0.0.1');
  const health = await fetch(`${host.serverUrl}/healthz`);
  expect(health.status).toBe(200);
  expect(health.headers.get('cache-control')).toBe('no-store');
  await expect(health.json()).resolves.toEqual({ ok: true });

  const missing = await fetch(`${host.serverUrl}/does-not-exist`);
  expect(missing.status).toBe(404);

  await host.close();
  await host.close(); // idempotent
  hosts.delete(host);
  await expect(fetch(`${host.serverUrl}/healthz`)).rejects.toThrow();
}, 60_000);

it('backs up SQLite stores with VACUUM INTO and restores identity, Turn snapshot, and routine occurrence into a fresh storageRoot', async () => {
  const sourceRoot = await mkdtemp(path.join(tmpdir(), 'ph-ops-src-'));
  const restoredRoot = await mkdtemp(path.join(tmpdir(), 'ph-ops-dst-'));
  roots.push(sourceRoot, restoredRoot);
  const credentials = new InMemoryDeviceCredentialBackend();
  let clock = Date.now();

  const opened = await openTestHost(sourceRoot, credentials, { now: () => clock });
  const source = opened.host;
  const deviceId = source.deviceId;
  const threadId = await source.bot.openThread('main', { requestId: 'ops-work', title: 'Ops Work' });
  const turnId = await source.bot.input('ops-turn', 'Record work turn', { threadId });
  await opened.finish(turnId, {});

  source.ledger.transaction(s => { stateOf(s.application).team.bots.main!.autonomy = 'auto'; });
  const schedule = { minute: 0, hour: (new Date(clock).getUTCHours() + 12) % 24, tz: 'UTC' };
  const planId = await source.bot.input('ops-plan', 'Plan daily routine', { threadId: source.bot.mainThreadId() });
  await opened.finish(planId, { create_routine: [{ localId: 'new_routine_1', schedule, prompt: 'Daily health report' }] });
  const routineId = hash([taskId(planId, 0), 'create_routine', 0]);
  await vi.waitFor(async () => {
    const pending = (await source.server.wakes.pending()).filter(wake => wake.dedupKey.startsWith(`${routineId}:`));
    expect(pending).toHaveLength(1);
  });

  const next = source.ledger.snapshot().routines[hash(routineId)]!.next!;
  clock = next.availableAt;
  const wake = { wakeId: `delivery:${next.dedupKey}`, dedupKey: next.dedupKey, availableAt: next.availableAt, deliveredAt: next.availableAt, delivery: 1 };
  await source.bot.consume(wake, new AbortController().signal);
  expect(Object.values(source.ledger.snapshot().occurrences).filter(row => row.routineId === routineId)).toHaveLength(1);

  const dstPaths = personalHostPaths(restoredRoot);
  await mkdir(dstPaths.hostDir, { recursive: true, mode: 0o700 });
  await mkdir(dstPaths.storeDir, { recursive: true, mode: 0o700 });

  // k8.sqlite and daemon.db support online VACUUM INTO while the Host is running.
  vacuumInto(source.paths.k8Ledger, dstPaths.k8Ledger);
  vacuumInto(path.join(source.paths.storeDir, 'daemon.db'), path.join(dstPaths.storeDir, 'daemon.db'));

  // server.sqlite uses PRAGMA locking_mode = EXCLUSIVE, so snapshot it after host.close().
  await source.close();
  hosts.delete(source);
  vacuumInto(source.paths.serverDb, dstPaths.serverDb);
  await cp(source.paths.loopbackPort, dstPaths.loopbackPort);
  await cp(path.join(source.paths.storeDir, 'device.json'), path.join(dstPaths.storeDir, 'device.json'));
  await cp(path.join(source.paths.agentHomes, 'agents'), path.join(dstPaths.agentHomes, 'agents'), { recursive: true });

  const reopened = await openTestHost(restoredRoot, credentials, { now: () => clock });
  const restored = reopened.host;
  expect(restored.deviceId).toBe(deviceId);
  expect(restored.serverUrl).toBe(source.serverUrl);
  expect(restored.bot.snapshot().threads[threadId]?.title).toBe('Ops Work');
  expect(restored.bot.snapshot().turns[turnId]).toMatchObject({ status: 'succeeded' });
  expect(restored.bot.routines('main').map(routine => routine.id)).toEqual([routineId]);
  expect(Object.values(restored.ledger.snapshot().occurrences).filter(row => row.routineId === routineId)).toHaveLength(1);
  expect(Object.values(restored.bot.snapshot().turns).filter(turn => turn.source === 'routine')).toHaveLength(1);

  // Redelivering the same wake after restore does not duplicate the single occurrence.
  await restored.bot.consume({ ...wake, delivery: 2 }, new AbortController().signal);
  expect(Object.values(restored.ledger.snapshot().occurrences).filter(row => row.routineId === routineId)).toHaveLength(1);
  expect(Object.values(restored.bot.snapshot().turns).filter(turn => turn.source === 'routine')).toHaveLength(1);
}, 120_000);

it('backs up and restores file-mode device-credentials.json and fails closed when omitted', async () => {
  const sourceRoot = await mkdtemp(path.join(tmpdir(), 'ph-ops-file-src-'));
  const restoredRoot = await mkdtemp(path.join(tmpdir(), 'ph-ops-file-dst-'));
  roots.push(sourceRoot, restoredRoot);
  const srcPaths = personalHostPaths(sourceRoot);
  const dstPaths = personalHostPaths(restoredRoot);

  const opened = await openTestHost(sourceRoot, undefined, {
    daemon: { deviceCredentials: { filePath: srcPaths.deviceCredentials } },
  });
  const source = opened.host;
  const credStat = await stat(source.paths.deviceCredentials);
  expect(credStat.isFile()).toBe(true);
  if (process.platform !== 'win32') {
    expect(credStat.mode & 0o077).toBe(0);
  }

  const deviceId = source.deviceId;
  const serverUrl = source.serverUrl;
  const threadId = await source.bot.openThread('main', { requestId: 'ops-file-work', title: 'Ops File Work' });
  const turnId = await source.bot.input('ops-file-turn', 'Record file-mode turn', { threadId });
  await opened.finish(turnId, {});

  await source.close();
  hosts.delete(source);

  await mkdir(dstPaths.hostDir, { recursive: true, mode: 0o700 });
  await mkdir(dstPaths.storeDir, { recursive: true, mode: 0o700 });
  vacuumInto(srcPaths.k8Ledger, dstPaths.k8Ledger);
  vacuumInto(path.join(srcPaths.storeDir, 'daemon.db'), path.join(dstPaths.storeDir, 'daemon.db'));
  vacuumInto(srcPaths.serverDb, dstPaths.serverDb);
  await cp(srcPaths.loopbackPort, dstPaths.loopbackPort);
  await cp(path.join(srcPaths.storeDir, 'device.json'), path.join(dstPaths.storeDir, 'device.json'));
  await cp(path.join(srcPaths.agentHomes, 'agents'), path.join(dstPaths.agentHomes, 'agents'), { recursive: true });

  const missingCredentialError = await openTestHost(restoredRoot, undefined, {
    daemon: { deviceCredentials: { filePath: dstPaths.deviceCredentials } },
  }).catch((error: unknown) => error);
  expect(missingCredentialError).toBeInstanceOf(PersonalHostPairingError);
  expect(missingCredentialError).toMatchObject({ reason: 're_pair_required' });

  await cp(srcPaths.deviceCredentials, dstPaths.deviceCredentials);
  await chmod(dstPaths.deviceCredentials, 0o600);

  const reopened = await openTestHost(restoredRoot, undefined, {
    daemon: { deviceCredentials: { filePath: dstPaths.deviceCredentials } },
  });
  const restored = reopened.host;
  expect(restored.deviceId).toBe(deviceId);
  expect(restored.serverUrl).toBe(serverUrl);
  expect(restored.bot.snapshot().turns[turnId]).toMatchObject({ status: 'succeeded' });

  // Open a fresh thread because restoring into a different storageRoot path leaves
  // prior reader-session handoff cwds bound to sourceRoot.
  const postThreadId = await restored.bot.openThread('main', { requestId: 'ops-file-post-work', title: 'Ops File Post Work' });
  const postTurnId = await restored.bot.input('ops-file-post-turn', 'Verify post-restore turn', { threadId: postThreadId });
  await reopened.finish(postTurnId, {});
}, 120_000);
