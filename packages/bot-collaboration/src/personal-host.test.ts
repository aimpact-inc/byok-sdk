import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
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
import { filePortStore, openPersonalHost, PersonalHostPairingError, personalHostPaths, type PersonalHost } from '../../../examples/desktop-bot-app/src/host/personal-host';

// #3323 R2: the headless Personal Host on Linux, with a stub runtime. One Bot Turn, one approval, a restart that reads
// the work back, a routine whose one slot schedules one occurrence across restarts and a redelivered wake, and no
// child process left after close.

const roots: string[] = [];
const hosts = new Set<PersonalHost>();
afterEach(async () => {
  for (const host of hosts) await host.close();
  hosts.clear();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** Live child processes of this test worker (`pgrep -P`, Linux and macOS). Windows has no such listing here. */
function children(): string[] {
  if (process.platform === 'win32') return [];
  try {
    return execFileSync('pgrep', ['-l', '-P', String(process.pid)], { encoding: 'utf8' })
      .split('\n').map(line => line.trim()).filter(line => line !== '');
  } catch { return []; }
}

const providers = testProviderOptions().providers!;

/** The stub `pi` runtime with reader resource folders, so a work thread gets a provider through the daemon's own access. */
class ReaderStubAdapter extends ResultStubAdapter {
  override readonly descriptor = freezeRuntimeAdapterDescriptor(stubRuntimeDescriptor);
}
const action = { action: 'send_message', summary: 'Send', draft: { text: 'hello' } };

async function scenario() {
  const root = await mkdtemp(path.join(tmpdir(), 'ph-'));
  roots.push(root);
  const credentials = new InMemoryDeviceCredentialBackend();
  let clock = Date.now();
  let adapter = new ReaderStubAdapter();
  let connector: SettlingConnector | undefined;
  const open = async () => {
    adapter = new ReaderStubAdapter();
    const host = await openPersonalHost({
      productId: 'personal-host-test', productName: 'Personal Host', releaseVersion: '0.0.0-test',
      storageRoot: root, adapters: [adapter], agentEgress: { policy }, deviceCredentials: credentials,
      daemonRuntime: { longPoll: { retryDelayMs: 20, idleDelayMs: 10 } },
      server: { longPollHoldMs: 100 },
      bot: ({ deviceId, bot }) => {
        connector = settlingConnector(bot, card => ({ ok: true, externalId: card.id }));
        return { providers, botId: 'main', execution: template(deviceId), connector, dreaming: false, now: () => clock };
      },
    });
    hosts.add(host);
    return host;
  };
  const close = async (host: PersonalHost) => { await host.close(); hosts.delete(host); };
  const finish = async (host: PersonalHost, id: string, outcome: unknown = {}) => {
    await vi.waitFor(async () => {
      const intent = host.bot.core.intent(id);
      if (!intent || !adapter.sessions.has(intent.taskId)) await host.bot.drain();
      const attempt = intent ? await host.server.tasks.attempt(intent.taskId) : undefined;
      expect(intent && adapter.sessions.has(intent.taskId), JSON.stringify({ id, turn: host.bot.snapshot().turns[id], intent: !!intent, status: attempt?.status, cause: attempt?.terminalCause })).toBe(true);
    }, { timeout: 10_000 });
    await adapter.sessions.get(host.bot.core.intent(id)!.taskId)!.finish(outcome);
    await vi.waitFor(async () => { await host.bot.drain(); expect(host.bot.snapshot().turns[id]?.status, JSON.stringify(host.bot.snapshot().turns[id])).toBe('succeeded'); }, { timeout: 10_000 });
  };
  return { root, credentials, open, close, finish, at: (now: number) => { clock = now; }, now: () => clock, connector: () => connector! };
}

it('runs a Bot Turn, an approval, a restart readback and one routine occurrence, and leaves no process', async () => {
  const before = children();
  const run = await scenario();
  let host = await run.open();
  const firstDevice = host.deviceId;
  expect(new URL(host.serverUrl).hostname).toBe('127.0.0.1');
  // Windows keeps no POSIX mode bits; elsewhere the Host directory is the owner's alone.
  if (process.platform !== 'win32') expect((await stat(host.paths.hostDir)).mode & 0o777).toBe(0o700);

  // A Bot Turn that proposes an external action: K8 stages a card for the owner.
  const threadId = await host.bot.openThread('main', { requestId: 'work', title: 'Work' });
  const root = await host.bot.input('draft', 'Prepare a message', { threadId });
  await run.finish(host, root, { confirmable_action: [action] });
  const card = Object.values(host.bot.snapshot().cards)[0]!;
  expect(card).toMatchObject({ state: 'pending' });

  // The approval: the owner confirms, the product connector runs it and settles.
  await host.bot.decide(card.id, 'confirmed');
  await run.connector().idle();
  await vi.waitFor(() => expect(host.bot.snapshot().cards[card.id]).toMatchObject({ conclusion: 'succeeded', result: { externalId: card.id } }));
  // K8 reports the settlement to the thread as an action_result Turn (the stub runtime cannot resume a session, so the
  // test does not run it).
  expect(Object.values(host.bot.snapshot().turns).some(turn => turn.source === 'action_result')).toBe(true);

  // A routine, created by a Main Bot outcome.
  host.ledger.transaction(s => { stateOf(s.application).team.bots.main!.autonomy = 'auto'; });
  const schedule = { minute: 0, hour: (new Date(run.now()).getUTCHours() + 12) % 24, tz: 'UTC' };
  const plan = await host.bot.input('plan', 'Plan a routine', { threadId: host.bot.mainThreadId() });
  await run.finish(host, plan, { create_routine: [{ localId: 'new_routine_1', schedule, prompt: 'Daily report' }] });
  const routineId = hash([taskId(plan, 0), 'create_routine', 0]);
  const reserved = async (h: PersonalHost) => (await h.server.wakes.pending()).filter(wake => wake.dedupKey.startsWith(`${routineId}:`));
  await vi.waitFor(async () => expect(await reserved(host)).toHaveLength(1));

  // Restart: the same device, the settled card and the routine read back, still one reservation.
  await run.close(host);
  host = await run.open();
  expect(host.deviceId).toBe(firstDevice);
  expect(host.bot.snapshot().cards[card.id]).toMatchObject({ conclusion: 'succeeded', result: { externalId: card.id } });
  expect(host.bot.snapshot().turns[root]).toMatchObject({ status: 'succeeded' });
  expect(host.bot.routines('main').map(routine => routine.id)).toEqual([routineId]);
  expect(await reserved(host)).toHaveLength(1);

  // The slot comes due: the wake schedules one occurrence. A redelivery after another restart adds none.
  const next = host.ledger.snapshot().routines[hash(routineId)]!.next!;
  run.at(next.availableAt);
  const wake = { wakeId: `delivery:${next.dedupKey}`, dedupKey: next.dedupKey, availableAt: next.availableAt, deliveredAt: next.availableAt, delivery: 1 };
  await host.bot.consume(wake, new AbortController().signal);
  const occurrences = (h: PersonalHost) => Object.values(h.ledger.snapshot().occurrences).filter(row => row.routineId === routineId);
  expect(occurrences(host)).toHaveLength(1);
  await run.close(host);
  host = await run.open();
  await host.bot.consume({ ...wake, delivery: 2 }, new AbortController().signal);
  expect(occurrences(host)).toHaveLength(1);
  const routineTurn = Object.values(host.bot.snapshot().turns).filter(turn => turn.source === 'routine');
  expect(routineTurn).toHaveLength(1);

  await run.close(host);
  await vi.waitFor(() => expect(children()).toEqual(before), { timeout: 5_000 });
}, 120_000);

it('stops with a pairing refusal when the stored enrollment lost its credential, and leaves the port free', async () => {
  const run = await scenario();
  const host = await run.open();
  await run.close(host);
  // A fresh credential store: the daemon's stored device record has no OS credential any more.
  const lost = await openPersonalHost({
    productId: 'personal-host-test', productName: 'Personal Host', releaseVersion: '0.0.0-test',
    storageRoot: run.root, adapters: [new ResultStubAdapter()], agentEgress: { policy }, deviceCredentials: new InMemoryDeviceCredentialBackend(),
    bot: ({ deviceId }) => ({ providers, botId: 'main', execution: template(deviceId), connector: { start: () => {} }, dreaming: false }),
  }).then(opened => { hosts.add(opened); return undefined; }, (error: unknown) => error);
  expect(lost).toBeInstanceOf(PersonalHostPairingError);
  // Everything it opened is closed: the next open with the right credential reuses the kept port.
  const again = await run.open();
  expect(again.serverUrl).toBe(host.serverUrl);
}, 60_000);

it('uses the custom damaged error factory when the loopback port file is corrupted', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ph-port-'));
  roots.push(root);
  const file = path.join(root, 'loopback-port');
  await writeFile(file, 'not-a-port');
  class CustomPortError extends Error {
    override readonly name = 'CustomPortError';
  }
  const store = filePortStore(file, message => new CustomPortError(message));
  await expect(store.read()).rejects.toThrow(CustomPortError);
  await expect(store.claim(45_678)).rejects.toThrow(CustomPortError);
});

it('wires a default onOutbox that flushes via deliverProjection, retains settled roots, and compacts settled intents', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ph-outbox-'));
  roots.push(root);
  const adapter = new ReaderStubAdapter();
  const delivered: string[] = [];
  const host = await openPersonalHost({
    productId: 'personal-host-outbox', productName: 'Personal Host', releaseVersion: '0.0.0-test',
    storageRoot: root, adapters: [adapter], agentEgress: { policy }, deviceCredentials: new InMemoryDeviceCredentialBackend(),
    daemonRuntime: { longPoll: { retryDelayMs: 20, idleDelayMs: 10 } },
    server: { longPollHoldMs: 100 },
    deliverProjection: id => { delivered.push(id); },
    bot: ({ deviceId }) => ({
      providers, botId: 'main', execution: template(deviceId), connector: { start: () => {} }, dreaming: false,
      contextTurnLimit: 1, handoff: { recentBytes: 0, earlyBytes: 0, totalBytes: 1024 },
    }),
  });
  hosts.add(host);
  const finishTurn = async (key: string) => {
    const id = await host.bot.input(key, `msg-${key}`, { threadId: host.bot.mainThreadId() });
    await vi.waitFor(async () => {
      const intent = host.bot.core.intent(id);
      if (!intent || !adapter.sessions.has(intent.taskId)) await host.bot.drain();
      expect(intent && adapter.sessions.has(intent.taskId)).toBe(true);
    }, { timeout: 10_000 });
    await adapter.sessions.get(host.bot.core.intent(id)!.taskId)!.finish({});
    await vi.waitFor(async () => {
      await host.bot.drain();
      expect(host.bot.snapshot().turns[id]?.status).toBe('succeeded');
    }, { timeout: 10_000 });
    return id;
  };
  const first = await finishTurn('k1');
  await vi.waitFor(() => {
    expect(delivered).toContain(`bot-turn:${first}`);
    expect(host.ledger.snapshot().intents[hash(first)]).toBeUndefined();
  }, { timeout: 10_000 });
  const second = await finishTurn('k2');
  await vi.waitFor(() => {
    expect(delivered).toContain(`bot-turn:${second}`);
    expect(host.ledger.snapshot().intents[hash(second)]).toBeUndefined();
    expect(host.bot.snapshot().turns[first]).toBeUndefined();
  }, { timeout: 10_000 });
}, 60_000);

it('preserves caller-supplied onOutbox without invoking deliverProjection', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ph-custom-outbox-'));
  roots.push(root);
  const adapter = new ReaderStubAdapter();
  const deliverProjection = vi.fn();
  const customOnOutbox = vi.fn(async () => {});
  const host = await openPersonalHost({
    productId: 'personal-host-custom-outbox', productName: 'Personal Host', releaseVersion: '0.0.0-test',
    storageRoot: root, adapters: [adapter], agentEgress: { policy }, deviceCredentials: new InMemoryDeviceCredentialBackend(),
    daemonRuntime: { longPoll: { retryDelayMs: 20, idleDelayMs: 10 } },
    server: { longPollHoldMs: 100 },
    deliverProjection,
    bot: ({ deviceId }) => ({
      providers, botId: 'main', execution: template(deviceId), connector: { start: () => {} }, dreaming: false,
      onOutbox: customOnOutbox,
    }),
  });
  hosts.add(host);
  const id = await host.bot.input('k1', 'hello', { threadId: host.bot.mainThreadId() });
  await vi.waitFor(async () => {
    const intent = host.bot.core.intent(id);
    if (!intent || !adapter.sessions.has(intent.taskId)) await host.bot.drain();
    expect(intent && adapter.sessions.has(intent.taskId)).toBe(true);
  }, { timeout: 10_000 });
  await adapter.sessions.get(host.bot.core.intent(id)!.taskId)!.finish({});
  await vi.waitFor(async () => {
    await host.bot.drain();
    expect(host.bot.snapshot().turns[id]?.status).toBe('succeeded');
    expect(customOnOutbox).toHaveBeenCalled();
  }, { timeout: 10_000 });
  expect(deliverProjection).not.toHaveBeenCalled();
  expect(host.ledger.snapshot().intents[hash(id)]).toBeDefined();
}, 60_000);

it('keeps projections pending and skips compaction across restarts when neither deliverProjection nor onOutbox is provided', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ph-no-outbox-'));
  roots.push(root);
  const credentials = new InMemoryDeviceCredentialBackend();
  let adapter = new ReaderStubAdapter();
  const open = async () => {
    adapter = new ReaderStubAdapter();
    const host = await openPersonalHost({
      productId: 'personal-host-no-outbox', productName: 'Personal Host', releaseVersion: '0.0.0-test',
      storageRoot: root, adapters: [adapter], agentEgress: { policy }, deviceCredentials: credentials,
      daemonRuntime: { longPoll: { retryDelayMs: 20, idleDelayMs: 10 } },
      server: { longPollHoldMs: 100 },
      bot: ({ deviceId }) => ({ providers, botId: 'main', execution: template(deviceId), connector: { start: () => {} }, dreaming: false }),
    });
    hosts.add(host);
    return host;
  };
  let host = await open();
  const id = await host.bot.input('k1', 'keep pending', { threadId: host.bot.mainThreadId() });
  await vi.waitFor(async () => {
    const intent = host.bot.core.intent(id);
    if (!intent || !adapter.sessions.has(intent.taskId)) await host.bot.drain();
    expect(intent && adapter.sessions.has(intent.taskId)).toBe(true);
  }, { timeout: 10_000 });
  await adapter.sessions.get(host.bot.core.intent(id)!.taskId)!.finish({});
  await vi.waitFor(async () => {
    await host.bot.drain();
    expect(host.bot.snapshot().turns[id]?.status).toBe('succeeded');
  }, { timeout: 10_000 });

  await host.close();
  hosts.delete(host);
  host = await open();
  expect(host.ledger.snapshot().intents[hash(id)]).toBeDefined();
  expect(Object.values(host.ledger.snapshot().outbox).some(row => row.kind === 'projection' && row.id === `bot-turn:${id}`)).toBe(true);
  const delivered: string[] = [];
  await host.bot.core.flushProjections(async projId => { delivered.push(projId); });
  expect(delivered).toContain(`bot-turn:${id}`);
}, 60_000);

it('persists device credentials across restarts with an explicit filePath and rejects a missing file', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ph-file-cred-'));
  roots.push(root);
  const filePath = path.join(root, 'creds', 'device-credentials.json');
  const openWithFile = (target: string) => openPersonalHost({
    productId: 'personal-host-file-cred-test', productName: 'Personal Host', releaseVersion: '0.0.0-test',
    storageRoot: root, adapters: [new ResultStubAdapter()], agentEgress: { policy },
    daemon: { deviceCredentials: { filePath: target } },
    bot: ({ deviceId }) => ({ providers, botId: 'main', execution: template(deviceId), connector: { start: () => {} }, dreaming: false }),
  });

  const first = await openWithFile(filePath);
  hosts.add(first);
  const firstDevice = first.deviceId;
  if (process.platform !== 'win32') expect((await stat(filePath)).mode & 0o777).toBe(0o600);
  await first.close();
  hosts.delete(first);

  const missing = await openWithFile(path.join(root, 'creds', 'missing.json')).then(
    opened => { hosts.add(opened); return undefined; },
    (error: unknown) => error,
  );
  expect(missing).toBeInstanceOf(PersonalHostPairingError);

  const second = await openWithFile(filePath);
  hosts.add(second);
  expect(second.deviceId).toBe(firstDevice);
  await second.close();
  hosts.delete(second);
}, 60_000);

it.skipIf(process.platform === 'win32')('defaults to paths.deviceCredentials on linux when no credential backend or config is supplied', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'ph-linux-default-'));
  roots.push(root);
  const realPlatform = process.platform;
  // Linux runs with no spy. On macOS, keep the real platform only for path-mutation-gate
  // because Linux abstract Unix domain sockets fail with EINVAL.
  const platformSpy = realPlatform === 'linux'
    ? undefined
    : vi.spyOn(process, 'platform', 'get').mockImplementation(() =>
        new Error().stack?.includes('path-mutation-gate') ? realPlatform : 'linux',
      );
  const openDefault = () => openPersonalHost({
    productId: 'personal-host-linux-default-test', productName: 'Personal Host', releaseVersion: '0.0.0-test',
    storageRoot: root, adapters: [new ResultStubAdapter()], agentEgress: { policy },
    bot: ({ deviceId }) => ({ providers, botId: 'main', execution: template(deviceId), connector: { start: () => {} }, dreaming: false }),
  });
  try {
    const paths = personalHostPaths(root);
    expect(paths.deviceCredentials).toBe(path.join(paths.hostDir, 'device-credentials.json'));
    const first = await openDefault();
    hosts.add(first);
    const firstDevice = first.deviceId;
    expect(first.paths.deviceCredentials).toBe(paths.deviceCredentials);
    if (realPlatform !== 'win32') expect((await stat(paths.deviceCredentials)).mode & 0o777).toBe(0o600);
    await first.close();
    hosts.delete(first);

    const second = await openDefault();
    hosts.add(second);
    expect(second.deviceId).toBe(firstDevice);
    await second.close();
    hosts.delete(second);
  } finally {
    platformSpy?.mockRestore();
  }
}, 60_000);
