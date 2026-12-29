import { spawn } from 'node:child_process';
import { buildSync } from 'esbuild';
import { promises as nodeFs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createService } from '@byok-sdk/platform';
import { createManagedService } from '@byok-sdk/platform/internal';
import { inspectStoreServiceState, inspectStoreServiceStateWith } from '../lifecycle/store-service-state';
import type { Runner } from '../../../platform/src/util/exec-runner.js';
import type { ServiceDefinition, Service } from '@byok-sdk/platform';
import { ServiceUnitError } from '@byok-sdk/platform';
import { type ServiceRegistration } from '@byok-sdk/platform/internal';
import {
  SERVICE_UNIT_MARKER,
  type ServiceOwnerFs,
  claimHeldServiceLifecycleOwner,
  claimServiceLifecycleOwner,
  generateServiceLauncher,
  readServiceLifecycleOwner,
  releaseServiceLifecycleOwner,
  withServiceOwnerGate,
} from '../../../platform/src/lifecycle/service-unit.js';
import { type DaemonOwnerLease, acquireDaemonOwner } from '@byok-sdk/device/internal/cli-control';
import { DAEMON_OWNER_FILENAME } from '../../../device/src/util/daemon-owner.js';
import * as mutationGate from '../../../platform/src/util/path-mutation-gate';
import { acquirePathMutationGate } from '@byok-sdk/platform';
import { DRIFTED_MARKED_UNIT, memoryServiceFs, UNMARKED_UNIT, type MemoryServiceFs } from '../../../platform/src/__tests__/support/service-fs';
import { useProductionGateRootForFile } from '../../../platform/src/__tests__/support/production-gate-root';

// Its cross-process case runs a child that takes the service-lifecycle gate with the production gate root.
useProductionGateRootForFile();

const OWNER_RECORD = '/store/service/lifecycle-owner.json';
/** The product-bundled WinSW binary `def().windows.winswBin` names. */
const WINSW_BIN = { 'C:\\WinSW.exe': 'winsw v2.12.0' };

function def(overrides: Partial<ServiceDefinition> = {}): ServiceDefinition {
  return {
    name: 'acme',
    displayName: 'Acme',
    program: { command: '/usr/bin/node', args: ['/opt/agent.js', 'start', '--config', '/etc/acme.json', '--service'] },
    storeDir: '/store',
    logDir: '/tmp/acme-service-unit-test-logs',
    owner: 'cli',
    windows: { winswBin: 'C:\\WinSW.exe' },
    ...overrides,
  };
}

const PLATFORMS = [
  { platform: 'darwin', unitPath: '/h/Library/LaunchAgents/acme.plist', launcherPath: '/store/service/acme.launcher.sh' },
  { platform: 'linux', unitPath: '/h/.config/systemd/user/acme.service', launcherPath: '/store/service/acme.launcher.sh' },
  { platform: 'win32', unitPath: '/tmp/acme-service-unit-test-logs/acme.xml', launcherPath: '/tmp/acme-service-unit-test-logs/acme.exe' },
] as const;

function lifecycleFor(platform: NodeJS.Platform, fs: MemoryServiceFs, run: Runner, overrides: Partial<ServiceDefinition> = {}): Service {
  return createService(def(overrides), { platform, deps: { run, fs, homedir: () => '/h', getuid: () => 501 } });
}

/** Every command succeeds; `launchctl print` reports the job absent, as it is once a bootout has finished. */
function okRunner() {
  return vi.fn<Runner>().mockImplementation(async (command, args) => (command === 'launchctl' && args[0] === 'print'
    ? { code: 113, stdout: '', stderr: 'Could not find service' }
    : { code: 0, stdout: '', stderr: '' }));
}

async function memoryRead(fs: MemoryServiceFs, file: string): Promise<string> {
  const content = fs.files.get(file);
  if (content === undefined) throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
  return content;
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(ServiceUnitError);
    return (error as ServiceUnitError).code;
  }
}

describe('inspectStoreServiceState (#2421)', () => {
  beforeEach(() => {
    vi.stubEnv('XDG_RUNTIME_DIR', undefined);
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  const owner = { owner: 'cli', service: 'production' };
  const registrations = { darwin: { manager: 'launchd', uid: 501 }, linux: { manager: 'systemd', uid: 999 }, win32: { manager: 'winsw' } } as const;
  function claim(storeDir: string, registration: ServiceRegistration) {
    return withServiceOwnerGate(() => claimHeldServiceLifecycleOwner({ storeDir, ...owner }, nodeFs, registration));
  }
  const cases = [
    { platform: 'darwin', command: 'launchctl', args: ['print', 'gui/501/production'], stopped: { code: 0, stdout: 'state = waiting', stderr: '' }, running: 'state = running' },
    { platform: 'linux', command: 'systemctl', args: ['--user', 'is-active', 'production.service'], stopped: { code: 3, stdout: 'inactive', stderr: '' }, running: 'active' },
    { platform: 'win32', command: 'sc.exe', args: ['query', 'production'], stopped: { code: 0, stdout: 'STATE : 1 STOPPED', stderr: '' }, running: 'STATE : 4 RUNNING' },
  ] as const;

  async function withStore(test: (storeDir: string) => Promise<void>) {
    const storeDir = await nodeFs.mkdtemp(path.join(os.tmpdir(), 'byok-status-'));
    try { await test(storeDir); } finally { await nodeFs.rm(storeDir, { recursive: true, force: true }); }
  }

  it('returns unknown when the store has no lifecycle owner', () => withStore(async storeDir => {
    expect(await inspectStoreServiceState(storeDir)).toEqual({ state: 'unknown' });
    expect(await nodeFs.readdir(storeDir)).toEqual([]);
  }));

  describe.each(cases)('$platform', ({ platform, command, args, stopped, running }) => {
    function manager(result = stopped as { code: number; stdout: string; stderr: string }) {
      const run = vi.fn<Runner>().mockImplementation(async (binary, argv) => {
        expect([binary, argv]).toEqual([command, args]);
        return result;
      });
      return { run, getuid: () => 999 };
    }

    it('returns stopped only with a recorded owner, a stopped service and a free store', () => withStore(async storeDir => {
      await claim(storeDir, registrations[platform]);
      const deps = manager();
      expect(await inspectStoreServiceStateWith(storeDir, platform, deps)).toEqual({ state: 'stopped', owner });
      expect(deps.run).toHaveBeenCalledWith(command, args);
      expect(await nodeFs.readdir(storeDir)).toEqual(['service']);
    }));

    it('queries the service recorded for the store, even when a different installation is stopped', () => withStore(async storeDir => {
      await claim(storeDir, registrations[platform]);
      const deps = manager({ code: 0, stdout: running, stderr: '' });
      expect(await inspectStoreServiceStateWith(storeDir, platform, deps)).toEqual({ state: 'running', owner });
      expect(deps.run).toHaveBeenCalledWith(command, args);
    }));

    it('returns running for a held store mutex even before its owner marker is published', () => withStore(async storeDir => {
      await claim(storeDir, registrations[platform]);
      const lease = await acquireDaemonOwner(storeDir, 'daemon');
      const marker = path.join(storeDir, DAEMON_OWNER_FILENAME);
      const saved = `${marker}.saved`;
      try {
        await nodeFs.rename(marker, saved);
        try {
          expect(await inspectStoreServiceStateWith(storeDir, platform, manager())).toEqual({ state: 'running', owner });
        } finally { await nodeFs.rename(saved, marker); }
      } finally { await lease.release(); }
    }));

    it('returns unknown when the service query fails', () => withStore(async storeDir => {
      await claim(storeDir, registrations[platform]);
      expect(await inspectStoreServiceStateWith(storeDir, platform, manager({ code: 37, stdout: '', stderr: 'unknown failure' })))
        .toEqual({ state: 'unknown', owner });
    }));

    it('returns unknown for an unreadable lock marker and leaves it in place', () => withStore(async storeDir => {
      await claim(storeDir, registrations[platform]);
      const marker = path.join(storeDir, DAEMON_OWNER_FILENAME);
      await nodeFs.writeFile(marker, 'corrupt');
      expect(await inspectStoreServiceStateWith(storeDir, platform, manager())).toEqual({ state: 'unknown', owner });
      expect(await nodeFs.readFile(marker, 'utf8')).toBe('corrupt');
    }));
  });

  it('uses the recorded Windows Startup launcher spelling even if the caller uses a different store path', () => withStore(async storeDir => {
    const launcher = 'C:\\install-alias\\store\\service\\production.launcher.cmd';
    await claim(storeDir, { manager: 'windows-user', launcher });
    const run = vi.fn<Runner>().mockResolvedValue({ code: 0, stdout: '123', stderr: '' });
    expect(await inspectStoreServiceStateWith(storeDir, 'win32', { run })).toEqual({ state: 'running', owner });
    expect(run).toHaveBeenCalledExactlyOnceWith('powershell', expect.arrayContaining([expect.stringContaining(launcher)]));
  }));

  describe('windows-user registration scoped by user SID (#2452)', () => {
    const launcher = 'C:\\Users\\jo\\.byok\\store\\service\\production.launcher.cmd';
    const sid = 'S-1-5-21-1004336348-1177238915-682003330-1001';
    const launcherRun = (stdout: string, code = 0, stderr = '') => vi.fn<Runner>().mockResolvedValue({ code, stdout, stderr });

    it.each([
      ['a stopped launcher for the recorded user', '', sid, 'stopped'],
      ['a running launcher for the recorded user', '4242', sid, 'running'],
    ] as const)('reports %s', (_name, stdout, current, state) => withStore(async storeDir => {
      await claim(storeDir, { manager: 'windows-user', launcher, sid });
      const run = launcherRun(stdout);
      expect(await inspectStoreServiceStateWith(storeDir, 'win32', { run, getWindowsSid: () => current })).toEqual({ state, owner });
      expect(run).toHaveBeenCalledExactlyOnceWith('powershell', expect.arrayContaining([expect.stringContaining(launcher)]));
    }));

    it.each([
      ['a different user', 'S-1-5-21-1004336348-1177238915-682003330-1002'],
      ['an unresolved current user', undefined],
    ])('leaves the state unknown for %s without querying launchers', (_name, current) => withStore(async storeDir => {
      await claim(storeDir, { manager: 'windows-user', launcher, sid });
      const run = launcherRun('');
      expect(await inspectStoreServiceStateWith(storeDir, 'win32', { run, getWindowsSid: async () => current })).toEqual({ state: 'unknown', owner });
      expect(run).not.toHaveBeenCalled();
    }));

    it('leaves the state unknown when the launcher query fails', () => withStore(async storeDir => {
      await claim(storeDir, { manager: 'windows-user', launcher, sid });
      const run = launcherRun('', 1, 'Get-CimInstance : Access denied');
      expect(await inspectStoreServiceStateWith(storeDir, 'win32', { run, getWindowsSid: () => sid })).toEqual({ state: 'unknown', owner });
    }));

    it.each([['4242', 'running'], ['', 'unknown']] as const)('a 0.45.0 record without a SID reports launcher output %j as %s', (stdout, state) => withStore(async storeDir => {
      await claim(storeDir, { manager: 'windows-user', launcher });
      const getWindowsSid = vi.fn(() => sid);
      expect(await inspectStoreServiceStateWith(storeDir, 'win32', { run: launcherRun(stdout), getWindowsSid })).toEqual({ state, owner });
      expect(getWindowsSid).not.toHaveBeenCalled();
    }));

    it.each([['S-1-5'], ['s-1-5-21'], ['S-1-5-21-x'], [1001], [null]])('refuses a recorded SID of %j', (bad) => withStore(async storeDir => {
      const registration = { manager: 'windows-user', launcher, sid: bad } as unknown as ServiceRegistration;
      expect(await codeOf(claim(storeDir, registration))).toBe('lifecycle_owner_unreadable');
    }));
  });

  it('does not infer a launchd GUI domain for a legacy owner record', () => withStore(async storeDir => {
    await claimServiceLifecycleOwner({ storeDir, ...owner });
    const run = vi.fn<Runner>().mockResolvedValue({ code: 113, stdout: '', stderr: 'Could not find service' });
    expect(await inspectStoreServiceStateWith(storeDir, 'darwin', { run, getuid: () => 999 })).toEqual({ state: 'unknown', owner });
  }));

  it('never queries a different systemd user namespace for a recorded service', () => withStore(async storeDir => {
    await claim(storeDir, { manager: 'systemd', uid: 501 });
    const run = vi.fn<Runner>().mockResolvedValue({ code: 0, stdout: 'active', stderr: '' });
    expect(await inspectStoreServiceStateWith(storeDir, 'linux', { run, getuid: () => 999 })).toEqual({ state: 'unknown', owner });
    expect(run).not.toHaveBeenCalled();
  }));

  it.skipIf(process.platform === 'win32')('does not follow a service owner record symlink', () => withStore(async storeDir => {
    await claim(storeDir, registrations.darwin);
    const marker = path.join(storeDir, 'service', 'lifecycle-owner.json');
    await nodeFs.rename(marker, `${marker}.other`);
    await nodeFs.symlink(`${marker}.other`, marker);
    const run = vi.fn<Runner>();
    expect(await inspectStoreServiceStateWith(storeDir, 'darwin', { run })).toEqual({ state: 'unknown' });
    expect(run).not.toHaveBeenCalled();
  }));
});

describe.each(PLATFORMS)('lifecycle (#1097) unit classification on $platform', ({ platform, unitPath, launcherPath }) => {
  it('absent before install, exact after, repairable after a hand edit, exact again after repair', async () => {
    const fs = memoryServiceFs(WINSW_BIN);
    const run = okRunner();
    const lifecycle = lifecycleFor(platform, fs, run);
    expect(await lifecycle.inspect()).toEqual({ state: 'absent', unitPath, launcherPath });
    expect(await lifecycle.repair()).toEqual({ status: 'not-needed', state: 'absent' });

    await lifecycle.install();
    expect(await lifecycle.inspect()).toEqual({ state: 'exact', unitPath, launcherPath, owner: 'cli' });
    expect(fs.files.get(unitPath)).toContain(SERVICE_UNIT_MARKER);
    expect(await lifecycle.repair()).toEqual({ status: 'not-needed', state: 'exact' });

    fs.files.set(unitPath, DRIFTED_MARKED_UNIT);
    expect((await lifecycle.inspect()).state).toBe('repairable');
    run.mockClear();
    expect(await lifecycle.repair()).toEqual({ status: 'repaired' });
    expect(run).toHaveBeenCalled();
    expect((await lifecycle.inspect()).state).toBe('exact');
  });

  it('a marker-less unit is foreign: inspect reports it and nothing touches it, install included', async () => {
    const fs = memoryServiceFs({ [unitPath]: UNMARKED_UNIT });
    const run = okRunner();
    const lifecycle = lifecycleFor(platform, fs, run);

    expect((await lifecycle.inspect()).state).toBe('foreign');
    expect((await lifecycle.status()).unit.state).toBe('foreign');
    expect(await codeOf(lifecycle.install())).toBe('service_unit_unmarked');
    expect(await codeOf(lifecycle.repair())).toBe('service_unit_unmarked');
    expect(await codeOf(lifecycle.uninstall())).toBe('service_unit_unmarked');
    expect(await codeOf(lifecycle.start())).toBe('service_unit_unmarked');
    expect(await codeOf(lifecycle.stop())).toBe('service_unit_unmarked');

    expect(fs.files.get(unitPath)).toBe(UNMARKED_UNIT);
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(fs.rm).not.toHaveBeenCalled();
    expect(fs.copyFile).not.toHaveBeenCalled();
    // `status()` queries the manager; nothing else reached it.
    expect(run.mock.calls.every(([command]) => command === 'launchctl' || command === 'systemctl' || command === 'sc.exe')).toBe(true);
    expect(run.mock.calls.every(([, args]) => args.includes('print') || args.includes('is-active') || args.includes('query'))).toBe(true);
  });

  it('install({ replaceUnmarked: true }) replaces a marker-less unit with a marked one', async () => {
    // On Windows the marker-less descriptor's own wrapper exe is installed beside it.
    const fs = memoryServiceFs({ [unitPath]: UNMARKED_UNIT, ...WINSW_BIN, ...(platform === 'win32' ? { [launcherPath]: 'winsw v2.12.0' } : {}) });
    const lifecycle = lifecycleFor(platform, fs, okRunner());
    await lifecycle.install({ replaceUnmarked: true });
    expect(fs.files.get(unitPath)).toContain(SERVICE_UNIT_MARKER);
    expect((await lifecycle.inspect()).state).toBe('exact');
  });

  it('a different launcher target is repairable; the unit itself stays byte-identical', async () => {
    const fs = memoryServiceFs(WINSW_BIN);
    await lifecycleFor(platform, fs, okRunner()).install();
    const unit = fs.files.get(unitPath);
    const moved = lifecycleFor(platform, fs, okRunner(), { program: { command: '/new/node', args: ['/new/agent.js', 'start'] } });
    expect((await moved.inspect()).state).toBe('repairable');
    await moved.repair();
    // On Windows the descriptor is the launcher (the SCM runs the stable <id>.exe), so it changes.
    if (platform !== 'win32') {
      expect(fs.files.get(unitPath)).toBe(unit);
      expect(fs.files.get(launcherPath)).toContain(`exec '/new/node' '/new/agent.js' 'start'`);
    }
  });

  it.each(['uninstall', 'held'] as const)('%s removes the unit, the launcher and the owner record; a held deactivate leaves them for removeFiles (#2279)', async (via) => {
    const fs = memoryServiceFs(WINSW_BIN);
    const lifecycle = createManagedService(def(), { platform, deps: { run: okRunner(), fs, homedir: () => '/h', getuid: () => 501 } });
    await lifecycle.install();
    expect(fs.files.has(OWNER_RECORD)).toBe(true);
    if (via === 'uninstall') await lifecycle.uninstall();
    else {
      await lifecycle.owned(async (held) => {
        await held.deactivate();
        expect([fs.files.has(unitPath), fs.files.has(OWNER_RECORD)]).toEqual([true, true]);
        await held.removeFiles();
      });
    }
    expect(fs.files.has(unitPath)).toBe(false);
    if (platform !== 'win32') expect(fs.files.has(launcherPath)).toBe(false);
    expect(fs.files.has(OWNER_RECORD)).toBe(false);
  });

  it('one lifecycle owner per store: another owner cannot install, repair or uninstall', async () => {
    const fs = memoryServiceFs(WINSW_BIN);
    await lifecycleFor(platform, fs, okRunner(), { owner: 'app' }).install();
    const cli = lifecycleFor(platform, fs, okRunner());
    expect(await codeOf(cli.install())).toBe('lifecycle_owner_conflict');
    fs.files.set(unitPath, `${fs.files.get(unitPath)}\n`);
    expect(await codeOf(cli.repair())).toBe('lifecycle_owner_conflict');
    expect(await codeOf(cli.uninstall())).toBe('lifecycle_owner_conflict');
    expect((await cli.inspect()).owner).toBe('app');
  });
});

describe('lifecycle (#1097) owner record', () => {
  it('an App that sets autostart itself claims the store; the CLI install then refuses', async () => {
    const fs = memoryServiceFs();
    await claimServiceLifecycleOwner({ storeDir: '/store', owner: 'app', service: 'com.acme.login-item' }, fs);
    expect(await readServiceLifecycleOwner('/store', fs)).toEqual({ owner: 'app', service: 'com.acme.login-item' });
    expect(await codeOf(lifecycleFor('darwin', fs, okRunner()).install())).toBe('lifecycle_owner_conflict');
    expect(await codeOf(releaseServiceLifecycleOwner({ storeDir: '/store', owner: 'cli' }, fs))).toBe('lifecycle_owner_conflict');
    await releaseServiceLifecycleOwner({ storeDir: '/store', owner: 'app' }, fs);
    expect(await readServiceLifecycleOwner('/store', fs)).toBeUndefined();
  });

  it('concurrent claims by two owners on an unclaimed store: exactly one wins, the other gets lifecycle_owner_busy or lifecycle_owner_conflict', async () => {
    const storeDir = await nodeFs.mkdtemp(path.join(os.tmpdir(), 'byok-owner-race-'));
    try {
      const results = await Promise.allSettled([
        claimServiceLifecycleOwner({ storeDir, owner: 'app', service: 'com.acme.login-item' }),
        claimServiceLifecycleOwner({ storeDir, owner: 'cli', service: 'acme' }),
      ]);
      const won = results.flatMap((result, index) => (result.status === 'fulfilled' ? [index === 0 ? 'app' : 'cli'] : []));
      const lost = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      expect(lost[0]).toBeInstanceOf(ServiceUnitError);
      // Busy while the winner holds the gate, conflict once it has written the record.
      expect(['lifecycle_owner_busy', 'lifecycle_owner_conflict']).toContain((lost[0] as ServiceUnitError).code);
      expect((await readServiceLifecycleOwner(storeDir))?.owner).toBe(won[0]);
      expect((await nodeFs.readdir(path.join(storeDir, 'service'))).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      await nodeFs.rm(storeDir, { recursive: true, force: true });
    }
  });

  it('fails closed on an unreadable record and an invalid owner', async () => {
    const fs = memoryServiceFs({ [OWNER_RECORD]: '{not json' });
    expect(await codeOf(readServiceLifecycleOwner('/store', fs))).toBe('lifecycle_owner_unreadable');
    expect(await codeOf(claimServiceLifecycleOwner({ storeDir: '/s', owner: 'Bad Owner', service: 'x' }, memoryServiceFs()))).toBe('invalid_owner');
    expect(() => createService(def({ owner: '' }), { platform: 'linux', deps: { fs: memoryServiceFs() } })).toThrow(ServiceUnitError);
  });
});

/** A pause the test opens: `wait()` marks it reached, then blocks until `open()`. */
function barrier() {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  const hit = new Promise<void>((resolve) => { reached = resolve; });
  return { open, hit, async wait() { reached(); await opened; } };
}

/** Real fs whose `method` on `target` (rm's path, rename's destination) waits at `pause` once. */
function pausingFs(method: 'rm' | 'rename', target: string, pause: ReturnType<typeof barrier>): ServiceOwnerFs {
  let paused = false;
  const once = async (file: string) => {
    if (file === target && !paused) {
      paused = true;
      await pause.wait();
    }
  };
  return {
    readFile: nodeFs.readFile, writeFile: nodeFs.writeFile, mkdir: nodeFs.mkdir,
    rm: async (file, options) => { if (method === 'rm') await once(String(file)); return nodeFs.rm(file, options); },
    rename: async (from, to) => { if (method === 'rename') await once(String(to)); return nodeFs.rename(from, to); },
  };
}

function outcome(result: PromiseSettledResult<unknown>): string {
  if (result.status === 'fulfilled') return 'ok';
  return result.reason instanceof ServiceUnitError ? result.reason.code : String(result.reason);
}

/**
 * #1149 review: an owner-record mutation is bound to the record this process
 * read. While one holder's read-then-mutate is in flight, any other
 * owner-record mutation is refused (`lifecycle_owner_busy`), so a stale
 * release or rename can never remove or overwrite a successor's record.
 */
describe('lifecycle (#1097) owner record mutations across a change of owner', () => {
  async function store(): Promise<{ storeDir: string; marker: string; done: () => Promise<void> }> {
    const storeDir = await nodeFs.mkdtemp(path.join(os.tmpdir(), 'byok-owner-aba-'));
    return { storeDir, marker: path.join(storeDir, 'service', 'lifecycle-owner.json'), done: () => nodeFs.rm(storeDir, { recursive: true, force: true }) };
  }

  it('release: a stale releaser paused before rm cannot delete the App record that a later claim wrote', async () => {
    const { storeDir, marker, done } = await store();
    try {
      await claimServiceLifecycleOwner({ storeDir, owner: 'cli', service: 'acme' });
      const pause = barrier();
      const stale = releaseServiceLifecycleOwner({ storeDir, owner: 'cli' }, pausingFs('rm', marker, pause));
      await pause.hit;
      const release = await Promise.allSettled([releaseServiceLifecycleOwner({ storeDir, owner: 'cli' })]);
      const appClaim = await Promise.allSettled([claimServiceLifecycleOwner({ storeDir, owner: 'app', service: 'com.acme.login-item' })]);
      pause.open();
      await stale;
      expect({ release: outcome(release[0]!), appClaim: outcome(appClaim[0]!), owner: (await readServiceLifecycleOwner(storeDir))?.owner ?? null })
        .toEqual({ release: 'lifecycle_owner_busy', appClaim: 'lifecycle_owner_busy', owner: null });
      await claimServiceLifecycleOwner({ storeDir, owner: 'app', service: 'com.acme.login-item' });
      expect(await codeOf(claimServiceLifecycleOwner({ storeDir, owner: 'cli', service: 'acme' }))).toBe('lifecycle_owner_conflict');
      expect(await readServiceLifecycleOwner(storeDir)).toEqual({ owner: 'app', service: 'com.acme.login-item' });
    } finally {
      await done();
    }
  });

  it('same-owner rename: a stale service-name change paused before rename cannot overwrite the App record', async () => {
    const { storeDir, marker, done } = await store();
    try {
      await claimServiceLifecycleOwner({ storeDir, owner: 'cli', service: 'acme-old' });
      const pause = barrier();
      const stale = claimServiceLifecycleOwner({ storeDir, owner: 'cli', service: 'acme-new' }, pausingFs('rename', marker, pause));
      await pause.hit;
      const release = await Promise.allSettled([releaseServiceLifecycleOwner({ storeDir, owner: 'cli' })]);
      const appClaim = await Promise.allSettled([claimServiceLifecycleOwner({ storeDir, owner: 'app', service: 'com.acme.login-item' })]);
      pause.open();
      await stale;
      expect({ release: outcome(release[0]!), appClaim: outcome(appClaim[0]!), record: (await readServiceLifecycleOwner(storeDir)) ?? null })
        .toEqual({ release: 'lifecycle_owner_busy', appClaim: 'lifecycle_owner_busy', record: { owner: 'cli', service: 'acme-new' } });
      expect((await nodeFs.readdir(path.dirname(marker))).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      await done();
    }
  });

  it('across two OS processes: a releaser in another process paused before rm excludes this process until it exits the gate', async () => {
    const { storeDir, marker, done } = await store();
    try {
      await claimServiceLifecycleOwner({ storeDir, owner: 'cli', service: 'acme' });
      // Bundle the private implementation for a real second Node process.
      // Its rm pauses until the parent writes a line to stdin.
      const childSource = `
        import { releaseServiceLifecycleOwner } from '../../../platform/src/lifecycle/service-unit.js';
        const fs = await import('node:fs/promises');
        const marker = process.argv[3];
        const resume = new Promise((resolve) => process.stdin.once('data', resolve));
        const pausing = { ...fs, rm: async (file, options) => {
          if (file === marker) { process.stdout.write('paused\\n'); await resume; }
          return fs.rm(file, options);
        } };
        await releaseServiceLifecycleOwner({ storeDir: process.argv[2], owner: 'cli' }, pausing);
        process.stdout.write('released\\n');
        process.exit(0);
      `;
      const bundle = path.join(storeDir, 'release-owner.mjs');
      buildSync({
        stdin: { contents: childSource, resolveDir: import.meta.dirname },
        bundle: true, platform: 'node', format: 'esm', packages: 'external', outfile: bundle,
      });
      const child = spawn(process.execPath, [bundle, storeDir, marker], { stdio: ['pipe', 'pipe', 'inherit'] });
      let stdout = '';
      const line = (text: string) => new Promise<void>((resolve, reject) => {
        const check = () => { if (stdout.includes(`${text}\n`)) resolve(); };
        child.stdout!.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); check(); });
        child.once('exit', (code) => { check(); reject(new Error(`child exited ${code} before "${text}": ${stdout}`)); });
        check();
      });
      await line('paused');
      const release = await Promise.allSettled([releaseServiceLifecycleOwner({ storeDir, owner: 'cli' })]);
      const appClaim = await Promise.allSettled([claimServiceLifecycleOwner({ storeDir, owner: 'app', service: 'com.acme.login-item' })]);
      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
      child.stdin!.end('go\n');
      await line('released');
      expect(await exited).toBe(0);
      expect({ release: outcome(release[0]!), appClaim: outcome(appClaim[0]!), owner: (await readServiceLifecycleOwner(storeDir))?.owner ?? null })
        .toEqual({ release: 'lifecycle_owner_busy', appClaim: 'lifecycle_owner_busy', owner: null });
      await claimServiceLifecycleOwner({ storeDir, owner: 'app', service: 'com.acme.login-item' });
      expect(await codeOf(claimServiceLifecycleOwner({ storeDir, owner: 'cli', service: 'acme' }))).toBe('lifecycle_owner_conflict');
    } finally {
      await done();
    }
  });

  it('managed uninstall: a stale uninstall paused before the record rm cannot delete the App record', async () => {
    const { storeDir, marker, done } = await store();
    try {
      const fs = memoryServiceFs();
      const cli = lifecycleFor('linux', fs, okRunner(), { storeDir });
      await cli.install();
      // The record lives on the real fs so the App, another process, sees it; the unit files stay in memory.
      fs.files.delete(marker);
      await claimServiceLifecycleOwner({ storeDir, owner: 'cli', service: 'acme' });
      const pause = barrier();
      const ownerFs = pausingFs('rm', marker, pause);
      fs.readFile.mockImplementation(async (file: string) => (file === marker ? nodeFs.readFile(file, 'utf8') : memoryRead(fs, file)));
      fs.rm.mockImplementation(async (file: string) => { if (file === marker) return ownerFs.rm(file, { force: true }); fs.files.delete(file); });
      const stale = cli.uninstall();
      await pause.hit;
      const release = await Promise.allSettled([releaseServiceLifecycleOwner({ storeDir, owner: 'cli' })]);
      const appClaim = await Promise.allSettled([claimServiceLifecycleOwner({ storeDir, owner: 'app', service: 'com.acme.login-item' })]);
      pause.open();
      await stale;
      expect({ release: outcome(release[0]!), appClaim: outcome(appClaim[0]!), owner: (await readServiceLifecycleOwner(storeDir))?.owner ?? null })
        .toEqual({ release: 'lifecycle_owner_busy', appClaim: 'lifecycle_owner_busy', owner: null });
    } finally {
      await done();
    }
  });
});

/**
 * The manager holds `service-lifecycle` while it waits on the service manager,
 * and the daemon that manager starts or stops takes the `store` gate to
 * publish and to release its owner lease (`daemon-owner.ts`). Holding `store`
 * around activate would make the daemon's own acquire wait and fail.
 */
describe('lifecycle (#1097) service-lifecycle gate and the daemon store gate', () => {
  it('a gate release failure joins the operation error: a ServiceUnitError keeps its code, another error becomes an AggregateError (#2002)', async () => {
    const fault = new Error('injected release failure');
    const real = mutationGate.acquirePathMutationGate;
    const spy = vi.spyOn(mutationGate, 'acquirePathMutationGate').mockImplementation(async (input, options) => {
      const gate = await real(input, options);
      return { ...gate, release: async () => { await gate.release(); throw fault; } };
    });
    try {
      const typed = new ServiceUnitError('lifecycle_owner_conflict');
      const refused = await withServiceOwnerGate(async () => { throw typed; }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ServiceUnitError);
      expect(refused).toMatchObject({ code: 'lifecycle_owner_conflict' });
      expect(((refused as Error).cause as AggregateError).errors).toEqual([typed, fault]);
      for (const exitConfirmed of [true, false]) {
        const timeout = new ServiceUnitError('service_command_timeout', { exitConfirmed });
        const timedOut = await withServiceOwnerGate(async () => { throw timeout; }).catch((error: unknown) => error);
        expect(timedOut).toMatchObject({ code: 'service_command_timeout', exitConfirmed });
        expect(((timedOut as Error).cause as AggregateError).errors).toEqual([timeout, fault]);
      }
      const raw = new Error('raw operation failure');
      const other = await withServiceOwnerGate(async () => { throw raw; }).catch((error: unknown) => error);
      expect(other).toBeInstanceOf(AggregateError);
      expect((other as AggregateError).errors).toEqual([raw, fault]);
      const unprintable: unknown = Object.create(null);
      const opaque = await withServiceOwnerGate(async () => { throw unprintable; }).catch((error: unknown) => error);
      expect((opaque as AggregateError).errors).toEqual([unprintable, fault]);
    } finally {
      spy.mockRestore();
    }
  });

  it('install, repair and uninstall run while the daemon they start and stop takes and releases its store gate: no busy, no deadlock', async () => {
    const storeDir = await nodeFs.mkdtemp(path.join(os.tmpdir(), 'byok-owner-order-'));
    try {
      let lease: DaemonOwnerLease | undefined;
      const events: string[] = [];
      // systemctl restart stops the running daemon, then starts one; disable --now stops it.
      const stopDaemon = async () => { if (lease) { await lease.release(); lease = undefined; events.push('daemon released store'); } };
      const run = vi.fn<Runner>(async (_command, args) => {
        if (args.includes('restart')) {
          await stopDaemon();
          lease = await acquireDaemonOwner(storeDir, 'daemon');
          events.push('daemon took store');
        }
        if (args.includes('disable')) await stopDaemon();
        return { code: 0, stdout: '', stderr: '' };
      });
      const fs = memoryServiceFs();
      const lifecycle = lifecycleFor('linux', fs, run, { storeDir });
      await lifecycle.install();
      fs.files.set('/h/.config/systemd/user/acme.service', DRIFTED_MARKED_UNIT);
      expect(await lifecycle.repair()).toEqual({ status: 'repaired' });
      await lifecycle.uninstall();
      expect(events).toEqual(['daemon took store', 'daemon released store', 'daemon took store', 'daemon released store']);
      expect(lease).toBeUndefined();
    } finally {
      await nodeFs.rm(storeDir, { recursive: true, force: true });
    }
  });
});

/** #1732: `gateRoot` moves only the darwin lock files; the default root is unchanged when it is omitted. */
describe.runIf(process.platform === 'darwin')('lifecycle (#1732) gateRoot', () => {
  async function withRoots(count: number, body: (roots: string[]) => Promise<void>): Promise<void> {
    const roots = await Promise.all(Array.from({ length: count }, () => nodeFs.mkdtemp(path.join(os.tmpdir(), 'byok-gate-root-'))));
    try {
      await body(roots);
    } finally {
      await Promise.all(roots.map((root) => nodeFs.rm(root, { recursive: true, force: true })));
    }
  }

  it('lifecycles on two gate roots install concurrently while a third holder keeps the default root', async () => {
    await withRoots(2, async (roots) => {
      const held = await acquirePathMutationGate({ scope: 'service-lifecycle' });
      try {
        const pauses = roots.map(() => barrier());
        const installs = roots.map((gateRoot, index) => {
          let paused = false;
          const run = vi.fn<Runner>(async (...call) => {
            if (!paused) { paused = true; await pauses[index]!.wait(); }
            return okRunner()(...call);
          });
          return createService(def(), { platform: 'darwin', gateRoot, deps: { run, fs: memoryServiceFs(), homedir: () => '/h', getuid: () => 501 } }).install();
        });
        // Both are inside their gate at once.
        await Promise.all(pauses.map((pause) => pause.hit));
        expect(await codeOf(lifecycleFor('darwin', memoryServiceFs(), okRunner()).install())).toBe('lifecycle_owner_busy');
        pauses.forEach((pause) => pause.open());
        await Promise.all(installs);
        for (const root of roots) expect(await nodeFs.readdir(root)).toEqual([`${held.identity}.lock`]);
      } finally {
        await held.release();
      }
    });
  });

  it('refuses a relative, symlink or foreign-owned root and sets an existing root to 0700', async () => {
    await withRoots(2, async ([target, parent]) => {
      const install = (gateRoot: string) => createService(def(), { platform: 'darwin', gateRoot, deps: { run: okRunner(), fs: memoryServiceFs(), homedir: () => '/h', getuid: () => 501 } }).install();
      await expect(install('relative-root')).rejects.toThrow('path mutation gate root must be absolute');
      const link = path.join(parent!, 'link');
      await nodeFs.symlink(target!, link);
      await expect(install(link)).rejects.toMatchObject({ code: 'private_dir_symlink' });

      const realLstat = nodeFs.lstat;
      const spy = vi.spyOn(nodeFs, 'lstat').mockImplementation(async (name, ...rest) => {
        const stat = await realLstat(name, ...(rest as []));
        return name === target ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: stat.uid + 1 }) : stat;
      });
      try {
        await expect(install(target!)).rejects.toMatchObject({ code: 'private_dir_foreign_owner' });
      } finally {
        spy.mockRestore();
      }

      await nodeFs.chmod(target!, 0o755);
      await install(target!);
      expect((await nodeFs.stat(target!)).mode & 0o777).toBe(0o700);
    });
  });
});

describe('lifecycle (#1097) generateServiceLauncher', () => {
  it('execs the program with POSIX single quoting and sets no environment', () => {
    const launcher = generateServiceLauncher({ command: '/Applications/My App/node', args: ["it's", '$HOME', '`x`'] });
    expect(launcher).toBe(`#!/bin/sh\n# ${SERVICE_UNIT_MARKER}\nexec '/Applications/My App/node' 'it'\\''s' '$HOME' '\`x\`'\n`);
    expect(launcher).not.toMatch(/export |env /);
  });

  it('rejects a control character instead of writing it into the script', () => {
    expect(() => generateServiceLauncher({ command: '/bin/node', args: ['a\nrm -rf /'] })).toThrow(/control characters/);
  });
});
