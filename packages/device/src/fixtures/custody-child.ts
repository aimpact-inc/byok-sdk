/**
 * Test-only child process for the custody crash and lock suites. Run as
 * `node --import fixtures/register-ts-hook.mjs fixtures/custody-child.ts <mode> <json-args>`.
 *
 * - `configure`: configure one provider with a key and SIGKILL itself right
 *   after the named persistence step.
 * - `hold-lock`: take the configuration lock, print `locked`, and wait to be
 *   killed.
 */
import { ProviderRegistry, type ProviderConfiguration } from '../registry';
import { SqliteProviderProfileStore } from '../sqlite-profile-store';
import { FileSecretStore } from '../../../platform/src/fixtures/file-secret-store';

export type CustodyCutPoint = 'after-pending' | 'after-secret-write' | 'after-commit';

export interface ConfigureArgs {
  dbPath: string;
  secretPath: string;
  cutPoint: CustodyCutPoint;
  configuration: ProviderConfiguration;
  secret: string;
}

async function main(): Promise<void> {
  const [mode, raw] = process.argv.slice(2);
  if (mode === 'hold-lock') {
    const { dbPath } = JSON.parse(raw!) as { dbPath: string };
    const store = new SqliteProviderProfileStore({ path: dbPath });
    const lock = await store.acquireConfigurationLock();
    // Keep the lock strongly reachable: a runtime may collect (and finalize)
    // an unreachable SQLite connection, which would drop the lock early.
    (globalThis as { heldConfigurationLock?: unknown }).heldConfigurationLock = lock;
    process.stdout.write('locked\n');
    setInterval(() => {}, 1000);
    return;
  }
  if (mode !== 'configure') throw new Error(`unknown mode ${mode}`);
  const args = JSON.parse(raw!) as ConfigureArgs;
  const killAt = (point: CustodyCutPoint): void => {
    if (point === args.cutPoint) process.kill(process.pid, 'SIGKILL');
  };

  const profileStore = new SqliteProviderProfileStore({ path: args.dbPath });
  const markPending = profileStore.markPending.bind(profileStore);
  profileStore.markPending = async (pending) => { await markPending(pending); killAt('after-pending'); };
  const commitCustody = profileStore.commitCustody.bind(profileStore);
  profileStore.commitCustody = async (commit) => { await commitCustody(commit); killAt('after-commit'); };

  const secretStore = new FileSecretStore(args.secretPath);
  const scope = secretStore.scope.bind(secretStore);
  secretStore.scope = (namespace) => {
    const scoped = scope(namespace);
    const set = scoped.write.bind(scoped);
    scoped.write = async (name, secret) => { await set(name, secret); killAt('after-secret-write'); };
    return scoped;
  };

  await new ProviderRegistry({ profileStore, secretStore }).configure(args.configuration, args.secret);
}

main().catch((error: unknown) => {
  process.stderr.write(`${(error as { code?: string }).code ?? 'error'}\n`);
  process.exit(1);
});
