import { spawn, spawnSync } from 'node:child_process';
import { ownedProcessGroupRecord } from '../adapters/process-tree';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { existsSync, promises as fs, type BigIntStats, type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createServiceInstallation,
  serviceInstallationOver,
  ServiceInstallationError,
  type ServiceInstallation,
  type ServiceInstallationOptions,
} from '../lifecycle/service-installation';
import { installationHoldsStart, readServiceInstallationRecord } from '../util/service-installation-record';
import { collisionKey, SERVICE_PAYLOAD_MANIFEST, sha256File, writeServicePayloadManifest, type ServicePayloadManifest } from '../service-payload-manifest';
import { createManagedLifecycle, type HeldServiceLifecycle, type ManagedServiceLifecycle, type PlatformUnit } from '../lifecycle/managed-lifecycle';
import { createLaunchdLifecycle } from '../lifecycle/launchd';
import { createWindowsUserLifecycle } from '../lifecycle/windows-user';
import type { Runner } from '../util/exec-runner';
import { PlatformCommandTimeoutError } from '../util/command-timeouts';
import { DRIFTED_MARKED_UNIT, memoryServiceFs } from './support/service-fs';
import { SERVICE_UNIT_MARKER, ServiceUnitError, withServiceOwnerGate } from '../lifecycle/service-unit';
import * as daemonOwner from '../util/daemon-owner';
import * as mutationGate from '../util/path-mutation-gate';
import * as secureDir from '../util/secure-dir';
import { acquireDaemonOwner } from '../util/daemon-owner';
import { acquirePathMutationGate, PathMutationGateBusyError } from '../util/path-mutation-gate';
import { OwnedProcessLedger, OwnedProcessResidueError, type OwnedProcessReconciliation } from '../daemon/owned-process-ledger';
import { AgentHomeLeaseHeldError } from '../agent-home';
import { useInProcessServiceLifecycleGate } from './support/service-lifecycle-gate';

useInProcessServiceLifecycleGate();

// A fresh second user pays Python's first-start cost once, before the attack's
// 30s budget. Use the same opt-in as the real two-user cases below.
beforeAll(() => {
  if (process.env.BYOK_TWO_USER_TEST !== '1') return;
  const user = process.env.BYOK_TWO_USER_NAME;
  expect(user, 'BYOK_TWO_USER_NAME is required for the real two-user cases').toBeTruthy();
  const warm = spawnSync('sudo', ['-n', '-u', user!, '--', '/usr/bin/python3', '-c', 'pass'],
    { encoding: 'utf8', timeout: 180_000 });
  if (warm.error) {
    throw new Error((warm.error as NodeJS.ErrnoException).code === 'ETIMEDOUT'
      ? 'second-user python warm-up exceeded 180 s'
      : `second-user python warm-up failed: ${warm.error.message}`, { cause: warm.error });
  }
  expect(warm.status, `second-user python warm-up failed: ${warm.stderr}`).toBe(0);
}, 185_000);

/** Prints the verdicts in `<root>/verdicts.json` the way `upgrade check --store --json` does. */
const PRECHECK = [
  "const fs = require('node:fs');",
  'const stores = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));',
  'console.log(JSON.stringify({ version: "x", stores }));',
  "process.exit(stores.some((s) => s.verdict === 'new-path-repair' || s.verdict === 'rejected') ? 2 : 0);",
].join('\n');

/** Rewrites the store, then sets every verdict in `<root>/verdicts.json` to the given one, as the next precheck reports it. */
const MIGRATE = [
  "const fs = require('node:fs');",
  'const [verdictsPath, db, verdict] = process.argv.slice(2);',
  "fs.writeFileSync(db, 'migrated data');",
  'const stores = JSON.parse(fs.readFileSync(verdictsPath, "utf8"));',
  'fs.writeFileSync(verdictsPath, JSON.stringify(stores.map((s) => ({ ...s, verdict }))));',
].join('\n');

let root: string;
let storeDir: string;
let installRoot: string;
let db: string;
let events: string[];
let unhealthy: Set<string>;
let onHealth: (version: string) => Promise<void>;
let installation: ServiceInstallation;

const record = (event: string) => async () => { events.push(event); };
const fakeHeld = (): HeldServiceLifecycle => ({ install: record('install'), deactivate: record('deactivate'), removeFiles: record('removeFiles') });

function fakeLifecycle(): ManagedServiceLifecycle {
  return {
    install: record('install'), uninstall: record('uninstall'), start: record('start'), stop: record('stop'),
    owned: (operation) => withServiceOwnerGate(() => operation(fakeHeld())),
    repair: async () => ({ status: 'not-needed', state: 'exact' }),
    inspect: async () => ({ state: 'exact', unitPath: 'unit', launcherPath: 'launcher' }),
    status: async () => { throw new Error('not used'); },
  };
}

async function payload(id: string, files: Record<string, string> = {}, extra: Record<string, string> = {}): Promise<string> {
  const dir = path.join(root, 'payloads', id);
  const all = { 'host.js': `// ${id}`, 'precheck.cjs': PRECHECK, ...files };
  for (const [name, content] of Object.entries({ ...all, ...extra })) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  }
  const digests = Object.fromEntries(Object.entries(all).map(([name, content]) => [name, createHash('sha256').update(content).digest('hex')]));
  await fs.writeFile(path.join(dir, SERVICE_PAYLOAD_MANIFEST), JSON.stringify({ format: 'byok-service-payload', version: 1, id, files: digests }));
  return dir;
}

async function verdicts(verdict: string): Promise<void> {
  await fs.writeFile(path.join(root, 'verdicts.json'), JSON.stringify([
    { store: 'client-journal', path: db, verdict, reason: verdict },
  ]));
}

async function pointer(name: string): Promise<string | undefined> {
  return fs.readlink(path.join(installRoot, name)).then((target) => path.basename(target), () => undefined);
}

/** Throws EIO from the `step`-th fs.rename (1-based) and lets every other rename through. */
function failRename(step: number | ((destination: string) => boolean)): { fired: () => boolean; restore: () => void } {
  const original = fs.rename.bind(fs);
  let calls = 0;
  let fired = false;
  const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    calls += 1;
    if (!fired && (typeof step === 'number' ? calls === step : step(String(to)))) {
      fired = true;
      throw Object.assign(new Error(`injected rename I/O failure: ${String(to)}`), { code: 'EIO' });
    }
    return original(from, to);
  });
  return { fired: () => fired, restore: () => spy.mockRestore() };
}

/** Fails every copy out of a snapshot while `active()` holds: the restore removes the store files, then cannot put them back. */
function failRestore(active: () => boolean = () => true): { restoreError: Error; restore: () => void } {
  const originalCopy = fs.copyFile.bind(fs);
  const restoreError = Object.assign(new Error('restore copy denied'), { code: 'EACCES' });
  const spy = vi.spyOn(fs, 'copyFile').mockImplementation(async (from, to, mode) => {
    if (active() && String(from).startsWith(`${path.join(installRoot, 'snapshots')}${path.sep}`)) throw restoreError;
    return originalCopy(from, to, mode);
  });
  return { restoreError, restore: () => spy.mockRestore() };
}

/**
 * A process death after the `n`-th file system mutation (#2011): that
 * mutation lands, and every later one, and every lifecycle call through
 * {@link crashingLifecycle}, rejects without changing anything. `end()`
 * restores the file system and frees the leases the dead run held, as the
 * exit of its process would.
 */
function crashAt(n: number): { dead: () => boolean; end: () => Promise<void> } {
  let count = 0;
  let dead = false;
  const spies = (['rename', 'rm', 'copyFile', 'cp', 'symlink', 'writeFile', 'mkdir', 'open', 'unlink'] as const).map((name) => {
    const original = (fs[name] as (...args: unknown[]) => Promise<unknown>).bind(fs);
    return vi.spyOn(fs, name).mockImplementation((async (...args: unknown[]) => {
      if (dead || ++count > n) {
        dead = true;
        throw new Error('process killed');
      }
      return original(...args);
    }) as never);
  });
  const leases: daemonOwner.DaemonOwnerLease[] = [];
  const original = daemonOwner.acquireDaemonOwner;
  const leasing = vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementation(async (...args) => {
    const lease = await original(...args);
    leases.push(lease);
    return lease;
  });
  crashState.dead = () => dead;
  return {
    dead: () => dead,
    end: async () => {
      for (const spy of [...spies, leasing]) spy.mockRestore();
      crashState.dead = () => false;
      for (const lease of leases) await lease.release().catch(() => undefined);
    },
  };
}

const crashState = { dead: (): boolean => false };
let startedWithoutCurrent = false;

/** The fake lifecycle, dead with the process after {@link crashAt}, noting any start while `current` is absent. */
function crashingLifecycle(): ManagedServiceLifecycle {
  const base = fakeLifecycle();
  const alive = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    if (crashState.dead()) throw new Error('process killed');
    return call(...args);
  };
  return {
    ...base,
    start: alive(async () => {
      if (!existsSync(path.join(installRoot, 'current'))) startedWithoutCurrent = true;
      await base.start();
    }),
    stop: alive(base.stop), install: alive(base.install), uninstall: alive(base.uninstall),
  };
}

/**
 * A real managed lifecycle for owner `cli` over this store, with `app`
 * recorded as the store's lifecycle owner and an exact marked unit.
 */
async function cliOverAppOwner(installRootFor = installRoot): Promise<ServiceInstallation> {
  await fs.mkdir(path.join(storeDir, 'service'), { recursive: true });
  await fs.writeFile(path.join(storeDir, 'service', 'lifecycle-owner.json'), JSON.stringify({ version: 1, owner: 'app', service: 'svc' }));
  const unitPath = path.join(root, 'unit');
  await fs.writeFile(unitPath, SERVICE_UNIT_MARKER);
  const def = { name: 'svc', storeDir, logDir: path.join(storeDir, 'logs'), owner: 'cli', program: { command: process.execPath, args: [] } };
  const unit: PlatformUnit = {
    serviceName: 'svc', unitPath, launcherPath: unitPath,
    files: () => [{ path: unitPath, content: SERVICE_UNIT_MARKER }],
    activate: async () => undefined, deactivate: async () => undefined, removeFiles: async () => undefined,
    start: async () => undefined, stop: async () => undefined,
    query: async () => ({ running: true, determinate: true, detail: 'fake' }),
  };
  return serviceInstallationOver({
    service: def,
    productId: 'svc',
    installRoot: installRootFor,
    program: () => def.program,
    precheck: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'precheck.cjs'), path.join(root, 'verdicts.json')] }),
    healthCheck: async () => undefined,
    releaseStoreLeases: 'no-agent-home',
  }, createManagedLifecycle(def, unit));
}

/** An unfinished operation: `upgrade_pending`, with the injected EIO among its causes. */
function expectPendingEio(error: unknown): void {
  expect(error).toMatchObject({ code: 'upgrade_pending' });
  expect(causes(error)).toContainEqual(expect.objectContaining({ code: 'EIO' }));
}

/** The failures an error's FailureList cause holds, the primary first (#2010). */
function causes(error: unknown): unknown[] {
  return [...((error as Error).cause as AggregateError).errors];
}

/** Every file's bytes and every link's target under `dir`. */
async function tree(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await fs.readdir(dir, { withFileTypes: true, recursive: true })) {
    const file = path.join(entry.parentPath, entry.name);
    const key = path.relative(dir, file);
    if (entry.isSymbolicLink()) out[key] = `-> ${await fs.readlink(file)}`;
    else if (entry.isFile()) out[key] = (await fs.readFile(file)).toString('base64');
    else out[key] = 'dir';
  }
  return out;
}

/** A state recover() leaves: nothing pending, and the store holds the data of the version `current` runs. */
async function expectConsistent(dataOf: Record<string, string>): Promise<void> {
  expect((await installation.receipt())?.state).not.toBe('pending');
  const current = (await pointer('current'))!;
  expect(await fs.readFile(db, 'utf8')).toBe(dataOf[current]);
}

/** The installation over `lifecycle`, with this suite's health seam. */
function installationOver(lifecycle: ManagedServiceLifecycle, extra: Partial<ServiceInstallationOptions> = {}): ServiceInstallation {
  return serviceInstallationOver({
    service: { name: 'svc', storeDir, logDir: path.join(storeDir, 'service-logs'), owner: 'app' },
    productId: 'svc',
    installRoot,
    program: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'host.js')] }),
    precheck: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'precheck.cjs'), path.join(root, 'verdicts.json')] }),
    healthCheck: async () => {
      const version = (await installation.currentVersion())!;
      events.push(`health ${version}`);
      await onHealth(version);
      if (unhealthy.has(version)) throw new Error('unhealthy');
    },
    healthTimeoutMs: 5_000,
    stopTimeoutMs: 2_000,
    releaseStoreLeases: 'no-agent-home',
    ...extra,
  }, lifecycle);
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-install-')));
  storeDir = path.join(root, 'store');
  installRoot = path.join(root, 'app');
  db = path.join(storeDir, 'daemon.db');
  await fs.mkdir(storeDir, { recursive: true });
  await fs.writeFile(db, 'v1 data');
  await fs.writeFile(`${db}-wal`, 'v1 wal');
  await verdicts('accepted');
  events = [];
  unhealthy = new Set();
  onHealth = async () => undefined;
  installation = installationOver(fakeLifecycle());
});

const forkingMigrateGroups = new Set<number>();
afterEach(async () => {
  for (const pgid of forkingMigrateGroups) {
    await expect.poll(() => {
      try { process.kill(-pgid, 'SIGKILL'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
        throw error;
      }
      return true;
    }, { timeout: 5000, interval: 20 }).toBe(false);
  }
  forkingMigrateGroups.clear();
  await fs.rm(root, { recursive: true, force: true });
});

describe('createServiceInstallation (#1097 slice 2)', () => {
  it('install stages the payload, points current at it and records the install root', async () => {
    await installation.install(await payload('1.0.0'));
    expect(await pointer('current')).toBe('1.0.0');
    expect(await fs.readFile(path.join(installRoot, 'versions', '1.0.0', 'host.js'), 'utf8')).toBe('// 1.0.0');
    expect(await readServiceInstallationRecord(storeDir)).toEqual({ format: 'byok-service-installation', version: 1, installRoot });
    expect(events).toEqual(['stop', 'install', 'start', 'health 1.0.0']);
    // A same-id reinstall stops first and must confirm health too; another version must be upgraded.
    await installation.install(await payload('1.0.0'));
    expect(events).toEqual(['stop', 'install', 'start', 'health 1.0.0', 'stop', 'install', 'start', 'health 1.0.0']);
    const refused = await payload('2.0.0');
    await expect(installation.install(refused)).rejects.toMatchObject({ code: 'installation_exists' });
    expect(await fs.readdir(path.join(installRoot, 'versions'))).toEqual(['1.0.0']);
    expect(await pointer('current')).toBe('1.0.0');
    expect(await readServiceInstallationRecord(storeDir)).toEqual({ format: 'byok-service-installation', version: 1, installRoot });
    // A corrected payload with the refused id can still be upgraded later.
    await installation.upgrade(await payload('2.0.0', { 'host.js': '// corrected 2.0.0' }));
    expect(await pointer('current')).toBe('2.0.0');
    expect(await fs.readFile(path.join(installRoot, 'versions', '2.0.0', 'host.js'), 'utf8')).toBe('// corrected 2.0.0');
  });

  it.each(['first install', 'activation failure', 'typed activation failure'])('%s removes installation artifacts when startup fails, preserving stores (#1966)', async (mode) => {
    const healthError = mode === 'typed activation failure'
      ? new ServiceUnitError('service_unload_timeout')
      : new Error(mode === 'activation failure' ? 'service activation failed' : 'identity endpoint is unhealthy');
    const unitPath = path.join(root, 'service.unit');
    const launcherPath = path.join(root, 'launcher');
    let running = false;
    const def = { name: 'svc', storeDir, logDir: path.join(storeDir, 'service-logs'), owner: 'app', program: { command: process.execPath, args: [] } };
    const unit: PlatformUnit = {
      serviceName: 'svc', unitPath, launcherPath,
      files: () => [unitPath, launcherPath].map((file) => ({ path: file, content: SERVICE_UNIT_MARKER })),
      activate: async () => { running = true; if (mode.endsWith('activation failure')) throw healthError; },
      deactivate: async () => { running = false; },
      removeFiles: async () => { for (const file of [unitPath, launcherPath]) await fs.rm(file); },
      start: async () => { running = true; }, stop: async () => { running = false; },
      query: async () => ({ running, determinate: true, detail: 'fake' }),
    };
    installation = installationOver(createManagedLifecycle(def, unit));
    const candidate = await payload('1.0.0');
    onHealth = async () => { throw healthError; };
    const hostStore = path.join(root, 'host-store.json');
    await fs.writeFile(hostStore, 'Host data');
    const daemonData = await fs.readFile(db);
    const daemonWal = await fs.readFile(`${db}-wal`);

    const error = await installation.install(candidate).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ServiceInstallationError);
    expect(error).toMatchObject({ code: 'install_health_check_failed', cause: healthError });
    expect((error as Error).cause).toBe(healthError);
    expect(await installation.lifecycle.inspect()).toMatchObject({ state: 'absent' });
    expect(await installation.lifecycle.status()).toMatchObject({ installed: false, running: false });
    for (const file of [unitPath, launcherPath, path.join(installRoot, 'current'), path.join(storeDir, 'service', 'installation.json'), path.join(storeDir, 'service', 'lifecycle-owner.json'), path.join(installRoot, 'versions', '1.0.0')]) {
      await expect(fs.lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(await installation.currentVersion()).toBeUndefined();
    expect(await readServiceInstallationRecord(storeDir)).toBeUndefined();
    expect(await fs.readFile(db)).toEqual(daemonData);
    expect(await fs.readFile(`${db}-wal`)).toEqual(daemonWal);
    expect(await fs.readFile(hostStore, 'utf8')).toBe('Host data');
  });

  it('a plist an earlier SDK wrote (#2017): upgrade() is refused until install() of the current payload rewrites it', async () => {
    const calls: string[] = [];
    const run = vi.fn<Runner>().mockImplementation(async (command, args) => {
      calls.push(`${command} ${args.join(' ')}`);
      return args[0] === 'print' ? { code: 113, stdout: '', stderr: 'Could not find service' } : { code: 0, stdout: '', stderr: '' };
    });
    const unitFs = memoryServiceFs();
    const def = { name: 'svc', storeDir, logDir: path.join(storeDir, 'service-logs'), owner: 'app', program: { command: process.execPath, args: [] } };
    installation = installationOver(createLaunchdLifecycle(def, { run, fs: unitFs, homedir: () => '/h', getuid: () => 501 }));
    const installed = await payload('1.0.0');
    await installation.install(installed);
    unitFs.files.set('/h/Library/LaunchAgents/svc.plist', DRIFTED_MARKED_UNIT);
    expect(await installation.lifecycle.inspect()).toMatchObject({ state: 'repairable' });
    calls.length = 0;
    const candidate = await payload('2.0.0');
    await expect(installation.upgrade(candidate)).rejects.toMatchObject({ code: 'service_program_not_current', message: expect.stringContaining('Reinstall the payload installed now') });
    expect([calls, await pointer('current'), await installation.receipt()]).toEqual([[], '1.0.0', undefined]);
    await installation.install(installed);
    expect(calls).toEqual(expect.arrayContaining(['launchctl bootstrap gui/501 /h/Library/LaunchAgents/svc.plist', 'launchctl kickstart -k gui/501/svc']));
    expect(await installation.lifecycle.inspect()).toMatchObject({ state: 'exact' });
    calls.length = 0;
    await expect(installation.upgrade(candidate)).resolves.toMatchObject({ state: 'switched', from: '1.0.0', to: '2.0.0' });
    // Stopped for the switch, then started from `current`: the job had left the domain, so it is bootstrapped again.
    expect(calls).toEqual(['launchctl bootout gui/501/svc', 'launchctl print gui/501/svc', 'launchctl print gui/501/svc', 'launchctl bootstrap gui/501 /h/Library/LaunchAgents/svc.plist']);
  });

  it('a same-version repair stops the service before it rewrites a multi-file unit; an interruption at any write recovers and reruns', async () => {
    const unitDir = path.join(root, 'unit');
    let running = false;
    let generation = 'old';
    const files = () => ['unit', 'launcher'].map((name) => ({ path: path.join(unitDir, name), content: `${SERVICE_UNIT_MARKER} ${name} ${generation}` }));
    const def = { name: 'svc', storeDir, logDir: path.join(storeDir, 'service-logs'), owner: 'app', program: { command: process.execPath, args: [] } };
    const unit: PlatformUnit = {
      serviceName: 'svc', unitPath: files()[0]!.path, launcherPath: files()[1]!.path, files,
      activate: async () => { running = true; }, deactivate: async () => { running = false; },
      removeFiles: async () => { for (const file of files()) await fs.rm(file.path, { force: true }); },
      start: async () => { running = true; }, stop: async () => { running = false; },
      query: async () => ({ running, determinate: true, detail: 'fake' }),
    };
    const over = () => installationOver(createManagedLifecycle(def, unit));
    await fs.mkdir(unitDir);
    installation = over();
    await installation.install(await payload('1.0.0'));
    generation = 'new';
    const template = path.join(root, 'template');
    for (const dir of [installRoot, storeDir, unitDir]) await fs.cp(dir, path.join(template, path.basename(dir)), { recursive: true, verbatimSymlinks: true });
    for (let n = 1; ; n += 1) {
      for (const dir of [installRoot, storeDir, unitDir]) {
        await fs.rm(dir, { recursive: true, force: true });
        await fs.cp(path.join(template, path.basename(dir)), dir, { recursive: true, verbatimSymlinks: true });
      }
      running = true;
      installation = over();
      const crash = crashAt(n);
      await installation.install(path.join(root, 'payloads', '1.0.0')).catch(() => undefined);
      const died = crash.dead();
      await crash.end();
      const generations = new Set(await Promise.all(files().map(async (file) => (await fs.readFile(file.path, 'utf8')).split(' ').pop())));
      // A unit left half old, half new never runs.
      if (generations.size > 1) expect(running).toBe(false);
      installation = over();
      await installation.recover().catch((error: unknown) => expect(error).toMatchObject({ code: 'repair_interrupted' }));
      await installation.install(path.join(root, 'payloads', '1.0.0'));
      expect([(await installation.lifecycle.inspect()).state, running, await pointer('current')]).toEqual(['exact', true, '1.0.0']);
      if (!died) break;
    }
  }, 60_000);

  it('refuses a foreign unit before staging or writing installation artifacts (#1966)', async () => {
    const unitPath = path.join(root, 'foreign.unit');
    const launcherPath = path.join(root, 'foreign.launcher');
    await fs.writeFile(unitPath, 'operator unit');
    await fs.writeFile(launcherPath, 'operator launcher');
    installation = installationOver({
      ...fakeLifecycle(),
      inspect: async () => ({ state: 'foreign', unitPath, launcherPath }),
    });
    await expect(installation.install(await payload('1.0.0'))).rejects.toMatchObject({ code: 'service_unit_unmarked' });
    // Only the empty root exists: it is created before the install-root gate (#2001).
    expect(await fs.readdir(installRoot)).toEqual([]);
    expect(await readServiceInstallationRecord(storeDir)).toBeUndefined();
    expect(await fs.readFile(unitPath, 'utf8')).toBe('operator unit');
    expect(await fs.readFile(launcherPath, 'utf8')).toBe('operator launcher');
    expect(events).toEqual([]);
  });

  it.each(['ignores abort forever', 'succeeds after the deadline before the timer fires'])('install enforces its health-check deadline when %s (#1966)', async (mode) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const began = new Promise<void>((resolve) => { entered = resolve; });
    let signal: AbortSignal | undefined;
    installation = installationOver(fakeLifecycle(), {
      healthTimeoutMs: 50,
      healthCheck: async (value) => {
        signal = value;
        entered();
        if (mode === 'ignores abort forever') await pending;
        else vi.setSystemTime(Date.now() + 51);
      },
    });
    const candidate = await payload('1.0.0');
    vi.useFakeTimers();
    try {
      const installing = installation.install(candidate).catch((caught: unknown) => caught);
      await began;
      // The late-success case advances only the wall clock inside the
      // check, exercising the post-race deadline check before abort fires.
      if (mode === 'ignores abort forever') await vi.advanceTimersByTimeAsync(51);
      const error = await installing;
      expect(error).toMatchObject({ code: 'install_health_check_failed', cause: { message: 'the service health check timed out after 50 ms' } });
      expect(await installation.currentVersion()).toBeUndefined();
      expect(await readServiceInstallationRecord(storeDir)).toBeUndefined();
      expect(await fs.readdir(path.join(installRoot, 'versions'))).toEqual([]);
      expect(events.slice(-2)).toEqual(['deactivate', 'removeFiles']);
      expect(signal?.aborted).toBe(mode === 'ignores abort forever');
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it('upgrade, rollback and recover enforce the health-check deadline against a check that ignores abort or succeeds late (#1977)', async () => {
    await installation.install(await payload('1.0.0'));
    const signals: AbortSignal[] = [];
    let mode: 'hang' | 'late' | 'ok' = 'hang';
    installation = installationOver(fakeLifecycle(), {
      healthTimeoutMs: 50,
      healthCheck: async (signal) => {
        signals.push(signal);
        if (mode === 'hang') await new Promise<void>(() => undefined);
        if (mode === 'late') { mode = 'ok'; await new Promise((resolve) => setTimeout(resolve, 100)); }
      },
    });
    await expect(installation.upgrade(await payload('2.0.0'))).rejects.toMatchObject({ code: 'health_check_failed' });
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
    expect(await installation.receipt()).toMatchObject({ state: 'failed', from: '1.0.0', to: '2.0.0', code: 'rollback_unhealthy' });
    expect(await pointer('current')).toBe('1.0.0');

    // A candidate check that succeeds after the deadline fails; the restored version passes.
    mode = 'late';
    await expect(installation.upgrade(await payload('2.0.0'))).rejects.toMatchObject({ code: 'health_check_failed' });
    expect(await installation.receipt()).toMatchObject({ state: 'rolled-back', code: 'health_check_failed' });

    // rollback() and recover() called directly.
    await installation.upgrade(await payload('2.0.0'));
    mode = 'hang';
    await expect(installation.rollback()).resolves.toMatchObject({ state: 'failed', code: 'rollback_unhealthy' });
    // The process dies at the stop: nothing after the pending receipt is written.
    const killed = new Error('process killed');
    let writes = 0;
    const death = failRename((to) => to.endsWith('upgrade-receipt.json') && ++writes === 2);
    const doomed = installationOver({ ...fakeLifecycle(), stop: async () => { throw killed; } });
    await expect(doomed.upgrade(await payload('3.0.0'))).rejects.toMatchObject({ code: 'upgrade_pending' });
    death.restore();
    await expect(installation.recover()).resolves.toMatchObject({ state: 'failed', code: 'rollback_unhealthy' });
  });

  it.each([0, -1, 1.5, 2 ** 31, Number.NaN])('healthTimeoutMs %s is a TypeError (#1977)', (healthTimeoutMs) => {
    expect(() => installationOver(fakeLifecycle(), { healthTimeoutMs })).toThrow(TypeError);
    expect(() => installationOver(fakeLifecycle(), { healthTimeoutMs: 2 ** 31 - 1 })).not.toThrow();
  });

  it('starts the install health-check deadline after an in-flight platform start settles (#1966)', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const began = new Promise<void>((resolve) => { entered = resolve; });
    installation = installationOver({
      ...fakeLifecycle(),
      start: async () => { events.push('start'); entered(); await pending; },
    }, { healthTimeoutMs: 50 });
    const candidate = await payload('1.0.0');
    vi.useFakeTimers();
    try {
      const installing = installation.install(candidate);
      await began;
      await vi.advanceTimersByTimeAsync(51);
      expect(events).not.toContain('removeFiles');
      release();
      await installing;
      expect(await installation.currentVersion()).toBe('1.0.0');
      expect(events).toEqual(['stop', 'install', 'start', 'health 1.0.0']);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  it.each(['current', 'installation.json'])('install removes its artifacts after a failed %s write (#1966)', async (target) => {
    const candidate = await payload('1.0.0');
    const destination = target === 'current' ? path.join(installRoot, target) : path.join(storeDir, 'service', target);
    const fault = failRename((file) => file === destination);
    try {
      const error = await installation.install(candidate).catch((caught: unknown) => caught);
      expect(fault.fired()).toBe(true);
      expect(error).toMatchObject({ code: 'install_health_check_failed', cause: { code: 'EIO' } });
      expect(events).toContain('removeFiles');
      expect(await installation.currentVersion()).toBeUndefined();
      expect(await readServiceInstallationRecord(storeDir)).toBeUndefined();
      expect(await fs.readdir(path.join(installRoot, 'versions'))).toEqual([]);
    } finally {
      fault.restore();
    }
  });

  it.each(['deactivate', 'removeFiles'] as const)('reports an install removal failure with both errors and names the remaining artifacts; a failed %s keeps no current once the stop succeeded (#1966, #2279)', async (step) => {
    const removalError = new Error('service manager refused removal');
    const base = fakeLifecycle();
    installation = installationOver({ ...base, owned: (operation) => withServiceOwnerGate(() => operation({ ...fakeHeld(), [step]: async () => { throw removalError; } })) });
    unhealthy.add('1.0.0');
    const error = await installation.install(await payload('1.0.0')).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ServiceInstallationError);
    expect(error).toMatchObject({ code: 'install_health_check_failed', cause: { errors: [expect.objectContaining({ message: 'unhealthy' }), removalError] } });
    expect((error as Error).cause).toBeInstanceOf(AggregateError);
    const remaining = 'service unit and launcher, installation record, staged version directory, prepared store snapshot restoration, store lease release, install snapshot directory';
    expect((error as Error).message).toContain(`Remaining: ${step === 'deactivate' ? 'service registration, current pointer, ' : ''}${remaining}`);
    // The unit left after a stop has no current to start: the payload failed its health check.
    expect(await pointer('current')).toBe(step === 'deactivate' ? '1.0.0' : undefined);
    expect(await readServiceInstallationRecord(storeDir)).toBeDefined();
    expect(await fs.readFile(path.join(installRoot, 'versions', '1.0.0', 'host.js'), 'utf8')).toBe('// 1.0.0');
  });

  it('refuses a payload whose files do not match its manifest', async () => {
    await expect(installation.install(await payload('1.0.0', {}, { 'unlisted.js': 'x' }))).rejects.toMatchObject({ code: 'payload_invalid' });
    const tampered = await payload('1.0.1');
    await fs.writeFile(path.join(tampered, 'host.js'), 'tampered');
    await expect(installation.install(tampered)).rejects.toMatchObject({ code: 'payload_invalid' });
    const missing = await payload('1.0.2');
    await fs.rm(path.join(missing, 'precheck.cjs'));
    await expect(installation.install(missing)).rejects.toMatchObject({ code: 'payload_invalid' });
    // A leading BOM stays invalid JSON, as it was for 0.41.0's reader.
    const bom = await payload('1.0.3');
    const manifestPath = path.join(bom, SERVICE_PAYLOAD_MANIFEST);
    await fs.writeFile(manifestPath, `\uFEFF${await fs.readFile(manifestPath, 'utf8')}`);
    await expect(installation.install(bom)).rejects.toMatchObject({ code: 'payload_invalid' });
    const parsed = JSON.parse((await fs.readFile(manifestPath, 'utf8')).slice(1)) as ServicePayloadManifest;
    await fs.writeFile(manifestPath, JSON.stringify({ ...parsed, meta: [] }));
    await expect(installation.install(bom)).rejects.toMatchObject({ code: 'payload_invalid' });
    await fs.writeFile(manifestPath, 'null');
    await expect(installation.install(bom)).rejects.toMatchObject({ code: 'payload_invalid' });
    expect(await pointer('current')).toBeUndefined();
  });

  it.each(['a link', 'a FIFO', 'another file once opened'])('sha256File refuses a payload file that is %s, without reading or waiting on it (#1962)', async (swap) => {
    if (swap === 'a FIFO' && process.platform === 'win32') return;
    const dir = path.join(root, 'hash');
    await fs.mkdir(dir);
    const [file, outside] = [path.join(dir, 'host.js'), path.join(root, 'outside.js')];
    await fs.writeFile(outside, 'outside');
    if (swap === 'a link') await fs.symlink(outside, file);
    else if (swap === 'a FIFO') expect(spawnSync('mkfifo', [file]).status).toBe(0);
    else await fs.writeFile(file, 'payload');
    const open = fs.open.bind(fs);
    // Swapped between the lstat and the open: the descriptor is another file.
    const swapped = vi.spyOn(fs, 'open').mockImplementation((async (at: string, ...rest: []) => open(swap === 'another file once opened' && at === file ? outside : at, ...rest)) as typeof fs.open);
    const refused = new Error('refused');
    await expect(sha256File(file, () => refused).finally(() => swapped.mockRestore())).rejects.toBe(refused);
  }, 5_000);

  it('sha256File compares device and inode as bigint, and a failed read is its typed refusal with the cause (#1962)', async () => {
    const file = path.join(root, 'hash.js');
    await fs.writeFile(file, 'payload');
    const probe = await fs.open(file);
    const handles = Object.getPrototypeOf(probe) as { stat: typeof probe.stat; readFile: typeof probe.readFile };
    await probe.close();
    const refuse = (_file: string, cause?: unknown) => Object.assign(new Error('refused'), { cause });
    // Two inode numbers above 2^53 that one Number cannot tell apart.
    const [lstat, stat] = [fs.lstat.bind(fs), handles.stat];
    const high = (value: Stats | BigIntStats | undefined, ino: bigint) => Object.assign(Object.create(Object.getPrototypeOf(value)), value, { ino: typeof value!.ino === 'bigint' ? ino : Number(ino) });
    const spies: Array<{ mockRestore(): void }> = [
      vi.spyOn(fs, 'lstat').mockImplementation((async (at: string, options?: object) => high(await lstat(at, options), 2n ** 54n + 1n)) as typeof fs.lstat),
      vi.spyOn(handles, 'stat').mockImplementation(async function (this: typeof probe, options?: object) { return high(await stat.call(this, options as never), 2n ** 54n); } as typeof probe.stat),
    ];
    await expect(sha256File(file, refuse).finally(() => { for (const spy of spies) spy.mockRestore(); })).rejects.toThrow('refused');
    const failing = vi.spyOn(handles, 'readFile').mockRejectedValueOnce(Object.assign(new Error('EIO'), { code: 'EIO' }));
    await expect(sha256File(file, refuse).finally(() => failing.mockRestore())).rejects.toMatchObject({ message: 'refused', cause: { code: 'EIO' } });
  });

  it('writeServicePayloadManifest writes a manifest stage accepts, with meta, and refuses what it cannot list (#1842)', async () => {
    const dir = path.join(root, 'built');
    await fs.mkdir(path.join(dir, 'lib'), { recursive: true });
    await fs.writeFile(path.join(dir, 'precheck.cjs'), PRECHECK);
    await fs.writeFile(path.join(dir, 'host.js'), '// built');
    await fs.writeFile(path.join(dir, 'lib', 'b.js'), 'b');
    await fs.writeFile(path.join(dir, '9'), '9');
    await fs.writeFile(path.join(dir, '10'), '10');
    await expect(writeServicePayloadManifest(dir, { id: '../x' })).rejects.toThrow('Invalid payload id');
    await expect(writeServicePayloadManifest(dir, { id: '1.0.0', meta: [] as never })).rejects.toThrow('JSON object');
    const bytes = await writeServicePayloadManifest(dir, { id: '1.0.0', meta: { node: '>=22' } });
    expect(await fs.readFile(path.join(dir, SERVICE_PAYLOAD_MANIFEST))).toEqual(Buffer.from(bytes));
    const text = new TextDecoder().decode(bytes);
    const written = JSON.parse(text) as ServicePayloadManifest;
    expect(Object.keys(written)).toEqual(['format', 'version', 'id', 'files', 'meta']);
    // By code unit, so "10" precedes "9" even though object key order would put integer-like keys first.
    const order = ['10', '9', 'host.js', 'lib/b.js', 'precheck.cjs'].map((name) => text.indexOf(`"${name}":`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[0]).toBeGreaterThan(0);
    await expect(writeServicePayloadManifest(dir, { id: '1.0.0' })).rejects.toThrow('already exists');

    const seen: ServicePayloadManifest[] = [];
    installation = installationOver(fakeLifecycle(), { verifyPayload: (_dir, manifest) => { seen.push(manifest); } });
    await installation.install(dir);
    expect(seen[0]?.meta).toEqual({ node: '>=22' });
    expect(Object.isFrozen(seen[0]?.files)).toBe(true);
    expect(await fs.readFile(path.join(installRoot, 'versions', '1.0.0', SERVICE_PAYLOAD_MANIFEST))).toEqual(Buffer.from(bytes));

    const empty = path.join(root, 'empty');
    await fs.mkdir(empty);
    await expect(writeServicePayloadManifest(empty, { id: '1.0.0' })).rejects.toThrow('has no files');
    await fs.symlink(path.join(dir, 'host.js'), path.join(empty, 'link.js'));
    await expect(writeServicePayloadManifest(empty, { id: '1.0.0' })).rejects.toThrow('link.js is not a regular file');

    // Names one volume would merge, as a case-sensitive build volume can hold them (#1962).
    await fs.rm(empty, { recursive: true });
    await fs.mkdir(empty);
    await fs.writeFile(path.join(empty, 'host.js'), 'x');
    const readdir = fs.readdir.bind(fs);
    const merged = vi.spyOn(fs, 'readdir').mockImplementation((async (at: string, options: object) => {
      const entries = await readdir(at, options as never) as unknown as Array<{ name: string }>;
      return at === empty ? [...entries, Object.assign(Object.create(Object.getPrototypeOf(entries[0])), entries[0], { name: 'HOST.js' })] : entries;
    }) as typeof fs.readdir);
    await expect(writeServicePayloadManifest(empty, { id: '1.0.0' }).finally(() => merged.mockRestore())).rejects.toThrow('host.js and HOST.js differ only in letter case');
    expect(existsSync(path.join(empty, SERVICE_PAYLOAD_MANIFEST))).toBe(false);
    // A payload file or directory spelled like the manifest itself.
    for (const spelled of ['BYOK-PAYLOAD.JSON', path.join('BYOK-PAYLOAD.JSON', 'x.js')]) {
      await fs.rm(empty, { recursive: true });
      await fs.mkdir(path.dirname(path.join(empty, spelled)), { recursive: true });
      await fs.writeFile(path.join(empty, spelled), 'x');
      await expect(writeServicePayloadManifest(empty, { id: '1.0.0' })).rejects.toThrow('byok-payload.json and BYOK-PAYLOAD.JSON differ only');
      expect(await fs.readdir(empty)).toEqual(['BYOK-PAYLOAD.JSON']);
    }
  });

  it('verifyPayload runs on the staged copy and on a matched existing version; a throw is payload_invalid (#1842)', async () => {
    const staged: string[] = [];
    let refuse = false;
    installation = installationOver(fakeLifecycle(), {
      verifyPayload: async (dir) => {
        staged.push(path.relative(installRoot, dir).split(path.sep)[1]!.replace(/^\.staging-.*/u, '.staging'));
        expect(await fs.readFile(path.join(dir, 'host.js'), 'utf8')).toMatch(/^\/\/ /u);
        if (refuse) throw new Error('node too old');
      },
    });
    await installation.install(await payload('1.0.0'));
    await expect(installation.upgrade(await payload('1.0.0'))).rejects.toMatchObject({ code: 'version_current' });
    // A matched existing version is verified on a fresh copy too, never on versions/1.0.0 itself (#1962).
    expect(staged).toEqual(['.staging', '.staging']);
    refuse = true;
    const error = await installation.upgrade(await payload('2.0.0')).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'payload_invalid', cause: { message: 'node too old' } });
    expect(await fs.readdir(path.join(installRoot, 'versions'))).toEqual(['1.0.0']);
  });

  it('a verifier that changes the staged copy cannot change an installed version, and its change is payload_invalid (#1962)', async () => {
    let fail = false;
    const tampering = installationOver(fakeLifecycle(), {
      verifyPayload: async (dir) => {
        await fs.writeFile(path.join(dir, 'host.js'), 'tampered');
        if (fail) throw new Error('refused');
      },
    });
    await expect(tampering.install(await payload('1.0.0'))).rejects.toMatchObject({ code: 'payload_invalid' });
    expect(existsSync(path.join(installRoot, 'versions', '1.0.0'))).toBe(false);
    await installation.install(await payload('1.0.0'));
    for (const throws of [true, false]) {
      fail = throws;
      await expect(tampering.install(await payload('1.0.0'))).rejects.toMatchObject({ code: 'payload_invalid' });
      expect(await fs.readFile(path.join(installRoot, 'versions', '1.0.0', 'host.js'), 'utf8')).toBe('// 1.0.0');
    }
  });

  it.each([
    ['letter case', 'A.js', 'a.js', 'A.js and a.js'],
    ['a directory\'s letter case', 'Lib/x.js', 'lib/y.js', 'Lib and lib'],
    ['a final sigma', '\u03c3.js', '\u03c2.js', '\u03c3.js and \u03c2.js'],
    ['a final sigma JavaScript lowercases in context', '\u039f\u03a3', '\u03bf\u03c3', '\u039f\u03a3 and \u03bf\u03c3'],
    ['a directory\'s final sigma', '\u039f\u03a3/x.js', '\u03bf\u03c3/y.js', '\u039f\u03a3 and \u03bf\u03c3'],
    ['Unicode normalization', '\u00e9.js', 'e\u0301.js', '\u00e9.js and e\u0301.js'],
    ['sharp s', '\u00df.js', 'ss.js', '\u00df.js and ss.js'],
    ['capital sharp s', '\u1e9e.js', 'ss.js', '\u1e9e.js and ss.js'],
    // The code points one pass of upper then lower missed: an uppercase that decomposes, against its NFC spelling.
    ...['\u0390', '\u03b0', '\u1fd2', '\u1fd3', '\u1fd7', '\u1fe2', '\u1fe3', '\u1fe7'].map((point) => {
      const upper = point.toUpperCase().normalize('NFC');
      return [`U+${point.codePointAt(0)!.toString(16).toUpperCase()} and its uppercase`, `${point}.js`, `${upper}.js`, `${point}.js and ${upper}.js`];
    }),
    ['the manifest\'s own name', 'x.js', 'BYOK-PAYLOAD.JSON', 'byok-payload.json and BYOK-PAYLOAD.JSON'],
    ['the manifest\'s own name as a directory', 'x.js', 'Byok-Payload.json/y.js', 'byok-payload.json and Byok-Payload.json'],
  ])('a manifest naming two paths that differ only in %s is payload_name_collision before anything is staged (#1962)', async (_label, first, second, named) => {
    const dir = await payload('1.0.0', { [first]: 'same' });
    const manifestPath = path.join(dir, SERVICE_PAYLOAD_MANIFEST);
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as ServicePayloadManifest;
    await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, files: { ...manifest.files, [second]: manifest.files[first] } }));
    await expect(installation.install(dir)).rejects.toMatchObject({ code: 'payload_name_collision', message: expect.stringContaining(named) });
    expect(existsSync(path.join(installRoot, 'versions'))).toBe(false);
  });

  it('the payload collision key is idempotent and unchanged by uppercasing, lowercasing or decomposing any code point (#1962)', () => {
    // Run on every Node version: a Unicode table change that breaks the key fails here.
    const broken: string[] = [];
    for (let point = 0; point <= 0x10ffff; point += 1) {
      if (point >= 0xd800 && point <= 0xdfff) continue;
      const character = String.fromCodePoint(point);
      // No case and no decomposition: every step leaves it as it is, so there is nothing to check.
      if (character.toUpperCase() === character && character.toLowerCase() === character && character.normalize('NFD') === character && character.normalize('NFC') === character) continue;
      const key = collisionKey(character);
      for (const variant of [key, character.toUpperCase(), character.toLowerCase(), character.normalize('NFD')]) {
        if (collisionKey(variant) !== key) broken.push(`U+${point.toString(16).toUpperCase()} ${variant}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it('a verifier that removes the staged copy or renames a file in it is payload_invalid, naming the copy (#1962)', async () => {
    const removing = installationOver(fakeLifecycle(), { verifyPayload: (dir) => fs.rm(dir, { recursive: true, force: true }) });
    await expect(removing.install(await payload('1.0.0'))).rejects.toMatchObject({ code: 'payload_invalid', message: expect.stringContaining('.staging-'), cause: { code: 'ENOENT' } });
    // Another spelling of a listed name: on a case-insensitive volume the listed name still opens it.
    const renaming = installationOver(fakeLifecycle(), {
      verifyPayload: async (dir) => {
        await fs.rename(path.join(dir, 'host.js'), path.join(dir, 'tmp.js'));
        await fs.rename(path.join(dir, 'tmp.js'), path.join(dir, 'HOST.js'));
      },
    });
    await expect(renaming.install(await payload('1.0.0'))).rejects.toMatchObject({ code: 'payload_invalid', message: expect.stringContaining('.staging-') });
    expect(existsSync(path.join(installRoot, 'versions', '1.0.0'))).toBe(false);
  });

  it('a copy that overwrites an earlier one, as two names on a case-insensitive volume do, is payload_invalid (#1962)', async () => {
    const dir = await payload('1.0.0', { 'A.js': 'first', 'b.js': 'second' });
    const copyFile = fs.copyFile.bind(fs);
    // b.js lands on A.js, as a.js would on a case-insensitive install volume.
    const collide = vi.spyOn(fs, 'copyFile').mockImplementation((async (source: string, destination: string, mode?: number) => {
      if (path.basename(String(destination)) !== 'b.js') return copyFile(source, destination, mode);
      const first = path.join(path.dirname(String(destination)), 'A.js');
      await copyFile(source, first, mode);
      await fs.link(first, destination);
    }) as typeof fs.copyFile);
    const error = await installation.install(dir).catch((caught: unknown) => caught).finally(() => collide.mockRestore());
    expect(error).toMatchObject({ code: 'payload_invalid' });
    expect(existsSync(path.join(installRoot, 'versions', '1.0.0'))).toBe(false);
  });

  it('upgrade stops, prechecks, snapshots, switches and confirms health', async () => {
    await installation.install(await payload('1.0.0'));
    events = [];
    const receipt = await installation.upgrade(await payload('2.0.0'));
    expect(receipt).toMatchObject({ state: 'switched', from: '1.0.0', to: '2.0.0' });
    expect(events).toEqual(['stop', 'start', 'health 2.0.0']);
    expect([await pointer('current'), await pointer('previous')]).toEqual(['2.0.0', '1.0.0']);
    expect(await installation.receipt()).toEqual(receipt);

    // A third version prunes the oldest; current and previous stay.
    await installation.upgrade(await payload('3.0.0'));
    expect((await fs.readdir(path.join(installRoot, 'versions'))).sort()).toEqual(['2.0.0', '3.0.0']);
    expect(await fs.readdir(path.join(installRoot, 'snapshots'))).toEqual(['3.0.0']);

    // Pruning after the switch is cleanup (#1986): a removal failure keeps the committed upgrade, and the next prune removes it.
    const originalRm = fs.rm.bind(fs);
    const rm = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === path.join(installRoot, 'snapshots', '3.0.0')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return originalRm(target, options);
    });
    const switched = await installation.upgrade(await payload('4.0.0')).finally(() => rm.mockRestore());
    expect(switched).toMatchObject({ state: 'switched', from: '3.0.0', to: '4.0.0' });
    expect((await fs.readdir(path.join(installRoot, 'snapshots'))).sort()).toEqual(['3.0.0', '4.0.0']);
    await installation.upgrade(await payload('5.0.0'));
    expect((await fs.readdir(path.join(installRoot, 'versions'))).sort()).toEqual(['4.0.0', '5.0.0']);
    expect(await fs.readdir(path.join(installRoot, 'snapshots'))).toEqual(['5.0.0']);
  });

  it('stops before the switch when the candidate needs a new store path, and restarts the old version', async () => {
    await installation.install(await payload('1.0.0'));
    await verdicts('new-path-repair');
    events = [];
    const error = await installation.upgrade(await payload('2.0.0')).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ServiceInstallationError);
    expect(error).toMatchObject({ code: 'store_repair_required', stores: [{ verdict: 'new-path-repair', path: db }] });
    expect(events).toEqual(['stop', 'start', 'health 1.0.0']);
    expect(await pointer('current')).toBe('1.0.0');
    expect(await installation.receipt()).toMatchObject({ state: 'failed', code: 'store_repair_required', from: '1.0.0', to: '2.0.0' });
  });

  it('a candidate whose precheck gives no verdict is not switched to', async () => {
    await installation.install(await payload('1.0.0'));
    await fs.writeFile(path.join(root, 'verdicts.json'), 'not json');
    await expect(installation.upgrade(await payload('2.0.0'))).rejects.toMatchObject({ code: 'precheck_failed' });
    expect(await pointer('current')).toBe('1.0.0');
  });

  it('a failed health check restores the old version and its store snapshot together', async () => {
    await installation.install(await payload('1.0.0'));
    unhealthy.add('2.0.0');
    // The candidate rewrites the store and adds a journal before it fails.
    onHealth = async (version) => {
      if (version !== '2.0.0') return;
      await fs.writeFile(db, 'v2 data');
      await fs.rm(`${db}-wal`);
      await fs.writeFile(`${db}-journal`, 'v2 journal');
    };
    events = [];
    await expect(installation.upgrade(await payload('2.0.0'))).rejects.toMatchObject({ code: 'health_check_failed' });
    expect(events).toEqual(['stop', 'start', 'health 2.0.0', 'stop', 'start', 'health 1.0.0']);
    expect(await pointer('current')).toBe('1.0.0');
    expect(await pointer('previous')).toBeUndefined();
    expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
    expect(await fs.readFile(`${db}-wal`, 'utf8')).toBe('v1 wal');
    await expect(fs.access(`${db}-journal`)).rejects.toThrow();
    expect(await installation.receipt()).toMatchObject({ state: 'rolled-back', code: 'health_check_failed', from: '1.0.0', to: '2.0.0' });
  });

  it('a timed-out start of the candidate is health_check_failed with service_command_timeout in cause, and `current` names the restored version once the upgrade has failed (#1971)', async () => {
    const unitPath = path.join(root, 'unit');
    let late: (() => Promise<string | undefined>) | undefined;
    const unit: PlatformUnit = {
      serviceName: 'svc', unitPath, launcherPath: unitPath,
      files: () => [{ path: unitPath, content: SERVICE_UNIT_MARKER }],
      activate: async () => { events.push('install'); }, deactivate: async () => undefined, removeFiles: async () => undefined,
      start: async () => {
        if (late !== undefined || (await pointer('current')) !== '2.0.0') { events.push('start'); return; }
        // A start that lands after upgrade() has failed: the launcher would run what `current` names then.
        late = () => pointer('current');
        throw new PlatformCommandTimeoutError('launchctl timed out', false);
      },
      stop: async () => { events.push('stop'); },
      query: async () => ({ running: true, determinate: true, detail: 'fake' }),
    };
    const def = { name: 'svc', storeDir, logDir: path.join(storeDir, 'service-logs'), owner: 'app', program: { command: process.execPath, args: [] } };
    installation = installationOver(createManagedLifecycle(def, unit));
    await installation.install(await payload('1.0.0'));
    events = [];
    const error = await installation.upgrade(await payload('2.0.0')).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'health_check_failed', cause: { code: 'service_command_timeout', exitConfirmed: false } });
    expect((error as Error).cause).toBeInstanceOf(ServiceUnitError);
    expect(await late!()).toBe('1.0.0');
    expect(events).toEqual(['stop', 'stop', 'start', 'health 1.0.0']);
    expect(await installation.receipt()).toMatchObject({ state: 'rolled-back', code: 'health_check_failed', from: '1.0.0', to: '2.0.0' });
  });

  it('reports rollback_unhealthy when the restored version fails too', async () => {
    await installation.install(await payload('1.0.0'));
    unhealthy.add('2.0.0');
    unhealthy.add('1.0.0');
    // The receipt records the double failure; the error keeps the first failure's code (#2010).
    const error = await installation.upgrade(await payload('2.0.0')).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'health_check_failed' });
    expect(causes(error)).toEqual([expect.objectContaining({ code: 'health_check_failed' }), expect.any(Error)]);
    expect(await installation.receipt()).toMatchObject({ state: 'failed', code: 'rollback_unhealthy' });
  });

  it('rollback restores previous and the snapshot once', async () => {
    await installation.install(await payload('1.0.0'));
    await installation.upgrade(await payload('2.0.0'));
    await fs.writeFile(db, 'v2 data');
    // On Windows the real store lease hardens the store with icacls. Its timeout, with the store gate's
    // release failing too, is public with its exitConfirmed and the release failure, and moves no pointer (#1971, #2002).
    const gates = vi.mocked(mutationGate.acquirePathMutationGate);
    const inner = gates.getMockImplementation()!;
    const fault = new Error('injected store gate release failure');
    let armed = false;
    gates.mockImplementation(async (input, options) => {
      const gate = await inner(input, options);
      return input.scope !== 'store' ? gate : { ...gate, release: async () => { await gate.release(); if (armed) { armed = false; throw fault; } } };
    });
    try {
      for (const exitConfirmed of [false, true]) {
        const timeout = new secureDir.SecureDirHardeningError(storeDir, 'icacls timed out', new PlatformCommandTimeoutError('icacls timed out', exitConfirmed));
        const hardening = vi.spyOn(secureDir, 'ensureSecureStoreRoot').mockImplementationOnce(async () => { armed = true; throw timeout; });
        const error = await installation.rollback().catch((caught: unknown) => caught).finally(() => hardening.mockRestore());
        expect(error).toMatchObject({ name: 'ServiceUnitError', code: 'service_command_timeout', exitConfirmed });
        expect(((error as Error).cause as AggregateError).errors).toEqual([timeout, fault]);
        expect(await pointer('current')).toBe('2.0.0');
      }
    } finally {
      gates.mockImplementation(inner);
    }
    const receipt = await installation.rollback();
    expect(receipt).toMatchObject({ state: 'rolled-back', from: '1.0.0', to: '2.0.0' });
    expect(receipt.code).toBeUndefined();
    expect(await pointer('current')).toBe('1.0.0');
    expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
    await expect(installation.rollback()).rejects.toMatchObject({ code: 'no_rollback' });
  });

  it('a failed upgrade keeps the earlier upgrade rollbackable: rollback then restores the version before it', async () => {
    await installation.install(await payload('1.0.0'));
    await installation.upgrade(await payload('2.0.0'));
    await fs.writeFile(db, 'v2 data');
    unhealthy.add('3.0.0');
    onHealth = async (version) => { if (version === '3.0.0') await fs.writeFile(db, 'v3 data'); };
    await expect(installation.upgrade(await payload('3.0.0'))).rejects.toMatchObject({ code: 'health_check_failed' });
    expect(await installation.receipt()).toMatchObject({ state: 'rolled-back', from: '2.0.0', to: '3.0.0', previous: '1.0.0' });
    expect([await pointer('current'), await pointer('previous')]).toEqual(['2.0.0', '1.0.0']);
    expect(await fs.readFile(db, 'utf8')).toBe('v2 data');
    // The rollback goes to 1.0.0 with the snapshot taken when 2.0.0 was switched to.
    expect(await installation.rollback()).toMatchObject({ state: 'rolled-back', from: '1.0.0', to: '2.0.0' });
    expect([await pointer('current'), await pointer('previous')]).toEqual(['1.0.0', undefined]);
    expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
    expect(await fs.readFile(`${db}-wal`, 'utf8')).toBe('v1 wal');
  });

  it('recover completes an interrupted switch deterministically: a crash between the two junction renames', async () => {
    await installation.install(await payload('1.0.0'));
    await installation.upgrade(await payload('2.0.0'));
    // The state a crash leaves mid-switch to 2.0.0 on Windows: `current` moved
    // aside, the new pointer not yet renamed in, the store already written.
    await fs.writeFile(path.join(installRoot, 'upgrade-receipt.json'), JSON.stringify({
      format: 'byok-service-upgrade-receipt', version: 2, state: 'pending', kind: 'upgrade', from: '1.0.0', to: '2.0.0', at: new Date().toISOString(),
    }));
    await fs.rename(path.join(installRoot, 'current'), path.join(installRoot, 'current.old'));
    await fs.symlink(path.join('versions', '2.0.0'), path.join(installRoot, 'current.next'));
    await fs.writeFile(db, 'half-written');

    await expect(installation.upgrade(await payload('3.0.0'))).rejects.toMatchObject({ code: 'upgrade_pending' });
    events = [];
    const receipt = await installation.recover();
    expect(receipt).toMatchObject({ state: 'rolled-back', code: 'upgrade_pending', from: '1.0.0', to: '2.0.0' });
    expect(events).toEqual(['stop', 'start', 'health 1.0.0']);
    expect(await pointer('current')).toBe('1.0.0');
    const residue = (await fs.readdir(installRoot)).filter((name) => name.endsWith('.old') || name.endsWith('.next'));
    expect(residue).toEqual([]);
    expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
    // Nothing pending is left: recover is a no-op that returns the receipt.
    expect(await installation.recover()).toEqual(receipt);
  });

  it('recovers a death between the stop intent and the stop: recover() restarts the known-good version', async () => {
    await installation.install(await payload('1.0.0'));
    await installation.upgrade(await payload('2.0.0'));
    await fs.writeFile(db, 'v2 data');
    // The process dies at the stop: the intent was already written, and
    // nothing after it is (the failed receipt write fails), so nothing restarts.
    const killed = new Error('process killed');
    const dying: ManagedServiceLifecycle = { ...fakeLifecycle(), stop: async () => { events.push('stop'); throw killed; } };
    const doomed = installationOver(dying);
    let writes = 0;
    const death = failRename((to) => to.endsWith('upgrade-receipt.json') && ++writes === 2);
    events = [];
    await expect(doomed.upgrade(await payload('3.0.0'))).rejects.toMatchObject({ code: 'upgrade_pending' });
    death.restore();
    expect(events).not.toContain('start');
    expect(await doomed.receipt()).toMatchObject({ state: 'pending', from: '2.0.0', to: '3.0.0' });
    expect(await pointer('current')).toBe('2.0.0');
    expect(await fs.readFile(db, 'utf8')).toBe('v2 data');

    events = [];
    const receipt = await installation.recover();
    expect(receipt).toMatchObject({ state: 'rolled-back', code: 'upgrade_pending', from: '2.0.0', to: '3.0.0' });
    // `current` still names 2.0.0, so its stores are its own: recover() starts it as it is (#2011).
    expect(events).toEqual(['start', 'health 2.0.0']);
    expect(await pointer('current')).toBe('2.0.0');
    expect(await fs.readFile(db, 'utf8')).toBe('v2 data');
  });

  it('refuses the running version and a different payload under a staged id', async () => {
    await installation.install(await payload('1.0.0'));
    await expect(installation.upgrade(await payload('1.0.0'))).rejects.toMatchObject({ code: 'version_current' });
    await installation.upgrade(await payload('2.0.0'));
    await installation.rollback();
    await expect(installation.upgrade(await payload('2.0.0', { 'host.js': 'other' }))).rejects.toMatchObject({ code: 'version_conflict' });
    // The same files under a different manifest (#1842: Host meta) are a different payload too.
    const relabeled = await payload('2.0.0');
    const manifest = JSON.parse(await fs.readFile(path.join(relabeled, SERVICE_PAYLOAD_MANIFEST), 'utf8')) as ServicePayloadManifest;
    await fs.writeFile(path.join(relabeled, SERVICE_PAYLOAD_MANIFEST), JSON.stringify({ ...manifest, meta: { build: 2 } }));
    await expect(installation.upgrade(relabeled)).rejects.toMatchObject({ code: 'version_conflict' });
  });

  const uninstallVia = (deactivate: () => Promise<void>, removeFiles: () => Promise<void> = async () => undefined) => {
    const base = fakeLifecycle();
    installation = installationOver({ ...base, owned: (operation) => withServiceOwnerGate(() => operation({ ...fakeHeld(), deactivate, removeFiles })) });
  };
  const layout = async () => [await pointer('current'), await pointer('previous'), await fs.readdir(path.join(installRoot, 'versions'))];

  it.each([false, true])('uninstall stops the service while current is present, removes current before the unit files, then removes the versions, pointers, snapshots, receipt and record, and leaves the store (upgraded: %s, #2274, #2279)', async (upgraded) => {
    // The Host's stop program runs from under current, as the Windows lifecycle's deactivate does.
    const seen: unknown[] = [];
    uninstallVia(async () => { seen.push(await layout()); }, async () => { seen.push(await layout()); });
    await installation.install(await payload('1.0.0'));
    if (upgraded) await installation.upgrade(await payload('2.0.0'));
    await installation.uninstall();
    const versions = upgraded ? ['1.0.0', '2.0.0'] : ['1.0.0'];
    const previous = upgraded ? '1.0.0' : undefined;
    expect(seen).toEqual([[upgraded ? '2.0.0' : '1.0.0', previous, versions], [undefined, previous, versions]]);
    expect(await fs.readdir(installRoot)).toEqual([]);
    expect(await readServiceInstallationRecord(storeDir)).toBeUndefined();
    expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
  });

  it('uninstall throws a failed stop as is and removes nothing (#2274)', async () => {
    const failed = new ServiceUnitError('service_stop_failed');
    const stop = vi.fn(async () => { throw failed; });
    const removeFiles = vi.fn(async () => undefined);
    uninstallVia(stop, removeFiles);
    await installation.install(await payload('1.0.0'));
    await installation.upgrade(await payload('2.0.0'));
    const receipt = await installation.receipt();
    await expect(installation.uninstall()).rejects.toBe(failed);
    expect([stop.mock.calls.length, removeFiles.mock.calls.length, ...await layout(), await installation.receipt()]).toEqual([1, 0, '2.0.0', '1.0.0', ['1.0.0', '2.0.0'], receipt]);
  });

  it('uninstall releases the Agent-home leases once the service is stopped; a running writer is agent_home_lease_held and removes nothing, and a retry reports the kept markers (#2333)', async () => {
    const failed = new AgentHomeLeaseHeldError('held', 'writer-running', '/homes/agents/a/.byok/agent-home.lease');
    const deactivate = vi.fn(async () => undefined);
    const releaseStoreLeases = vi.fn<() => Promise<{ kept: { own: number; foreignOwner: number; corrupt: number } }>>()
      .mockRejectedValueOnce(failed).mockResolvedValue({ kept: { own: 1, foreignOwner: 1, corrupt: 0 } });
    const base = fakeLifecycle();
    installation = installationOver({ ...base, owned: (operation) => withServiceOwnerGate(() => operation({ ...fakeHeld(), deactivate })) }, { releaseStoreLeases });
    await installation.install(await payload('1.0.0'));
    await expect(installation.uninstall()).rejects.toMatchObject({ code: 'agent_home_lease_held', cause: failed });
    expect([deactivate.mock.calls.length, releaseStoreLeases.mock.calls.length, ...await layout()]).toEqual([1, 1, '1.0.0', undefined, ['1.0.0']]);
    await expect(installation.uninstall()).resolves.toEqual({ keptAgentHomeLeases: 2 });
    expect(await fs.readdir(installRoot)).toEqual([]);
  });

  it('uninstall whose unit removal fails after the stop leaves no current, so the unit starts no payload; a retry finishes (#2279)', async () => {
    const failed = new Error('unit removal failed');
    uninstallVia(async () => undefined, vi.fn<() => Promise<void>>().mockRejectedValueOnce(failed).mockResolvedValue(undefined));
    await installation.install(await payload('1.0.0'));
    await installation.upgrade(await payload('2.0.0'));
    await expect(installation.uninstall()).rejects.toBe(failed);
    expect(await layout()).toEqual([undefined, '1.0.0', ['1.0.0', '2.0.0']]);
    await installation.uninstall();
    expect(await fs.readdir(installRoot)).toEqual([]);
  });
  it.each(['uninstall', 'failed install'] as const)('a Windows user service whose stop program lives under current: a retry after a failed unit removal (%s) finishes without running it again (#2279)', async (first) => {
    const unitFs = memoryServiceFs();
    let running = false;
    let unitRemovalFailures = 1;
    unitFs.rm.mockImplementation(async (file: string) => {
      if (file.endsWith('svc.cmd') && unitRemovalFailures-- > 0) throw Object.assign(new Error('unit busy'), { code: 'EPERM' });
      unitFs.files.delete(file);
    });
    // The stop program exits 0 only while current exists, as one under current does.
    const stops: boolean[] = [];
    const def = { name: 'svc', storeDir, logDir: path.join(storeDir, 'service-logs'), owner: 'app', program: { command: process.execPath, args: [] }, windows: { scope: 'user' as const, stop: { command: 'stop', args: [] } } };
    installation = installationOver(createWindowsUserLifecycle(def, {
      fs: unitFs, appData: () => '/appdata', now: () => 0, sleep: async () => undefined,
      run: async () => ({ code: 0, stdout: running ? '4242' : '', stderr: '' }),
      launchUnit: async () => { running = true; },
      runStopProgram: async () => {
        const present = existsSync(path.join(installRoot, 'current'));
        stops.push(present);
        if (present) running = false;
        return present ? 0 : 1;
      },
    }));
    if (first === 'failed install') unhealthy.add('1.0.0');
    const failing = installation.install(await payload('1.0.0'));
    if (first === 'failed install') await expect(failing).rejects.toMatchObject({ code: 'install_health_check_failed' });
    else {
      await failing;
      await expect(installation.uninstall()).rejects.toMatchObject({ code: 'EPERM' });
    }
    expect([stops, await pointer('current'), [...unitFs.files.keys()].some((file) => file.endsWith('svc.cmd'))]).toEqual([[true], undefined, true]);
    await installation.uninstall();
    expect([stops, [...unitFs.files.keys()].some((file) => file.endsWith('svc.cmd')), existsSync(path.join(installRoot, 'versions'))]).toEqual([[true], false, false]);
  });

  describe('install store preparation (#1983)', () => {
    const migrating = (verdict = 'accepted') => installationOver(fakeLifecycle(), {
      precheck: (versionDir) => {
        events.push('precheck');
        return { command: process.execPath, args: [path.join(versionDir, 'precheck.cjs'), path.join(root, 'verdicts.json')] };
      },
      migrate: (versionDir) => {
        events.push('migrate');
        return { command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, verdict] };
      },
    });
    const snapshotNames = async () => fs.readdir(path.join(installRoot, 'snapshots'));
    const expectUninstalled = async (versions: string[] = []) => {
      expect(await pointer('current')).toBeUndefined();
      expect(await readServiceInstallationRecord(storeDir)).toBeUndefined();
      expect(await fs.readdir(path.join(installRoot, 'versions'))).toEqual(versions);
      expect(events).not.toContain('install');
      expect(Object.keys(await tree(installRoot)).some((file) => file.startsWith(path.join('snapshots', '.install-')))).toBe(false);
    };

    it('snapshots and migrates kept stores before installing, then confirms health', async () => {
      installation = migrating();
      await verdicts('migration-required');
      onHealth = async () => {
        expect(await fs.readFile(db, 'utf8')).toBe('migrated data');
        const snapshots = await fs.readdir(path.join(installRoot, 'snapshots'));
        expect(snapshots).toHaveLength(1);
        expect(await fs.readFile(path.join(installRoot, 'snapshots', snapshots[0]!, '0'), 'utf8')).toBe('v1 data');
      };
      await installation.install(await payload('2.0.0', { 'migrate.cjs': MIGRATE }));
      expect(events).toEqual(['stop', 'precheck', 'migrate', 'precheck', 'install', 'start', 'health 2.0.0']);
      expect(await pointer('current')).toBe('2.0.0');
      expect(await fs.readdir(path.join(installRoot, 'snapshots'))).toEqual([]);
      expect(await installation.receipt()).toBeUndefined();
    });

    it('resolves a healthy migrated install when temporary snapshot removal fails', async () => {
      const unitPath = path.join(root, 'service.unit');
      const launcherPath = path.join(root, 'service.launcher');
      let running = false;
      const def = { name: 'svc', storeDir, logDir: path.join(storeDir, 'service-logs'), owner: 'app', program: { command: process.execPath, args: [] } };
      const unit: PlatformUnit = {
        serviceName: 'svc', unitPath, launcherPath,
        files: () => [unitPath, launcherPath].map((file) => ({ path: file, content: SERVICE_UNIT_MARKER })),
        activate: async () => { running = true; }, deactivate: async () => { running = false; },
        removeFiles: async () => { for (const file of [unitPath, launcherPath]) await fs.rm(file); },
        start: async () => { running = true; }, stop: async () => { running = false; },
        query: async () => ({ running, determinate: true, detail: 'fake' }),
      };
      installation = installationOver(createManagedLifecycle(def, unit), {
        migrate: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, 'accepted'] }),
      });
      await verdicts('migration-required');
      let healthy = false;
      let leftover: string | undefined;
      onHealth = async () => { healthy = true; };
      const originalRm = fs.rm.bind(fs);
      const fault = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
        if (healthy && path.dirname(String(file)) === path.join(installRoot, 'snapshots') && path.basename(String(file)).startsWith('.install-')) {
          leftover = String(file);
          throw Object.assign(new Error('snapshot cleanup denied'), { code: 'EACCES' });
        }
        return originalRm(file, options);
      });
      try {
        await expect(installation.install(await payload('2.0.0', { 'migrate.cjs': MIGRATE }))).resolves.toBeUndefined();
      } finally {
        fault.mockRestore();
      }
      expect(leftover).toBeDefined();
      expect(await installation.lifecycle.status()).toMatchObject({ installed: true, running: true });
      expect(await pointer('current')).toBe('2.0.0');
      expect(await readServiceInstallationRecord(storeDir)).toMatchObject({ installRoot });
      expect(await fs.readFile(db, 'utf8')).toBe('migrated data');
      expect(await fs.readFile(path.join(leftover!, '0'), 'utf8')).toBe('v1 data');
      expect(await installation.receipt()).toBeUndefined();
    });

    it('lists install snapshots once under the install-root gate, refuses two repair snapshots, and holds the root against another installation (#2001)', async () => {
      const repairs = [`.install-repair-${randomUUID()}`, `.install-repair-${randomUUID()}`];
      for (const name of repairs) await fs.mkdir(path.join(installRoot, 'snapshots', name), { recursive: true });
      const error = await installation.install(await payload('2.0.0')).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: 'upgrade_pending' });
      for (const name of repairs) expect((error as Error).message).toContain(path.join(installRoot, 'snapshots', name));
      expect(events).toEqual(['deactivate', 'removeFiles']);
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
      expect((await snapshotNames()).sort()).toEqual(repairs.sort());
      expect(existsSync(path.join(installRoot, 'versions'))).toBe(false);
      for (const name of repairs) await fs.rm(path.join(installRoot, 'snapshots', name), { recursive: true });

      // One repair snapshot and a stop that fails: the stores may be partial, so the marked unit is not started.
      const repair = `.install-repair-${randomUUID()}`;
      await fs.mkdir(path.join(installRoot, 'snapshots', repair), { recursive: true });
      events.length = 0;
      installation = installationOver({ ...fakeLifecycle(), stop: async () => { events.push('stop'); throw new Error('stop failed'); } });
      await expect(installation.install(await payload('2.0.0'))).rejects.toThrow(`the snapshot is retained at ${path.join(installRoot, 'snapshots', repair)}`);
      expect(events).not.toContain('start');
      await fs.rm(path.join(installRoot, 'snapshots', repair), { recursive: true });

      // Owner gates under different gate roots do not exclude each other; owned() without the gate models that.
      // The install-root gate does: while A holds it, every operation of B is lifecycle_owner_busy and writes nothing.
      const ungated = (base: ManagedServiceLifecycle): ManagedServiceLifecycle => ({ ...base, owned: (operation) => operation(fakeHeld()) });
      // The root does not exist yet. On a case-insensitive volume B also spells it in another case.
      await fs.rm(installRoot, { recursive: true, force: true });
      const alias = installRoot.toUpperCase();
      const b = installationOver(ungated(fakeLifecycle()), existsSync(path.dirname(alias)) ? { installRoot: alias } : {});
      const [three, four] = [await payload('3.0.0'), await payload('4.0.0')];
      let refusals: unknown[] = [];
      // B runs while A holds the gate and before A stages anything.
      installation = installationOver({ ...ungated(fakeLifecycle()), inspect: async () => {
        const snap = async () => (existsSync(installRoot) ? tree(installRoot) : {});
        const before = await snap();
        refusals = await Promise.all([b.install(four), b.upgrade(four), b.rollback(), b.recover(), b.uninstall()].map((operation) => operation.catch((caught: unknown) => caught)));
        expect(await snap()).toEqual(before);
        return { state: 'exact', unitPath: 'unit', launcherPath: 'launcher' };
      } });
      await installation.install(three);
      expect(refusals).toEqual(Array(5).fill(expect.objectContaining({ code: 'lifecycle_owner_busy' })));
      expect(await pointer('current')).toBe('3.0.0');

      // On POSIX an install root another user owns is refused before anything is written, also when
      // it did not exist yet and the other user created it first.
      await installation.uninstall();
      await fs.rm(installRoot, { recursive: true, force: true });
      if (process.geteuid === undefined) return;
      const spellings = [installRoot, path.join(await fs.realpath(path.dirname(installRoot)), path.basename(installRoot))];
      const owned = <F extends (at: string, ...rest: []) => Promise<Stats>>(real: F) => (async (at: string, ...rest: []) => {
        const stat = await real(at, ...rest);
        return spellings.includes(at) ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: stat.uid + 1 }) : stat;
      }) as F;
      const [lstat, stat, mkdir] = [fs.lstat.bind(fs), fs.stat.bind(fs), fs.mkdir.bind(fs)];
      const foreign: Array<{ mockRestore(): void }> = [vi.spyOn(fs, 'lstat').mockImplementation(owned(lstat)), vi.spyOn(fs, 'stat').mockImplementation(owned(stat))];
      try {
        for (const created of ['before', 'in the race'] as const) {
          if (created === 'before') await fs.mkdir(installRoot);
          else {
            await fs.rm(installRoot, { recursive: true });
            foreign.push(vi.spyOn(fs, 'mkdir').mockImplementation((async (at: string, ...rest: []) => {
              const made = await mkdir(at, ...rest);
              if (spellings.includes(at)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
              return made;
            }) as typeof fs.mkdir));
          }
          await expect(installation.install(three)).rejects.toMatchObject({ code: 'install_root_foreign_owner' });
          expect(await tree(installRoot)).toEqual({});
        }
      } finally {
        for (const spy of foreign) spy.mockRestore();
      }
    });

    it.skipIf(process.platform === 'win32')('an install root another user could rename or replace is install_root_ancestor_unsafe before anything is written (#2028)', async () => {
      // Refusals name the directory as resolved: root's own links (macOS /tmp, /var) pass and are followed.
      const real = await fs.realpath(root);
      const shared = path.join(real, 'shared');
      const app = path.join(shared, 'app');
      await fs.mkdir(app, { recursive: true });
      const over = installationOver(fakeLifecycle(), { installRoot: path.join(root, 'shared', 'app') });
      // A parent anyone can write without the sticky bit, then the root itself; a sticky parent like /tmp is accepted.
      for (const [dir, mode] of [[shared, 0o777], [app, 0o777]] as const) {
        await fs.chmod(dir, mode);
        await expect(over.recover()).rejects.toMatchObject({ code: 'install_root_ancestor_unsafe', message: expect.stringContaining(`${dir} (writable by everyone, no sticky bit)`) });
        expect(await tree(app)).toEqual({});
        await fs.chmod(dir, 0o755);
      }
      // A missing root is not created under an unchecked parent.
      await fs.rm(app, { recursive: true });
      await fs.chmod(shared, 0o777);
      await expect(over.recover()).rejects.toMatchObject({ code: 'install_root_ancestor_unsafe' });
      expect(existsSync(app)).toBe(false);
      await fs.chmod(shared, 0o1777);
      await expect(over.recover()).resolves.toBeUndefined();
    });

    // A real second uid is provisioned only by the GitHub CI step. Local runs
    // deliberately skip: they must neither create users nor invoke sudo.
    it.skipIf(process.env.BYOK_TWO_USER_TEST !== '1').each([0o777, 0o1777])(
      'real two-user ancestor replacement, mode %i (#2153; requires CI BYOK_TWO_USER_TEST=1 and BYOK_TWO_USER_NAME)',
      async (mode) => {
        expect(process.env.GITHUB_ACTIONS).toBe('true');
        expect(['darwin', 'linux']).toContain(process.platform);
        const user = process.env.BYOK_TWO_USER_NAME;
        expect(user).toBeTruthy();
        expect(process.geteuid!()).not.toBe(0);
        // /tmp is traversable by both users, unlike the runner's private TMPDIR.
        const scratch = await fs.realpath(await fs.mkdtemp('/tmp/byok-two-user-'));
        try {
          await fs.chmod(scratch, 0o755);
          const shared = path.join(scratch, 'shared');
          const entry = path.join(shared, 'entry');
          const moved = path.join(shared, 'moved');
          const target = path.join(scratch, 'target');
          await fs.mkdir(entry, { recursive: true });
          await fs.mkdir(target);
          await fs.chmod(shared, mode);
          const beforeEntry = await fs.lstat(entry);
          // Python was warmed before the cases; the attack keeps its own 30s budget.
          const attack = spawnSync('sudo', ['-n', '-u', user!, '--', '/usr/bin/python3', '-c', `
import errno, json, os, sys
shared, entry, moved, target = sys.argv[1:]
# Prove this uid can traverse the fixture and write its own entry in either mode.
with open(os.path.join(shared, 'attacker-probe'), 'w') as probe:
    probe.write('second user')
result = {'uid': os.geteuid()}
for name, operation in [('rename', lambda: os.rename(entry, moved)),
                        ('symlink', lambda: os.symlink(target, entry))]:
    try:
        operation()
        result[name] = None
    except OSError as error:
        result[name] = errno.errorcode[error.errno]
print(json.dumps(result))
`, shared, entry, moved, target], { cwd: scratch, encoding: 'utf8', timeout: 30_000 });
          expect(attack.error).toBeUndefined();
          expect(attack.status, attack.stderr).toBe(0);
          const result = JSON.parse(attack.stdout) as { uid: number; rename: string | null; symlink: string | null };
          expect(result.uid).not.toBe(0);
          expect(result.uid).not.toBe(process.geteuid!());
          expect((await fs.lstat(path.join(shared, 'attacker-probe'))).uid).toBe(result.uid);
          const over = installationOver(fakeLifecycle(), { installRoot: path.join(entry, 'app') });
          if (mode === 0o777) {
            expect(result).toMatchObject({ rename: null, symlink: null });
            expect((await fs.lstat(moved)).ino).toBe(beforeEntry.ino);
            expect((await fs.lstat(entry)).uid).toBe(result.uid);
            expect(await fs.readlink(entry)).toBe(target);
            const before = [await tree(scratch), await tree(root)];
            // Observe real fs calls without replacing their implementations: even
            // a transient create-and-remove before the refusal is a failure.
            const writes = (['mkdir', 'open', 'writeFile', 'appendFile', 'rename', 'rm', 'unlink', 'copyFile', 'cp', 'symlink', 'chmod', 'chown'] as const)
              .map((method) => vi.spyOn(fs, method));
            try {
              await expect(over.recover()).rejects.toMatchObject({
                code: 'install_root_ancestor_unsafe', message: expect.stringContaining(shared),
              });
              for (const write of writes) expect(write).not.toHaveBeenCalled();
            } finally {
              for (const write of writes) write.mockRestore();
            }
            expect([await tree(scratch), await tree(root)]).toEqual(before);
            expect(existsSync(path.join(moved, 'app'))).toBe(false);
            expect(existsSync(path.join(target, 'app'))).toBe(false);
            expect(events).toEqual([]);
          } else {
            expect(['EPERM', 'EACCES']).toContain(result.rename);
            expect(result.symlink).toBe('EEXIST');
            expect((await fs.lstat(entry)).ino).toBe(beforeEntry.ino);
            expect((await fs.lstat(entry)).isDirectory()).toBe(true);
            expect(existsSync(moved)).toBe(false);
            await expect(over.recover()).resolves.toBeUndefined();
            expect((await fs.lstat(path.join(entry, 'app'))).uid).toBe(process.geteuid!());
            expect(await tree(target)).toEqual({});
          }
        } finally {
          await fs.rm(scratch, { recursive: true, force: true });
        }
      },
      60_000,
    );

    it.skipIf(process.platform === 'win32')('every directory and link a lookup of the install root reads is checked, through every hop (#2028)', async () => {
      const real = await fs.realpath(root);
      const [safe, shared, sticky] = [path.join(real, 'safe'), path.join(real, 'shared'), path.join(real, 'sticky')];
      await fs.mkdir(path.join(safe, 'real', 'app'), { recursive: true });
      await fs.mkdir(shared);
      await fs.mkdir(sticky);
      await fs.chmod(shared, 0o777);
      await fs.chmod(sticky, 0o1777);
      const refused = (installRoot: string) => installationOver(fakeLifecycle(), { installRoot }).recover();
      // safe/entry -> shared/hop -> safe/real: the middle directory is writable by everyone.
      await fs.symlink(path.join(shared, 'hop'), path.join(safe, 'entry'));
      await fs.symlink('../safe/real', path.join(shared, 'hop'));
      await expect(refused(path.join(safe, 'entry', 'app'))).rejects.toMatchObject({ code: 'install_root_ancestor_unsafe', message: expect.stringContaining(`${shared} (writable`) });
      // A link another user owns in a sticky directory: its owner could repoint it.
      const link = path.join(sticky, 'link');
      await fs.symlink(path.join(safe, 'real'), link);
      const lstat = fs.lstat.bind(fs);
      const foreign = vi.spyOn(fs, 'lstat').mockImplementation((async (at: string, ...rest: []) => {
        const stat = await lstat(at, ...rest);
        return at === link ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: stat.uid + 1 }) : stat;
      }) as typeof fs.lstat);
      await expect(refused(path.join(link, 'app')).finally(() => foreign.mockRestore())).rejects.toMatchObject({ code: 'install_root_ancestor_unsafe', message: expect.stringContaining(`${link} (owner uid`) });
      await expect(refused(path.join(link, 'app'))).resolves.toBeUndefined();
      // More than 40 links is refused, not an ELOOP.
      for (let n = 0; n < 41; n += 1) await fs.symlink(n === 40 ? path.join(safe, 'real') : `l${n + 1}`, path.join(safe, `l${n}`));
      await expect(refused(path.join(safe, 'l0', 'app'))).rejects.toMatchObject({ code: 'install_root_ancestor_unsafe', message: expect.stringContaining('more than 40 links') });
      // A .. in the install root, or after a missing directory in a link target, is refused before anything is created.
      await expect(refused(`${safe}/real/../real/app`)).rejects.toMatchObject({ code: 'install_root_ancestor_unsafe', message: expect.stringContaining('a .. segment') });
      await fs.symlink('new/../../shared', path.join(safe, 'via'));
      await expect(refused(path.join(safe, 'via', 'app'))).rejects.toMatchObject({ code: 'install_root_ancestor_unsafe', message: expect.stringContaining(`${path.join(safe, 'new')} (missing`) });
      expect(existsSync(path.join(safe, 'new'))).toBe(false);
      // A directory this user cannot read (root reads every directory).
      if (process.geteuid?.() === 0) return;
      const locked = path.join(safe, 'locked');
      await fs.mkdir(locked, { mode: 0o600 });
      await expect(refused(path.join(locked, 'app'))).rejects.toMatchObject({ code: 'install_root_ancestor_unsafe', message: expect.stringContaining(`${locked} (not readable)`) });
      expect(await fs.readdir(locked)).toEqual([]);
    });


    it('uninstall refuses a symlinked snapshots/ and changes nothing behind it', async () => {
      await installation.install(await payload('1.0.0'));
      const outside = path.join(root, 'outside');
      await fs.mkdir(path.join(outside, `.install-${randomUUID()}`), { recursive: true });
      await fs.writeFile(path.join(outside, 'unrelated'), 'unrelated data');
      await fs.rm(path.join(installRoot, 'snapshots'), { recursive: true, force: true });
      await fs.symlink(outside, path.join(installRoot, 'snapshots'));
      const before = await tree(outside);
      const symlinked = await installation.uninstall().catch((caught: unknown) => caught);
      expect(symlinked).toBeInstanceOf(ServiceInstallationError);
      expect(symlinked).toMatchObject({ code: 'snapshots_symlinked', message: expect.stringContaining(path.join(installRoot, 'snapshots')) });
      // Only an absent snapshots/ passes the check; any other lstat error is the caller's.
      const originalLstat = fs.lstat.bind(fs);
      const denied = Object.assign(new Error('lstat denied'), { code: 'EACCES' });
      const fault = vi.spyOn(fs, 'lstat').mockImplementation(async (file, options) => {
        if (String(file) === path.join(installRoot, 'snapshots')) throw denied;
        return originalLstat(file, options);
      });
      try {
        await expect(installation.uninstall()).rejects.toBe(denied);
      } finally {
        fault.mockRestore();
      }
      expect(await tree(outside)).toEqual(before);
      expect(events).not.toContain('deactivate');
      expect(await pointer('current')).toBe('1.0.0');
    });

    it('a later upgrade and uninstall keep install and repair snapshots, and snapshots/ around them', async () => {
      await installation.install(await payload('1.0.0'));
      const kept = [`.install-${randomUUID()}`, `.install-repair-${randomUUID()}`].sort();
      for (const name of kept) {
        await fs.mkdir(path.join(installRoot, 'snapshots', name), { recursive: true });
        await fs.writeFile(path.join(installRoot, 'snapshots', name, 'snapshot.json'), name);
      }
      await expect(installation.upgrade(await payload('2.0.0'))).resolves.toMatchObject({ state: 'switched', from: '1.0.0', to: '2.0.0' });
      expect((await fs.readdir(path.join(installRoot, 'snapshots'))).sort()).toEqual(['2.0.0', ...kept].sort());
      await installation.uninstall();
      expect(await fs.readdir(installRoot)).toEqual(['snapshots']);
      expect((await fs.readdir(path.join(installRoot, 'snapshots'))).sort()).toEqual(kept);
      for (const name of kept) expect(await fs.readFile(path.join(installRoot, 'snapshots', name, 'snapshot.json'), 'utf8')).toBe(name);
    });

    it.each([
      { verdict: 'rejected', reused: false }, { verdict: 'new-path-repair', reused: false },
      { verdict: 'rejected', reused: true }, { verdict: 'new-path-repair', reused: true },
    ])('refuses $verdict before writing a pointer, record or unit (reused staging: $reused)', async ({ verdict, reused }) => {
      installation = migrating();
      await verdicts(verdict);
      const candidate = await payload('2.0.0');
      if (reused) await fs.cp(candidate, path.join(installRoot, 'versions', '2.0.0'), { recursive: true });
      await expect(installation.install(candidate)).rejects.toMatchObject({ code: verdict === 'rejected' ? 'store_rejected' : 'store_repair_required' });
      // A version directory this call did not create may belong to another installation: it stays (#1991).
      await expectUninstalled(reused ? ['2.0.0'] : []);
      await expect(fs.lstat(path.join(installRoot, 'snapshots'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
      expect(events).toEqual(['stop', 'precheck', 'start']);
    });

    it.each(['migration exits nonzero', 'postcheck still requires migration', 'migration setup throws', 'postcheck fails'])('restores kept stores and removes staging when %s', async (mode) => {
      const setupError = new Error('no migration program');
      installation = mode === 'migration setup throws'
        ? installationOver(fakeLifecycle(), { migrate: () => { throw setupError; } })
        : migrating(mode === 'postcheck still requires migration' ? 'migration-required' : 'accepted');
      await verdicts('migration-required');
      const script = { 'migration exits nonzero': `${MIGRATE}\nprocess.exit(1);`, 'postcheck fails': `${MIGRATE}\nfs.writeFileSync(verdictsPath, '{');` }[mode] ?? MIGRATE;
      // Every failure after the snapshot is store_migration_failed; a setup or precheck error is its cause (#1984).
      const failed = await installation.install(await payload('2.0.0', { 'migrate.cjs': script })).catch((caught: unknown) => caught);
      expect(failed).toMatchObject({ code: 'store_migration_failed' });
      if (mode === 'migration setup throws') expect((failed as Error).cause).toBe(setupError);
      if (mode === 'postcheck fails') expect((failed as Error).cause).toMatchObject({ code: 'precheck_failed' });
      await expectUninstalled();
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
      expect(await fs.readFile(`${db}-wal`, 'utf8')).toBe('v1 wal');

      // A lease that then fails to release joins the store error instead of being dropped.
      await verdicts('migration-required');
      const releaseError = new Error('injected release failure');
      const original = daemonOwner.acquireDaemonOwner;
      const leaseFault = vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementation(async (...args) => {
        const lease = await original(...args);
        return { release: async () => { await lease.release(); throw releaseError; } };
      });
      try {
        const error = await installation.install(await payload('2.0.0', { 'migrate.cjs': script })).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ServiceInstallationError);
        expect(error).toMatchObject({ code: 'store_migration_failed', cause: { errors: [expect.objectContaining({ code: 'store_migration_failed' }), releaseError] } });
      } finally {
        leaseFault.mockRestore();
      }
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
    });

    it('without migrate refuses migration-required and keeps the stores intact', async () => {
      await verdicts('migration-required');
      await expect(installation.install(await payload('2.0.0'))).rejects.toMatchObject({ code: 'store_migration_required' });
      await expectUninstalled();
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
    });

    it('removes the failed installation and restores stores after migration then health failure', async () => {
      installation = migrating();
      await verdicts('migration-required');
      unhealthy.add('2.0.0');
      onHealth = async () => {
        await fs.writeFile(db, 'candidate data');
        await fs.rm(`${db}-wal`);
        await fs.writeFile(`${db}-journal`, 'candidate journal');
      };
      await expect(installation.install(await payload('2.0.0', { 'migrate.cjs': MIGRATE }))).rejects.toMatchObject({ code: 'install_health_check_failed' });
      expect(events).toContain('removeFiles');
      expect(await pointer('current')).toBeUndefined();
      expect(await readServiceInstallationRecord(storeDir)).toBeUndefined();
      expect(await fs.readdir(path.join(installRoot, 'versions'))).toEqual([]);
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
      expect(await fs.readFile(`${db}-wal`, 'utf8')).toBe('v1 wal');
      await expect(fs.lstat(`${db}-journal`)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it.each(['after', 'before'] as const)('keeps and names the unrestored migration snapshot when the failed service cannot be removed %s activation', async (when) => {
      const base = fakeLifecycle();
      const removal = new Error('service is still running');
      installation = installationOver({
        ...base,
        owned: (operation) => withServiceOwnerGate(() => operation({ ...fakeHeld(), deactivate: async () => { throw removal; } })),
      }, {
        migrate: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, 'accepted'] }),
      });
      await verdicts('migration-required');
      unhealthy.add('2.0.0');
      onHealth = async () => { await fs.writeFile(db, 'live candidate data'); };
      const fault = when === 'before' ? failRename((file) => file === path.join(installRoot, 'current')) : undefined;
      let error: unknown;
      try {
        error = await installation.install(await payload('2.0.0', { 'migrate.cjs': MIGRATE })).catch((caught: unknown) => caught);
      } finally {
        fault?.restore();
      }
      expect(error).toMatchObject({ code: 'install_health_check_failed', cause: { errors: [expect.anything(), removal] } });
      expect((error as Error).message).toContain('prepared store snapshot restoration');
      expect(await fs.readFile(db, 'utf8')).toBe(when === 'after' ? 'live candidate data' : 'migrated data');
      const snapshots = await snapshotNames();
      expect(snapshots).toEqual([expect.not.stringMatching(/^\.install-repair-/u)]);
      expect((error as Error).message).toContain(path.join(installRoot, 'snapshots', snapshots[0]!));
      expect(await pointer('current')).toBe(when === 'after' ? '2.0.0' : undefined);
      expect(await fs.readFile(path.join(installRoot, 'snapshots', snapshots[0]!, '0'), 'utf8')).toBe('v1 data');
      // Nothing of the failed call still holds the stores.
      await (await acquireDaemonOwner(storeDir, 'daemon')).release();
      await (await acquirePathMutationGate({ scope: 'store', targetPath: storeDir })).release();
    });

    it.each(['its removal failed after a completed restore', 'its restore and its repair rename failed'] as const)('refuses the next first install over an install snapshot leftover: %s', async (mode) => {
      installation = installationOver(fakeLifecycle(), {
        migrate: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, 'accepted'] }),
      });
      await verdicts('migration-required');
      const candidate = await payload('2.0.0', { 'migrate.cjs': `${MIGRATE}\nprocess.exit(1);` });
      const originalRm = fs.rm.bind(fs);
      const removal = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
        if (mode === 'its removal failed after a completed restore' && path.basename(String(file)).startsWith('.install-') && existsSync(path.join(String(file), 'snapshot.json'))) {
          throw Object.assign(new Error('snapshot cleanup denied'), { code: 'EACCES' });
        }
        return originalRm(file, options);
      });
      const restore = mode === 'its restore and its repair rename failed' ? failRestore() : undefined;
      const rename = mode === 'its restore and its repair rename failed' ? failRename((to) => path.basename(to).startsWith('.install-repair-')) : undefined;
      try {
        const first = await installation.install(candidate).catch((caught: unknown) => caught);
        if (mode === 'its removal failed after a completed restore') {
          expect(first).toMatchObject({ code: 'store_migration_failed' });
          expect(events.at(-1)).toBe('start');
          expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
        } else {
          expect(rename!.fired()).toBe(true);
          expect(first).toMatchObject({ code: 'upgrade_pending', message: expect.stringContaining('which recover() does not restore') });
          // Both failures, in order (#2010).
          expect(causes(first).slice(1, 3)).toEqual([restore!.restoreError, expect.objectContaining({ code: 'EIO' })]);
          expect(events).not.toContain('start');
          expect(existsSync(db)).toBe(false);
        }
      } finally {
        removal.mockRestore();
        restore?.restore();
        rename?.restore();
      }
      const leftover = await snapshotNames();
      expect(leftover).toEqual([expect.not.stringMatching(/^\.install-repair-/u)]);
      // Whatever the stores hold now, the leftover may be their only copy: the next install refuses and starts nothing.
      if (existsSync(db)) await fs.writeFile(db, 'later data');
      await verdicts(existsSync(db) ? 'accepted' : 'absent');
      events = [];
      const blocked = await installation.install(candidate).catch((caught: unknown) => caught);
      expect(blocked).toBeInstanceOf(ServiceInstallationError);
      expect(blocked).toMatchObject({ code: 'install_snapshot_leftover', message: expect.stringContaining(path.join(installRoot, 'snapshots', leftover[0]!)) });
      expect(events).not.toContain('start');
      expect(await pointer('current')).toBeUndefined();
      expect(await snapshotNames()).toEqual(leftover);
      if (mode === 'its removal failed after a completed restore') expect(await fs.readFile(db, 'utf8')).toBe('later data');
    });

    it('with no stores prepares an empty list and installs without migration', async () => {
      installation = migrating();
      await fs.writeFile(path.join(root, 'verdicts.json'), '[]');
      await installation.install(await payload('2.0.0'));
      expect(events).toEqual(['stop', 'precheck', 'install', 'start', 'health 2.0.0']);
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
    });

    it.each([
      { state: 'exact', refused: false }, { state: 'repairable', refused: true },
    ] as const)('stops a running owned $state unit and restarts after preparation refusal: $refused', async ({ state, refused }) => {
      const base = fakeLifecycle();
      let owner = await acquireDaemonOwner(storeDir, 'daemon');
      installation = installationOver({
        ...base,
        inspect: async () => ({ state, owner: 'app', unitPath: 'unit', launcherPath: 'launcher' }),
        stop: async () => { events.push('stop'); await owner.release(); },
        start: async () => {
          events.push('start');
          if (refused) {
            await expect(fs.lstat(path.join(installRoot, 'versions', '2.0.0'))).rejects.toMatchObject({ code: 'ENOENT' });
          }
          // Proves preparation released all leases/gates before starting.
          owner = await acquireDaemonOwner(storeDir, 'daemon');
        },
      });
      await verdicts(refused ? 'rejected' : 'accepted');
      try {
        const installing = installation.install(await payload('2.0.0'));
        if (refused) {
          await expect(installing).rejects.toMatchObject({ code: 'store_rejected' });
          expect(events).toEqual(['stop', 'start']);
          await expectUninstalled();
        } else {
          await expect(installing).resolves.toBeUndefined();
          expect(events).toEqual(['stop', 'install', 'start', 'health 2.0.0']);
          expect(await pointer('current')).toBe('2.0.0');
        }
      } finally {
        await owner.release();
      }
    });

    it.each(['absent', 'foreign'] as const)('refuses a busy daemon store without stopping the %s unit', async (state) => {
      const unitPath = path.join(root, 'unit');
      await fs.writeFile(unitPath, 'operator unit');
      installation = installationOver({
        ...fakeLifecycle(), inspect: async () => ({ state, unitPath, launcherPath: unitPath }),
      }, { stopTimeoutMs: 25 });
      const owner = await acquireDaemonOwner(storeDir, 'daemon');
      try {
        await expect(installation.install(await payload('2.0.0'), { replaceUnmarked: state === 'foreign' })).rejects.toMatchObject({ code: 'store_busy' });
      } finally {
        await owner.release();
      }
      await expectUninstalled();
      expect(events).toEqual([]);
      expect(await fs.readFile(unitPath, 'utf8')).toBe('operator unit');
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
    });

    it('replaces an allowed unmarked unit only after its stores are prepared', async () => {
      const unitPath = path.join(root, 'legacy.unit');
      const launcherPath = path.join(root, 'legacy.launcher');
      await fs.writeFile(unitPath, 'operator unit');
      const def = { name: 'svc', storeDir, logDir: path.join(storeDir, 'service-logs'), owner: 'app', program: { command: process.execPath, args: [] } };
      const unit: PlatformUnit = {
        serviceName: 'svc', unitPath, launcherPath,
        files: () => [unitPath, launcherPath].map((file) => ({ path: file, content: SERVICE_UNIT_MARKER })),
        activate: async () => { events.push('activate'); },
        deactivate: async () => { throw new Error('must not stop the unmarked unit during preparation'); },
        removeFiles: async () => undefined,
        start: async () => { events.push('start'); }, stop: async () => { throw new Error('must not stop the unmarked unit during preparation'); },
        query: async () => ({ running: true, determinate: true, detail: 'fake' }),
      };
      installation = installationOver(createManagedLifecycle(def, unit), {
        precheck: (versionDir) => {
          events.push('precheck');
          return { command: process.execPath, args: [path.join(versionDir, 'precheck.cjs'), path.join(root, 'verdicts.json')] };
        },
      });
      await installation.install(await payload('2.0.0'), { replaceUnmarked: true });
      expect(events).toEqual(['precheck', 'activate', 'start', 'health 2.0.0']);
      expect(await fs.readFile(unitPath, 'utf8')).toBe(SERVICE_UNIT_MARKER);
    });

    it.each(['current', 'installation.json'])('restores migrated stores after a failed %s write without touching an allowed foreign unit', async (target) => {
      const unitPath = path.join(root, 'foreign.unit');
      await fs.writeFile(unitPath, 'operator unit');
      const base = fakeLifecycle();
      const deactivate = vi.fn(async () => { throw new ServiceUnitError('service_unit_unmarked'); });
      installation = installationOver({
        ...base,
        inspect: async () => ({ state: 'foreign', unitPath, launcherPath: unitPath }),
        owned: (operation) => withServiceOwnerGate(() => operation({ ...fakeHeld(), deactivate })),
      }, {
        migrate: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, 'accepted'] }),
      });
      await verdicts('migration-required');
      const candidate = await payload('2.0.0', { 'migrate.cjs': MIGRATE });
      const destination = target === 'current' ? path.join(installRoot, target) : path.join(storeDir, 'service', target);
      const fault = failRename((file) => file === destination);
      try {
        await expect(installation.install(candidate, { replaceUnmarked: true })).rejects.toMatchObject({ code: 'install_health_check_failed', cause: { code: 'EIO' } });
      } finally {
        fault.restore();
      }
      expect(deactivate).not.toHaveBeenCalled();
      expect(await fs.readFile(unitPath, 'utf8')).toBe('operator unit');
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
      expect(await fs.readFile(`${db}-wal`, 'utf8')).toBe('v1 wal');
      await expectUninstalled();
    });

    it('keeps a lease release failure beside a removal failure in install cleanup (#1991)', async () => {
      installation = migrating();
      await verdicts('migration-required');
      const releaseError = new Error('injected release failure');
      const removalError = new Error('injected record removal failure');
      const original = daemonOwner.acquireDaemonOwner;
      const leaseFault = vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementationOnce(async (...args) => {
        const lease = await original(...args);
        return { release: async () => { await lease.release(); throw releaseError; } };
      });
      const record = path.join(storeDir, 'service', 'installation.json');
      const rename = failRename((file) => file === record);
      const originalRm = fs.rm.bind(fs);
      const rm = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
        if (String(target) === record) throw removalError;
        return originalRm(target, options);
      });
      const error = await installation.install(await payload('2.0.0', { 'migrate.cjs': MIGRATE })).catch((caught: unknown) => caught).finally(() => { rename.restore(); rm.mockRestore(); leaseFault.mockRestore(); });
      expect(error).toMatchObject({ code: 'install_health_check_failed', cause: { errors: [expect.objectContaining({ code: 'EIO' }), removalError, releaseError] } });
    });

    it('removes the marked unit after a failed preparation restore, so no boot or login starts it on partial stores', async () => {
      const unitPath = path.join(root, 'service.unit');
      const launcherPath = path.join(root, 'service.launcher');
      const unitEvents: string[] = [];
      let running = true;
      const removalError = new Error('injected unit removal failure');
      let removalFails = true;
      const def = { name: 'svc', storeDir, logDir: path.join(storeDir, 'service-logs'), owner: 'app', program: { command: process.execPath, args: [] } };
      const unit: PlatformUnit = {
        serviceName: 'svc', unitPath, launcherPath,
        files: () => [unitPath, launcherPath].map((file) => ({ path: file, content: SERVICE_UNIT_MARKER })),
        activate: async () => { unitEvents.push('activate'); }, deactivate: async () => { unitEvents.push('deactivate'); running = false; },
        removeFiles: async () => { unitEvents.push('remove'); if (removalFails) throw removalError; for (const file of [unitPath, launcherPath]) await fs.rm(file); },
        start: async () => { unitEvents.push('start'); running = true; }, stop: async () => { unitEvents.push('stop'); running = false; },
        query: async () => ({ running, determinate: true, detail: 'fake' }),
      };
      for (const file of [unitPath, launcherPath]) await fs.writeFile(file, SERVICE_UNIT_MARKER);
      installation = installationOver(createManagedLifecycle(def, unit), {
        migrate: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, 'accepted'] }),
      });
      await verdicts('migration-required');
      const fault = failRestore();
      try {
        // A removal that fails too names both the unit and the kept snapshot (#1991).
        const failed = await installation.install(await payload('2.0.0', { 'migrate.cjs': `${MIGRATE}\nprocess.exit(1);` })).catch((caught: unknown) => caught);
        expect(failed).toMatchObject({ code: 'upgrade_pending' });
        expect(causes(failed).at(-1)).toBe(removalError);
        expect((failed as Error).message).toContain(unitPath);
        expect((failed as Error).message).toContain(path.join(installRoot, 'snapshots', '.install-repair-'));
        expect(existsSync(unitPath)).toBe(true);
        expect(unitEvents).toContain('remove');
        // The retry refuses on the kept repair snapshot (its restore still fails) and removes the unit then.
        removalFails = false;
        await expect(installation.install(await payload('2.0.0', { 'migrate.cjs': `${MIGRATE}\nprocess.exit(1);` }))).rejects.toThrow('The stores of an earlier failed install were not restored');
      } finally {
        fault.restore();
      }
      expect(unitEvents).not.toContain('start');
      expect(unitEvents).toContain('remove');
      expect(existsSync(unitPath) || existsSync(launcherPath)).toBe(false);
      expect(await snapshotNames()).toEqual([expect.stringMatching(/^\.install-repair-/u)]);
    });

    it('keeps a failed preparation restore for repair, starts nothing, and the next first install restores it before its precheck', async () => {
      const migrate: ServiceInstallationOptions['migrate'] = (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, 'accepted'] });
      installation = installationOver(fakeLifecycle(), { migrate });
      await verdicts('migration-required');
      const fault = failRestore();
      const candidate = await payload('2.0.0', { 'migrate.cjs': `${MIGRATE}\nprocess.exit(1);` });
      let error: unknown;
      try {
        error = await installation.install(candidate).catch((caught: unknown) => caught);
      } finally {
        fault.restore();
      }
      const [repair] = await snapshotNames();
      expect(await snapshotNames()).toEqual([expect.stringMatching(/^\.install-repair-/u)]);
      expect(error).toMatchObject({ code: 'upgrade_pending' });
      expect(causes(error)).toEqual([expect.objectContaining({ code: 'store_migration_failed' }), fault.restoreError]);
      expect((error as Error).message).toContain(path.join(installRoot, 'snapshots', repair!));
      expect(events).toEqual(['stop', 'deactivate', 'removeFiles']);
      expect(existsSync(db)).toBe(false);
      await expect(fs.lstat(path.join(installRoot, 'current'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readdir(path.join(installRoot, 'versions'))).toEqual([]);

      // A retry that cannot quiesce before the repair restore starts nothing either.
      const stopError = new Error('marked service stop failed');
      installation = installationOver({ ...fakeLifecycle(), stop: async () => { events.push('stop'); throw stopError; } }, { migrate });
      events = [];
      const stopped = await installation.install(candidate).catch((caught: unknown) => caught);
      expect(stopped).toMatchObject({ code: 'upgrade_pending' });
      expect(causes(stopped)).toEqual([stopError]);
      expect((stopped as Error).message).toContain(path.join(installRoot, 'snapshots', repair!));
      expect(events).toEqual(['stop', 'deactivate', 'removeFiles']);
      expect(await snapshotNames()).toEqual([repair]);
      expect(existsSync(db)).toBe(false);

      // A restore whose repair name cannot be retired starts nothing either.
      installation = installationOver(fakeLifecycle(), { migrate });
      events = [];
      const retire = failRename((file) => path.dirname(file) === path.join(installRoot, 'snapshots'));
      let unretired: unknown;
      try {
        unretired = await installation.install(candidate).catch((caught: unknown) => caught);
      } finally {
        retire.restore();
      }
      expect(retire.fired()).toBe(true);
      expect((unretired as Error).message).toContain(path.join(installRoot, 'snapshots', repair!));
      expect(events).toEqual(['stop', 'deactivate', 'removeFiles']);
      expect(await snapshotNames()).toEqual([repair]);

      // A retry whose repair restore fails again changes nothing else and starts nothing.
      await verdicts('accepted');
      const seen: boolean[] = [];
      installation = installationOver(fakeLifecycle(), {
        migrate,
        precheck: (versionDir) => {
          seen.push(existsSync(db));
          return { command: process.execPath, args: [path.join(versionDir, 'precheck.cjs'), path.join(root, 'verdicts.json')] };
        },
      });
      events = [];
      const again = failRestore();
      try {
        const retry = await installation.install(candidate).catch((caught: unknown) => caught);
        expect(retry).toMatchObject({ code: 'upgrade_pending' });
        expect((retry as Error).message).toContain(path.join(installRoot, 'snapshots', repair!));
      } finally {
        again.restore();
      }
      expect(seen).toEqual([]);
      expect(events).toEqual(['stop', 'deactivate', 'removeFiles']);
      expect(await snapshotNames()).toEqual([repair]);
      expect(existsSync(path.join(installRoot, 'versions', '2.0.0'))).toBe(false);

      events = [];
      await installation.install(candidate);
      expect(seen).toEqual([true]);
      // The repair restore at the start of the operation stops the marked unit, then preparation stops it again.
      expect(events).toEqual(['stop', 'stop', 'install', 'start', 'health 2.0.0']);
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
      expect(await fs.readFile(`${db}-wal`, 'utf8')).toBe('v1 wal');
      expect(await pointer('current')).toBe('2.0.0');
      expect(await snapshotNames()).toEqual([]);
    });

    it('restores a repair snapshot first in recover() and uninstall() too (#2010)', async () => {
      const migrate: ServiceInstallationOptions['migrate'] = (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, 'accepted'] });
      installation = installationOver(fakeLifecycle(), { migrate });
      for (const operation of [() => installation.recover(), () => installation.uninstall()]) {
        await verdicts('migration-required');
        const fault = failRestore();
        await installation.install(await payload('2.0.0', { 'migrate.cjs': `${MIGRATE}\nprocess.exit(1);` })).catch(() => undefined).finally(() => fault.restore());
        expect(await snapshotNames()).toEqual([expect.stringMatching(/^\.install-repair-/u)]);
        expect(existsSync(db)).toBe(false);
        await operation();
        expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
        // uninstall() removes snapshots/ once no install snapshot is left in it.
        expect(existsSync(path.join(installRoot, 'snapshots')) ? await snapshotNames() : []).toEqual([]);
      }
    });

    it('a repair snapshot under a linked snapshots/ or with a failing inspect() changes nothing and names it (#2010)', async () => {
      const migrate: ServiceInstallationOptions['migrate'] = (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, 'accepted'] });
      installation = installationOver(fakeLifecycle(), { migrate });
      await verdicts('migration-required');
      const fault = failRestore();
      await installation.install(await payload('2.0.0', { 'migrate.cjs': `${MIGRATE}\nprocess.exit(1);` })).catch(() => undefined).finally(() => fault.restore());
      const [repair] = await snapshotNames();
      // A failing inspect(): unfinished, naming the repair snapshot.
      const inspectError = new Error('service manager unavailable');
      events = [];
      const inspecting = installationOver({ ...fakeLifecycle(), inspect: async () => { throw inspectError; } }, { migrate });
      const failed = await inspecting.recover().catch((caught: unknown) => caught);
      expect(failed).toMatchObject({ code: 'upgrade_pending', message: expect.stringContaining(path.join(installRoot, 'snapshots', repair!)) });
      expect(causes(failed)).toEqual([inspectError]);
      expect(events).toEqual([]);
      // A linked snapshots/: refused before anything under it is read, stores untouched.
      const moved = path.join(root, 'elsewhere');
      await fs.rename(path.join(installRoot, 'snapshots'), moved);
      await fs.symlink(moved, path.join(installRoot, 'snapshots'));
      await fs.writeFile(db, 'store bytes');
      await expect(installation.uninstall()).rejects.toMatchObject({ code: 'snapshots_symlinked' });
      expect(events).toEqual([]);
      expect(await fs.readFile(db, 'utf8')).toBe('store bytes');
      expect(await fs.readdir(moved)).toEqual([repair]);
    });

    it.each(['its removal', 'its removal and the lease release'] as const)('a retired repair snapshot whose cleanup fails is reported, in order: %s (#2010)', async (mode) => {
      const migrate: ServiceInstallationOptions['migrate'] = (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, 'accepted'] });
      installation = installationOver(fakeLifecycle(), { migrate });
      await verdicts('migration-required');
      const fault = failRestore();
      const candidate = await payload('2.0.0', { 'migrate.cjs': `${MIGRATE}\nprocess.exit(1);` });
      await installation.install(candidate).catch(() => undefined).finally(() => fault.restore());
      const removalError = Object.assign(new Error('retired snapshot removal denied'), { code: 'EACCES' });
      const originalRm = fs.rm.bind(fs);
      const removal = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
        if (path.basename(String(file)).startsWith('.install-') && !path.basename(String(file)).startsWith('.install-repair-')) throw removalError;
        return originalRm(file, options);
      });
      const releaseError = new Error('injected release failure');
      const original = daemonOwner.acquireDaemonOwner;
      const leaseFault = vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementation(async (...args) => {
        const lease = await original(...args);
        return mode === 'its removal' ? lease : { release: async () => { await lease.release(); throw releaseError; } };
      });
      const error = await installation.recover().catch((caught: unknown) => caught).finally(() => { removal.mockRestore(); leaseFault.mockRestore(); });
      const [left] = await snapshotNames();
      expect(left).toMatch(/^\.install-(?!repair-)/u);
      expect(error).toMatchObject({ code: 'upgrade_pending', message: expect.stringContaining(`remove ${path.join(installRoot, 'snapshots', left!)} before the next install`) });
      expect(causes(error)).toEqual(mode === 'its removal' ? [removalError] : [removalError, releaseError]);
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
      // The stores are restored: recover() has nothing left, and the next install refuses the leftover until it is removed.
      await expect(installation.recover()).resolves.toBeUndefined();
      await verdicts('accepted');
      await expect(installation.install(candidate)).rejects.toMatchObject({ code: 'install_snapshot_leftover' });
    });

    it('restores the stores only after every installation artifact is removed, and keeps a failed restore for repair', async () => {
      installation = migrating();
      await verdicts('migration-required');
      unhealthy.add('2.0.0');
      let healthFailed = false;
      onHealth = async () => { healthFailed = true; };
      const fault = failRestore(() => healthFailed);
      // The restore's own lease then fails to release too: neither error may hide the other.
      const releaseError = new Error('injected release failure');
      const original = daemonOwner.acquireDaemonOwner;
      const faulty: typeof original = async (...args) => {
        const lease = await original(...args);
        return healthFailed ? { release: async () => { await lease.release(); throw releaseError; } } : lease;
      };
      const leaseFault = vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementation(faulty);
      let error: unknown;
      try {
        error = await installation.install(await payload('2.0.0', { 'migrate.cjs': MIGRATE })).catch((caught: unknown) => caught);
      } finally {
        fault.restore();
        leaseFault.mockRestore();
      }
      const [repair] = await snapshotNames();
      expect(await snapshotNames()).toEqual([expect.stringMatching(/^\.install-repair-/u)]);
      // A repair snapshot is left: unfinished (#2010). One flat cause: the health failure, the restore error, then the release failure.
      expect(error).toMatchObject({ code: 'upgrade_pending' });
      expect(causes(error)).toEqual([expect.anything(), fault.restoreError, releaseError]);
      expect((error as Error).message).toContain('Remaining: prepared store snapshot restoration, store lease release, install snapshot directory.');
      expect((error as Error).message).toContain(path.join(installRoot, 'snapshots', repair!));
      expect(events.slice(-3)).toEqual(['health 2.0.0', 'deactivate', 'removeFiles']);
      expect(await pointer('current')).toBeUndefined();
      expect(await readServiceInstallationRecord(storeDir)).toBeUndefined();
      expect(await fs.readdir(path.join(installRoot, 'versions'))).toEqual([]);

      // The retry restores the repair; its cleanup restore fails again but its leases are released: not remaining (#1991).
      healthFailed = false;
      const again = failRestore(() => healthFailed);
      const restoreOnly = await installation.install(await payload('2.0.0', { 'migrate.cjs': MIGRATE })).catch((caught: unknown) => caught).finally(() => again.restore());
      expect((restoreOnly as Error).message).toContain('Remaining: prepared store snapshot restoration, install snapshot directory.');

      // The next retry restores the repair; its own cleanup restore succeeds and only the release fails (#1991).
      healthFailed = false;
      const retry = vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementation(faulty);
      const released = await installation.install(await payload('2.0.0', { 'migrate.cjs': MIGRATE })).catch((caught: unknown) => caught).finally(() => retry.mockRestore());
      const [leftover] = await snapshotNames();
      expect((released as Error).message).toContain('Remaining: store lease release, install snapshot directory.');
      expect((released as Error).message).toContain(`The stores were restored; remove the install snapshot at ${path.join(installRoot, 'snapshots', leftover!)}`);
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
    });

    it('same-id install skips preparation and preserves an earlier upgrade snapshot and rollback', async () => {
      await installation.install(await payload('1.0.0'));
      await installation.upgrade(await payload('2.0.0'));
      const before = await tree(path.join(installRoot, 'snapshots', '2.0.0'));
      await fs.writeFile(db, 'v2 data');
      installation = installationOver(fakeLifecycle(), {
        precheck: () => { throw new Error('same-id repair must not prepare stores'); },
        migrate: () => { throw new Error('same-id repair must not migrate stores'); },
      });
      await installation.install(await payload('2.0.0'));
      expect(await tree(path.join(installRoot, 'snapshots', '2.0.0'))).toEqual(before);
      expect(await installation.rollback()).toMatchObject({ state: 'rolled-back', from: '1.0.0' });
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
    });
  });

  describe('store migration (#1577): migrate runs after the snapshot, and every failure restores it', () => {
    const migrating = (verdict: string) => installationOver(fakeLifecycle(), {
      migrate: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, verdict] }),
    });
    /** A retry that stops before its own snapshot leaves no snapshot of the failed attempt for recover() to restore. */
    const expectRetryLeavesNoSnapshot = async (): Promise<void> => {
      await verdicts('rejected');
      await expect(installation.upgrade(await payload('2.0.0', { 'migrate.cjs': MIGRATE }))).rejects.toMatchObject({ code: 'store_rejected' });
      await expect(fs.access(path.join(installRoot, 'snapshots', '2.0.0'))).rejects.toThrow();
    };

    it('migrates a migration-required store after the snapshot and switches', async () => {
      installation = migrating('accepted');
      await installation.install(await payload('1.0.0'));
      await verdicts('migration-required');
      events = [];
      const receipt = await installation.upgrade(await payload('2.0.0', { 'migrate.cjs': MIGRATE }));
      expect(receipt).toMatchObject({ state: 'switched', from: '1.0.0', to: '2.0.0', stores: [{ verdict: 'accepted', path: db }] });
      expect(events).toEqual(['stop', 'start', 'health 2.0.0']);
      expect(await fs.readFile(db, 'utf8')).toBe('migrated data');
      // The snapshot holds the store as it was before the migration rewrote it.
      expect(await fs.readFile(path.join(installRoot, 'snapshots', '2.0.0', '0'), 'utf8')).toBe('v1 data');
    });

    it('without migrate, a migration-required store is store_migration_required and the store is unchanged', async () => {
      await installation.install(await payload('1.0.0'));
      await verdicts('migration-required');
      events = [];
      await expect(installation.upgrade(await payload('2.0.0', { 'migrate.cjs': MIGRATE }))).rejects.toMatchObject({
        code: 'store_migration_required', stores: [{ verdict: 'migration-required', path: db }],
      });
      expect(events).toEqual(['stop', 'start', 'health 1.0.0']);
      expect(await pointer('current')).toBe('1.0.0');
      expect([await fs.readFile(db, 'utf8'), await fs.readFile(`${db}-wal`, 'utf8')]).toEqual(['v1 data', 'v1 wal']);
      expect(await installation.receipt()).toMatchObject({ state: 'failed', code: 'store_migration_required' });
      await expectRetryLeavesNoSnapshot();
    });

    it('a migration that leaves a store the candidate does not accept is store_migration_failed, with the snapshot restored', async () => {
      installation = migrating('migration-required');
      await installation.install(await payload('1.0.0'));
      await verdicts('migration-required');
      events = [];
      await expect(installation.upgrade(await payload('2.0.0', { 'migrate.cjs': MIGRATE }))).rejects.toMatchObject({ code: 'store_migration_failed' });
      expect(events).toEqual(['stop', 'start', 'health 1.0.0']);
      expect(await pointer('current')).toBe('1.0.0');
      expect([await fs.readFile(db, 'utf8'), await fs.readFile(`${db}-wal`, 'utf8')]).toEqual(['v1 data', 'v1 wal']);
      expect(await installation.receipt()).toMatchObject({ state: 'failed', code: 'store_migration_failed' });
      await expectRetryLeavesNoSnapshot();

      // A lease release that fails after the restore joins the store error; the receipt keeps its code (#1991).
      await verdicts('migration-required');
      const releaseError = new Error('injected release failure');
      const original = daemonOwner.acquireDaemonOwner;
      vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementationOnce(async (...args) => {
        const lease = await original(...args);
        return { release: async () => { await lease.release(); throw releaseError; } };
      });
      const released = await installation.upgrade(await payload('2.0.0', { 'migrate.cjs': MIGRATE })).catch((caught: unknown) => caught);
      expect(released).toMatchObject({ code: 'store_migration_failed', cause: { errors: [expect.objectContaining({ code: 'store_migration_failed' }), releaseError] } });
      expect(await installation.receipt()).toMatchObject({ state: 'failed', code: 'store_migration_failed' });

      // A migrate callback that throws is store_migration_failed with that cause: a failed receipt, the old version restarted (#1984).
      await verdicts('migration-required');
      events = [];
      const setupError = new Error('no migration program');
      const throwing = installationOver(fakeLifecycle(), { migrate: () => { throw setupError; } });
      await expect(throwing.upgrade(await payload('2.0.0', { 'migrate.cjs': MIGRATE }))).rejects.toMatchObject({ code: 'store_migration_failed', cause: setupError });
      expect(events).toEqual(['stop', 'start', 'health 1.0.0']);
      expect(await installation.receipt()).toMatchObject({ state: 'failed', code: 'store_migration_failed' });

      // A restore that fails may leave partial stores (#1987): nothing starts, the receipt stays pending for recover().
      await verdicts('migration-required');
      events = [];
      const fault = failRestore();
      const error = await installation.upgrade(await payload('2.0.0', { 'migrate.cjs': MIGRATE })).catch((cause: unknown) => cause).finally(() => fault.restore());
      expect(error).toMatchObject({ code: 'upgrade_pending' });
      expect(causes(error)).toEqual([expect.objectContaining({ code: 'store_migration_failed' }), fault.restoreError]);
      expect((error as Error).message).toContain('recover()');
      expect(events).toEqual(['stop']);
      expect(await installation.receipt()).toMatchObject({ state: 'pending', from: '1.0.0', to: '2.0.0' });
      expect(await installation.recover()).toMatchObject({ state: 'rolled-back', from: '1.0.0', code: 'upgrade_pending' });
      expect([await fs.readFile(db, 'utf8'), await fs.readFile(`${db}-wal`, 'utf8')]).toEqual(['v1 data', 'v1 wal']);

      // The failed receipt cannot be written, with or without a release failure: the receipt stays pending, so the
      // previous version stays stopped and recover() restores the snapshot under nothing the service wrote (#1991).
      const receiptPath = path.join(installRoot, 'upgrade-receipt.json');
      for (const releaseFails of [false, true]) {
        await verdicts('migration-required');
        const written: string[] = [];
        const base = fakeLifecycle();
        const writing = installationOver({ ...base, start: async () => {
          await base.start();
          written.push(`write ${written.length}`);
          await fs.appendFile(db, `\n${written.at(-1)!}`);
        } }, {
          migrate: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, 'migration-required'] }),
        });
        const releaseError = new Error('injected release failure');
        const original = daemonOwner.acquireDaemonOwner;
        const leaseFault = releaseFails ? vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementationOnce(async (...args) => {
          const lease = await original(...args);
          return { release: async () => { await lease.release(); throw releaseError; } };
        }) : undefined;
        // Writes: the pending intent, the migrate group's record (POSIX), then the refusal's pending code.
        let receiptWrites = 0;
        const refusalWrite = process.platform === 'win32' ? 2 : 3;
        const receiptFault = failRename((file) => file === receiptPath && ++receiptWrites === refusalWrite);
        events = [];
        const failed = await writing.upgrade(await payload('2.0.0', { 'migrate.cjs': MIGRATE })).catch((caught: unknown) => caught)
          .finally(() => { receiptFault.restore(); leaseFault?.mockRestore(); });
        expect(failed).toMatchObject({ code: 'upgrade_pending' });
        expect(events).not.toContain('start');
        expect(await writing.receipt()).toMatchObject({ state: 'pending' });
        await writing.recover();
        const data = await fs.readFile(db, 'utf8');
        for (const line of written) expect(data).toContain(line);
      }
    });

    it('a death after the migration and before the switch leaves recover() the snapshot to restore', async () => {
      installation = migrating('accepted');
      await installation.install(await payload('1.0.0'));
      await verdicts('migration-required');
      const rename = failRename((destination) => destination === path.join(installRoot, 'previous'));
      try {
        const error = await installation.upgrade(await payload('2.0.0', { 'migrate.cjs': MIGRATE })).catch((caught: unknown) => caught);
        expect(error).toMatchObject({ code: 'upgrade_pending' });
        expect(String(causes(error)[0])).toContain('injected rename I/O failure');
      } finally {
        rename.restore();
      }
      expect(rename.fired()).toBe(true);
      expect(await installation.receipt()).toMatchObject({ state: 'pending', from: '1.0.0', to: '2.0.0' });
      expect(await fs.readFile(db, 'utf8')).toBe('migrated data');
      expect(await installation.recover()).toMatchObject({ state: 'rolled-back', code: 'upgrade_pending', from: '1.0.0', to: '2.0.0' });
      expect(await pointer('current')).toBe('1.0.0');
      expect([await fs.readFile(db, 'utf8'), await fs.readFile(`${db}-wal`, 'utf8')]).toEqual(['v1 data', 'v1 wal']);
    });
  });

  describe('the recover() table and the Host contract checks (#2011)', () => {
    const receiptPath = () => path.join(installRoot, 'upgrade-receipt.json');
    const journal = async (fields: Record<string, unknown>) => fs.writeFile(receiptPath(), JSON.stringify({ format: 'byok-service-upgrade-receipt', version: 2, state: 'pending', at: 'now', ...fields }));
    beforeEach(async () => {
      await installation.install(await payload('1.0.0'));
      await installation.upgrade(await payload('2.0.0'));
      await fs.writeFile(db, 'v2 data');
      events = [];
    });

    it('a rollback journaled with the candidate still current is switch_unhealthy: nothing starts, the snapshot stays, rollback() works', async () => {
      await journal({ kind: 'upgrade', from: '1.0.0', to: '2.0.0', code: 'health_check_failed' });
      await expect(installation.recover()).resolves.toMatchObject({ state: 'failed', code: 'switch_unhealthy', from: '1.0.0', to: '2.0.0' });
      expect(events).toEqual([]);
      expect(await pointer('current')).toBe('2.0.0');
      expect(await fs.readFile(db, 'utf8')).toBe('v2 data');
      await expect(installation.rollback()).resolves.toMatchObject({ state: 'rolled-back', from: '1.0.0', to: '2.0.0' });
      expect([await pointer('current'), await fs.readFile(db, 'utf8')]).toEqual(['1.0.0', 'v1 data']);
    });

    it.each([
      ['a refusal code with the candidate current', { kind: 'upgrade', from: '1.0.0', to: '2.0.0', code: 'store_rejected' }],
      ['a current version that is neither from nor to', { kind: 'upgrade', from: '1.0.0', to: '3.0.0' }],
    ])('%s is receipt_state_inconsistent and changes nothing', async (_name, fields) => {
      await journal(fields);
      const before = await tree(root);
      await expect(installation.recover()).rejects.toMatchObject({ code: 'receipt_state_inconsistent' });
      expect(events).toEqual([]);
      expect(await tree(root)).toEqual(before);
    });

    it('an interrupted repair puts back the receipt it replaced and is repair_interrupted; the repair then runs again', async () => {
      const prior = await installation.receipt();
      await journal({ kind: 'repair', from: '2.0.0', to: '2.0.0', prior });
      await expect(installation.install(await payload('2.0.0'))).rejects.toMatchObject({ code: 'upgrade_pending' });
      await expect(installation.recover()).rejects.toMatchObject({ code: 'repair_interrupted' });
      expect(events).toEqual([]);
      expect(await installation.receipt()).toEqual(prior);
      await installation.install(await payload('2.0.0'));
      // A repair records nothing: the last upgrade's receipt stays.
      expect(await installation.receipt()).toEqual(prior);
      expect(await pointer('current')).toBe('2.0.0');
    });

    it('a failed repair keeps the payload, current, the unit and the receipt it replaced', async () => {
      const prior = await installation.receipt();
      unhealthy.add('2.0.0');
      await expect(installation.install(await payload('2.0.0'))).rejects.toMatchObject({ code: 'install_health_check_failed' });
      expect([await pointer('current'), await installation.receipt(), events.includes('uninstall')]).toEqual(['2.0.0', prior, false]);
      expect(existsSync(path.join(installRoot, 'versions', '2.0.0'))).toBe(true);
    });

    it.skipIf(process.platform === 'win32')('a migrate whose group outlives its root leaves the stores alone until the group ends', async () => {
      const lingering = `${MIGRATE}\nrequire('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }).unref();`;
      installation = installationOver(fakeLifecycle(), { migrate: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, 'accepted'] }) });
      await verdicts('migration-required');
      const error = await installation.upgrade(await payload('3.0.0', { 'migrate.cjs': lingering })).catch((caught: unknown) => caught);
      const { migrate } = JSON.parse(await fs.readFile(receiptPath(), 'utf8')) as { migrate: { pgid: number } };
      try {
        expect(error).toMatchObject({ code: 'upgrade_pending', message: expect.stringContaining(`process group ${migrate.pgid}`) });
        expect([await pointer('current'), await fs.readFile(db, 'utf8'), events.includes('start')]).toEqual([undefined, 'migrated data', false]);
        // recover() leaves the stores alone while the recorded migration still runs (#2106).
        await expect(installation.recover()).rejects.toMatchObject({ code: 'upgrade_pending' });
        expect([await pointer('current'), await fs.readFile(db, 'utf8'), events.includes('start')]).toEqual([undefined, 'migrated data', false]);
      } finally {
        process.kill(-migrate.pgid, 'SIGKILL');
      }
      await vi.waitFor(async () => expect(await installation.recover()).toMatchObject({ state: 'rolled-back' }));
      expect([await pointer('current'), await fs.readFile(db, 'utf8')]).toEqual(['2.0.0', 'v2 data']);
    });

    it('a store that is, holds or lies in the install root or a daemon store\'s service/ directory, through a link or another case, is store_overlaps_service_state (#2011)', async () => {
      const service = path.join(storeDir, 'service');
      const alias = path.join(root, 'alias');
      await fs.symlink(service, alias);
      const cases: [string | undefined, string][] = [['directory', service], ['directory', storeDir], [undefined, path.join(service, 'host.db')],
        // A link to service/, a store under the install root, and (where names ignore case) another spelling of service/.
        [undefined, path.join(alias, 'host.db')], ['directory', path.join(installRoot, 'versions')],
        ...(process.platform === 'darwin' || process.platform === 'win32' ? [['directory', path.join(storeDir, 'SERVICE')] as [string, string]] : [])];
      const listed = async (at: string, kind?: string) => fs.writeFile(path.join(root, 'verdicts.json'), JSON.stringify([{ store: 'host', path: at, verdict: 'accepted', reason: 'accepted', ...(kind ? { kind } : {}) }]));
      for (const [kind, at] of cases) {
        await listed(at, kind);
        events = [];
        await expect(installation.upgrade(await payload('3.0.0'))).rejects.toMatchObject({ code: 'store_overlaps_service_state' });
        // A precheck refusal: the stores and snapshots stay as they were, and the previous version is current and started again.
        expect([await pointer('current'), existsSync(path.join(installRoot, 'snapshots', '3.0.0')), await fs.readFile(db, 'utf8'), events.at(-2)]).toEqual(['2.0.0', false, 'v2 data', 'start']);
      }
      // A `..` after a link resolves through the link's target; such a path is refused before it is compared.
      const hop = path.join(root, 'hop');
      await fs.symlink(path.join(storeDir, 'nested', 'deeper'), hop, 'dir').catch(() => undefined);
      await fs.mkdir(path.join(storeDir, 'nested', 'deeper'), { recursive: true });
      for (const at of [`${hop}${path.sep}..${path.sep}..${path.sep}service${path.sep}new.db`, `${hop}${path.sep}..${path.sep}..${path.sep}..${path.sep}${path.basename(installRoot)}${path.sep}new.db`,
        `${root}${path.sep}.${path.sep}hop${path.sep}..${path.sep}..${path.sep}service${path.sep}new.db`]) {
        await listed(at);
        await expect(installation.upgrade(await payload('3.0.0'))).rejects.toMatchObject({ code: 'precheck_failed', message: expect.stringContaining('normalized') });
        expect(await fs.readFile(db, 'utf8')).toBe('v2 data');
      }
      // An install root that is a link inside a directory store: a restore of that store would remove the link itself.
      const holder = path.join(root, 'holder');
      await fs.mkdir(holder);
      await fs.symlink(installRoot, path.join(holder, 'app'), 'dir');
      installation = installationOver(fakeLifecycle(), { installRoot: path.join(holder, 'app') });
      await listed(holder, 'directory');
      await expect(installation.upgrade(await payload('3.0.0'))).rejects.toMatchObject({ code: 'store_overlaps_service_state' });
      expect([await pointer('current'), await fs.readlink(path.join(holder, 'app'))]).toEqual(['2.0.0', installRoot]);
    });

    it('a snapshot entry that overlaps service/ is refused before a restore changes any store (#2102)', async () => {
      const marker = path.join(storeDir, 'service', 'marker');
      await fs.writeFile(marker, 'live');
      const index = path.join(installRoot, 'snapshots', '2.0.0', 'snapshot.json');
      const snapshot = JSON.parse(await fs.readFile(index, 'utf8')) as { entries: unknown[] };
      const service = path.join(storeDir, 'service');
      await fs.writeFile(index, JSON.stringify({ ...snapshot, entries: [...snapshot.entries, { store: 'old', path: service, canonical: service, kind: 'directory', files: {} }] }));
      const error = await installation.rollback().catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: 'upgrade_pending' });
      expect(((error as Error).cause as AggregateError).errors).toContainEqual(expect.objectContaining({ code: 'store_overlaps_service_state', message: expect.stringContaining(path.join(storeDir, 'service')) }));
      expect([await fs.readFile(marker, 'utf8'), await fs.readFile(db, 'utf8'), existsSync(index)]).toEqual(['live', 'v2 data', true]);
    });

    it('a snapshot SDK 0.42 took is snapshot_upgrade_required before rollback() changes anything', async () => {
      const index = path.join(installRoot, 'snapshots', '2.0.0', 'snapshot.json');
      const { entries } = JSON.parse(await fs.readFile(index, 'utf8')) as { entries: Array<Record<string, unknown>> };
      await fs.writeFile(index, JSON.stringify({ entries: entries.map(({ canonical: _canonical, ...entry }) => entry) }));
      const before = await tree(root);
      const receipt = await installation.receipt();
      await expect(installation.rollback()).rejects.toMatchObject({ code: 'snapshot_upgrade_required', message: expect.stringContaining(path.dirname(index)) });
      expect([await tree(root), await installation.receipt(), events]).toEqual([before, receipt, []]);
    });

    it('a snapshot record that is not format 2 is snapshot_upgrade_required where a restore reads it, and the restore writes nothing', async () => {
      // A failed health check restores the upgrade's own snapshot without the rollback()/recover() link check first.
      const index = path.join(installRoot, 'snapshots', '3.0.0', 'snapshot.json');
      unhealthy.add('3.0.0');
      onHealth = async (version) => {
        if (version !== '3.0.0') return;
        await fs.writeFile(db, 'v3 data');
        const { entries } = JSON.parse(await fs.readFile(index, 'utf8')) as { entries: unknown[] };
        await fs.writeFile(index, JSON.stringify({ entries }));
      };
      const error = await installation.upgrade(await payload('3.0.0')).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: 'upgrade_pending' });
      expect(((error as Error).cause as AggregateError).errors).toContainEqual(expect.objectContaining({ code: 'snapshot_upgrade_required', message: expect.stringContaining(path.dirname(index)) }));
      expect([await fs.readFile(db, 'utf8'), (await installation.receipt())?.state]).toEqual(['v3 data', 'pending']);
    });

    it.each(['', '/', '/.'])('a directory store root swapped for a link while its realpath still matches, listed as tree%s, is refused before any store is restored', async (spelling) => {
      const real = await fs.realpath(root);
      const [a, b, alias] = [path.join(real, 'aa'), path.join(real, 'bb'), path.join(real, 'alias')];
      await fs.mkdir(path.join(a, 'tree'), { recursive: true });
      await fs.writeFile(path.join(a, 'tree', 'marker'), 'kept');
      await fs.mkdir(b);
      await fs.symlink(a, alias, 'dir');
      const index = path.join(installRoot, 'snapshots', '2.0.0', 'snapshot.json');
      const snapshot = JSON.parse(await fs.readFile(index, 'utf8')) as { entries: unknown[] };
      await fs.writeFile(index, JSON.stringify({ ...snapshot, entries: [...snapshot.entries, { store: 'tree', path: `${path.join(alias, 'tree')}${spelling}`, canonical: path.join(a, 'tree'), kind: 'directory', files: {} }] }));
      // The migration repoints alias and links bb/tree back to aa/tree: alias/tree still resolves to aa/tree, but is a link.
      await fs.rm(alias);
      await fs.symlink(b, alias, 'dir');
      await fs.symlink(path.join(a, 'tree'), path.join(b, 'tree'), 'dir');
      const error = await installation.rollback().catch((caught: unknown) => caught);
      expect(((error as Error).cause as AggregateError).errors).toContainEqual(expect.objectContaining({ code: 'precheck_failed', message: expect.stringContaining('must not be a link') }));
      expect([await fs.readFile(db, 'utf8'), await fs.readFile(path.join(a, 'tree', 'marker'), 'utf8')]).toEqual(['v2 data', 'kept']);
    });

    it.each(['', '/', '/.'])('a directory store root that became a dangling link, recorded as tree%s, is refused before any store is restored', async (spelling) => {
      const tree = path.join(await fs.realpath(root), 'tree');
      await fs.symlink(path.join(root, 'gone'), tree, 'dir');
      const index = path.join(installRoot, 'snapshots', '2.0.0', 'snapshot.json');
      const snapshot = JSON.parse(await fs.readFile(index, 'utf8')) as { entries: unknown[] };
      await fs.writeFile(index, JSON.stringify({ ...snapshot, entries: [...snapshot.entries, { store: 'tree', path: `${tree}${spelling}`, canonical: tree, kind: 'directory', files: {} }] }));
      const error = await installation.rollback().catch((caught: unknown) => caught);
      expect(((error as Error).cause as AggregateError).errors).toContainEqual(expect.objectContaining({ code: 'precheck_failed', message: expect.stringContaining('must not be a link') }));
      expect([await fs.readFile(db, 'utf8'), (await fs.lstat(tree)).isSymbolicLink()]).toEqual(['v2 data', true]);
    });

    it.each([['file', 'a file'], ['directory', 'a file'], ['file', 'a link to itself'], ['directory', 'a link to itself']] as const)('a %s store whose parent directory became %s is precheck_failed before any store is restored', async (kind, became) => {
      const parent = path.join(await fs.realpath(root), 'parent');
      if (became === 'a file') await fs.writeFile(parent, 'a file now');
      else await fs.symlink(parent, parent);
      const index = path.join(installRoot, 'snapshots', '2.0.0', 'snapshot.json');
      const snapshot = JSON.parse(await fs.readFile(index, 'utf8')) as { entries: unknown[] };
      await fs.writeFile(index, JSON.stringify({ ...snapshot, entries: [...snapshot.entries, { store: 'nested', path: path.join(parent, 'db'), canonical: path.join(parent, 'db'), ...(kind === 'directory' ? { kind } : {}), files: {} }] }));
      const error = await installation.rollback().catch((caught: unknown) => caught);
      expect(((error as Error).cause as AggregateError).errors).toContainEqual(expect.objectContaining({ name: 'ServiceInstallationError', code: 'precheck_failed' }));
      expect([await fs.readFile(db, 'utf8'), became === 'a file' ? await fs.readFile(parent, 'utf8') : await fs.readlink(parent)]).toEqual(['v2 data', became === 'a file' ? 'a file now' : parent]);
    });

    it.each([['an array', []], ['an array of names', ['0']], ['an unknown suffix', { '-shm': '0' }], ['another name', { '': '9' }], ['naming a removed copy', undefined]])('snapshot files as %s are snapshot_upgrade_required before rollback() changes anything', async (_label, files) => {
      const index = path.join(installRoot, 'snapshots', '2.0.0', 'snapshot.json');
      const snapshot = JSON.parse(await fs.readFile(index, 'utf8')) as { entries: Array<{ files: Record<string, string> }> };
      if (files === undefined) await fs.rm(path.join(path.dirname(index), Object.values(snapshot.entries[0]!.files)[0]!), { recursive: true });
      else await fs.writeFile(index, JSON.stringify({ ...snapshot, entries: snapshot.entries.map((entry, at) => at === 0 ? { ...entry, files } : entry) }));
      const before = await tree(root);
      await expect(installation.rollback()).rejects.toMatchObject({ code: 'snapshot_upgrade_required' });
      expect(await tree(root)).toEqual(before);
    });

    it('a snapshot entry with a .. segment after a link is refused by recover() before any store changes, every time (#2102)', async () => {
      const marker = path.join(storeDir, 'service', 'marker');
      await fs.writeFile(marker, 'live');
      await fs.mkdir(path.join(storeDir, 'nested'));
      await fs.mkdir(path.join(root, 'outside'));
      await fs.symlink(path.join(storeDir, 'nested'), path.join(root, 'outside', 'hop'), 'dir');
      // canonical() folds the .., the file system follows hop first.
      const dotted = path.join(root, 'outside', 'hop') + `${path.sep}..${path.sep}service${path.sep}marker`;
      const index = path.join(installRoot, 'snapshots', '2.0.0', 'snapshot.json');
      const snapshot = JSON.parse(await fs.readFile(index, 'utf8')) as { entries: unknown[] };
      await fs.writeFile(index, JSON.stringify({ ...snapshot, entries: [...snapshot.entries, { store: 'old', path: dotted, canonical: dotted, files: {} }] }));
      await fs.rm(path.join(installRoot, 'current'));
      await journal({ kind: 'upgrade', from: '1.0.0', to: '2.0.0' });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const error = await installation.recover().catch((caught: unknown) => caught);
        expect(error).toMatchObject({ code: 'upgrade_pending' });
        expect(((error as Error).cause as AggregateError).errors).toContainEqual(expect.objectContaining({ code: 'precheck_failed', message: expect.stringContaining(dotted) }));
        expect([await fs.readFile(marker, 'utf8'), await fs.readFile(db, 'utf8'), existsSync(index), await pointer('current'), (await installation.receipt())?.state]).toEqual(['live', 'v2 data', true, undefined, 'pending']);
      }
    });

    it('a store path whose link changed since the snapshot is refused before a restore changes any store (#2106)', async () => {
      const [a, b, link] = [path.join(root, 'a'), path.join(root, 'b'), path.join(root, 'link')];
      for (const dir of [a, b]) await fs.mkdir(path.join(dir, 'data'), { recursive: true });
      await fs.symlink(a, link, 'dir');
      await fs.writeFile(path.join(root, 'verdicts.json'), JSON.stringify([{ store: 'host', path: path.join(link, 'data'), verdict: 'accepted', reason: 'accepted', kind: 'directory' }]));
      await installation.upgrade(await payload('3.0.0'));
      await fs.writeFile(path.join(b, 'data', 'kept'), 'b');
      await fs.rm(link);
      await fs.symlink(b, link, 'dir');
      const error = await installation.rollback().catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: 'upgrade_pending' });
      expect(((error as Error).cause as AggregateError).errors).toContainEqual(expect.objectContaining({ code: 'precheck_failed', message: expect.stringContaining('no longer resolves') }));
      expect([await fs.readFile(path.join(b, 'data', 'kept'), 'utf8'), existsSync(path.join(installRoot, 'snapshots', '3.0.0', 'snapshot.json'))]).toEqual(['b', true]);
    });

    it('a link repointed to another spelling of its target is refused on a case-sensitive volume, even where names usually ignore case (#2106)', async () => {
      // Two directories that differ only in case, as on a case-sensitive APFS volume: realpath returns the spelling it found.
      const [lower, upper, link] = [path.join(root, 'a'), path.join(root, 'A'), path.join(root, 'link')];
      await fs.mkdir(path.join(lower, 'data'), { recursive: true });
      await fs.symlink(lower, link, 'dir');
      await fs.writeFile(path.join(root, 'verdicts.json'), JSON.stringify([{ store: 'host', path: path.join(link, 'data'), verdict: 'accepted', reason: 'accepted', kind: 'directory' }]));
      installation = installationOver(fakeLifecycle(), { lifecycle: { platform: 'darwin' } });
      await installation.upgrade(await payload('3.0.0'));
      await fs.writeFile(path.join(lower, 'data', 'kept'), 'other store');
      const realpath = fs.realpath.bind(fs);
      const respelled = vi.spyOn(fs, 'realpath').mockImplementation((async (file: string) => {
        const found = await realpath(file);
        return found.startsWith(lower) ? upper + found.slice(lower.length) : found;
      }) as typeof fs.realpath);
      const error = await installation.rollback().catch((caught: unknown) => caught).finally(() => respelled.mockRestore());
      expect(((error as Error).cause as AggregateError).errors).toContainEqual(expect.objectContaining({ code: 'precheck_failed', message: expect.stringContaining('no longer resolves') }));
      expect([await fs.readFile(path.join(lower, 'data', 'kept'), 'utf8'), existsSync(path.join(installRoot, 'snapshots', '3.0.0', 'snapshot.json'))]).toEqual(['other store', true]);
    });

    it('a store listed through another store\'s link is restored at its canonical path, not through that link again (#2106)', async () => {
      const [d, a, u, v, alias] = [path.join(root, 'dd'), path.join(root, 'aa'), path.join(root, 'uu'), path.join(root, 'vv'), path.join(root, 'alias')];
      const service = path.join(storeDir, 'service');
      for (const at of [d, a, u, v]) await fs.mkdir(at);
      await fs.symlink(d, alias, 'dir');
      await fs.symlink(u, path.join(v, 'y'), 'dir');
      await fs.symlink(a, path.join(d, 'x'), 'dir');
      await fs.symlink(u, path.join(a, 'y'), 'dir');
      await fs.writeFile(path.join(u, 'marker'), 'snapshot');
      await fs.writeFile(path.join(service, 'marker'), 'live');
      await fs.writeFile(path.join(root, 'verdicts.json'), JSON.stringify([[d, 'directory'], [path.join(alias, 'x', 'y', 'marker')], [a, 'directory']]
        .map(([at, kind], index) => ({ store: `s${index}`, path: at, verdict: 'accepted', reason: 'accepted', ...(kind ? { kind } : {}) }))));
      await installation.upgrade(await payload('3.0.0'));
      // The candidate's migration repoints the links inside both directory stores: alias/x/y/marker still resolves to uu/marker.
      await fs.rm(path.join(d, 'x'));
      await fs.symlink(v, path.join(d, 'x'), 'dir');
      await fs.rm(path.join(a, 'y'));
      await fs.symlink(service, path.join(a, 'y'), 'dir');
      await fs.writeFile(path.join(u, 'marker'), 'candidate');
      await expect(installation.rollback()).resolves.toMatchObject({ state: 'rolled-back' });
      expect([await fs.readFile(path.join(service, 'marker'), 'utf8'), await fs.readFile(path.join(u, 'marker'), 'utf8'), await fs.readlink(path.join(d, 'x')), await fs.readlink(path.join(a, 'y'))]).toEqual(['live', 'snapshot', a, u]);
    });

    it('a store listed in another case than on disk and removed since the snapshot is restored where names ignore case (#2106)', async () => {
      const dir = path.join(root, 'r');
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, 'Store.DB'), 'snapshot');
      // A case-sensitive volume has no such alias; the next case covers it.
      if (!existsSync(path.join(dir, 'store.db'))) return;
      await fs.writeFile(path.join(root, 'verdicts.json'), JSON.stringify([{ store: 'host', path: path.join(dir, 'store.db'), verdict: 'accepted', reason: 'accepted' }]));
      await installation.upgrade(await payload('3.0.0'));
      await fs.rm(path.join(dir, 'Store.DB'));
      await expect(installation.rollback()).resolves.toMatchObject({ state: 'rolled-back' });
      expect([await fs.readdir(dir), await fs.readFile(path.join(dir, 'Store.DB'), 'utf8')]).toEqual([['Store.DB'], 'snapshot']);
    });

    it('a missing listed store whose recorded spelling exists, another file on a case-sensitive volume, is refused (#2106)', async () => {
      const [listed, recorded] = [path.join(root, 'r', 'store.db'), path.join(root, 'r', 'Store.DB')];
      await fs.mkdir(path.dirname(listed));
      await fs.writeFile(listed, 'snapshot');
      await fs.writeFile(path.join(root, 'verdicts.json'), JSON.stringify([{ store: 'host', path: listed, verdict: 'accepted', reason: 'accepted' }]));
      // The snapshot records the spelling a case-insensitive lookup returned; then the two names are two files.
      const realpath = fs.realpath.bind(fs);
      const lookup = vi.spyOn(fs, 'realpath').mockImplementation((async (file: string) => {
        const found = await realpath(file);
        return found === listed ? recorded : found;
      }) as typeof fs.realpath);
      await installation.upgrade(await payload('3.0.0')).finally(() => lookup.mockRestore());
      await fs.rm(listed);
      await fs.writeFile(recorded, 'other');
      const missing = vi.spyOn(fs, 'realpath').mockImplementation((async (file: string) => {
        if (file === listed) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return realpath(file);
      }) as typeof fs.realpath);
      const error = await installation.rollback().catch((caught: unknown) => caught).finally(() => missing.mockRestore());
      expect(((error as Error).cause as AggregateError).errors).toContainEqual(expect.objectContaining({ code: 'precheck_failed', message: expect.stringContaining('no longer resolves') }));
      expect(await fs.readFile(recorded, 'utf8')).toBe('other');
    });

    it('snapshot entries that lie inside each other only through a link are refused before a restore changes any store (#2106)', async () => {
      const [outer, inner] = [path.join(root, 'outer'), path.join(root, 'inner')];
      await fs.mkdir(outer);
      await fs.mkdir(inner);
      await fs.writeFile(path.join(inner, 'marker'), 'live');
      await fs.symlink(inner, path.join(outer, 'x'), 'dir');
      const nested = path.join(outer, 'x', 'marker');
      const index = path.join(installRoot, 'snapshots', '2.0.0', 'snapshot.json');
      const snapshot = JSON.parse(await fs.readFile(index, 'utf8')) as { entries: unknown[] };
      await fs.writeFile(index, JSON.stringify({ ...snapshot, entries: [...snapshot.entries, { store: 'outer', path: outer, canonical: outer, kind: 'directory', files: {} }, { store: 'nested', path: nested, canonical: nested, files: {} }] }));
      const error = await installation.rollback().catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: 'upgrade_pending' });
      expect(((error as Error).cause as AggregateError).errors).toContainEqual(expect.objectContaining({ code: 'precheck_failed', message: expect.stringContaining(`(${outer}, ${nested})`) }));
      expect([await fs.readFile(db, 'utf8'), await fs.readFile(path.join(inner, 'marker'), 'utf8'), existsSync(path.join(outer, 'x')), existsSync(index)]).toEqual(['v2 data', 'live', true, true]);
    });

    it('a linked snapshots/<version> is refused before it is probed or removed (#2061)', async () => {
      const elsewhere = path.join(root, 'elsewhere');
      await fs.mkdir(elsewhere);
      await fs.writeFile(path.join(elsewhere, 'kept'), 'kept');
      const ofCurrent = path.join(installRoot, 'snapshots', '2.0.0');
      await fs.rm(ofCurrent, { recursive: true });
      await fs.symlink(elsewhere, ofCurrent);
      await expect(installation.rollback()).rejects.toMatchObject({ code: 'snapshots_symlinked' });
      await fs.rm(ofCurrent);
      await fs.symlink(elsewhere, path.join(installRoot, 'snapshots', '3.0.0'));
      await expect(installation.upgrade(await payload('3.0.0'))).rejects.toMatchObject({ code: 'snapshots_symlinked' });
      expect([events, await fs.readdir(elsewhere), await installation.receipt()]).toEqual([[], ['kept'], expect.objectContaining({ state: 'switched' })]);
    });

    it.skipIf(process.platform === 'win32').each([false, true])('when the migrate record cannot be written, nothing restores until the whole group has ended (continuous forks: %s)', async (forks) => {
      const pidFile = path.join(root, 'member.pid');
      const member = `const fs = require('node:fs'); ${forks ? `require('node:child_process').spawn('/bin/sh', ['-c', 'trap "" TERM; while :; do sleep 600 & sleep 0.01; done'], { stdio: 'ignore' });` : ''} fs.writeFileSync(process.argv[3], String(process.pid)); setInterval(() => fs.writeFileSync(process.argv[2], 'member'), 20); process.on('SIGTERM', () => setTimeout(() => process.exit(0), 200));`;
      const lingering = `${MIGRATE}\nrequire('node:child_process').spawn(process.execPath, [require('node:path').join(__dirname, 'member.cjs'), process.argv[3], ${JSON.stringify(pidFile)}], { stdio: 'ignore' }).unref();`;
      installation = installationOver(fakeLifecycle(), { migrate: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, 'accepted'] }) });
      const original = fs.rename.bind(fs);
      // The record write fails once the root has exited and a group member still writes the store.
      const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (String(to) === receiptPath() && (await fs.readFile(from, 'utf8')).includes('"migrate"')) {
          forkingMigrateGroups.add((JSON.parse(await fs.readFile(from, 'utf8')) as { migrate: { pgid: number } }).migrate.pgid);
          await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5000 });
          await delay(200);
          throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
        }
        return original(from, to);
      });
      const candidate = await payload('3.0.0', { 'migrate.cjs': lingering, 'member.cjs': member });
      try {
        await verdicts('migration-required');
        await expect(installation.upgrade(candidate)).rejects.toMatchObject({ code: 'store_migration_failed' });
        const pid = Number(await fs.readFile(pidFile, 'utf8'));
        expect(() => process.kill(pid, 0)).toThrow();
        // Restored after the member ended: nothing it wrote survives.
        expect([await pointer('current'), await fs.readFile(db, 'utf8')]).toEqual(['2.0.0', 'v2 data']);

        // A group that cannot be proved gone fails closed: nothing restores or starts.
        await fs.rm(pidFile);
        await verdicts('migration-required');
        events = [];
        const kill = process.kill.bind(process);
        const unproven = vi.spyOn(process, 'kill').mockImplementation(((target: number, signal?: string | number) => {
          if (signal === 0 && target < 0) throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
          return kill(target, signal);
        }) as typeof process.kill);
        try {
          await expect(installation.upgrade(candidate)).rejects.toMatchObject({ code: 'upgrade_pending', message: expect.stringContaining('may still run') });
        } finally {
          unproven.mockRestore();
        }
        expect([await pointer('current'), events.includes('start'), await installation.receipt()]).toEqual([undefined, false, expect.objectContaining({ state: 'pending' })]);
        expect(await fs.readFile(db, 'utf8')).not.toBe('v2 data');
      } finally {
        rename.mockRestore();
        if (existsSync(pidFile)) try { process.kill(Number(await fs.readFile(pidFile, 'utf8')), 'SIGKILL'); } catch { /* it has ended */ }
      }
    }, 30_000);

    it('a version 1 receipt: a pending one is refused untouched, a final one is rewritten by recover()', async () => {
      const v1 = { ...(await installation.receipt()), version: 1 };
      await fs.writeFile(receiptPath(), JSON.stringify({ ...v1, state: 'pending' }));
      const before = await tree(root);
      await expect(installation.recover()).rejects.toMatchObject({ code: 'receipt_upgrade_required' });
      await expect(installation.receipt()).rejects.toMatchObject({ code: 'receipt_upgrade_required' });
      expect(await tree(root)).toEqual(before);
      await fs.writeFile(receiptPath(), JSON.stringify(v1));
      await expect(installation.recover()).resolves.toMatchObject({ version: 2, state: 'switched' });
      expect(await installation.receipt()).toMatchObject({ version: 2, state: 'switched' });
    });

    it('a final version 1 receipt is no pending one: upgrade() proceeds and writes version 2', async () => {
      await fs.writeFile(receiptPath(), JSON.stringify({ ...(await installation.receipt()), version: 1 }));
      await expect(installation.upgrade(await payload('3.0.0'))).resolves.toMatchObject({ version: 2, state: 'switched', from: '2.0.0', to: '3.0.0' });
      expect(JSON.parse(await fs.readFile(receiptPath(), 'utf8'))).toMatchObject({ version: 2, state: 'switched' });
    });

    it('a migrate process group that still runs keeps recover() from touching anything (win32: its root)', async () => {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: process.platform !== 'win32', stdio: 'ignore' });
      try {
        await new Promise((resolve) => child.once('spawn', resolve));
        await fs.rm(path.join(installRoot, 'current'));
        await journal({ kind: 'upgrade', from: '1.0.0', to: '2.0.0', migrate: ownedProcessGroupRecord(child, 'test') });
        const before = await tree(root);
        await expect(installation.recover()).rejects.toMatchObject({ code: 'upgrade_pending', message: expect.stringContaining(`process group ${child.pid}`) });
        expect(events).toEqual([]);
        expect(await tree(root)).toEqual(before);
      } finally {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid!, 'SIGKILL');
        await new Promise((resolve) => child.once('exit', resolve));
      }
      await expect(installation.recover()).resolves.toMatchObject({ state: 'rolled-back', code: 'upgrade_pending' });
      expect([await pointer('current'), await fs.readFile(db, 'utf8')]).toEqual(['1.0.0', 'v1 data']);
    });

    it('the program must run from <installRoot>/current, and upgrade() and rollback() need the exact unit', async () => {
      const options = (program: string) => ({ service: { name: 'svc', storeDir, logDir: root, owner: 'app' }, productId: 'svc', installRoot,
        program: () => ({ command: process.execPath, args: [program] }), precheck: () => ({ command: process.execPath, args: [] }), releaseStoreLeases: 'no-agent-home' as const });
      for (const program of [path.join(installRoot, 'current-old', 'host.js'), path.join(root, 'elsewhere.js')]) {
        expect(() => createServiceInstallation(options(program))).toThrow(expect.objectContaining({ code: 'service_program_not_current' }));
      }
      // Another spelling of current is current where names ignore case.
      const respelled = () => createServiceInstallation(options(path.join(installRoot, 'CURRENT', 'host.js')));
      if (process.platform === 'darwin' || process.platform === 'win32') expect(respelled).not.toThrow();
      else expect(respelled).toThrow(expect.objectContaining({ code: 'service_program_not_current' }));
      const drifted = installationOver({ ...fakeLifecycle(), inspect: async () => ({ state: 'repairable', unitPath: 'unit', launcherPath: 'launcher' }) });
      await expect(drifted.rollback()).rejects.toMatchObject({ code: 'service_program_not_current' });
      await expect(drifted.upgrade(await payload('3.0.0'))).rejects.toMatchObject({ code: 'service_program_not_current' });
      expect(events).toEqual([]);
    });

    it.each(['snapshots', path.join('snapshots', '2.0.0'), path.join('snapshots', '2.0.0', 'snapshot.json'), path.join('snapshots', '2.0.0', '0')])('rollback() refuses a link at %s before any side effect (#2061)', async (level) => {
      const linked = path.join(installRoot, level);
      await fs.rename(linked, `${linked}-moved`);
      await fs.symlink(`${linked}-moved`, linked);
      const before = await tree(root);
      await expect(installation.rollback()).rejects.toMatchObject({ code: 'snapshots_symlinked', message: expect.stringContaining(linked) });
      expect(events).toEqual([]);
      expect(await tree(root)).toEqual(before);
    });

    it('a snapshot that cannot be removed after the final receipt keeps the outcome (#2062)', async () => {
      unhealthy.add('3.0.0');
      const originalRm = fs.rm.bind(fs);
      const removal = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
        if (String(file) === path.join(installRoot, 'snapshots', '3.0.0') && (await installation.receipt())?.state === 'rolled-back') throw new Error('cleanup denied');
        return originalRm(file, options);
      });
      const error = await installation.upgrade(await payload('3.0.0')).catch((caught: unknown) => caught).finally(() => removal.mockRestore());
      expect(error).toMatchObject({ code: 'health_check_failed' });
      expect(await installation.receipt()).toMatchObject({ state: 'rolled-back', code: 'health_check_failed' });
    });

    it('a daemon must not start while its installation is mid-restore', async () => {
      expect(await installationHoldsStart(storeDir)).toBe(false);
      await journal({ kind: 'upgrade', from: '1.0.0', to: '2.0.0' });
      expect(await installationHoldsStart(storeDir)).toBe(false);
      await fs.rm(path.join(installRoot, 'current'));
      expect(await installationHoldsStart(storeDir)).toBe(true);
    });
  });

  describe('crash consistency: a process death after any write, then recover() (#2011)', () => {
    const scenarios = {
      'a healthy upgrade': { unhealthy: [], run: () => installation.upgrade(path.join(root, 'payloads', '2.0.0')) },
      'an upgrade whose candidate fails its health check': { unhealthy: ['2.0.0'], run: () => installation.upgrade(path.join(root, 'payloads', '2.0.0')) },
      'a rollback': { unhealthy: [], run: () => installation.rollback() },
      'a migrating upgrade': { unhealthy: [], migrate: true, run: () => installation.upgrade(path.join(root, 'payloads', '2.0.0')) },
      'a same-version repair': { unhealthy: [], run: () => installation.install(path.join(root, 'payloads', '2.0.0')) },
    } as const;
    it.each(Object.keys(scenarios) as (keyof typeof scenarios)[])('%s', async (name) => {
      const scenario = scenarios[name];
      const migrate: ServiceInstallationOptions['migrate'] = (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), path.join(root, 'verdicts.json'), db, 'accepted'] });
      const over = () => installationOver(crashingLifecycle(), 'migrate' in scenario ? { migrate } : {});
      onHealth = async (version) => { if (version === '2.0.0') await fs.writeFile(db, 'v2 data'); };
      // The state before the operation, prepared once and copied back for every crash point.
      installation = over();
      await installation.install(await payload('1.0.0'));
      await payload('2.0.0', { 'migrate.cjs': MIGRATE });
      if (name === 'a rollback' || name === 'a same-version repair') {
        await installation.upgrade(path.join(root, 'payloads', '2.0.0'));
        await fs.writeFile(db, 'v2 later');
        onHealth = async () => undefined;
      }
      if ('migrate' in scenario) await verdicts('migration-required');
      const template = path.join(root, 'template');
      for (const dir of [installRoot, storeDir]) await fs.cp(dir, path.join(template, path.basename(dir)), { recursive: true, verbatimSymlinks: true });
      for (let n = 1; ; n += 1) {
        for (const dir of [installRoot, storeDir]) {
          await fs.rm(dir, { recursive: true, force: true });
          await fs.cp(path.join(template, path.basename(dir)), dir, { recursive: true, verbatimSymlinks: true });
        }
        unhealthy = new Set(scenario.unhealthy);
        startedWithoutCurrent = false;
        installation = over();
        const crash = crashAt(n);
        await scenario.run().catch(() => undefined);
        const died = crash.dead();
        await crash.end();
        unhealthy = new Set();
        installation = over();
        if (name === 'a same-version repair') {
          // Every write of a repair leaves `current` and the stores alone; recover() clears its journal, and the repair runs again.
          const prior = JSON.parse(await fs.readFile(path.join(template, path.basename(installRoot), 'upgrade-receipt.json'), 'utf8'));
          await installation.recover().catch((error: unknown) => expect(error).toMatchObject({ code: 'repair_interrupted' }));
          expect([await pointer('current'), await fs.readFile(db, 'utf8'), startedWithoutCurrent]).toEqual(['2.0.0', 'v2 later', false]);
          await installation.install(path.join(root, 'payloads', '2.0.0'));
          expect(await installation.receipt()).toEqual(prior);
          if (!died) break;
          continue;
        }
        const settled = await installation.recover();
        // Never a start with `current` absent, and the stores always belong to the version `current` names.
        expect(startedWithoutCurrent).toBe(false);
        expect(settled?.state).not.toBe('pending');
        const current = await pointer('current');
        const data = await fs.readFile(db, 'utf8');
        if (name === 'a rollback') expect(data).toBe(current === '1.0.0' ? 'v1 data' : 'v2 later');
        else if (current === '1.0.0') expect(data).toBe('v1 data');
        else expect([current, settled?.state === 'switched' || settled?.code === 'switch_unhealthy']).toEqual(['2.0.0', true]);
        if (!died) break;
      }
    }, 120_000);
  });

  // Skipped on win32: a process cannot SIGKILL itself there (signals are
  // emulated by TerminateProcess), and the child's private gate root is the
  // POSIX one; the in-process crash harness above covers win32.
  describe.skipIf(process.platform === 'win32')('a real SIGKILL of the upgrading process after any write, then recover() (#2011)', () => {
    // The child imports this package's source and SIGKILLs itself once its
    // n-th file system write (including a FileHandle write or sync) has
    // completed: no finally, release or exit handler runs, and its leases
    // and gates die with it.
    const CHILD = `
      import { promises as fs, existsSync, writeFileSync, mkdirSync } from 'node:fs';
      import path from 'node:path';
      const c = JSON.parse(process.env.BYOK_KILL_CHILD);
      const { serviceInstallationOver } = await import(c.installation);
      const { withServiceOwnerGate } = await import(c.unit);
      mkdirSync(c.gates, { recursive: true, mode: 0o700 });
      (await import(c.gate)).setPosixGateRootForTests(c.gates);
      let writes = 0;
      const counted = (call) => async (...args) => { const result = await call(...args); if (++writes === c.killAt) process.kill(process.pid, 'SIGKILL'); return result; };
      for (const name of ['rename', 'rm', 'copyFile', 'cp', 'symlink', 'writeFile', 'mkdir', 'unlink']) fs[name] = counted(fs[name].bind(fs));
      const open = fs.open.bind(fs);
      fs.open = async (...args) => {
        const handle = await open(...args);
        for (const name of ['write', 'writeFile', 'sync']) handle[name] = counted(handle[name].bind(handle));
        return handle;
      };
      const current = path.join(c.installRoot, 'current');
      const noop = async () => undefined;
      const lifecycle = {
        install: noop, uninstall: noop, stop: noop,
        start: async () => { if (!existsSync(current)) writeFileSync(c.startedWithoutCurrent, ''); },
        owned: (operation) => withServiceOwnerGate(() => operation({ install: noop, uninstall: noop })),
        repair: async () => ({ status: 'not-needed', state: 'exact' }),
        inspect: async () => ({ state: 'exact', unitPath: 'unit', launcherPath: 'launcher' }),
        status: noop,
      };
      const installation = serviceInstallationOver({
        service: { name: 'svc', storeDir: c.storeDir, logDir: path.join(c.storeDir, 'service-logs'), owner: 'app' },
        productId: 'svc', installRoot: c.installRoot,
        program: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'host.js')] }),
        precheck: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'precheck.cjs'), c.verdicts] }),
        healthCheck: async () => { if ((await installation.currentVersion()) === '2.0.0') writeFileSync(c.db, 'v2 data'); },
        ...(c.migrate ? { migrate: (versionDir) => ({ command: process.execPath, args: [path.join(versionDir, 'migrate.cjs'), c.verdicts, c.db, 'accepted'] }) } : {}),
        healthTimeoutMs: 5000, stopTimeoutMs: 2000,
      }, lifecycle);
      await installation.upgrade(c.payload);
    `;
    const hook = new URL('./fixtures/ts-source-resolve-hook.mjs', import.meta.url).href;
    // This source has parameter properties, which type stripping cannot erase,
    // and Node 26 removed --experimental-transform-types: esbuild transforms it.
    const esbuild = pathToFileURL(createRequire(import.meta.url).resolve('esbuild')).href;
    const transform = `data:text/javascript,${encodeURIComponent(`
      import { registerHooks } from 'node:module';
      import { readFileSync } from 'node:fs';
      import { fileURLToPath } from 'node:url';
      const { transformSync } = (await import(${JSON.stringify(esbuild)})).default;
      registerHooks({
        load(url, context, nextLoad) {
          if (!url.startsWith('file:') || !url.endsWith('.ts')) return nextLoad(url, context);
          return { format: 'module', source: transformSync(readFileSync(fileURLToPath(url), 'utf8'), { loader: 'ts', format: 'esm' }).code, shortCircuit: true };
        },
      });
    `)}`;
    const source = (relative: string) => new URL(relative, import.meta.url).href;

    it.each([false, true])('every kill point (migrating: %s) leaves stores that belong to the version current names, and nothing started without current', async (migrate) => {
      await installation.install(await payload('1.0.0'));
      const candidate = await payload('2.0.0', { 'migrate.cjs': MIGRATE });
      const migrateScript = path.join(installRoot, 'versions', '2.0.0', 'migrate.cjs');
      const startedWithoutCurrent = path.join(root, 'started-without-current');
      const template = path.join(root, 'template');
      for (const dir of [installRoot, storeDir]) await fs.cp(dir, path.join(template, path.basename(dir)), { recursive: true, verbatimSymlinks: true });
      for (let killAt = 1; ; killAt += 1) {
        for (const dir of [installRoot, storeDir]) {
          await fs.rm(dir, { recursive: true, force: true });
          await fs.cp(path.join(template, path.basename(dir)), dir, { recursive: true, verbatimSymlinks: true });
        }
        await verdicts(migrate ? 'migration-required' : 'accepted');
        const config = {
          migrate,
          installation: source('../lifecycle/service-installation.ts'), unit: source('../lifecycle/service-unit.ts'), gate: source('../util/path-mutation-gate.ts'),
          gates: path.join(root, `gates-${killAt}`), killAt, installRoot, storeDir, db, payload: candidate, startedWithoutCurrent, verdicts: path.join(root, 'verdicts.json'),
        };
        const child = spawn(process.execPath, ['--no-warnings', '--import', transform, '--import', hook, '--input-type=module', '-e', CHILD], { env: { ...process.env, BYOK_KILL_CHILD: JSON.stringify(config) }, stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr!.on('data', (chunk) => { stderr += String(chunk); });
        const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.once('exit', (...result) => resolve(result)));
        // A migrate killed between spawn and its synced record is the Host's to
        // stop (the documented residue): it ends by itself here, so wait for it
        // as an operator would before recover().
        await vi.waitFor(() => expect(spawnSync('pgrep', ['-f', migrateScript]).status).toBe(1), { timeout: 10_000 });
        installation = installationOver(fakeLifecycle());
        const settled = await installation.recover();
        expect([existsSync(startedWithoutCurrent), settled?.state === 'pending']).toEqual([false, false]);
        const current = await pointer('current');
        const data = await fs.readFile(db, 'utf8');
        if (current === '1.0.0') {
          // Back on 1.0.0: nothing the candidate or its migration wrote survives.
          expect(data).toBe('v1 data');
        } else {
          // On 2.0.0: the switch is settled, the stores are the candidate's (migrated, or v1 data it accepted, or what it wrote since), and the snapshot holds v1.
          expect([current, (await installation.receipt())?.state, await fs.readFile(path.join(installRoot, 'snapshots', '2.0.0', '0'), 'utf8')]).toEqual(['2.0.0', 'switched', 'v1 data']);
          expect(migrate ? ['migrated data', 'v2 data'] : ['v1 data', 'v2 data']).toContain(data);
        }
        if (signal !== 'SIGKILL') {
          expect([code, stderr, current]).toEqual([0, '', '2.0.0']);
          break;
        }
      }
    }, 600_000);
  });

  describe('crash consistency: every rename may fail, and recover() resolves what it leaves', () => {
    it('recovery survives an interrupted restore receipt commit', async () => {
      await installation.install(await payload('1.0.0'));
      unhealthy.add('2.0.0');
      let fault = false;
      const injected = failRename((to) => fault && to === path.join(installRoot, 'upgrade-receipt.json'));
      onHealth = async (version) => { if (version === '1.0.0') fault = true; };
      try { expectPendingEio(await installation.upgrade(await payload('2.0.0')).catch((caught: unknown) => caught)); }
      finally { injected.restore(); }
      onHealth = async () => undefined;
      expect(await installation.receipt()).toMatchObject({ state: 'pending', from: '1.0.0', to: '2.0.0' });
      await expect(installation.recover()).resolves.toMatchObject({ state: 'rolled-back' });
    });

    it('a healthy upgrade whose switched receipt cannot be written is unfinished (#2010)', async () => {
      await installation.install(await payload('1.0.0'));
      let writes = 0;
      const injected = failRename((to) => to === path.join(installRoot, 'upgrade-receipt.json') && ++writes === 2);
      try { expectPendingEio(await installation.upgrade(await payload('2.0.0')).catch((caught: unknown) => caught)); }
      finally { injected.restore(); }
      expect(await installation.receipt()).toMatchObject({ state: 'pending', from: '1.0.0', to: '2.0.0' });
    });

    it('rollback journals an interrupted pointer switch', async () => {
      await installation.install(await payload('1.0.0'));
      await installation.upgrade(await payload('2.0.0'));
      await fs.writeFile(db, 'v2 data');
      const injected = failRename((to) => to === path.join(installRoot, 'current'));
      try { expectPendingEio(await installation.rollback().catch((caught: unknown) => caught)); }
      finally { injected.restore(); }
      expect(await installation.receipt()).toMatchObject({ state: 'pending', from: '1.0.0', to: '2.0.0' });
      await expect(installation.recover()).resolves.toMatchObject({ state: 'rolled-back', from: '1.0.0', to: '2.0.0' });
      expect(await pointer('current')).toBe('1.0.0');
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
    });

    it('install and uninstall refuse a pending receipt and change nothing', async () => {
      await installation.install(await payload('1.0.0'));
      await installation.upgrade(await payload('2.0.0'));
      await fs.writeFile(path.join(installRoot, 'upgrade-receipt.json'), JSON.stringify({
        format: 'byok-service-upgrade-receipt', version: 2, state: 'pending', kind: 'upgrade', from: '1.0.0', to: '2.0.0', at: new Date().toISOString(),
      }));
      const reinstall = await payload('2.0.0');
      const before = await tree(root);
      events = [];
      await expect(installation.install(reinstall)).rejects.toMatchObject({ code: 'upgrade_pending' });
      await expect(installation.uninstall()).rejects.toMatchObject({ code: 'upgrade_pending' });
      expect(events).toEqual([]);
      expect(await tree(root)).toEqual(before);
    });

    it('rollback: an EIO at each rename, then recover', async () => {
      for (let step = 1; ; step += 1) {
        await fs.rm(installRoot, { recursive: true, force: true });
        await fs.writeFile(db, 'v1 data');
        await installation.install(await payload('1.0.0'));
        await installation.upgrade(await payload('2.0.0'));
        await fs.writeFile(db, 'v2 data');
        const injected = failRename(step);
        let outcome: unknown;
        try { outcome = await installation.rollback().then(() => 'resolved', (error: unknown) => error); }
        finally { injected.restore(); }
        if (!injected.fired()) {
          expect(step).toBeGreaterThan(3);
          break;
        }
        // Every injected fault rejects. Rename 1 writes the pending receipt: before it nothing changed, so the EIO is
        // thrown as it is; after it the work is unfinished: upgrade_pending with the EIO in its cause (#2010).
        if (step === 1) expect(outcome).toMatchObject({ code: 'EIO' });
        else expectPendingEio(outcome);
        await installation.recover();
        await expectConsistent({ '1.0.0': 'v1 data', '2.0.0': 'v2 data' });
        // Only an EIO before the pending receipt is written leaves 2.0.0; every later one is completed.
        expect(await pointer('current')).toBe(step === 1 ? '2.0.0' : '1.0.0');
      }
    });

    it('a failed health check: an EIO at each rename, then recover', async () => {
      unhealthy.add('2.0.0');
      onHealth = async (version) => { if (version === '2.0.0') await fs.writeFile(db, 'v2 data'); };
      for (let step = 1; ; step += 1) {
        await fs.rm(installRoot, { recursive: true, force: true });
        await fs.writeFile(db, 'v1 data');
        await installation.install(await payload('1.0.0'));
        const candidate = await payload('2.0.0');
        const injected = failRename(step);
        try { await expect(installation.upgrade(candidate)).rejects.toThrow(); }
        finally { injected.restore(); }
        if (!injected.fired()) {
          expect(step).toBeGreaterThan(5);
          break;
        }
        const settled = await installation.recover();
        await expectConsistent({ '1.0.0': 'v1 data', '2.0.0': 'v2 data' });
        // A fault after the rollback is journaled but before `current` is removed leaves 2.0.0 current and unhealthy (#2011).
        expect(await pointer('current')).toBe(settled?.code === 'switch_unhealthy' ? '2.0.0' : '1.0.0');
      }
    });
  });

  describe('daemon stores (#1328): every store is leased and gated across the switch', () => {
    let research: string;
    beforeEach(async () => {
      research = path.join(root, 'research', 'device');
      await fs.mkdir(research, { recursive: true });
    });
    const both = (extra: Partial<ServiceInstallationOptions> = {}) => installationOver(fakeLifecycle(), {
      daemonStores: async () => [{ storeDir, productId: 'svc' }, { storeDir: research, productId: 'research' }],
      ...extra,
    });

    it('stops both stores and holds their leases and gates through the pointer switch', async () => {
      installation = both();
      await installation.install(await payload('1.0.0'));
      const seen: unknown[] = [];
      const original = fs.rename.bind(fs);
      const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (String(to) === path.join(installRoot, 'current')) {
          for (const dir of [storeDir, research]) {
            const owner = JSON.parse(await fs.readFile(path.join(dir, 'daemon-owner.json'), 'utf8')) as { role: string };
            const gate = await acquirePathMutationGate({ scope: 'store', targetPath: dir }).catch((error: unknown) => error);
            seen.push([owner.role, gate instanceof PathMutationGateBusyError]);
          }
        }
        return original(from, to);
      });
      try { await expect(installation.upgrade(await payload('2.0.0'))).resolves.toMatchObject({ state: 'switched' }); }
      finally { spy.mockRestore(); }
      expect(seen).toEqual([['installer', true], ['installer', true]]);
      await expect(fs.access(path.join(research, 'daemon-owner.json'))).rejects.toThrow();
    });

    it('a lease that fails to release does not keep the next store leased', async () => {
      installation = both();
      await installation.install(await payload('1.0.0'));
      const original = daemonOwner.acquireDaemonOwner;
      vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementationOnce(async (...args) => {
        const lease = await original(...args);
        return { release: async () => { await lease.release(); throw new Error('injected release failure'); } };
      });
      // Before the switched receipt: unfinished, the receipt stays pending (#1991, #2010).
      const switched = await installation.upgrade(await payload('2.0.0')).catch((caught: unknown) => caught);
      expect(switched).toBeInstanceOf(ServiceInstallationError);
      expect(switched).toMatchObject({ code: 'upgrade_pending', cause: { errors: [expect.objectContaining({ message: 'injected release failure' })] } });
      expect((switched as Error).message).toContain('recover()');
      expect(await installation.receipt()).toMatchObject({ state: 'pending', from: '1.0.0', to: '2.0.0' });
      await expect(fs.access(path.join(research, 'daemon-owner.json'))).rejects.toThrow();

      // `current` names 2.0.0: the switch is committed, so recover() starts it without a lease or a restore (#2011).
      await expect(installation.recover()).resolves.toMatchObject({ state: 'switched', from: '1.0.0', to: '2.0.0' });
      // A rollback journaled with `current` removed: recover() restores under the leases and runs into the same release failure.
      const journalRollback = async () => {
        await fs.writeFile(path.join(installRoot, 'upgrade-receipt.json'), JSON.stringify({
          format: 'byok-service-upgrade-receipt', version: 2, state: 'pending', kind: 'rollback', from: '1.0.0', to: '2.0.0', at: new Date().toISOString(),
        }));
        await fs.rm(path.join(installRoot, 'current'), { force: true });
      };
      await journalRollback();
      const recoverFault = vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementationOnce(async (...args) => {
        const lease = await original(...args);
        return { release: async () => { await lease.release(); throw new Error('injected recover release failure'); } };
      });
      await expect(installation.recover()).rejects.toMatchObject({ code: 'upgrade_pending' });
      recoverFault.mockRestore();
      expect(await installation.receipt()).toMatchObject({ state: 'pending' });

      // A lease that stays held after its release failed keeps this process store_busy: recover() cannot take it
      // until that process exits, so the Host restarts before recover().
      let stuck: daemonOwner.DaemonOwnerLease | undefined;
      const holdFault = vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementationOnce(async (...args) => {
        stuck = await original(...args);
        return { release: async () => { throw new Error('lease left held'); } };
      });
      const short = both({ stopTimeoutMs: 100 });
      await journalRollback();
      await expect(short.recover()).rejects.toMatchObject({ code: 'upgrade_pending' });
      holdFault.mockRestore();
      await journalRollback();
      await expect(short.recover()).rejects.toMatchObject({ code: 'upgrade_pending', cause: { errors: [expect.objectContaining({ code: 'store_busy' })] } });
      await stuck!.release();
      await expect(short.recover()).resolves.toMatchObject({ state: 'rolled-back' });

      // A refusal after both leases whose leases both fail to release carries every release failure (#1991).
      await installation.recover();
      const releaseErrors = [new Error('first release failure'), new Error('second release failure')];
      vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockRestore();
      const real = daemonOwner.acquireDaemonOwner;
      let taken = 0;
      const leaseFault = vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementation(async (...args) => {
        const lease = await real(...args);
        const releaseError = releaseErrors[taken++];
        return { release: async () => { await lease.release(); throw releaseError; } };
      });
      const residue = vi.spyOn(OwnedProcessLedger.prototype, 'reconcile').mockRejectedValueOnce(new OwnedProcessResidueError({ survived: 1 } as OwnedProcessReconciliation, ['record']));
      const error = await installation.upgrade(await payload('3.0.0')).catch((caught: unknown) => caught).finally(() => { leaseFault.mockRestore(); residue.mockRestore(); });
      expect(error).toBeInstanceOf(ServiceInstallationError);
      expect(error).toMatchObject({ code: 'owned_process_residue', cause: { errors: [expect.objectContaining({ code: 'owned_process_residue' }), ...releaseErrors] } });

      // A failed health check whose rollback then fails to release: upgrade_pending with the health failure in its cause.
      unhealthy.add('4.0.0');
      const rollbackRelease = new Error('rollback release failure');
      let acquired = 0;
      const rollbackFault = vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementation(async (...args) => {
        const lease = await real(...args);
        // Leases 0 and 1 are the upgrade's own; lease 2 is the rollback's first.
        return acquired++ === 2 ? { release: async () => { await lease.release(); throw rollbackRelease; } } : lease;
      });
      const unhealthyError = await installation.upgrade(await payload('4.0.0')).catch((caught: unknown) => caught).finally(() => rollbackFault.mockRestore());
      expect(unhealthyError).toMatchObject({ code: 'upgrade_pending', cause: { errors: [expect.objectContaining({ code: 'health_check_failed' }), rollbackRelease] } });
      expect(await installation.receipt()).toMatchObject({ state: 'pending', to: '4.0.0' });
    });

    it('a release failure while the receipt stays pending is upgrade_pending with one flat cause (#1991, #2010)', async () => {
      installation = both();
      await installation.install(await payload('1.0.0'));
      const releaseError = new Error('injected release failure');
      vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockRestore();
      const real = daemonOwner.acquireDaemonOwner;
      /** Fails the release of the lease taken `at` (0-based) from now on. */
      const faultAt = (at: number) => {
        let taken = 0;
        return vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementation(async (...args) => {
          const lease = await real(...args);
          return taken++ === at ? { release: async () => { await lease.release(); throw releaseError; } } : lease;
        });
      };
      const current = path.join(installRoot, 'current');
      const expectPendingRelease = async (error: unknown, first: object[]) => {
        expect(error).toBeInstanceOf(ServiceInstallationError);
        expect(error).toMatchObject({ code: 'upgrade_pending', cause: { errors: [...first.map((item) => expect.objectContaining(item)), releaseError] } });
        expect(await installation.receipt()).toMatchObject({ state: 'pending' });
        await installation.recover();
      };

      // (a) A pointer write fails on upgrade, then on rollback.
      let leases = faultAt(0);
      let rename = failRename((file) => file === current);
      await expectPendingRelease(await installation.upgrade(await payload('2.0.0')).catch((caught: unknown) => caught).finally(() => { rename.restore(); leases.mockRestore(); }), [{ code: 'EIO' }]);
      await installation.upgrade(await payload('2.0.0'));
      leases = faultAt(0);
      rename = failRename((file) => file === current);
      await expectPendingRelease(await installation.rollback().catch((caught: unknown) => caught).finally(() => { rename.restore(); leases.mockRestore(); }), [{ code: 'EIO' }]);

      // The rollback after a failed health check: health_check_failed first, then its pointer write, then the release.
      unhealthy.add('3.0.0');
      let writes = 0;
      leases = faultAt(2);
      rename = failRename((file) => file === current && ++writes === 2);
      await expectPendingRelease(await installation.upgrade(await payload('3.0.0')).catch((caught: unknown) => caught).finally(() => { rename.restore(); leases.mockRestore(); }), [{ code: 'health_check_failed' }, { code: 'EIO' }]);

      // (b) A preparation error that is not ours is store_preparation_failed (#2010): the stores are intact, so the
      // failed receipt is written and the previous version starts; the release failure joins its cause.
      const precheckError = new Error('injected precheck setup failure');
      const raw = installationOver(fakeLifecycle(), {
        daemonStores: async () => [{ storeDir, productId: 'svc' }, { storeDir: research, productId: 'research' }],
        precheck: () => { throw precheckError; },
      });
      leases = faultAt(0);
      events = [];
      const typed = await raw.upgrade(await payload('4.0.0')).catch((caught: unknown) => caught).finally(() => leases.mockRestore());
      expect(typed).toMatchObject({ code: 'store_preparation_failed' });
      expect(causes(typed)).toEqual([expect.objectContaining({ code: 'store_preparation_failed', cause: precheckError }), releaseError]);
      expect(await raw.receipt()).toMatchObject({ state: 'failed', code: 'store_preparation_failed' });
      expect(events.slice(-2)).toEqual(['start', 'health 1.0.0']);
    });

    it('a store with a live owner is store_busy and nothing is switched', async () => {
      installation = both();
      await installation.install(await payload('1.0.0'));
      const live = await acquireDaemonOwner(research, 'daemon');
      events = [];
      try { await expect(installation.upgrade(await payload('2.0.0'))).rejects.toMatchObject({ code: 'store_busy' }); }
      finally { await live.release(); }
      expect(events).toEqual(['stop', 'start', 'health 1.0.0']);
      expect(await pointer('current')).toBe('1.0.0');
      expect(await installation.receipt()).toMatchObject({ state: 'failed', code: 'store_busy' });

      // The lease already taken that then fails to release joins store_busy; the receipt keeps its code (#1991).
      const busy = await acquireDaemonOwner(research, 'daemon');
      const releaseError = new Error('injected release failure');
      const original = daemonOwner.acquireDaemonOwner;
      vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementationOnce(async (...args) => {
        const lease = await original(...args);
        return { release: async () => { await lease.release(); throw releaseError; } };
      });
      const error = await installation.upgrade(await payload('2.0.0')).catch((caught: unknown) => caught).finally(() => busy.release());
      expect(error).toBeInstanceOf(ServiceInstallationError);
      expect(error).toMatchObject({ code: 'store_busy', cause: { errors: [expect.objectContaining({ code: 'store_busy' }), releaseError] } });
      expect(await installation.receipt()).toMatchObject({ state: 'failed', code: 'store_busy' });

      // A restart that fails after the refusal joins it; the refusal keeps its class and code (#1991).
      const startError = new Error('injected start failure');
      const stillBusy = await acquireDaemonOwner(research, 'daemon');
      const failingStart = installationOver({ ...fakeLifecycle(), start: async () => { throw startError; } }, {
        daemonStores: async () => [{ storeDir, productId: 'svc' }, { storeDir: research, productId: 'research' }],
        stopTimeoutMs: 100,
      });
      const restartFailed = await failingStart.upgrade(await payload('2.0.0')).catch((caught: unknown) => caught).finally(() => stillBusy.release());
      expect(restartFailed).toBeInstanceOf(ServiceInstallationError);
      expect(restartFailed).toMatchObject({ code: 'store_busy', cause: { errors: [expect.objectContaining({ code: 'store_busy' }), startError] } });

      // (c) store_busy, its lease release fails, then the failed receipt cannot be written: the receipt stays pending.
      const stuckBusy = await acquireDaemonOwner(research, 'daemon');
      vi.spyOn(daemonOwner, 'acquireDaemonOwner').mockImplementationOnce(async (...args) => {
        const lease = await original(...args);
        return { release: async () => { await lease.release(); throw releaseError; } };
      });
      const receiptPath = path.join(installRoot, 'upgrade-receipt.json');
      let receiptWrites = 0;
      const receiptFault = failRename((file) => file === receiptPath && ++receiptWrites === 2);
      const pendingBusy = await installation.upgrade(await payload('2.0.0')).catch((caught: unknown) => caught).finally(() => { receiptFault.restore(); return stuckBusy.release(); });
      expect(pendingBusy).toBeInstanceOf(ServiceInstallationError);
      expect(pendingBusy).toMatchObject({ code: 'upgrade_pending', cause: { errors: [expect.objectContaining({ code: 'store_busy' }), releaseError, expect.objectContaining({ code: 'EIO' })] } });
      expect(await installation.receipt()).toMatchObject({ state: 'pending' });
    });

    it('reclaims what a crashed daemon left (a dead owner and a control.token) and upgrades', async () => {
      installation = both();
      await installation.install(await payload('1.0.0'));
      const dead = spawnSync(process.execPath, ['-e', '']).pid;
      const at = new Date().toISOString();
      await fs.writeFile(path.join(research, 'daemon-owner.json'), JSON.stringify({
        version: 2, pid: dead, nonce: randomUUID(), role: 'daemon', acquiredAt: at, processStartedAt: at, livenessPort: 1,
      }));
      await fs.writeFile(path.join(research, 'control.token'), 'stale');
      await expect(installation.upgrade(await payload('2.0.0'))).resolves.toMatchObject({ state: 'switched' });
      await expect(fs.access(path.join(research, 'control.token'))).rejects.toThrow();
      await expect(fs.access(path.join(research, 'daemon-owner.json'))).rejects.toThrow();
    });

    it.each([
      ['a relative storeDir', async () => [{ storeDir: 'store', productId: 'svc' }]],
      ['a store listed twice', async () => [{ storeDir, productId: 'svc' }, { storeDir: `${storeDir}${path.sep}`, productId: 'other' }]],
      // Two spellings of one store would lease it twice, the second waiting on the first until store_busy (#2161).
      ['a store listed twice through a link', async () => {
        await fs.symlink(storeDir, path.join(root, 'store-alias'), 'dir');
        return [{ storeDir, productId: 'svc' }, { storeDir: path.join(root, 'store-alias'), productId: 'other' }];
      }],
      ['a store listed twice in another case where names ignore case', async () => {
        // On a case-sensitive volume another case is another directory: the link spelling stands in.
        const upper = path.join(path.dirname(storeDir), path.basename(storeDir).toUpperCase());
        if (!existsSync(upper)) await fs.symlink(storeDir, upper, 'dir');
        return [{ storeDir, productId: 'svc' }, { storeDir: upper, productId: 'other' }];
      }],
      ['an empty productId', async () => [{ storeDir, productId: '' }]],
      ['a throw', async () => { throw new Error('no session'); }],
    ])('%s is daemon_stores_invalid and nothing is switched', async (_label, daemonStores) => {
      await installation.install(await payload('1.0.0'));
      events = [];
      await expect(installationOver(fakeLifecycle(), { daemonStores }).upgrade(await payload('2.0.0'))).rejects.toMatchObject({ code: 'daemon_stores_invalid' });
      expect(events).toEqual(['stop', 'start', 'health 1.0.0']);
      expect(await pointer('current')).toBe('1.0.0');
      expect(await installation.receipt()).toMatchObject({ state: 'failed', code: 'daemon_stores_invalid' });
    });

    it('daemonStores without healthCheck is a TypeError', () => {
      expect(() => installationOver(fakeLifecycle(), { daemonStores: async () => [], healthCheck: undefined })).toThrow(TypeError);
    });
  });

  describe('store verdicts (#1328): Host stores, directory stores and the lstat check', () => {
    let index: string;
    const verdictsWith = async (...extra: object[]): Promise<void> => {
      await fs.writeFile(path.join(root, 'verdicts.json'), JSON.stringify([
        { store: 'client-journal', path: db, verdict: 'accepted', reason: 'ok' }, ...extra,
      ]));
    };
    beforeEach(async () => {
      index = path.join(root, 'research-index');
      await fs.mkdir(path.join(index, 'shards'), { recursive: true });
      await fs.writeFile(path.join(index, 'shards', 'a'), 'v1 a');
      await fs.symlink('shards/a', path.join(index, 'latest'));
      await verdictsWith({ store: 'research-index', path: index, kind: 'directory', verdict: 'accepted', reason: 'ok' });
    });

    it('a Host directory store enters the receipt and is restored with its snapshot after a failed health check', async () => {
      await installation.install(await payload('1.0.0'));
      const switched = await installation.upgrade(await payload('2.0.0'));
      expect(switched.stores).toContainEqual(expect.objectContaining({ store: 'research-index', kind: 'directory' }));
      const before = await tree(index);
      unhealthy.add('3.0.0');
      onHealth = async (version) => {
        if (version !== '3.0.0') return;
        await fs.writeFile(path.join(index, 'shards', 'a'), 'v3 a');
        await fs.writeFile(path.join(index, 'shards', 'b'), 'v3 b');
        await fs.rm(path.join(index, 'latest'));
      };
      await expect(installation.upgrade(await payload('3.0.0'))).rejects.toMatchObject({ code: 'health_check_failed' });
      expect(await tree(index)).toEqual(before);
    });

    it.each([['/', false], ['/.', false], ['/./', false], ['/.', true]] as const)('restores a directory store spelled with suffix %j, replaced by a file: %s (#1350)', async (suffix, replaced) => {
      await verdictsWith({ store: 'research-index', path: `${index}${suffix}`, kind: 'directory', verdict: 'accepted', reason: 'ok' });
      await installation.install(await payload('1.0.0'));
      const before = await tree(index);
      unhealthy.add('2.0.0');
      onHealth = async (version) => {
        if (version !== '2.0.0') return;
        await fs.writeFile(db, 'v2 data');
        await fs.rm(index, { recursive: true });
        if (replaced) await fs.writeFile(index, 'v2 file');
        else await fs.mkdir(index);
      };
      await expect(installation.upgrade(await payload('2.0.0'))).rejects.toMatchObject({ code: 'health_check_failed' });
      expect(await tree(index)).toEqual(before);
      expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
      expect(await pointer('current')).toBe('1.0.0');
      expect(await installation.receipt()).toMatchObject({ state: 'rolled-back', code: 'health_check_failed' });
    });

    it.each([false, true])('recovers an old pending snapshot spelled /., refusing a root symlink first: %s (#1350)', async (symlink) => {
      await installation.install(await payload('1.0.0'));
      const before = await tree(index);
      await installation.upgrade(await payload('2.0.0'));
      const snapshotFile = path.join(installRoot, 'snapshots', '2.0.0', 'snapshot.json');
      const snapshot = JSON.parse(await fs.readFile(snapshotFile, 'utf8')) as { entries: Array<{ path: string }> };
      snapshot.entries[1]!.path = `${index}/.`; // The old persisted spelling; path.join would normalize it.
      await fs.writeFile(snapshotFile, JSON.stringify(snapshot));
      // An upgrade stopped after its snapshot, with `current` removed: recover() restores (#2011).
      const pending = { ...(await installation.receipt()), state: 'pending', kind: 'upgrade' };
      await fs.writeFile(path.join(installRoot, 'upgrade-receipt.json'), JSON.stringify(pending));
      await fs.rm(path.join(installRoot, 'current'));
      await fs.writeFile(db, 'v2 data');
      if (symlink) {
        await fs.rename(index, `${index}-target`);
        await fs.symlink(`${index}-target`, index, 'dir');
        await expect(installation.recover()).rejects.toMatchObject({ code: 'upgrade_pending', cause: { errors: [expect.objectContaining({ code: 'precheck_failed' })] } });
        expect(await fs.readFile(db, 'utf8')).toBe('v2 data'); // The earlier file store is untouched.
        expect(await installation.receipt()).toEqual(pending);
      } else {
        await expect(installation.recover()).resolves.toMatchObject({ state: 'rolled-back', code: 'upgrade_pending' });
        expect(await tree(index)).toEqual(before);
        expect(await fs.readFile(db, 'utf8')).toBe('v1 data');
        expect(await pointer('current')).toBe('1.0.0');
      }
    });

    it('a directory store absent at the snapshot is removed on restore', async () => {
      await fs.rm(index, { recursive: true });
      await installation.install(await payload('1.0.0'));
      unhealthy.add('2.0.0');
      onHealth = async (version) => { if (version === '2.0.0') await fs.mkdir(index); };
      await expect(installation.upgrade(await payload('2.0.0'))).rejects.toMatchObject({ code: 'health_check_failed' });
      await expect(fs.lstat(index)).rejects.toThrow();
    });

    it.each([
      ['a store id outside the pattern', () => verdictsWith({ store: 'Research', path: index, kind: 'directory', verdict: 'accepted', reason: 'ok' })],
      ['an unknown kind', () => verdictsWith({ store: 'research-index', path: index, kind: 'tree', verdict: 'accepted', reason: 'ok' })],
      ['a repeated path', () => verdictsWith({ store: 'other', path: db, verdict: 'accepted', reason: 'ok' })],
      ['a store inside a directory store', () => verdictsWith(
        { store: 'research-index', path: index, kind: 'directory', verdict: 'accepted', reason: 'ok' },
        { store: 'shard', path: path.join(index, 'shards', 'a'), verdict: 'accepted', reason: 'ok' },
      )],
      ['a store inside a directory store only through a link (#2106)', async () => {
        await fs.mkdir(path.join(root, 'elsewhere'));
        await fs.symlink(path.join(root, 'elsewhere'), path.join(index, 'x'), 'dir');
        await verdictsWith(
          { store: 'research-index', path: index, kind: 'directory', verdict: 'accepted', reason: 'ok' },
          { store: 'shard', path: path.join(index, 'x', 'shard.db'), verdict: 'accepted', reason: 'ok' },
        );
      }],
      ['a store path through a link loop', async () => {
        await fs.symlink(path.join(root, 'loop'), path.join(root, 'loop'));
        await verdictsWith({ store: 'host', path: path.join(root, 'loop', 'host.db'), verdict: 'accepted', reason: 'ok' });
      }],
      ['a file store that is a directory', () => verdictsWith({ store: 'research-index', path: index, verdict: 'accepted', reason: 'ok' })],
      ['a directory store that is a symlink', async () => {
        await fs.symlink(index, path.join(root, 'index-link'));
        await verdictsWith({ store: 'research-index', path: path.join(root, 'index-link'), kind: 'directory', verdict: 'accepted', reason: 'ok' });
      }],
      ['a file store that is a symlink', async () => {
        await fs.symlink(db, path.join(root, 'db-link'));
        await fs.writeFile(path.join(root, 'verdicts.json'), JSON.stringify([{ store: 'client-journal', path: path.join(root, 'db-link'), verdict: 'accepted', reason: 'ok' }]));
      }],
    ])('%s is precheck_failed and nothing is switched', async (_label, write) => {
      await installation.install(await payload('1.0.0'));
      await write();
      await expect(installation.upgrade(await payload('2.0.0'))).rejects.toMatchObject({ code: 'precheck_failed' });
      expect(await pointer('current')).toBe('1.0.0');
      expect(await installation.receipt()).toMatchObject({ state: 'failed', code: 'precheck_failed' });
    });

    it.skipIf(process.platform === 'win32' || process.geteuid?.() === 0)('a store path through a directory this user cannot read is precheck_failed and nothing is switched', async () => {
      await installation.install(await payload('1.0.0'));
      const locked = path.join(root, 'locked');
      await fs.mkdir(locked, { mode: 0o600 });
      await verdictsWith({ store: 'host', path: path.join(locked, 'host.db'), verdict: 'accepted', reason: 'ok' });
      await expect(installation.upgrade(await payload('2.0.0'))).rejects.toMatchObject({ code: 'precheck_failed', message: expect.stringContaining('cannot read') });
      expect([await pointer('current'), await fs.readdir(locked)]).toEqual(['1.0.0', []]);
    });

    it('a failed cleanup of the partial snapshot does not replace snapshot_failed', async () => {
      await installation.install(await payload('1.0.0'));
      const partial = path.join(installRoot, 'snapshots', '2.0.0');
      const realRm = fs.rm.bind(fs);
      let copied = false;
      const cp = vi.spyOn(fs, 'cp').mockImplementationOnce(async () => { copied = true; throw Object.assign(new Error('injected'), { code: 'ENOSPC' }); });
      const rm = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
        if (copied && String(target) === partial) throw Object.assign(new Error('injected cleanup'), { code: 'EBUSY' });
        return realRm(target, options);
      });
      try { await expect(installation.upgrade(await payload('2.0.0'))).rejects.toMatchObject({ code: 'snapshot_failed', cause: { code: 'ENOSPC' } }); }
      finally { cp.mockRestore(); rm.mockRestore(); }
      expect(await installation.receipt()).toMatchObject({ state: 'failed', code: 'snapshot_failed' });
    });

    it('a copy that fails is snapshot_failed: no partial snapshot, no pending receipt, the old version restarted', async () => {
      await installation.install(await payload('1.0.0'));
      const spy = vi.spyOn(fs, 'cp').mockRejectedValueOnce(Object.assign(new Error('injected'), { code: 'ENOSPC' }));
      events = [];
      try { await expect(installation.upgrade(await payload('2.0.0'))).rejects.toMatchObject({ code: 'snapshot_failed', cause: { code: 'ENOSPC' } }); }
      finally { spy.mockRestore(); }
      expect(events).toEqual(['stop', 'start', 'health 1.0.0']);
      expect(await pointer('current')).toBe('1.0.0');
      expect(await installation.receipt()).toMatchObject({ state: 'failed', code: 'snapshot_failed' });
      await expect(fs.access(path.join(installRoot, 'snapshots', '2.0.0'))).rejects.toThrow();
    });
  });

  describe('lifecycle owner: another recorded owner is refused before anything is written', () => {
    it('a refused foreign-owner install preserves the recorded installation', async () => {
      await installation.install(await payload('1.0.0'));
      const before = await readServiceInstallationRecord(storeDir);
      const other = await cliOverAppOwner(path.join(root, 'cli-app'));
      await expect(other.install(await payload('2.0.0'))).rejects.toMatchObject({ code: 'lifecycle_owner_conflict' });
      expect(await readServiceInstallationRecord(storeDir)).toEqual(before);
    });

    it('a different owner cannot upgrade the recorded installation', async () => {
      await installation.install(await payload('1.0.0'));
      const other = await cliOverAppOwner();
      const outcome = await other.upgrade(await payload('2.0.0')).then((value) => ({ accepted: value }), (error: unknown) => ({ error }));
      expect(outcome).toMatchObject({ error: { code: 'lifecycle_owner_conflict' } });
    });

    it.each(['install', 'upgrade', 'rollback', 'recover', 'uninstall'] as const)('%s by a different owner leaves every file byte-identical', async (action) => {
      await installation.install(await payload('1.0.0'));
      await installation.upgrade(await payload('2.0.0'));
      const other = await cliOverAppOwner();
      const [first, third] = [await payload('1.0.0'), await payload('3.0.0')];
      const before = await tree(root);
      const run = {
        install: () => other.install(first),
        upgrade: () => other.upgrade(third),
        rollback: () => other.rollback(),
        recover: () => other.recover(),
        uninstall: () => other.uninstall(),
      }[action];
      await expect(run()).rejects.toMatchObject({ code: 'lifecycle_owner_conflict' });
      expect(await tree(root)).toEqual(before);
    });
  });
});
