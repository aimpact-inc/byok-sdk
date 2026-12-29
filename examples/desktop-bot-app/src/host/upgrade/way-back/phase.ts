/**
 * One start of the app, in a process of its own: `node phase.mjs <first|first by hand|updated|back> <folder>`.
 *
 * `run.mjs` builds this file once with the code of 0.57.1 and once with the code of this version, so it uses only what
 * both have: `composeHost`, the methods of the bridge, and the snapshot. It starts a Host and a daemon, so it runs in CI.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { restoreSnapshot, snapshotStores, stampOf } from '../../../recovery/stores.ts';
import { DesktopResultRuntime } from '../../../test/result-runtime.test-support.ts';
import { type HostCompositionOptions, composeHost } from '../../compose.ts';

const OLD_VERSION = '0.57.1';
const BOT = { id: 'writer', name: 'Writer', role: 'Writes', persona: 'Be short.', model: 'codex' } as const;

const [phase, root] = process.argv.slice(2);
assert(phase !== undefined && root !== undefined, 'usage: phase.mjs <first|first by hand|updated|back> <folder>');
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

async function until<T>(what: string, look: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (const end = Date.now() + 30_000; Date.now() < end; await sleep(50)) {
    const found = await look();
    if (found !== undefined) return found;
  }
  throw new Error(`Timed out: ${what}`);
}

async function start() {
  const runtime = new DesktopResultRuntime(BOT.model);
  const host = await composeHost({
    productId: 'byok-way-back', productName: 'Way back', releaseVersion: '0.0.1', storeDir: layout.storeDir, hostStorageRoot: layout.hostStorageRoot,
    deviceCredentials, adapters: [runtime], effectsRunner: { command: process.execPath, args: ['-e', '0'] },
    versionsOn057: [OLD_VERSION], effectsToolsFetch: () => Promise.reject(new Error('This test has no network')), onChanged: () => {},
  });
  await host.daemon.whenOpen({ signal: AbortSignal.timeout(30_000) });
  const { handlers } = host.domains;
  const bots = async () => (await handlers['board.view']({ botId: null, threadId: null })).bots;
  const main = async () => (await until('the Bot is on the board', async () => (await bots()).find(({ id }) => id === BOT.id))).mainThreadId;
  /** What the owner and the Bot said. */
  const chat = async () => {
    const { thread } = await handlers['board.view']({ botId: BOT.id, threadId: await main() });
    return (thread?.items ?? []).flatMap(item => item.kind === 'input' || item.kind === 'reply' ? [item.text] : []);
  };
  return {
    handlers, bots, chat, close: () => host.close(),
    /** The owner writes, the agent answers, and the answer is in the chat. */
    async turn(text: string): Promise<void> {
      const before = runtime.starts.length;
      await handlers['thread.send']({ actionId: `send ${text}`, botId: BOT.id, threadId: await main(), text });
      const session = await until(`the agent starts with "${text}"`, () => {
        const next = runtime.starts[before];
        return next && runtime.sessions.get(next.manifest.taskId);
      });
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
  // 0.57.1: a user works with it, and its updater makes the snapshot after the Host has stopped. An installation by hand makes none.
  case 'first':
  case 'first by hand': {
    const app = await start();
    await app.handlers['settings.setProviders']({
      configuration: { coordinator: BOT.model, overlays: { [BOT.model]: { classification: { tier: 'fast', capabilities: ['coding'] } } } },
    });
    assert.equal(await app.handlers['bot.save']({ ...BOT, autonomy: 'auto' }), null);
    await app.turn('First');
    await app.close();
    if (phase === 'first') await snapshotStores(layout, OLD_VERSION);
    break;
  }
  // This version takes the data over, works, and changes the Bot.
  case 'updated': {
    const app = await start();
    assert.deepEqual((await app.bots()).map(({ id, name, persona }) => ({ id, name, persona })), [{ id: BOT.id, name: BOT.name, persona: BOT.persona }]);
    assert.deepEqual(await app.chat(), []);
    await app.turn('Second');
    await app.edit('Be long.');
    await app.turn('Third');
    await app.close();
    break;
  }
  // 0.57.1 again: it refuses the new store, and the button of its panel brings its own data back.
  case 'back': {
    await assert.rejects(composeAndClose(), { name: 'HostStoreRefusedError' });
    await restoreSnapshot(layout, OLD_VERSION, stampOf(new Date()));
    const app = await start();
    assert.deepEqual((await app.bots()).map(({ persona }) => persona), [BOT.persona]);
    assert.deepEqual(await app.chat(), said('First'));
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
