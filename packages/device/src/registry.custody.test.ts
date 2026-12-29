import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ByokKeysError } from '@byok-sdk/platform';
import { PI_MODEL_FIXTURE } from '../../runtime/src/fixtures/pi-model-config';
import {
  assertProviderCustodyIdle,
  readProviderCustodySnapshot,
} from '../../cli/src/pi-provider-launcher-core.js';
import { InMemoryProviderProfileStore } from './profile-store';
import { ProviderRegistry, type ProviderConfiguration } from './registry';
import type { CommandRunner } from '@byok-sdk/platform/internal';
import { LinuxSecretServiceSecretStore } from '@byok-sdk/platform/internal';
import { MacOsKeychainSecretStore } from '@byok-sdk/platform/internal';
import { observeProviderCredentials } from './fixtures/observe-provider-credentials';
import { InMemoryKeyStore, type KeyStore } from '@byok-sdk/platform';
import { modelProviderSecretName, type ModelProviderSecretName } from './provider-credential-store';
import { SqliteProviderProfileStore, providerConfigurationLockPath } from './sqlite-profile-store';
import { isSqliteAvailable } from './sqlite-support';

/** An object whose primitive form is a known code, carrying a fake key in its own fields. */
const primitiveCode = () => ({ secret: 'sk-fake', [Symbol.toPrimitive]: () => 'KEYCHAIN_WRITE_FAILED' });

const OLD_KEY = 'sk-registry-custody-old-0a1f';
const NEW_KEY = 'sk-registry-custody-new-9b2e';

const OPENAI: ProviderConfiguration = {
  adapter: 'openai_compatible',
  auth_mode: 'bearer',
  base_url: 'https://api.openai.com/v1',
  capabilities: [],
  display_name: 'OpenAI',
  model: 'gpt-5.2',
  pi_model: PI_MODEL_FIXTURE,
  profile_ref: 'openai',
  provider_kind: 'openai',
};

let directory: string;
let dbPath: string;
let profiles: SqliteProviderProfileStore;
let secrets: InMemoryKeyStore;
let credentials: KeyStore;
let clock: number;

const registry = () => new ProviderRegistry({ now: () => new Date(clock), profileStore: profiles, secretStore: secrets });

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'byok-keys-custody-'));
  dbPath = join(directory, 'provider-profile.sqlite');
  profiles = new SqliteProviderProfileStore({ path: dbPath });
  secrets = new InMemoryKeyStore();
  credentials = observeProviderCredentials(secrets, profiles);
  clock = Date.parse('2026-09-28T05:00:00.000Z');
});

afterEach(async () => {
  await profiles.close();
  rmSync(directory, { force: true, recursive: true });
});

describe.skipIf(!(isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1'))('ProviderRegistry.replaceSecret golden (D4)', () => {
  it('writes only the credential store: profile bytes, revision and hash are unchanged', async () => {
    const configured = await registry().configure(OPENAI, OLD_KEY);
    const profileBefore = await profiles.get('openai');
    clock += 60_000;
    const replaced = await registry().replaceSecret('openai', NEW_KEY);

    expect(replaced.profile_revision).toBe(configured.profile_revision);
    expect(replaced.profile_hash).toBe(configured.profile_hash);
    expect(replaced.updated_at).toBe(configured.updated_at);
    expect(replaced).toEqual({ ...configured, secret_configured: true, configuration_pending: false });
    expect(await profiles.get('openai')).toEqual(profileBefore);
    await expect(credentials.read(modelProviderSecretName('openai'))).resolves.toBe(NEW_KEY);

    const statusText = JSON.stringify({ replaced, list: await registry().list() });
    expect(statusText).not.toContain(OLD_KEY);
    expect(statusText).not.toContain(NEW_KEY);
    await profiles.close();
    for (const suffix of ['', '-wal']) {
      try {
        const bytes = readFileSync(`${dbPath}${suffix}`);
        expect(bytes.includes(Buffer.from(NEW_KEY))).toBe(false);
        expect(bytes.includes(Buffer.from(OLD_KEY))).toBe(false);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    profiles = new SqliteProviderProfileStore({ path: dbPath });
  });

  it('requires an existing authenticating profile and a non-empty secret', async () => {
    await expect(registry().replaceSecret('openai', NEW_KEY)).rejects.toMatchObject({ code: 'PROVIDER_NOT_CONFIGURED' });
    await registry().configure({ ...OPENAI, profile_ref: 'local', provider_kind: 'custom', auth_mode: 'none', base_url: 'http://127.0.0.1:11434/v1' });
    await expect(registry().replaceSecret('local', NEW_KEY)).rejects.toMatchObject({ code: 'PROVIDER_SECRET_NOT_ALLOWED' });
    await registry().configure(OPENAI, OLD_KEY);
    await expect(registry().replaceSecret('openai', '')).rejects.toMatchObject({ code: 'PROVIDER_SECRET_EMPTY' });
    await expect(credentials.read(modelProviderSecretName('openai'))).resolves.toBe(OLD_KEY);
  });

  it('refuses an undefined replacement secret for an unauthenticated profile', async () => {
    await registry().configure({ ...OPENAI, profile_ref: 'local', provider_kind: 'custom', auth_mode: 'none', base_url: 'http://127.0.0.1:11434/v1' });
    await expect(registry().replaceSecret('local', undefined as never)).rejects.toMatchObject({ code: 'PROVIDER_SECRET_NOT_ALLOWED' });
  });

  it('refuses a key no OS store accepts before marking the profile pending (#1946)', async () => {
    await registry().configure(OPENAI, OLD_KEY);
    for (const invalid of [`${NEW_KEY}\n`, 'k'.repeat(2561)]) {
      await expect(registry().replaceSecret('openai', invalid)).rejects.toMatchObject({ code: 'SECRET_VALUE_INVALID' });
    }
    await expect(profiles.getPending('openai')).resolves.toBeUndefined();
    await expect(credentials.read(modelProviderSecretName('openai'))).resolves.toBe(OLD_KEY);
  });

  it('a failed key write or commit restores the previous key and clears its own marker (#1946)', async () => {
    await registry().configure(OPENAI, OLD_KEY);
    const logged = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
    vi.spyOn(credentials, 'write').mockImplementationOnce(async (_name, value) => { throw new Error(`refused ${value}`); });
    const writeError = await registry().replaceSecret('openai', NEW_KEY).catch((error: unknown) => error);
    expect(writeError).toMatchObject({ code: 'PROVIDER_SECRET_STORE_FAILED' });
    expect((writeError as Error).cause).toBeUndefined();
    vi.spyOn(profiles, 'commitCustody').mockRejectedValueOnce(new Error('commit failed'));
    await expect(registry().replaceSecret('openai', NEW_KEY)).rejects.toThrow('commit failed');

    await expect(profiles.getPending('openai')).resolves.toBeUndefined();
    await expect(credentials.read(modelProviderSecretName('openai'))).resolves.toBe(OLD_KEY);
    await expect(registry().resolveDefaultModelProvider()).resolves.toBeDefined();
    const text = JSON.stringify([String(writeError), (writeError as Error).stack, logged.map((spy) => spy.mock.calls)]);
    expect(text).not.toContain(NEW_KEY);
  });

  it('passes on store errors only as a fixed message for a known code (#1946)', async () => {
    await registry().configure(OPENAI, OLD_KEY);
    const echo = (code: unknown, value: unknown) => new ByokKeysError(code as string, `echo ${String(value)} ${OLD_KEY}`);
    const set = credentials.write.bind(secrets);
    // A non-string code whose primitive form is a known code must not pass either.
    const failures: unknown[] = ['KEYCHAIN_WRITE_FAILED', 'STORE_DEFINED_CODE', `SECRET_${NEW_KEY}`, primitiveCode()];
    vi.spyOn(credentials, 'write').mockImplementation(async (name, value) => {
      if (value === NEW_KEY && failures.length > 0) throw echo(failures.shift()!, value);
      return set(name, value);
    });
    const errors = [
      await registry().replaceSecret('openai', NEW_KEY).catch((error: unknown) => error),
      await registry().replaceSecret('openai', NEW_KEY).catch((error: unknown) => error),
      await registry().replaceSecret('openai', NEW_KEY).catch((error: unknown) => error),
      await registry().replaceSecret('openai', NEW_KEY).catch((error: unknown) => error),
    ];
    vi.spyOn(credentials, 'read').mockRejectedValueOnce(echo('KEYCHAIN_UNAVAILABLE', NEW_KEY));
    errors.push(await registry().configure({ ...OPENAI, model: 'gpt-5.2-mini' }).catch((error: unknown) => error));
    expect(errors.map((error) => (error as ByokKeysError).code)).toEqual(['KEYCHAIN_WRITE_FAILED', 'PROVIDER_SECRET_STORE_FAILED', 'PROVIDER_SECRET_STORE_FAILED', 'PROVIDER_SECRET_STORE_FAILED', 'KEYCHAIN_UNAVAILABLE']);
    expect(JSON.stringify(errors)).not.toContain('sk-fake');
    expect((errors[4] as Error).message).toContain('install secret-tool');
    expect(JSON.stringify(errors.map((error) => [(error as Error).message, (error as Error).stack, String((error as Error).cause)]))).not.toMatch(new RegExp(`${OLD_KEY}|${NEW_KEY}`, 'u'));
  });

  it('keeps the marker when the restore fails or the change was already unfinished (#1946)', async () => {
    await registry().configure(OPENAI, OLD_KEY);
    vi.spyOn(credentials, 'write').mockImplementation(async (_name, value) => { throw new Error(`refused ${value}`); });
    const rollbackError = await registry().replaceSecret('openai', NEW_KEY).catch((error: unknown) => error);
    expect(rollbackError).toMatchObject({ code: 'PROVIDER_SECRET_ROLLBACK_FAILED' });
    expect((rollbackError as Error).cause).toBeUndefined();
    expect(`${String(rollbackError)} ${(rollbackError as Error).stack}`).not.toMatch(new RegExp(`${OLD_KEY}|${NEW_KEY}`, 'u'));
    await expect(profiles.getPending('openai')).resolves.toMatchObject({ operation: 'replace_secret' });
    vi.mocked(credentials.write).mockRestore();

    vi.spyOn(profiles, 'commitCustody').mockRejectedValueOnce(new Error('commit failed'));
    await expect(registry().replaceSecret('openai', NEW_KEY)).rejects.toThrow('commit failed');
    await expect(profiles.getPending('openai')).resolves.toBeDefined();
    await expect(credentials.read(modelProviderSecretName('openai'))).resolves.toBe(OLD_KEY);
  });

  it('never overwrites an entry the SDK did not write, even when the commit would fail (#1946)', async () => {
    const entries = new Map<string, string>();
    const commandRunner: CommandRunner = async (_command, args, stdin) => {
      const service = args[args.indexOf('service') + 1]!;
      if (args[0] === 'store') entries.set(service, stdin!);
      if (args[0] === 'clear') entries.delete(service);
      const value = args[0] === 'lookup' ? entries.get(service) : '';
      return { exitCode: value === undefined ? 1 : 0, stdout: value ?? '', stderr: '' };
    };
    const linux = new LinuxSecretServiceSecretStore<ModelProviderSecretName>({ platform: 'linux', commandRunner });
    const subject = new ProviderRegistry({ now: () => new Date(clock), profileStore: profiles, secretStore: linux });
    await subject.configure(OPENAI, OLD_KEY);
    const [service] = [...entries.keys()];
    entries.set(service!, 'sk-foreign-entry');
    vi.spyOn(profiles, 'commitCustody').mockRejectedValue(new Error('commit failed'));

    await expect(subject.replaceSecret('openai', NEW_KEY)).rejects.toMatchObject({ code: 'KEYCHAIN_SECRET_DECODE_FAILED' });
    expect(entries.get(service!)).toBe('sk-foreign-entry');
    await expect(profiles.getPending('openai')).resolves.toBeUndefined();
  });

  it.each(['configure', 'replaceSecret'] as const)('%s refuses a macOS entry the SDK did not write before any custody change; delete never reads it', async (operation) => {
    const entries = new Map<string, string>();
    const calls: string[][] = [];
    const commandRunner: CommandRunner = async (_command, args, stdin) => {
      const argv = args[0] === '-i' ? [...stdin!.matchAll(/"([^"]*)"|(\S+)/gu)].map((match) => match[1] ?? match[2]!) : args;
      calls.push(argv);
      const service = argv[argv.indexOf('-s') + 1]!;
      if (argv[0] === 'add-generic-password') entries.set(service, argv[argv.indexOf('-w') + 1]!);
      if (argv[0] === 'delete-generic-password') return { exitCode: entries.delete(service) ? 0 : 44, stdout: '', stderr: '' };
      const value = argv[0] === 'find-generic-password' ? entries.get(service) : '';
      return { exitCode: value === undefined ? 44 : 0, stdout: value ?? '', stderr: '' };
    };
    const macos = new MacOsKeychainSecretStore<ModelProviderSecretName>({ platform: 'darwin', commandRunner });
    const subject = new ProviderRegistry({ now: () => new Date(clock), profileStore: profiles, secretStore: macos });
    await subject.configure(OPENAI, OLD_KEY);
    const [service] = [...entries.keys()];
    entries.set(service!, 'sk-foreign-entry');
    const markPending = vi.spyOn(profiles, 'markPending');
    const commit = vi.spyOn(profiles, 'commitCustody');

    const change = operation === 'configure'
      ? subject.configure({ ...OPENAI, model: 'gpt-5.2-mini' }, NEW_KEY)
      : subject.replaceSecret('openai', NEW_KEY);
    await expect(change).rejects.toMatchObject({ code: 'KEYCHAIN_SECRET_DECODE_FAILED' });
    expect(entries.get(service!)).toBe('sk-foreign-entry');
    expect(markPending).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    await expect(profiles.get('openai')).resolves.toMatchObject({ model: OPENAI.model });

    calls.length = 0;
    await expect(subject.delete('openai')).resolves.toBe(true);
    expect(calls.map((argv) => argv[0])).toEqual(['delete-generic-password']);
    await expect(profiles.getPending('openai')).resolves.toBeUndefined();
  });

  it('a new key overwrites a previous entry the store cannot read (#1946)', async () => {
    await registry().configure(OPENAI, OLD_KEY);
    const corrupted = () => vi.spyOn(credentials, 'read').mockRejectedValueOnce(new ByokKeysError('KEYCHAIN_SECRET_CORRUPTED', 'undecodable'));
    corrupted();
    vi.spyOn(credentials, 'write').mockRejectedValueOnce(new Error('store refused'));
    await expect(registry().replaceSecret('openai', NEW_KEY)).rejects.toMatchObject({ code: 'PROVIDER_SECRET_ROLLBACK_FAILED' });
    await expect(profiles.getPending('openai')).resolves.toBeDefined();

    corrupted();
    await expect(registry().replaceSecret('openai', NEW_KEY)).resolves.toMatchObject({ configuration_pending: false });
    await expect(credentials.read(modelProviderSecretName('openai'))).resolves.toBe(NEW_KEY);
  });
});

describe.skipIf(!(isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1'))('registry custody (A4, A8)', () => {
  it.each(['delete', 'keyless', 'parallel deletes'] as const)('isolates %s across two databases sharing one base credential store', async (operation) => {
    const other = new SqliteProviderProfileStore({ path: join(directory, 'other.sqlite') });
    const base = new InMemoryKeyStore<ModelProviderSecretName>();
    const name = modelProviderSecretName('openai');
    const first = new ProviderRegistry({ profileStore: profiles, secretStore: base });
    const second = new ProviderRegistry({ profileStore: other, secretStore: base });
    const firstCredentials = base.scope(profiles.credentialNamespaceId);
    const secondCredentials = base.scope(other.credentialNamespaceId);
    try {
      await Promise.all([first.configure(OPENAI, OLD_KEY), second.configure(OPENAI, NEW_KEY)]);
      await expect(base.read(name)).resolves.toBeUndefined();
      await expect(firstCredentials.read(name)).resolves.toBe(OLD_KEY);
      await expect(secondCredentials.read(name)).resolves.toBe(NEW_KEY);
      await base.write(name, 'base-decoy');

      if (operation === 'parallel deletes') {
        await expect(Promise.all([first.delete('openai'), second.delete('openai')])).resolves.toEqual([true, true]);
        await expect(second.get('openai')).resolves.toBeUndefined();
        await expect(secondCredentials.read(name)).resolves.toBeUndefined();
      } else {
        if (operation === 'keyless') {
          await expect(first.configure({ ...OPENAI, auth_mode: 'none', base_url: 'http://127.0.0.1:11434/v1', provider_kind: 'custom' }))
            .resolves.toMatchObject({ secret_configured: false, auth_mode: 'none' });
        } else {
          await expect(first.delete('openai')).resolves.toBe(true);
          await expect(first.get('openai')).resolves.toBeUndefined();
        }
        await expect(second.get('openai')).resolves.toMatchObject({ secret_configured: true });
        await expect(second.resolveDefaultModelProvider()).resolves.toBeDefined();
        await expect(secondCredentials.read(name)).resolves.toBe(NEW_KEY);
      }
      await expect(firstCredentials.read(name)).resolves.toBeUndefined();
      await expect(base.read(name)).resolves.toBe('base-decoy');
    } finally {
      await other.close();
    }
  });

  it('every writer leaves no pending marker behind on success', async () => {
    await registry().configure(OPENAI, OLD_KEY);
    await registry().replaceSecret('openai', NEW_KEY);
    await registry().setDefaultModelProvider('openai');
    await expect(profiles.getPending('openai')).resolves.toBeUndefined();
    await expect(registry().get('openai')).resolves.toMatchObject({ configuration_pending: false });
  });

  it('an interrupted change blocks readers and secret-less writers until a key is supplied', async () => {
    await registry().configure(OPENAI, OLD_KEY);
    await profiles.markPending({ profileRef: 'openai', operation: 'configure', since: '2026-09-28T05:00:00.000Z' });

    await expect(registry().get('openai')).resolves.toMatchObject({ configuration_pending: true });
    await expect(registry().resolveDefaultModelProvider()).rejects.toMatchObject({ code: 'PROVIDER_CONFIGURATION_PENDING' });
    await expect(registry().configure({ ...OPENAI, model: 'gpt-5.2-mini' })).rejects.toMatchObject({ code: 'PROVIDER_CONFIGURATION_PENDING' });

    await registry().configure(OPENAI, NEW_KEY);
    await expect(profiles.getPending('openai')).resolves.toBeUndefined();
    await expect(registry().resolveDefaultModelProvider()).resolves.toBeDefined();
  });

  it('every status read holds the configuration lock until its credential reads finish (#2012)', async () => {
    await registry().configure(OPENAI, OLD_KEY);
    await registry().configure({ ...OPENAI, profile_ref: 'second' }, NEW_KEY);
    let held = 0;
    const acquire = profiles.acquireConfigurationLock.bind(profiles);
    vi.spyOn(profiles, 'acquireConfigurationLock').mockImplementation(async () => {
      const lock = await acquire();
      held += 1;
      return { release: async () => { held -= 1; await lock.release(); } };
    });
    const lockedReads: boolean[] = [];
    const read = credentials.read.bind(secrets);
    const readSpy = vi.spyOn(credentials, 'read').mockImplementation(async (name) => { lockedReads.push(held === 1); return read(name); });
    for (const readStatus of [() => registry().get('openai'), () => registry().list(), () => registry().setDefaultModelProvider('openai')]) {
      lockedReads.length = 0;
      await readStatus();
      expect(lockedReads.length).toBeGreaterThan(0);
      expect(lockedReads.every(Boolean)).toBe(true);
    }

    // One failed read: the lock is released only after the other read settled.
    let inFlight = 0;
    readSpy.mockImplementation(async (name) => {
      if (name === modelProviderSecretName('openai')) throw new Error('store refused');
      inFlight += 1;
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      return read(name);
    });
    await expect(registry().list()).rejects.toMatchObject({ code: 'PROVIDER_SECRET_STORE_FAILED' });
    expect(inFlight).toBe(0);
    expect(held).toBe(0);
  });

  it('no public method passes on a store error that echoes a key (#2029)', async () => {
    await registry().configure(OPENAI, OLD_KEY);
    const echo = async () => { throw new Error(`echo ${OLD_KEY}`, { cause: new Error(NEW_KEY) }); };
    for (const operation of ['read', 'write', 'delete'] as const) {
      vi.spyOn(credentials, operation).mockImplementation(echo);
    }
    const subject = registry();
    const calls = [
      () => subject.get('openai'), () => subject.list(), () => subject.configure(OPENAI, NEW_KEY),
      () => subject.configure({ ...OPENAI, model: 'gpt-5.2-mini' }), () => subject.replaceSecret('openai', NEW_KEY),
      () => subject.setDefaultModelProvider('openai'), () => subject.resolveDefaultModelProvider(), () => subject.delete('openai'),
    ];
    for (const call of calls) {
      const error = await call().then(() => undefined, (thrown: unknown) => thrown as Error);
      expect(error).toMatchObject({ code: 'PROVIDER_SECRET_STORE_FAILED' });
      expect(JSON.stringify([error!.message, error!.stack, String(error!.cause)])).not.toMatch(new RegExp(`${OLD_KEY}|${NEW_KEY}`, 'u'));
    }
  });

  it('a committed change is returned even when a later read would fail (#2023)', async () => {
    await registry().configure(OPENAI, OLD_KEY);
    let committed = false;
    const commit = profiles.commitCustody.bind(profiles);
    vi.spyOn(profiles, 'commitCustody').mockImplementation(async (change) => { await commit(change); committed = true; });
    const setEnabled = profiles.setEnabled.bind(profiles);
    vi.spyOn(profiles, 'setEnabled').mockImplementation(async (ref) => { const profile = await setEnabled(ref); committed = true; return profile; });
    const failAfterCommit = <T extends object>(target: T, method: keyof T) => {
      const original = (target[method] as (...args: unknown[]) => unknown).bind(target);
      vi.spyOn(target, method as never).mockImplementation((async (...args: unknown[]) => {
        if (committed) throw new Error('read after commit');
        return original(...args);
      }) as never);
    };
    failAfterCommit(credentials, 'read');
    failAfterCommit(profiles, 'get');
    failAfterCommit(profiles, 'getPending');

    await expect(registry().replaceSecret('openai', NEW_KEY)).resolves.toMatchObject({ secret_configured: true, configuration_pending: false });
    committed = false;
    await expect(registry().configure({ ...OPENAI, model: 'gpt-5.2-mini' }, OLD_KEY))
      .resolves.toMatchObject({ model: 'gpt-5.2-mini', secret_configured: true, configuration_pending: false });
    committed = false;
    await expect(registry().setDefaultModelProvider('openai')).resolves.toMatchObject({ enabled: true, secret_configured: true });
  });

  it('a failure after the commit rejects as PROVIDER_CHANGE_COMMITTED (#2023)', async () => {
    await registry().configure(OPENAI, OLD_KEY);
    vi.spyOn(credentials, 'delete').mockRejectedValueOnce(new Error('store refused'));
    const local = { ...OPENAI, auth_mode: 'none' as const, base_url: 'http://127.0.0.1:11434/v1', provider_kind: 'custom' as const };
    await expect(registry().configure(local)).rejects.toMatchObject({ code: 'PROVIDER_CHANGE_COMMITTED' });
    await expect(profiles.get('openai')).resolves.toMatchObject({ auth_mode: 'none' });
    await expect(profiles.getPending('openai')).resolves.toBeUndefined();
    await expect(credentials.read(modelProviderSecretName('openai'))).resolves.toBe(OLD_KEY);
    // The leftover key never follows the profile back to authentication.
    await expect(registry().configure({ ...OPENAI, base_url: 'https://elsewhere.example/v1' })).rejects.toMatchObject({ code: 'PROVIDER_SECRET_MISSING' });
    await expect(registry().configure(OPENAI)).rejects.toMatchObject({ code: 'PROVIDER_SECRET_MISSING' });

    await registry().configure(OPENAI, OLD_KEY);
    await expect(registry().configure({ ...OPENAI, base_url: 'https://elsewhere.example/v1' })).rejects.toMatchObject({ code: 'PROVIDER_SECRET_MISSING' });
    const acquire = profiles.acquireConfigurationLock.bind(profiles);
    vi.spyOn(profiles, 'acquireConfigurationLock').mockImplementationOnce(async () => {
      const lock = await acquire();
      return { release: async () => {
        await lock.release();
        throw new ByokKeysError('PROVIDER_PROFILE_INVALID', `release ${NEW_KEY}`, { cause: new Error(NEW_KEY) });
      } };
    });
    const released = await registry().replaceSecret('openai', NEW_KEY).catch((error: unknown) => error as Error);
    expect(released).toMatchObject({ code: 'PROVIDER_CHANGE_COMMITTED', cause: { code: 'PROVIDER_PROFILE_INVALID' } });
    const chain = (error: unknown): string => (error instanceof Error ? `${error.message} ${error.stack} ${chain(error.cause)}` : String(error));
    expect(chain(released)).not.toContain(NEW_KEY);
    // A non-string code whose primitive form is a known code is dropped, not carried in `cause`.
    vi.spyOn(profiles, 'acquireConfigurationLock').mockImplementationOnce(async () => {
      const lock = await acquire();
      return { release: async () => {
        await lock.release();
        throw new ByokKeysError(primitiveCode() as unknown as string, 'release failed');
      } };
    });
    const unchecked = await registry().replaceSecret('openai', NEW_KEY).catch((error: unknown) => error as Error);
    expect(unchecked).toMatchObject({ code: 'PROVIDER_CHANGE_COMMITTED' });
    expect((unchecked as Error).cause).toBeUndefined();
    expect(JSON.stringify([unchecked, (unchecked as Error).cause])).not.toContain('sk-fake');
    await expect(credentials.read(modelProviderSecretName('openai'))).resolves.toBe(NEW_KEY);

    // A lock connection that fails to close still frees the process-local lock.
    vi.spyOn(process.getBuiltinModule('node:sqlite').DatabaseSync.prototype, 'close').mockImplementationOnce(() => { throw new Error('close failed'); });
    await expect(registry().replaceSecret('openai', OLD_KEY)).rejects.toMatchObject({ code: 'PROVIDER_CHANGE_COMMITTED' });
    await expect(registry().get('openai')).resolves.toMatchObject({ secret_configured: true });

    // A read inside the store after its commit cannot report the switch as failed.
    await registry().configure({ ...OPENAI, profile_ref: 'other', enabled: false }, OLD_KEY);
    const get = profiles.get.bind(profiles);
    vi.spyOn(profiles, 'get').mockImplementation(async (ref) => {
      const profile = await get(ref);
      if (profile?.enabled === true && ref === 'other') throw new Error('read after commit');
      return profile;
    });
    await expect(registry().setDefaultModelProvider('other')).resolves.toMatchObject({ enabled: true });
    vi.mocked(profiles.get).mockRestore();

    vi.spyOn(credentials, 'read').mockRejectedValueOnce(new Error('store refused'));
    await expect(registry().setDefaultModelProvider('missing')).rejects.toMatchObject({ code: 'PROVIDER_NOT_CONFIGURED' });
  });

  it('remove goes through the same pending path', async () => {
    await registry().configure(OPENAI, OLD_KEY);
    const markSpy = vi.spyOn(profiles, 'markPending');
    await expect(registry().delete('openai')).resolves.toBe(true);
    expect(markSpy).toHaveBeenCalledWith(expect.objectContaining({ operation: 'delete' }));
    await expect(profiles.get('openai')).resolves.toBeUndefined();
    await expect(profiles.getPending('openai')).resolves.toBeUndefined();
    await expect(credentials.read(modelProviderSecretName('openai'))).resolves.toBeUndefined();
  });

  it('delete clears an interrupted first configure: its key has no profile row, and the base scope stays untouched', async () => {
    const name = modelProviderSecretName('openai');
    await profiles.markPending({ profileRef: 'openai', operation: 'configure', since: '2026-09-28T05:00:00.000Z' });
    await credentials.write(name, NEW_KEY);
    await secrets.write(name, 'base-decoy');
    await expect(registry().list()).resolves.toEqual([]);
    await expect(registry().delete('openai')).resolves.toBe(false);
    await expect(credentials.read(name)).resolves.toBeUndefined();
    await expect(profiles.getPending('openai')).resolves.toBeUndefined();
    await expect(secrets.read(name)).resolves.toBe('base-decoy');
  });

  it('opens a store with the records of Host requests; an interrupted one stays refused until a new key', async () => {
    await registry().configure(OPENAI, OLD_KEY);
    await profiles.close();
    const { DatabaseSync } = await import('node:sqlite');
    const digest = `sha256:${'1'.repeat(64)}`;
    const raw = new DatabaseSync(dbPath);
    raw.prepare('INSERT INTO provider_custody_pending VALUES (?, ?, ?, ?, ?, ?)').run('openai', 'update_model', 'req-2', digest, 2, '2026-09-28T05:00:00.000Z');
    raw.prepare('INSERT INTO provider_custody_reservation VALUES (?, ?, ?, ?)').run('req-2', digest, 'openai', 2);
    raw.prepare('INSERT INTO provider_custody_watermark VALUES (?, ?)').run('openai', 2);
    raw.prepare('INSERT INTO provider_custody_receipt (request_id, profile_ref, operation_generation, request_digest, result) VALUES (?, ?, ?, ?, ?)')
      .run('req-1', 'openai', 1, digest, '{}');
    raw.close();

    profiles = new SqliteProviderProfileStore({ path: dbPath });
    await expect(registry().get('openai')).resolves.toMatchObject({ secret_configured: true, configuration_pending: true });
    await expect(registry().resolveDefaultModelProvider()).rejects.toMatchObject({ code: 'PROVIDER_CONFIGURATION_PENDING' });
    await registry().replaceSecret('openai', NEW_KEY);
    await expect(registry().get('openai')).resolves.toMatchObject({ secret_configured: true, configuration_pending: false });
    await expect(registry().resolveDefaultModelProvider()).resolves.toBeDefined();
  });

  it('creates an owner-only lock file and a read-only store refuses a database without custody tables', async () => {
    expect(statSync(providerConfigurationLockPath(dbPath)).mode & 0o777).toBe(0o600);
    const { DatabaseSync } = await import('node:sqlite');
    const legacyPath = join(directory, 'legacy.sqlite');
    new DatabaseSync(legacyPath).close();
    expect(() => new SqliteProviderProfileStore({ path: legacyPath, readOnly: true }))
      .toThrow(expect.objectContaining({ code: 'PROVIDER_STORE_SCHEMA_STALE' }));
  });
});


describe('launcher custody snapshot (A4)', () => {
  async function setup() {
    const store = new InMemoryProviderProfileStore();
    const keys = new InMemoryKeyStore();
    const subject = new ProviderRegistry({ profileStore: store, secretStore: keys, now: () => new Date('2026-09-28T05:00:00.000Z') });
    await subject.configure(OPENAI, OLD_KEY);
    return { store, keys, subject, profile: (await store.get('openai'))! };
  }

  it('reads the key only for the exact profile it projected, with no pending marker', async () => {
    const { store, keys, profile } = await setup();
    await expect(readProviderCustodySnapshot({ profiles: store, profile, createSecretStore: () => keys })).resolves.toBe(OLD_KEY);
    await expect(assertProviderCustodyIdle({ profiles: store, profile })).resolves.toBeUndefined();
  });

  it('refuses while pending, after the profile changed, and after it was removed', async () => {
    const { store, keys, subject, profile } = await setup();
    await store.markPending({ profileRef: 'openai', operation: 'configure', since: '2026-09-28T05:00:00.000Z' });
    await expect(readProviderCustodySnapshot({ profiles: store, profile, createSecretStore: () => keys })).rejects.toMatchObject({ code: 'PROVIDER_CONFIGURATION_PENDING' });
    await expect(assertProviderCustodyIdle({ profiles: store, profile })).rejects.toMatchObject({ code: 'PROVIDER_CONFIGURATION_PENDING' });

    await subject.configure({ ...OPENAI, model: 'gpt-5.2-mini' }, NEW_KEY);
    await expect(readProviderCustodySnapshot({ profiles: store, profile, createSecretStore: () => keys })).rejects.toMatchObject({ code: 'PROVIDER_PROFILE_CONFLICT' });
    await subject.delete('openai');
    await expect(readProviderCustodySnapshot({ profiles: store, profile, createSecretStore: () => keys })).rejects.toMatchObject({ code: 'PROVIDER_PROFILE_CONFLICT' });
  });

  it('a concurrent credential change waits for the reader, so the pair stays consistent', async () => {
    const { store, keys, subject, profile } = await setup();
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const scoped = observeProviderCredentials(keys, store);
    const get = scoped.read.bind(scoped);
    vi.spyOn(scoped, 'read').mockImplementationOnce(async name => { await gate; return get(name); });
    const read = readProviderCustodySnapshot({ profiles: store, profile, createSecretStore: () => keys });
    const write = subject.configure({ ...OPENAI, provider_kind: 'openrouter', base_url: 'https://openrouter.ai/api/v1' }, NEW_KEY);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(get(modelProviderSecretName('openai'))).resolves.toBe(OLD_KEY);
    releaseRead();
    await expect(read).resolves.toBe(OLD_KEY);
    await write;
    await expect(get(modelProviderSecretName('openai'))).resolves.toBe(NEW_KEY);
  });
});
