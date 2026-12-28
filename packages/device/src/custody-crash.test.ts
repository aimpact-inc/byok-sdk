/**
 * Custody crash safety, proven with real process death.
 *
 * A child `node` process configures a profile that moves from one vendor
 * (zai, key A) to another (openai, key B) and SIGKILLs itself at each
 * persistence cut point. The parent then reads exactly what the launcher
 * reads — a read-only SQLite store plus the credential store, through
 * `readProviderCustodySnapshot` — and asserts that "old profile + new key" is
 * never readable: the reader either refuses (pending marker) or gets a
 * consistent pair.
 *
 * The credential store is a file-backed test store so a write made by the
 * killed child stays observable, as it would in the OS credential store.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ConfigureArgs, CustodyCutPoint } from './fixtures/custody-child';
import { FileSecretStore } from '../../platform/src/fixtures/file-secret-store';
import { readProviderCustodySnapshot } from '../../cli/src/pi-provider-launcher-core.js';
import { ProviderRegistry, type ProviderConfiguration } from './registry';
import { SqliteProviderProfileStore } from './sqlite-profile-store';
import { isSqliteAvailable } from './sqlite-support';

const KEY_OLD = 'sk-crash-canary-old-1c9e';
const KEY_NEW = 'sk-crash-canary-new-7d42';
const KEY_RECOVERED = 'sk-crash-canary-recovered-3f08';
const PROFILE_REF = 'writer';
const ZAI: ProviderConfiguration = {
  profile_ref: PROFILE_REF, provider_kind: 'zai', adapter: 'openai_compatible', auth_mode: 'bearer',
  base_url: 'https://api.z.ai/api/coding/paas/v4', display_name: 'Z.AI', model: 'glm-5.3-flash', capabilities: [],
};
const OPENAI: ProviderConfiguration = {
  ...ZAI, provider_kind: 'openai', base_url: 'https://api.openai.com/v1', display_name: 'OpenAI', model: 'gpt-5.2',
};
const HOOK = fileURLToPath(new URL('./fixtures/register-ts-hook.mjs', import.meta.url));
const CHILD = fileURLToPath(new URL('./fixtures/custody-child.ts', import.meta.url));
const NODE_ARGS = ['--experimental-strip-types', '--no-warnings', '--import', HOOK, CHILD];

/**
 * The device daemon is a Bun-compiled binary, so the crash and lock suites run
 * the child under Bun too when an interpreter is available. Lookup mirrors the
 * repository bun test gate: `BYOK_REQUIRE_BUN=1` (CI build-test job) turns a
 * missing interpreter into a failure instead of a skip.
 */
function isFile(candidate: string | undefined): candidate is string {
  if (candidate === undefined) return false;
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}
function resolveBun(): string | undefined {
  const explicit = process.env.BYOK_TEST_BUN_BIN;
  if (process.env.BYOK_REQUIRE_BUN === '1' && explicit !== undefined) {
    if (!isFile(explicit)) throw new Error(`BYOK_REQUIRE_BUN=1 and BYOK_TEST_BUN_BIN=${explicit} is missing or not a file`);
    return explicit;
  }
  const found = [explicit, join(os.homedir(), '.local/bin/bun'), join(os.homedir(), '.bun/bin/bun'), '/opt/homebrew/bin/bun', '/usr/local/bin/bun'].find(isFile);
  if (found === undefined && process.env.BYOK_REQUIRE_BUN === '1') throw new Error('BYOK_REQUIRE_BUN=1 but no bun interpreter was found');
  return found;
}
const BUN = resolveBun();
const RUNTIMES: Array<{ name: string; command: string | undefined; args: string[] }> = [
  { name: 'node', command: process.execPath, args: NODE_ARGS },
  { name: 'bun', command: BUN, args: [CHILD] },
];

let directory: string;
let dbPath: string;
let secretPath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'byok-keys-crash-'));
  dbPath = join(directory, 'provider-profile.sqlite');
  secretPath = join(directory, 'credentials.json');
});

afterEach(() => {
  rmSync(directory, { force: true, recursive: true });
});

async function withRegistry<T>(use: (registry: ProviderRegistry) => Promise<T>): Promise<T> {
  const registry = new ProviderRegistry({
    profileStore: new SqliteProviderProfileStore({ path: dbPath }), secretStore: new FileSecretStore(secretPath),
  });
  try { return await use(registry); } finally { await registry.close(); }
}

/** What the launcher can read after the crash: a refusal or a consistent pair. */
async function launcherView(): Promise<{ refused: string } | { vendor: string; key: string | undefined }> {
  const profiles = new SqliteProviderProfileStore({ path: dbPath, readOnly: true });
  try {
    const profile = (await profiles.get(PROFILE_REF))!;
    try {
      const key = await readProviderCustodySnapshot({ profiles, profile, createSecretStore: () => new FileSecretStore(secretPath) });
      return { vendor: profile.provider_kind, key };
    } catch (error) {
      return { refused: (error as { code?: string }).code ?? 'unknown' };
    }
  } finally {
    await profiles.close();
  }
}

for (const runtime of RUNTIMES) {
describe.skipIf(!(isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1') || runtime.command === undefined)(`custody under SIGKILL, child on ${runtime.name}`, () => {
  function runChild(mode: string, args: object): ReturnType<typeof spawnSync> {
    return spawnSync(runtime.command!, [...runtime.args, mode, JSON.stringify(args)], { encoding: 'utf8', timeout: 60_000 });
  }

  const expectations: Record<CustodyCutPoint, 'refused' | 'new'> = {
    'after-pending': 'refused',
    'after-secret-write': 'refused',
    'after-commit': 'new',
  };

  for (const [cutPoint, expected] of Object.entries(expectations) as Array<[CustodyCutPoint, 'refused' | 'new']>) {
    it(`killed ${cutPoint}: never old profile + new key`, async () => {
      await withRegistry((registry) => registry.configure(ZAI, KEY_OLD));
      const args: ConfigureArgs = { dbPath, secretPath, cutPoint, configuration: OPENAI, secret: KEY_NEW };
      const child = runChild('configure', args);
      expect(child.signal, String(child.stderr)).toBe('SIGKILL');

      if (expected === 'new') {
        expect(await launcherView()).toEqual({ vendor: 'openai', key: KEY_NEW });
        return;
      }
      expect(await launcherView()).toEqual({ refused: 'PROVIDER_CONFIGURATION_PENDING' });
      // A restart never resumes or guesses: only a call that supplies a key recovers.
      await withRegistry(async (registry) => {
        await expect(registry.configure(ZAI)).rejects.toMatchObject({ code: 'PROVIDER_CONFIGURATION_PENDING' });
        await registry.replaceSecret(PROFILE_REF, KEY_RECOVERED);
      });
      expect(await launcherView()).toEqual({ vendor: 'zai', key: KEY_RECOVERED });
    });
  }

  it('the configuration lock is cross-process and released by process death', async () => {
    await new SqliteProviderProfileStore({ path: dbPath }).close();
    const holder = spawn(runtime.command!, [...runtime.args, 'hold-lock', JSON.stringify({ dbPath })], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.once('data', (chunk: Buffer) => (String(chunk).includes('locked') ? resolve() : reject(new Error(String(chunk)))));
        holder.once('exit', () => reject(new Error('lock holder exited early')));
      });
      const contender = new SqliteProviderProfileStore({ path: dbPath, configurationLockWaitMs: 200 });
      await expect(contender.acquireConfigurationLock()).rejects.toMatchObject({ code: 'PROVIDER_CONFIGURATION_BUSY' });
      holder.kill('SIGKILL');
      await new Promise((resolve) => holder.once('exit', resolve));
      const lock = await contender.acquireConfigurationLock();
      await lock.release();
      await contender.close();
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
    }
  });
});
}
