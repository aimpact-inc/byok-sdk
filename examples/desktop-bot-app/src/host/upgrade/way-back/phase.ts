/**
 * One start of the app, in a process of its own: `node phase.mjs <first|watched|watched by hand|updated|back> <folder>`.
 *
 * `run.mjs` builds this file once with the code of 0.57.1 and once with the code of this version, so it uses only what
 * both have: `composeHost`, the methods of the bridge, and the snapshot. It starts a Host and a daemon, so it runs in CI.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { restoreSnapshot, snapshotStores, stampOf } from '../../../recovery/stores.ts';
import type { ProviderConfiguration } from '../../settings/types.ts';
import { DesktopResultRuntime } from '../../../test/result-runtime.test-support.ts';
import { type HostCompositionOptions, composeHost } from '../../compose.ts';
import { watches } from './watches.ts';
import { BINDING, FakeWorker, PRODUCT, WATCH } from './worker.ts';

const OLD_VERSION = '0.57.1';
const BOT = { id: 'writer', name: 'Writer', role: 'Writes', persona: 'Be short.', model: 'claude' } as const;
/** It has the watch, and nobody talks to it. */
const WATCHER = { id: WATCH.botId, name: 'Watcher', role: 'Watches', persona: 'Be awake.', model: 'claude' } as const;
/** The app has another model than the first Bot, and one is off. */
const SETTINGS = {
  coordinator: 'claude',
  overlays: { codex: { classification: { tier: 'fast', capabilities: ['coding'] } }, 'claude:opus': { enabled: false }, 'codex:astra': { priority: 1 } },
  bots: { [BOT.id]: { coordinator: 'codex', threadModel: { model: 'codex' } } },
} satisfies ProviderConfiguration;

const [phase, root] = process.argv.slice(2);
assert(phase !== undefined && root !== undefined, 'usage: phase.mjs <first|watched|watched by hand|updated|back> <folder>');
const layout = { storeDir: path.join(root, 'sdk'), hostStorageRoot: path.join(root, 'home'), scratchRoot: { path: path.join(root, 'sdk/tmp') } };

type Credentials = NonNullable<HostCompositionOptions['deviceCredentials']>;
interface Slot {
  readonly record?: Awaited<ReturnType<Credentials['read']>>;
  readonly attempt?: Awaited<ReturnType<Credentials['readPairingAttempt']>>;
}
/** Stands for the keychain of the system: it is outside of every folder that an update or the way back moves. */
const keychain = path.join(root, 'keychain.json');
const slot = (): Slot => existsSync(keychain) ? JSON.parse(readFileSync(keychain, 'utf8')) as Slot : {};
const keep = (next: Slot) => { writeFileSync(keychain, JSON.stringify(next), { mode: 0o600 }); };
const deviceCredentials: Credentials = {
  read: async () => slot().record,
  readPairingAttempt: async () => slot().attempt,
  savePairingAttempt: async attempt => { keep({ ...slot(), attempt }); },
  replace: async record => { keep({ record }); },
  clear: async () => {
    const existed = existsSync(keychain);
    rmSync(keychain, { force: true });
    return existed;
  },
};

/** It is outside of the folders of the app too. */
const worker = new FakeWorker(path.join(root, 'worker.json'), BINDING);
worker.listen();

async function until<T>(what: string, look: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (const end = Date.now() + 30_000; Date.now() < end; await sleep(50)) {
    const found = await look();
    if (found !== undefined) return found;
  }
  throw new Error(`Timed out: ${what}`);
}

async function start() {
  const codex = new DesktopResultRuntime('codex'), claude = new DesktopResultRuntime('claude');
  // As the real ones. A hit of a watch starts only on a brain that can switch its own write tools off.
  for (const brain of [codex, claude]) {
    if (typeof brain.descriptor === 'function') {
      const baseDescriptor = brain.descriptor.bind(brain);
      Object.defineProperty(brain, 'descriptor', { value: () => ({ ...baseDescriptor(), coordinator: 'tools-off' }) });
      if ('driverDescriptor' in brain && brain.driverDescriptor && typeof brain.driverDescriptor === 'object') {
        Object.defineProperty(brain, 'driverDescriptor', {
          value: Object.freeze({ ...(brain.driverDescriptor as object), coordinator: 'tools-off' }),
        });
      }
    } else {
      Object.defineProperty(brain, 'descriptor', { value: { ...(brain.descriptor as object), coordinator: 'tools-off' } });
    }
  }
  const host = await composeHost({
    productId: PRODUCT, productName: 'Way back', releaseVersion: '0.0.1', storeDir: layout.storeDir, hostStorageRoot: layout.hostStorageRoot,
    deviceCredentials, adapters: [codex, claude], effectsRunner: { command: process.execPath, args: ['-e', '0'] },
    versionsOn057: [OLD_VERSION], effectsToolsFetch: () => Promise.reject(new Error('This test has no network')), onChanged: () => {}, ...watches,
  });
  await host.daemon.whenOpen({ signal: AbortSignal.timeout(30_000) });
  const { handlers } = host.domains;
  const bots = async () => (await handlers['board.view']({ botId: null, threadId: null })).bots;
  const main = async () => (await until('the Bot is on the board', async () => (await bots()).find(({ id }) => id === BOT.id))).mainThreadId;
  /** The runs of a Bot on both brains. In 0.57 a watch has a thread of its own, which can have another model than the main one. */
  const runsOf = (bot: string) => [codex, claude].flatMap(({ starts, sessions }) => starts
    .filter(({ manifest }) => manifest.agentRef?.agentId === bot).map(start => ({ start, session: sessions.get(start.manifest.taskId) })));
  // The agent of the watch says which values it was told. In 0.57 its main thread then hears of it, which is one more run.
  const heard = new Map<string, Promise<void>>();
  const answers = setInterval(() => {
    for (const { start, session } of runsOf(WATCHER.id)) {
      const { taskId } = start.manifest;
      if (session === undefined || heard.has(taskId)) continue;
      const values = start.kind === 'instruction' ? [...start.instruction.matchAll(/- (\d\.\d+) \(previous check/gu)].map(([, value]) => value) : [];
      heard.set(taskId, session.finish({}, true, `Heard ${values.join(' and ')}`));
    }
  }, 50);
  /** What the owner and the Bot said. */
  const chatOf = async (botId: string, threadId: string) => {
    const { thread } = await handlers['board.view']({ botId, threadId });
    return (thread?.items ?? []).flatMap(item => item.kind === 'input' || item.kind === 'reply' ? [item.text] : []);
  };
  const chat = async () => chatOf(BOT.id, await main());
  const watchRows = async () => (await handlers['watch.view'](undefined))?.watches ?? [];
  return {
    handlers, bots, chat,
    async close(): Promise<void> {
      clearInterval(answers);
      await Promise.all(heard.values());
      await host.close();
    },
    /** The Bot with the watch has worked on what the Worker found, and the Worker need not keep it. */
    async hears(seq: number, value: number): Promise<void> {
      const [watch] = await watchRows();
      assert(watch);
      await until(`the Bot has heard ${value}`, async () => (await chatOf(watch.botId, watch.threadId)).some(text => text.startsWith('Heard') && text.includes(String(value))) || undefined);
      await until(`the Worker may forget the hit ${seq}`, () => worker.acked === seq || undefined);
    },
    async hasSettings(): Promise<void> {
      assert.deepEqual((await handlers['settings.providers'](undefined)).configuration, SETTINGS);
      assert.deepEqual((await watchRows()).map(({ id, version, state }) => ({ id, version, state })), [{ id: WATCH.id, version: WATCH.version, state: 'active' }]);
    },
    /** The owner writes, the agent answers, and the answer is in the chat. */
    async turn(text: string): Promise<void> {
      const before = runsOf(BOT.id).length;
      await handlers['thread.send']({ actionId: `send ${text}`, botId: BOT.id, threadId: await main(), text });
      const { start, session } = await until(`the agent starts with "${text}"`, () => {
        const next = runsOf(BOT.id)[before];
        return next?.session && { start: next.start, session: next.session };
      });
      // The owner gave this Bot another model than the app has.
      assert.equal(Reflect.get(start.manifest, phase === 'updated' ? 'brainId' : 'runtimeId'), 'codex');
      await session.finish({}, true, `Answer to ${text}`);
      await until(`the answer to "${text}"`, async () => (await chat()).includes(`Answer to ${text}`) || undefined);
    },
    async edit(persona: string): Promise<void> {
      assert.equal(await handlers['bot.save']({ ...BOT, persona }), null);
    },
  };
}

const said = (...texts: readonly string[]) => texts.flatMap(text => [text, `Answer to ${text}`]);

switch (phase) {
  // 0.57.1: a user works with it. Then `add-watch-0.57.1.mjs` makes the watch.
  case 'first': {
    const app = await start();
    await app.handlers['settings.setProviders']({ configuration: SETTINGS });
    for (const bot of [BOT, WATCHER]) assert.equal(await app.handlers['bot.save']({ ...bot, autonomy: 'auto' }), null);
    await app.turn('First');
    await app.close();
    break;
  }
  // The watch finds something. The updater makes the snapshot after the Host has stopped, and an installation by hand makes none.
  case 'watched':
  case 'watched by hand': {
    worker.hit(1, WATCH.id, WATCH.version, 1.21);
    const app = await start();
    await app.hasSettings();
    await app.hears(1, 1.21);
    await app.close();
    if (phase === 'watched') await snapshotStores(layout, OLD_VERSION);
    break;
  }
  // This version takes the data over, works, and changes the Bot and the settings.
  case 'updated': {
    worker.hit(2, WATCH.id, WATCH.version, 1.22);
    const app = await start();
    const bot = (await app.bots()).find(({ id }) => id === BOT.id);
    assert.deepEqual([bot?.name, bot?.persona], [BOT.name, BOT.persona]);
    assert.deepEqual(await app.chat(), []);
    await app.hasSettings();
    await app.hears(2, 1.22);
    await app.turn('Second');
    await app.edit('Be long.');
    await app.handlers['settings.setProviders']({ configuration: { coordinator: 'codex' } });
    await app.turn('Third');
    await app.close();
    break;
  }
  // 0.57.1 again: it refuses the new store, and the button of its panel brings its own data back.
  case 'back': {
    worker.hit(3, WATCH.id, WATCH.version, 1.23);
    await assert.rejects(composeAndClose(), { name: 'HostStoreRefusedError' });
    await restoreSnapshot(layout, OLD_VERSION, stampOf(new Date()));
    const app = await start();
    assert.equal((await app.bots()).find(({ id }) => id === BOT.id)?.persona, BOT.persona);
    assert.deepEqual(await app.chat(), said('First'));
    await app.hasSettings();
    // The Worker has forgotten the second hit, which 0.57.1 never saw.
    await app.hears(3, 1.23);
    await app.turn('Fourth');
    // The home of the Agent is not in the snapshot, so the new version left its mark there.
    await app.edit('Be exact.');
    await app.turn('Fifth');
    assert.deepEqual(await app.chat(), said('First', 'Fourth', 'Fifth'));
    await app.close();
    break;
  }
  default: throw new Error(`Unknown phase ${phase}`);
}
console.log(`${phase}: ok`);

async function composeAndClose(): Promise<void> {
  await (await start()).close();
}
