import { testAgentHomeConfig } from './fixtures/test-agent';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonConfig, ServiceLifecycle } from '../index';
import type { HeldServiceLifecycle } from '../lifecycle/managed-lifecycle';
import {
  CLI_SERVICE_OWNER,
  cliServiceDefinition,
  cliServiceInstallation,
  runInstallCommand,
  runServiceStartCommand,
  runServiceStatusCommand,
  runServiceStopCommand,
  runUninstallCommand,
} from '../bin/commands/service';
import { generateWinswXml } from '../lifecycle/winsw';
import { AGENT_PAYLOAD_ENTRY, agentServiceDefinition, agentServiceInstallation } from '../lifecycle/agent-service';
import { ServiceInstallationError, type ServiceInstallation, type ServiceUpgradeReceipt } from '../lifecycle/service-installation';
import { runUpgradeInstallationCommand, runUpgradeStatusCommand } from '../bin/commands/upgrade';
import { appendAuditRecord } from './fixtures/audit-records';
import { formatHaltRemedy } from '../diagnostics/format';

function baseConfig(overrides: Partial<DaemonConfig> = {}): DaemonConfig {
  return {
    productName: 'Acme',
    productId: 'acme-product',
    serverUrl: 'http://example.invalid',
    agentHome: testAgentHomeConfig(),
    storeDir: '/tmp/acme-store',
    ...overrides,
    localAgentRelease: overrides.localAgentRelease ?? { version: '0.0.0-test' },
  };
}

describe('bin/commands/service: cliServiceDefinition', () => {
  it('defaults name to productId, agentBin to process.argv[1], nodeBin to process.execPath', async () => {
    // DeviceStore.resolveDir folds a trusted /tmp link to its physical path (#1687), so use the physical store directory.
    const storeDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-service-definition-store-')));
    let def: ReturnType<typeof cliServiceDefinition>;
    try {
      def = cliServiceDefinition(baseConfig({ storeDir }), '/config/acme.json', []);
    } finally {
      await fs.rm(storeDir, { recursive: true, force: true });
    }
    expect(def.name).toBe('acme-product');
    expect(def.displayName).toBe('Acme');
    expect(def.program.command).toBe(process.execPath);
    // Issues #392/#394 add `--service` on every platform.
    expect(def.program.args).toEqual([
      process.argv[1],
      'start',
      '--config',
      path.resolve('/config/acme.json'),
      '--service',
    ]);
    expect(def.logDir).toBe(path.join(storeDir, 'service-logs'));
    expect(def.storeDir).toBe(storeDir);
    expect(def.owner).toBe('cli');
    expect(def.windows).toBeUndefined();
  });

  it('#1097: is the library agentServiceDefinition with the CLI owner — no private copy', () => {
    expect(cliServiceDefinition(baseConfig(), '/c.json', ['--agent-bin', '/opt/agent.js', '--node-bin', '/usr/bin/node'])).toEqual(
      agentServiceDefinition({ config: baseConfig(), configPath: '/c.json', agentBin: '/opt/agent.js', nodeBin: '/usr/bin/node', owner: 'cli' }),
    );
  });

  it('issue #394: the program runs start --service on every platform, WinSW included', () => {
    expect(cliServiceDefinition(baseConfig(), '/c.json', []).program.args).toEqual([
      process.argv[1],
      'start',
      '--config',
      path.resolve('/c.json'),
      '--service',
    ]);
  });

  it('#392: generated WinSW XML installs start --service as the final argument', () => {
    const def = cliServiceDefinition(baseConfig(), '/config/acme.json', ['--winsw-bin', 'C:\\bundled\\WinSW.exe']);
    const xml = generateWinswXml({ id: def.name, displayName: def.displayName!, program: def.program, logDir: def.logDir });
    expect([...xml.matchAll(/<argument>(.*?)<\/argument>/g)].map(match => match[1])).toEqual([
      process.argv[1], 'start', '--config', path.resolve('/config/acme.json'), '--service',
    ]);
  });

  it('uses branding.displayName over productName when present', () => {
    const def = cliServiceDefinition(baseConfig({ branding: { displayName: 'Acme Coder' } }), '/c.json', []);
    expect(def.displayName).toBe('Acme Coder');
  });

  it('resolves a relative --config path to an absolute path baked into the program args', () => {
    const def = cliServiceDefinition(baseConfig(), 'relative/config.json', []);
    expect(def.program.args[3]).toBe(path.resolve('relative/config.json'));
  });

  it('--name/--agent-bin/--node-bin override the defaults', () => {
    const def = cliServiceDefinition(baseConfig(), '/c.json', [
      '--name',
      'custom-svc',
      '--agent-bin',
      '/opt/agent.js',
      '--node-bin',
      '/usr/local/bin/node',
    ]);
    expect(def.name).toBe('custom-svc');
    expect(def.program.command).toBe('/usr/local/bin/node');
    expect(def.program.args[0]).toBe('/opt/agent.js');
  });

  it('leaves windows undefined without --winsw-bin, and populates it (with optional installDir) when given', () => {
    const withoutWinsw = cliServiceDefinition(baseConfig(), '/c.json', []);
    expect(withoutWinsw.windows).toBeUndefined();

    const withWinsw = cliServiceDefinition(baseConfig(), '/c.json', ['--winsw-bin', 'C:\\bundled\\WinSW.exe']);
    expect(withWinsw.windows).toEqual({ winswBin: 'C:\\bundled\\WinSW.exe' });

    const withInstallDir = cliServiceDefinition(baseConfig(), '/c.json', [
      '--winsw-bin',
      'C:\\bundled\\WinSW.exe',
      '--winsw-install-dir',
      'C:\\svc',
    ]);
    expect(withInstallDir.windows).toEqual({ winswBin: 'C:\\bundled\\WinSW.exe', installDir: 'C:\\svc' });
  });

  it('falls back to the default storeDir (defaultStoreDir(productId)) for logDir when config.storeDir is unset', () => {
    const def = cliServiceDefinition(baseConfig({ storeDir: undefined }), '/c.json', []);
    expect(def.logDir.endsWith(path.join('acme-product', 'service-logs'))).toBe(true);
  });
});

const UNIT = { state: 'exact', unitPath: '/u/acme.plist', launcherPath: '/s/acme.launcher.sh' } as const;
const LOGS = { dir: '/logs', status: 'present', totalBytes: 12, files: [{ name: 'daemon.log', kind: 'daemon', sizeBytes: 12 }], truncated: false } as const;
const UNIT_LINES = ['unit: exact path=/u/acme.plist', 'launcher: /s/acme.launcher.sh', 'logs: /logs present totalBytes=12', 'log-file: daemon.log kind=daemon bytes=12'];

function statusOf(fields: { installed: boolean; running: boolean; determinate: boolean; detail: string }) {
  return { ...fields, unit: { ...UNIT }, logs: { ...LOGS, files: [...LOGS.files] } };
}

function fakeLifecycle(overrides: Partial<ServiceLifecycle> = {}): ServiceLifecycle {
  return {
    install: vi.fn().mockResolvedValue(undefined),
    repair: vi.fn().mockResolvedValue({ status: 'not-needed', state: 'exact' }),
    inspect: vi.fn().mockResolvedValue({ ...UNIT }),
    uninstall: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    status: vi.fn().mockResolvedValue(statusOf({ installed: true, running: true, determinate: true, detail: 'ok' })),
    ...overrides,
  };
}

function collectLog(): { log: (line: string) => void; lines: string[] } {
  const lines: string[] = [];
  return { log: (line) => lines.push(line), lines };
}

describe('bin/commands/service: run*Command (DI lifecycle)', () => {
  it('runInstallCommand calls lifecycle.install() and logs the service name', async () => {
    const lifecycle = fakeLifecycle();
    const { log, lines } = collectLog();
    await runInstallCommand(baseConfig(), '/c.json', [], { lifecycle, log });
    expect(lifecycle.install).toHaveBeenCalledWith({});
    expect(lines).toEqual(['service installed and started: acme-product']);
  });

  it('#1097: install --replace-unmarked is the only way to pass replaceUnmarked', async () => {
    const lifecycle = fakeLifecycle();
    await runInstallCommand(baseConfig(), '/c.json', ['--replace-unmarked'], { lifecycle, log: () => undefined });
    expect(lifecycle.install).toHaveBeenCalledWith({ replaceUnmarked: true });
  });

  /** A managed lifecycle whose held uninstall steps record their order. */
  const ownedLifecycle = (order: string[]) => fakeLifecycle({ owned: async (operation: (held: HeldServiceLifecycle) => Promise<unknown>) => operation({
    install: async () => undefined, deactivate: async () => { order.push('deactivate'); }, removeFiles: async () => { order.push('removeFiles'); } }) } as never);

  it('runUninstallCommand deactivates and removes the unit through the managed lifecycle and honors --name for the logged label', async () => {
    const order: string[] = [];
    const { log, lines } = collectLog();
    await runUninstallCommand(baseConfig({ agentHome: undefined }), '/c.json', ['--name', 'custom'], { lifecycle: ownedLifecycle(order), log });
    expect(order).toEqual(['deactivate', 'removeFiles']);
    expect(lines).toEqual(['service uninstalled: custom']);
  });

  it('#2333: a plain service uninstall releases the store\'s Agent-home leases between its stop and the unit removal, and counts the markers it keeps', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-cli-uninstall-')));
    try {
      const home = path.join(root, 'homes', 'agents', 'a1');
      await fs.mkdir(path.join(home, '.byok'), { recursive: true });
      await fs.writeFile(path.join(home, '.byok', 'agent-home.lease'), JSON.stringify({ version: 1, ownerId: 'store-product:other', leaseId: 'l',
        agentRef: { agentId: 'a1', profileRevision: '1' }, canonicalHome: home, writer: null }));
      const order: string[] = [];
      const lifecycle = ownedLifecycle(order);
      const { log, lines } = collectLog();
      await runUninstallCommand(baseConfig({ storeDir: path.join(root, 'store'), agentHome: { hostStorageRoot: path.join(root, 'homes') } }), '/c.json', [], { lifecycle, log });
      expect(order).toEqual(['deactivate', 'removeFiles']);
      expect(lifecycle.stop).not.toHaveBeenCalled();
      expect(lines).toEqual(['service uninstalled: acme-product',
        'agent-home-leases: 1 lease markers remain that could not be proved free; run byok-agent doctor to see each and what clears it']);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it('runServiceStartCommand calls lifecycle.start()', async () => {
    const lifecycle = fakeLifecycle();
    const { log, lines } = collectLog();
    await runServiceStartCommand(baseConfig(), '/c.json', [], { lifecycle, log });
    expect(lifecycle.start).toHaveBeenCalledTimes(1);
    expect(lines).toEqual(['service started: acme-product']);
  });

  it('runServiceStopCommand calls lifecycle.stop()', async () => {
    const lifecycle = fakeLifecycle();
    const { log, lines } = collectLog();
    await runServiceStopCommand(baseConfig(), '/c.json', [], { lifecycle, log });
    expect(lifecycle.stop).toHaveBeenCalledTimes(1);
    expect(lines).toEqual(['service stopped: acme-product']);
  });

  it('runServiceStatusCommand logs installed:no/running:no/detail:(none) for an empty, cleanly-confirmed status', async () => {
    const lifecycle = fakeLifecycle({
      status: vi.fn().mockResolvedValue(statusOf({ installed: false, running: false, determinate: true, detail: '' })),
    });
    const { log, lines } = collectLog();
    await runServiceStatusCommand(baseConfig(), '/c.json', [], { lifecycle, log });
    expect(lines).toEqual(['installed: no', 'running: no', 'detail: (none)', ...UNIT_LINES, 'lifecycle: unknown (no lifecycle event yet)']);
  });

  it.skipIf(process.platform === 'win32')('runServiceStatusCommand reports an unreadable audit log instead of "no lifecycle event yet"', async () => {
    const storeDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-service-status-unreadable-')));
    try {
      await fs.symlink(path.join(storeDir, 'elsewhere'), path.join(storeDir, 'audit.jsonl'));
      const lifecycle = fakeLifecycle({
        status: vi.fn().mockResolvedValue(statusOf({ installed: true, running: false, determinate: true, detail: '' })),
      });
      const { log, lines } = collectLog();
      await runServiceStatusCommand(baseConfig({ storeDir }), '/c.json', [], { lifecycle, log });
      expect(lines.at(-1)).toMatch(/^lifecycle: unknown \(audit log unreadable: /);
    } finally {
      await fs.rm(storeDir, { recursive: true, force: true });
    }
  });

  it('runServiceStatusCommand logs installed:yes/running:yes with real detail text', async () => {
    const lifecycle = fakeLifecycle({
      status: vi.fn().mockResolvedValue(statusOf({ installed: true, running: true, determinate: true, detail: 'state = running' })),
    });
    const { log, lines } = collectLog();
    await runServiceStatusCommand(baseConfig(), '/c.json', [], { lifecycle, log });
    expect(lines).toEqual(['installed: yes', 'running: yes', 'detail: state = running', ...UNIT_LINES, 'lifecycle: unknown (no lifecycle event yet)']);
  });

  it('#394: runServiceStatusCommand shows the last lifecycle from the audit log, with the remedy for a halt', async () => {
    const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-service-status-store-'));
    try {
      await appendAuditRecord(storeDir, {
        kind: 'lifecycle',
        ts: '2026-10-13T00:00:00.000Z',
        lifecycle: { phase: 'halted', reason: 'device_revoked', at: '2026-10-13T00:00:00.000Z' },
      });
      const lifecycle = fakeLifecycle({
        status: vi.fn().mockResolvedValue(statusOf({ installed: true, running: false, determinate: true, detail: '' })),
      });
      const { log, lines } = collectLog();
      await runServiceStatusCommand(baseConfig({ storeDir }), '/c.json', [], { lifecycle, log });
      expect(lines.slice(3 + UNIT_LINES.length)).toEqual([
        'lifecycle: last-known phase=halted reason=device_revoked at=2026-10-13T00:00:00.000Z',
        `lifecycle-remedy: ${formatHaltRemedy('device_revoked')}`,
      ]);
    } finally {
      await fs.rm(storeDir, { recursive: true, force: true });
    }
  });

  it('finding P1 #2 (residual, round 3): runServiceStatusCommand logs "running: unknown (...)" rather than a confirmed "no" when the manager query was indeterminate', async () => {
    const lifecycle = fakeLifecycle({
      status: vi.fn().mockResolvedValue(statusOf({
        installed: true,
        running: false,
        determinate: false,
        detail: 'Failed to connect to bus: No such file or directory',
      })),
    });
    const { log, lines } = collectLog();
    await runServiceStatusCommand(baseConfig(), '/c.json', [], { lifecycle, log });
    expect(lines).toEqual([
      'installed: yes',
      'running: unknown (could not query the service manager)',
      'detail: Failed to connect to bus: No such file or directory',
      ...UNIT_LINES,
      'lifecycle: unknown (no lifecycle event yet)',
    ]);
  });
});

describe('#1097 slice 2: payload installations through the CLI', () => {
  function fakeInstallation(): ServiceInstallation & { calls: string[] } {
    const calls: string[] = [];
    const receipt: ServiceUpgradeReceipt = { format: 'byok-service-upgrade-receipt', version: 2, state: 'switched', from: '1', to: '2', at: 'now' };
    return {
      calls,
      lifecycle: {} as ServiceLifecycle,
      install: async (payload, opts) => { calls.push(`install ${payload} ${JSON.stringify(opts)}`); },
      upgrade: async (payload) => { calls.push(`upgrade ${payload}`); return receipt; },
      rollback: async () => { calls.push('rollback'); return { ...receipt, state: 'rolled-back' }; },
      recover: async () => { calls.push('recover'); return undefined; },
      uninstall: async () => { calls.push('uninstall'); return { keptAgentHomeLeases: 0 }; },
      receipt: async () => receipt,
      currentVersion: async () => '2',
    };
  }

  it('install --payload installs through the payload installation and needs --install-root', async () => {
    const installation = fakeInstallation();
    const log = vi.fn();
    await runInstallCommand(baseConfig(), '/config/acme.json', ['--payload', 'rel/payload', '--install-root', '/opt/acme', '--replace-unmarked'], { installation, log });
    expect(installation.calls).toEqual([`install ${path.resolve('rel/payload')} {"replaceUnmarked":true}`]);
    expect(log).toHaveBeenCalledWith('service installed and started: acme-product version=2');
    await expect(runInstallCommand(baseConfig(), '/config/acme.json', ['--payload', 'p'], { installation })).rejects.toThrow('--payload requires --install-root <dir>');
  });

  it.each([false, true])('install --payload reports the underlying failure and pair-first remedy (cleanup failure=%s)', async (cleanupFailed) => {
    const installation = fakeInstallation();
    const healthError = new Error('the daemon is halted');
    const cause = cleanupFailed ? new AggregateError([healthError, new Error('service removal failed')]) : healthError;
    const error = new ServiceInstallationError('install_health_check_failed', undefined, { cause });
    installation.install = async () => { throw error; };
    await expect(runInstallCommand(baseConfig(), '/config/acme.json', ['--payload', 'p', '--install-root', '/opt/acme'], { installation })).rejects.toBe(error);
    expect(error.message).toContain('the daemon is halted');
    expect(error.message).toContain('enable serviceEnrollment in the config or pair first');
    if (cleanupFailed) expect(error.message).toContain('service removal failed');
    expect(error.cause).toBe(cause);
  });

  it('uninstall removes a recorded payload installation through it', async () => {
    const installation = fakeInstallation();
    await runUninstallCommand(baseConfig(), '/config/acme.json', [], { installation, log: vi.fn() });
    expect(installation.calls).toEqual(['uninstall']);
  });

  it('builds the recorded installation with the CLI owner and a program that runs current', async () => {
    const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-cli-installation-'));
    try {
      const config = baseConfig({ storeDir });
      expect(await cliServiceInstallation(config, '/config/acme.json', [], {})).toBeUndefined();
      await fs.mkdir(path.join(storeDir, 'service'), { recursive: true });
      await fs.writeFile(path.join(storeDir, 'service', 'installation.json'), JSON.stringify({ format: 'byok-service-installation', version: 1, installRoot: '/opt/acme' }));
      const options = agentServiceInstallation({ config, configPath: '/config/acme.json', installRoot: '/opt/acme', owner: CLI_SERVICE_OWNER });
      expect(options.program('/opt/acme/current').args.slice(0, 2)).toEqual([path.join('/opt/acme/current', AGENT_PAYLOAD_ENTRY), 'start']);
      expect(options.precheck('/opt/acme/versions/2').args).toEqual([
        path.join('/opt/acme/versions/2', AGENT_PAYLOAD_ENTRY), 'upgrade', 'check', '--store', '--json', '--config', path.resolve('/config/acme.json'),
      ]);
      expect(options.service.owner).toBe('cli');
      expect(await cliServiceInstallation(config, '/config/acme.json', [], {})).toBeDefined();
    } finally {
      await fs.rm(storeDir, { recursive: true, force: true });
    }
  });

  it('upgrade status reads the install root alone: no service definition, so no WinSW inputs', async () => {
    const installRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-cli-upgrade-status-'));
    try {
      const lines: string[] = [];
      await runUpgradeStatusCommand(installRoot, { json: true, log: (line) => lines.push(line) });
      expect(JSON.parse(lines[0]!)).toEqual({ current: null, receipt: null });
      await fs.mkdir(path.join(installRoot, 'versions', '2.0.0'), { recursive: true });
      await fs.symlink(path.join('versions', '2.0.0'), path.join(installRoot, 'current'));
      const receipt: ServiceUpgradeReceipt = { format: 'byok-service-upgrade-receipt', version: 2, state: 'switched', from: '1.0.0', to: '2.0.0', at: 'now' };
      await fs.writeFile(path.join(installRoot, 'upgrade-receipt.json'), JSON.stringify(receipt));
      await runUpgradeStatusCommand(installRoot, { json: true, log: (line) => lines.push(line) });
      await runUpgradeStatusCommand(installRoot, { json: false, log: (line) => lines.push(line) });
      expect(JSON.parse(lines[1]!)).toEqual({ current: '2.0.0', receipt });
      expect(lines.slice(2)).toEqual(['current: 2.0.0', 'receipt: switched from=1.0.0 to=2.0.0 at=now']);
      // A version 1 receipt is reported as its typed refusal, unread and unchanged (#2011).
      const v1 = JSON.stringify({ ...receipt, version: 1, state: 'pending' });
      await fs.writeFile(path.join(installRoot, 'upgrade-receipt.json'), v1);
      lines.length = 0;
      await runUpgradeStatusCommand(installRoot, { json: true, log: (line) => lines.push(line) });
      await runUpgradeStatusCommand(installRoot, { json: false, log: (line) => lines.push(line) });
      const refusal = new ServiceInstallationError('receipt_upgrade_required');
      expect(JSON.parse(lines[0]!)).toEqual({ current: '2.0.0', receipt: null, receiptError: { code: refusal.code, message: refusal.message } });
      expect(lines.slice(1)).toEqual(['current: 2.0.0', `receipt: refused code=receipt_upgrade_required ${refusal.message}`]);
      expect(await fs.readFile(path.join(installRoot, 'upgrade-receipt.json'), 'utf8')).toBe(v1);
    } finally {
      await fs.rm(installRoot, { recursive: true, force: true });
    }
  });

  it('upgrade apply|rollback report the current version and receipt', async () => {
    const installation = fakeInstallation();
    const lines: string[] = [];
    await runUpgradeInstallationCommand(installation, { action: 'apply', payload: 'p2', json: true, log: (line) => lines.push(line) });
    await runUpgradeInstallationCommand(installation, { action: 'rollback', json: false, log: (line) => lines.push(line) });
    expect(installation.calls).toEqual([`upgrade ${path.resolve('p2')}`, 'rollback']);
    expect(JSON.parse(lines[0]!)).toMatchObject({ current: '2', receipt: { state: 'switched' } });
    expect(lines.slice(1)).toEqual(['current: 2', 'receipt: rolled-back from=1 to=2 at=now']);
  });
});
