import { testRuntimeEnvironment } from '../../../device/src/__tests__/fixtures/runtime-env';
import { testAgentHomeConfig } from '../../../device/src/__tests__/fixtures/test-agent';
import { unmeasuredRetentionSnapshot } from '@byok-sdk/device/internal';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonConfig } from '@byok-sdk/device';
import type { ControlClient } from '@byok-sdk/device/internal/cli-control';
import type { ConnectControlResult } from '../../../device/src/daemon/control-client.js';
import { appendAuditRecord } from '../../../device/src/__tests__/fixtures/audit-records';

const auditRead = vi.hoisted(() => ({ fail: false }));
vi.mock('../../../device/src/daemon/audit-log', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../device/src/daemon/audit-log')>();
  const guard = <A extends unknown[], R>(read: (...args: A) => Promise<R>) => (...args: A): Promise<R> =>
    auditRead.fail ? Promise.reject(new Error('EIO')) : read(...args);
  return {
    ...actual,
    readLastLifecycleRecord: guard(actual.readLastLifecycleRecord),
    readLastEnvironmentRecord: guard(actual.readLastEnvironmentRecord),
  };
});
import { formatHaltRemedy } from '../diagnostics/format';
import {
  DoctorConfirmationRequiredError,
  DoctorDaemonRunningError,
  runDoctorCommand,
} from '../bin/commands/doctor';
import {
  collectDiagnostics,
  MAX_QUARANTINE_ENTRIES,
  quarantineCorruptOperationalHealth,
} from '../diagnostics/diagnostics';
import { MAX_OPERATIONAL_HEALTH_FILE_BYTES, OPERATIONAL_HEALTH_FILENAME } from '@byok-sdk/device/internal';
import { OperationalHealthTracker } from '../../../device/src/daemon/operational-health.js';
import { loadSqliteModule } from '@byok-sdk/store/sqlite';
import { stableAgentHomeOwnerId } from '@byok-sdk/device/internal';
import { currentAgentHomeLeaseWriter } from '../../../device/src/agent-home-writer.js';
import { DaemonOwnerActiveError, acquireDaemonOwner } from '@byok-sdk/device/internal/cli-control';
import { DAEMON_OWNER_FILENAME } from '../../../device/src/util/daemon-owner.js';
import { type RuntimeAdapter, freezeRuntimeAdapterDescriptor } from '@byok-sdk/runtime';
import { RUNTIMES_ENVIRONMENT_METHOD } from '@byok-sdk/device/internal/cli-control';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-diagnostics-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function config(storeDir: string): DaemonConfig {
  return {
    localAgentRelease: { version: '0.0.0-test' },
    productName: 'Acme',
    productId: 'acme-product',
    serverUrl: 'https://example.invalid/byok',
    agentHome: testAgentHomeConfig(),
    storeDir,
  };
}

function unreachable(): Promise<ConnectControlResult> {
  return Promise.resolve({ ok: false, reason: 'offline' });
}

/** Default `runtimes.environment` answer: a daemon with no runtimes. */
const NO_RUNTIME_ENVIRONMENTS = { runtimes: [] };

function connected(overrides: Record<string, unknown> = {}, runtimesEnvironment: () => Promise<unknown> = async () => NO_RUNTIME_ENVIRONMENTS): Promise<ConnectControlResult> {
  const status = {
      storage: unmeasuredRetentionSnapshot(),
      pid: 1,
      uptimeMs: 1,
      paired: false,
      lifecycle: { phase: 'running', connection: 'open' },
      activeTasks: [],
      runtimes: [],
      environment: { source: 'inherited' },
      environmentResolvedAt: '2026-10-14T00:00:00.000Z',
      queueWatermarks: [],
      approvals: [],
      approvalsPending: 0,
      operationalHealth: { availability: 'available', state: 'healthy', failureCount: 0, windowMs: 60_000, failureThreshold: 3, crashCount: 0 },
      ...overrides,
  };
  const client: ControlClient = {
    request: vi.fn(async (method: string) => method === RUNTIMES_ENVIRONMENT_METHOD ? runtimesEnvironment() : status) as ControlClient['request'],
    subscribe: () => ({ close: vi.fn() }),
    close: vi.fn(),
  };
  return Promise.resolve({ ok: true, client });
}

async function digest(filePath: string): Promise<string> {
  return createHash('sha256').update(await fs.readFile(filePath)).digest('hex');
}

/**
 * An unbound loopback port below the OS ephemeral ranges (Linux 32768-60999,
 * macOS and Windows 49152-65535). A released ephemeral port can go to another
 * test worker's listen(0) before the owner probe, and the probe then fails
 * closed. The kernel never assigns a port in this range by itself.
 */
async function unusedLoopbackPort(): Promise<number> {
  const first = 20_000 + (process.pid % 1_000) * 10;
  for (let offset = 0; offset < 10_000; offset += 1) {
    const port = 20_000 + ((first - 20_000 + offset) % 10_000);
    const server = createServer();
    const bound = await new Promise<boolean>((resolve, reject) => {
      server.once('error', (err: NodeJS.ErrnoException) => (err.code === 'EADDRINUSE' ? resolve(false) : reject(err)));
      server.listen({ host: '127.0.0.1', port, exclusive: true }, () => resolve(true));
    });
    if (!bound) continue;
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    return port;
  }
  throw new Error('no unbound loopback port below the ephemeral ranges');
}

describe('diagnostics collector', () => {
  it('#392: old or malformed online observations remain unknown and never trigger local probes', async () => {
    const dir = await tempDir();
    const adapter = { descriptor: freezeRuntimeAdapterDescriptor({ id: 'private', selectionModes: ['device-default'], capabilities: { steer: false, resume: false, approvalInteractive: false } }), detect: vi.fn(), prepare: vi.fn(), runtimeEnvironment: vi.fn() };
    for (const overrides of [
      { runtimes: undefined, environment: undefined },
      { runtimes: [{ id: 'pi' }], environment: { source: 'login-shell', shell: '/private/secret', durationMs: 1 } },
    ]) {
      const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [adapter], connectControl: () => connected(overrides) });
      expect(snapshot.control.status).toBe('online');
      expect(snapshot.runtimeSource).toBe('unknown');
      expect(snapshot.runtimes).toEqual([]);
      expect(snapshot.environment).toEqual({ status: 'unknown' });
      expect(JSON.stringify(snapshot)).not.toContain('/private/secret');
    }
    expect(adapter.detect).not.toHaveBeenCalled();
  });

  it('#394: the lifecycle check warns when unknown, fails a halted daemon with its remedy, and prefers the live answer', async () => {
    const dir = await tempDir();
    const unknown = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });
    expect(unknown.lifecycle).toEqual({ status: 'unknown' });
    expect(unknown.checks.find((check) => check.id === 'lifecycle')?.status).toBe('warn');

    const at = '2026-10-13T00:00:00.000Z';
    await appendAuditRecord(dir, { kind: 'lifecycle', ts: at, lifecycle: { phase: 'halted', reason: 'device_revoked', at } });
    const halted = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });
    expect(halted.lifecycle).toEqual({ status: 'known', source: 'audit', lifecycle: { phase: 'halted', reason: 'device_revoked', at } });
    expect(halted.checks.find((check) => check.id === 'lifecycle')).toEqual({
      id: 'lifecycle',
      status: 'fail',
      summary: `audit phase=halted reason=device_revoked; ${formatHaltRemedy('device_revoked')}`,
    });

    const live = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: () => connected() });
    expect(live.lifecycle).toEqual({ status: 'known', source: 'live', lifecycle: { phase: 'running', connection: 'open' } });
    expect(live.checks.find((check) => check.id === 'lifecycle')?.status).toBe('pass');
  });

  it('#1774: an unreadable audit log fails the lifecycle and environment checks instead of reading as no record', async () => {
    const dir = await tempDir();
    auditRead.fail = true;
    try {
      const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });
      expect(snapshot.lifecycle).toEqual({ status: 'unknown' });
      for (const id of ['lifecycle', 'environment'] as const) {
        expect(snapshot.checks.find((check) => check.id === id)).toEqual({ id, status: 'fail', summary: 'unknown (audit log unreadable)' });
      }
    } finally { auditRead.fail = false; }
  });

  it.skipIf(process.platform === 'win32')('#1732: an offline daemon with an owned store root that is not 0700 names secure_dir_mode', async () => {
    const dir = await tempDir();
    const control = async (): Promise<string | undefined> =>
      (await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable })).checks.find((check) => check.id === 'control')?.summary;
    expect(await control()).toBe('daemon offline');
    await fs.chmod(dir, 0o755);
    expect(await control()).toContain(`secure_dir_mode ${path.resolve(dir)}`);
  });

  describe('#1114: the clock-skew check reports the daemon-measured device clock offset', () => {
    const observedAt = '2026-10-14T00:00:00.000Z';
    const clockSkewCheck = (snapshot: Awaited<ReturnType<typeof collectDiagnostics>>) => snapshot.checks.find((check) => check.id === 'clock-skew');

    it('is unknown while the daemon is offline, without inventing a measurement', async () => {
      const dir = await tempDir();
      const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });
      expect(snapshot.clockSkew).toEqual({ status: 'unknown', reason: 'daemon-offline' });
      expect(clockSkewCheck(snapshot)).toEqual({ id: 'clock-skew', status: 'warn', summary: 'unknown (daemon offline)' });
    });

    it('is unknown when the daemon has not observed a server Date, or reports a malformed one', async () => {
      const dir = await tempDir();
      for (const clockSkew of [
        undefined,
        null,
        { deviceAheadMs: Number.NaN, uncertaintyMs: 1000, observedAt },
        { deviceAheadMs: 5, uncertaintyMs: '1000', observedAt },
        { deviceAheadMs: 5, uncertaintyMs: 1000 },
      ]) {
        const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: () => connected({ clockSkew }) });
        expect(snapshot.clockSkew).toEqual({ status: 'unknown', reason: 'not-observed' });
        expect(clockSkewCheck(snapshot)).toEqual({ id: 'clock-skew', status: 'warn', summary: 'unknown (no server Date observed since start)' });
      }
    });

    it('passes a skew inside the default 60 s device-proof window', async () => {
      const dir = await tempDir();
      const clockSkew = { deviceAheadMs: 400, uncertaintyMs: 1100, observedAt };
      const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: () => connected({ clockSkew }) });
      expect(snapshot.clockSkew).toEqual({ status: 'measured', ...clockSkew });
      expect(clockSkewCheck(snapshot)).toEqual({ id: 'clock-skew', status: 'pass', summary: 'device clock 0.4 s ahead of server (\u00b11.1 s)' });

      const edge = await collectDiagnostics(config(dir), dir, {
        adapters: [],
        connectControl: () => connected({ clockSkew: { ...clockSkew, deviceAheadMs: -60_000 } }),
      });
      expect(clockSkewCheck(edge)?.status).toBe('pass');
    });

    it.each([
      ['ahead of', 2 * 60 * 60 * 1000, '2.0 h'],
      ['behind', -2 * 60 * 60 * 1000, '2.0 h'],
      ['ahead of', 61_000, '1.0 min'],
    ])('warns a device clock %s the server by %i ms', async (direction, deviceAheadMs, amount) => {
      const dir = await tempDir();
      const clockSkew = { deviceAheadMs, uncertaintyMs: 1100, observedAt };
      const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: () => connected({ clockSkew }) });
      expect(clockSkewCheck(snapshot)).toEqual({
        id: 'clock-skew',
        status: 'warn',
        summary: `device clock ${amount} ${direction} server (\u00b11.1 s); device proofs fail outside the Host's skew window (default 60 s, up to 5 min)`,
      });
    });

    it('doctor prints the check and --json carries the measurement', async () => {
      const dir = await tempDir();
      const clockSkew = { deviceAheadMs: -7_200_000, uncertaintyMs: 1100, observedAt };
      const text: string[] = [];
      await runDoctorCommand(config(dir), { adapters: [], connectControl: () => connected({ clockSkew }), log: (line) => text.push(line) });
      expect(text).toContain(
        `check clock-skew: warn (device clock 2.0 h behind server (\u00b11.1 s); device proofs fail outside the Host's skew window (default 60 s, up to 5 min))`,
      );

      const json: string[] = [];
      await runDoctorCommand(config(dir), { adapters: [], connectControl: () => connected({ clockSkew }), json: true, log: (line) => json.push(line) });
      const parsed = JSON.parse(json.join('')) as { diagnostics: { clockSkew: unknown } };
      expect(parsed.diagnostics.clockSkew).toEqual({ status: 'measured', ...clockSkew });
    });
  });

  describe('#1095 runtime environment names', () => {
    const report = {
      runtimes: [
        {
          runtimeId: 'claude', status: 'built',
          names: [{ name: 'HOME', source: 'login-shell' }, { name: 'HOST_PASSED_SENTINEL', source: 'pass' }, { name: 'NO_PROXY', source: 'sdk' }],
          removed: [
            { name: 'BYOK_TOOL_AUTHORIZATION_GATE', rule: 'deny' },
            { name: 'CLAUDECODE', rule: 'deny' },
          ],
        },
        { runtimeId: 'codex', status: 'unavailable', code: 'timeout' },
        { runtimeId: 'pi', status: 'failed' },
      ],
    };

    it('the snapshot and so the support bundle keep counts and hashed runtime ids, never a name', async () => {
      const dir = await tempDir();
      const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: () => connected({}, async () => report) });
      expect(snapshot.runtimeEnvironment).toEqual({
        status: 'known',
        runtimes: [
          { idHash: expect.any(String), status: 'built', names: 3, removed: 2 },
          { idHash: expect.any(String), status: 'unavailable', code: 'timeout' },
          { idHash: expect.any(String), status: 'failed' },
        ],
      });
      const serialized = JSON.stringify(snapshot);
      for (const name of ['HOST_PASSED_SENTINEL', 'CLAUDECODE', '"claude"']) expect(serialized).not.toContain(name);
    });

    it('doctor prints each name with its source and each removed name with its rule; --json carries them outside the snapshot', async () => {
      const dir = await tempDir();
      const text: string[] = [];
      await runDoctorCommand(config(dir), { adapters: [], connectControl: () => connected({}, async () => report), log: (line) => text.push(line) });
      expect(text).toEqual(expect.arrayContaining([
        'runtime-environment claude: 3 names, 2 removed',
        '  HOME (login-shell)',
        '  HOST_PASSED_SENTINEL (pass)',
        '  NO_PROXY (sdk)',
        '  removed BYOK_TOOL_AUTHORIZATION_GATE (deny)',
        '  removed CLAUDECODE (deny)',
        'runtime-environment codex: unavailable (timeout)',
        'runtime-environment pi: failed',
      ]));
      // #1095: the gate is printed only as a denied name; its token value is
      // not part of the report doctor receives or prints.
      expect(text.join('\n')).not.toContain('gate-token-value-sentinel');

      const json: string[] = [];
      await runDoctorCommand(config(dir), { adapters: [], connectControl: () => connected({}, async () => report), json: true, log: (line) => json.push(line) });
      const parsed = JSON.parse(json.join('')) as { diagnostics: unknown; runtimeEnvironment: unknown };
      expect(parsed.runtimeEnvironment).toEqual({ status: 'known', ...report });
      expect(JSON.stringify(parsed.diagnostics)).not.toContain('HOST_PASSED_SENTINEL');
    });

    it('offline, or a daemon that does not answer the method with the exact shape, is unknown', async () => {
      const dir = await tempDir();
      const offline: string[] = [];
      await runDoctorCommand(config(dir), { adapters: [], connectControl: unreachable, log: (line) => offline.push(line) });
      expect(offline).toContain('runtime-environment: unknown (daemon offline)');
      expect((await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable })).runtimeEnvironment)
        .toEqual({ status: 'unknown', reason: 'daemon-offline' });

      for (const answer of [
        async () => { throw new Error('unknown method'); },
        async () => ({ runtimes: [{ runtimeId: 'claude', status: 'built', names: [{ name: 'HOME', source: 'login-shell', value: '/home/user' }], removed: [] }] }),
        async () => ({ runtimes: [{ runtimeId: 'claude', status: 'built', names: [{ name: 'A=B', source: 'pass' }], removed: [] }] }),
        async () => ({ runtimes: [{ runtimeId: 'pi', status: 'built', names: [], removed: [], lanes: [{ lane: 'pi-keys-profile', narrowedBy: 'keys-launcher', removed: [] }] }] }),
        async () => ({ runtimes: [{ runtimeId: 'pi', status: 'built', names: [], removed: [], lanes: [{ lane: 'pi-rpc', narrowedBy: 'sdk', removed: [] }] }] }),
      ]) {
        const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: () => connected({}, answer) });
        expect(snapshot.control.status).toBe('online');
        expect(snapshot.runtimeEnvironment).toEqual({ status: 'unknown', reason: 'request-failed' });
      }
      const lanes = { runtimes: [{ runtimeId: 'pi', status: 'built', names: [], removed: [], lanes: [
        { lane: 'pi-prepared', narrowedBy: 'sdk', removed: ['PI_OFFLINE'] }, { lane: 'pi-keys-profile', narrowedBy: 'keys-launcher' },
      ] }] };
      const json: string[] = [];
      await runDoctorCommand(config(dir), { adapters: [], connectControl: () => connected({}, async () => lanes), json: true, log: (line) => json.push(line) });
      expect((JSON.parse(json.join('')) as { runtimeEnvironment: unknown }).runtimeEnvironment).toEqual({ status: 'known', ...lanes });
      const failed: string[] = [];
      await runDoctorCommand(config(dir), { adapters: [], connectControl: () => connected({}, async () => { throw new Error('unknown method'); }), log: (line) => failed.push(line) });
      expect(failed).toContain('runtime-environment: unknown (the daemon did not report it)');
    });
  });

  it('reports a corrupt health file without changing its bytes', async () => {
    const dir = await tempDir();
    const healthPath = path.join(dir, OPERATIONAL_HEALTH_FILENAME);
    await fs.writeFile(healthPath, '{corrupt-health', { mode: 0o600 });
    const before = await digest(healthPath);

    const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });

    expect(snapshot.health).toMatchObject({ status: 'corrupt', reason: 'operational health state is corrupt JSON' });
    expect(snapshot.checks.find((check) => check.id === 'health')?.status).toBe('fail');
    expect(await digest(healthPath)).toBe(before);
    expect(await fs.readdir(dir)).toEqual([OPERATIONAL_HEALTH_FILENAME]);
  });

  it('names a recorded control endpoint refusal instead of daemon offline', async () => {
    const dir = await tempDir();
    const tracker = new OperationalHealthTracker(dir, { clock: () => new Date('2026-08-09T00:00:00.000Z') });
    await tracker.noteControlEndpoint({ code: 'private_dir_symlink', path: '/tmp/byok-0123456789abcdef' });
    await tracker.startRun();

    const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });

    expect(snapshot.checks.find((check) => check.id === 'control')).toEqual({
      id: 'control',
      status: 'warn',
      summary: 'control endpoint refused: private_dir_symlink /tmp/byok-0123456789abcdef (recorded 2026-08-09T00:00:00.000Z); '
        + 'remove /tmp/byok-0123456789abcdef if no byok process uses it, or shorten storeDir',
    });

    await tracker.noteControlEndpoint({ code: 'socket_path_not_socket', path: '/tmp/byok-0123456789abcdef/control.sock' });
    const socket = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });
    expect(socket.checks.find((check) => check.id === 'control')?.summary).toBe(
      'control endpoint refused: socket_path_not_socket /tmp/byok-0123456789abcdef/control.sock (recorded 2026-08-09T00:00:00.000Z); '
        + 'remove /tmp/byok-0123456789abcdef/control.sock if no byok process uses it',
    );

    await tracker.noteControlEndpoint({ code: 'socket_mode', path: '/tmp/byok-0123456789abcdef/control.sock' });
    const mode = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });
    expect(mode.checks.find((check) => check.id === 'control')?.summary).toContain('refused setting the mode to 0600');

    await tracker.noteControlEndpoint({ code: 'private_dir_mode', path: '/tmp/byok-0123456789abcdef' });
    const dirMode = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });
    expect(dirMode.checks.find((check) => check.id === 'control')?.summary)
      .toContain('shorten storeDir so the socket needs no fallback directory, or allow chmod on /tmp/byok-0123456789abcdef');
  });

  it('reports valid health and bounds quarantine inventory', async () => {
    const dir = await tempDir();
    const tracker = new OperationalHealthTracker(dir, { runId: () => 'run', pid: 1 });
    await tracker.startRun();
    await tracker.markCleanStop();
    const quarantineDir = path.join(dir, 'quarantine');
    await fs.mkdir(quarantineDir);
    await Promise.all(
      Array.from({ length: MAX_QUARANTINE_ENTRIES + 5 }, async (_, index) => {
        const evidenceFile = `evidence-${String(index).padStart(3, '0')}`;
        const bytes = Buffer.from('x');
        await fs.writeFile(path.join(quarantineDir, evidenceFile), bytes);
        await fs.writeFile(
          path.join(quarantineDir, `${evidenceFile}.manifest.json`),
          `${JSON.stringify({
            version: 1,
            quarantinedAt: '2026-08-09T00:00:00.000Z',
            reason: 'test evidence',
            sourcePath: path.join(dir, evidenceFile),
            evidenceFile,
            sha256: createHash('sha256').update(bytes).digest('hex'),
            sizeBytes: bytes.length,
          })}\n`,
        );
      }),
    );

    const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });

    expect(snapshot.health.status).toBe('valid');
    expect(snapshot.quarantine.entries).toHaveLength(MAX_QUARANTINE_ENTRIES);
    // Directory enumeration order is intentionally not an authority. The
    // bounded 200-dirent scan can validate 100-105 complete evidence pairs
    // from this 210-dirent fixture depending on the host filesystem order.
    expect(snapshot.quarantine.count).toBeGreaterThanOrEqual(MAX_QUARANTINE_ENTRIES);
    expect(snapshot.quarantine.count).toBeLessThanOrEqual(MAX_QUARANTINE_ENTRIES + 5);
    expect(snapshot.quarantine.truncated).toBe(true);
  });

  it('#2333: counts Agent-home lease markers in the snapshot and lists the blocking ones with their remedy only in doctor', async () => {
    const dir = await tempDir();
    const hostStorageRoot = await fs.realpath(await tempDir());
    const writeMarker = async (agentId: string, ownerId: string, writer: unknown) => {
      const home = path.join(hostStorageRoot, 'agents', agentId);
      await fs.mkdir(path.join(home, '.byok'), { recursive: true });
      const file = path.join(home, '.byok', 'agent-home.lease');
      await fs.writeFile(file, JSON.stringify({ version: 1, ownerId, leaseId: agentId, agentRef: { agentId, profileRevision: '1' }, canonicalHome: home, writer }));
      return file;
    };
    const gone = { ...(await currentAgentHomeLeaseWriter())!, pid: 2147483646 };
    const own = await writeMarker('own', stableAgentHomeOwnerId(dir, 'acme-product'), gone);
    const foreign = await writeMarker('foreign', 'store-product:retired', { ...gone, host: 'b'.repeat(64) });
    const unverifiable = await writeMarker('unverifiable', stableAgentHomeOwnerId(dir, 'acme-product'), null);
    const withLeases = { ...config(dir), agentHome: { hostStorageRoot } };

    const snapshot = await collectDiagnostics(withLeases, dir, { adapters: [], connectControl: unreachable });
    expect(snapshot.agentHomeLeases).toEqual({ status: 'measured', own: 2, ownReclaimable: 1, foreignOwner: 1, corrupt: 0, truncated: false });
    expect(JSON.stringify(snapshot)).not.toContain(hostStorageRoot);
    expect(JSON.stringify(snapshot)).not.toContain('store-product:retired');

    const lines: string[] = [];
    await runDoctorCommand(withLeases, { adapters: [], connectControl: unreachable, log: (line) => lines.push(line) });
    const leaseLines = lines.filter((line) => line.startsWith('agent-home-leases') || line.startsWith('  '));
    expect(leaseLines.join('\n')).toContain(`${foreign} owner=store-product:retired blockedBy=other-host`);
    expect(leaseLines.join('\n')).toContain(`only once you have confirmed that the machine or container that wrote it no longer writes to this store, delete ${foreign}`);
    expect(leaseLines.join('\n')).toContain('a started daemon reclaims each when it next uses that home');
    expect(leaseLines.join('\n')).toContain(`${unverifiable} owner=${stableAgentHomeOwnerId(dir, 'acme-product')} blockedBy=unverifiable`);
    expect(leaseLines.join('\n')).not.toContain(own);
    expect(leaseLines.join('\n')).not.toContain('releaseAgentHomeLeases(');
    const json: string[] = [];
    await runDoctorCommand(withLeases, { adapters: [], connectControl: unreachable, json: true, log: (line) => json.push(line) });
    expect(json.join('\n')).not.toContain(hostStorageRoot);
  });

  it('refuses a symlinked quarantine inventory without following the target', async () => {
    const dir = await tempDir();
    const outside = await tempDir();
    await fs.writeFile(path.join(outside, 'secret.manifest.json'), '{not-readable-evidence');
    await fs.symlink(outside, path.join(dir, 'quarantine'));

    const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });

    expect(snapshot.quarantine).toMatchObject({ status: 'unavailable', count: 0 });
    expect(snapshot.checks.find((check) => check.id === 'quarantine')?.status).toBe('fail');
    expect(await fs.readFile(path.join(outside, 'secret.manifest.json'), 'utf8')).toBe('{not-readable-evidence');
  });

  it('fails quarantine diagnostics when a manifest is invalid or unbound', async () => {
    const dir = await tempDir();
    const quarantineDir = path.join(dir, 'quarantine');
    await fs.mkdir(quarantineDir);
    await fs.writeFile(path.join(quarantineDir, 'evidence'), 'bytes');
    await fs.writeFile(path.join(quarantineDir, 'evidence.manifest.json'), '{invalid-json');

    const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });

    expect(snapshot.quarantine).toMatchObject({ status: 'unavailable', count: 0 });
    expect(snapshot.checks.find((check) => check.id === 'quarantine')?.status).toBe('fail');
  });

  it.skipIf(process.platform === 'win32')('classifies unreadable health as unavailable and refuses to quarantine unconfirmed corruption', async () => {
    const dir = await tempDir();
    const healthPath = path.join(dir, OPERATIONAL_HEALTH_FILENAME);
    const tracker = new OperationalHealthTracker(dir, { runId: () => 'run', pid: 1 });
    await tracker.startRun();
    await tracker.markCleanStop();
    const before = await digest(healthPath);
    await fs.chmod(healthPath, 0o000);
    try {
      const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });
      expect(snapshot.health).toMatchObject({ status: 'unavailable' });
      expect(snapshot.checks.find((check) => check.id === 'health')?.status).toBe('fail');
      await expect(quarantineCorruptOperationalHealth(dir)).rejects.toThrow(/unconfirmed corruption|opened safely/);
    } finally {
      await fs.chmod(healthPath, 0o600);
    }
    expect(await digest(healthPath)).toBe(before);
  });

  it('classifies an oversized health file as unavailable and refuses an unbounded quarantine read', async () => {
    const dir = await tempDir();
    const healthPath = path.join(dir, OPERATIONAL_HEALTH_FILENAME);
    await fs.writeFile(healthPath, JSON.stringify({ version: 1, state: 'healthy', failures: [], crashes: [] }));
    await fs.truncate(healthPath, MAX_OPERATIONAL_HEALTH_FILE_BYTES + 1);

    const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });
    expect(snapshot.health).toMatchObject({ status: 'unavailable', sizeBytes: MAX_OPERATIONAL_HEALTH_FILE_BYTES + 1 });
    await expect(quarantineCorruptOperationalHealth(dir)).rejects.toThrow(/unconfirmed corruption/);
    expect((await fs.stat(healthPath)).size).toBe(MAX_OPERATIONAL_HEALTH_FILE_BYTES + 1);
    await expect(fs.stat(path.join(dir, 'quarantine'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(process.platform === 'win32')('does not block when device.json is a FIFO', async () => {
    const dir = await tempDir();
    execFileSync('mkfifo', [path.join(dir, 'device.json')]);
    const started = Date.now();
    const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(snapshot.device.status).toBe('unavailable');
  });

  it('keeps the default control probe bounded when control.token is oversized', async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, 'control.token'), 'x'.repeat(257));

    const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [] });

    expect(snapshot.control).toMatchObject({ status: 'offline' });
  });

  it.skipIf(process.platform === 'win32')('does not block when the default control probe sees a FIFO token', async () => {
    const dir = await tempDir();
    execFileSync('mkfifo', [path.join(dir, 'control.token')]);

    const started = Date.now();
    const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [] });

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(snapshot.control).toMatchObject({ status: 'offline' });
  });

  it('detects a corrupt journal through a read-only quick_check without moving it', async () => {
    const dir = await tempDir();
    const journalPath = path.join(dir, 'daemon.db');
    await fs.writeFile(journalPath, 'not a sqlite database');
    const before = await digest(journalPath);
    const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });
    expect(snapshot.journal).toMatchObject({ status: 'corrupt' });
    expect(await digest(journalPath)).toBe(before);
    expect(await fs.readdir(dir)).toEqual(['daemon.db', 'tmp']);
  });

  it('checks a WAL snapshot without creating or changing store sidecars', async () => {
    const dir = await tempDir();
    const { DatabaseSync } = loadSqliteModule();
    const db = new DatabaseSync(path.join(dir, 'daemon.db'));
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE evidence(value TEXT); INSERT INTO evidence VALUES (\'x\');');
    try {
      const beforeNames = (await fs.readdir(dir)).sort();
      const before = new Map(await Promise.all(beforeNames.map(async (name) => [name, await digest(path.join(dir, name))] as const)));
      await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });
      const afterNames = (await fs.readdir(dir)).filter(name => name !== 'tmp').sort();
      expect(afterNames).toEqual(beforeNames);
      for (const name of afterNames) expect(await digest(path.join(dir, name))).toBe(before.get(name));
    } finally {
      db.close();
    }
  });

  it.skipIf(process.platform === 'win32')('does not block or copy when daemon.db is a FIFO', async () => {
    const dir = await tempDir();
    execFileSync('mkfifo', [path.join(dir, 'daemon.db')]);
    const started = Date.now();
    const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(snapshot.journal.status).toBe('unavailable');
  });

  it('bounds runtime detection and oversized device input', async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, 'device.json'), 'x'.repeat(70 * 1024));
    const hanging: RuntimeAdapter = {
      runtimeEnvironment: async () => testRuntimeEnvironment(),
      descriptor: freezeRuntimeAdapterDescriptor({
        id: 'hanging',
        selectionModes: ['device-default'],
        capabilities: { steer: false, resume: false, approvalInteractive: false },
      }),
      detect: () => new Promise(() => undefined),
      prepare: async () => ({ kind: 'reject', reason: 'not used', retryable: false }),
    };
    const started = Date.now();
    const snapshot = await collectDiagnostics(config(dir), dir, {
      adapters: [hanging],
      connectControl: unreachable,
      runtimeProbeTimeoutMs: 20,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(snapshot.device.status).toBe('unavailable');
    expect(snapshot.runtimes).toMatchObject([{ present: false }]);
    expect(JSON.stringify(snapshot)).not.toContain('hanging');
  });

  async function deviceCheckSummary(dir: string): Promise<string | undefined> {
    const snapshot = await collectDiagnostics(config(dir), dir, { adapters: [], connectControl: unreachable });
    expect(snapshot.device).toEqual({ status: 'unavailable' });
    return snapshot.checks.find((check) => check.id === 'device')?.summary;
  }

  it('names the fs error code when device.json cannot be opened', async () => {
    const dir = await tempDir();
    const devicePath = path.join(dir, 'device.json');
    await fs.writeFile(devicePath, JSON.stringify({ deviceId: 'device-1' }));
    const realOpen = fs.open.bind(fs);
    const open = vi.spyOn(fs, 'open').mockImplementation((target, ...rest) => {
      if (target === devicePath) return Promise.reject(Object.assign(new Error('denied'), { code: 'EPERM' }));
      return realOpen(target, ...rest);
    });
    try {
      expect(await deviceCheckSummary(dir)).toBe('unavailable: device identity could not be opened safely (EPERM)');
    } finally {
      open.mockRestore();
    }
  });

  it('names the identity change when device.json is replaced before safe open', async () => {
    const dir = await tempDir();
    const devicePath = path.join(dir, 'device.json');
    await fs.writeFile(devicePath, JSON.stringify({ deviceId: 'device-1' }));
    const realOpen = fs.open.bind(fs);
    const open = vi.spyOn(fs, 'open').mockImplementation((target, ...rest) => {
      if (target === devicePath) {
        renameSync(devicePath, `${devicePath}.original`);
        writeFileSync(devicePath, JSON.stringify({ deviceId: 'device-2' }));
      }
      return realOpen(target, ...rest);
    });
    try {
      expect(await deviceCheckSummary(dir)).toBe('unavailable: device identity pathname changed before safe open');
    } finally {
      open.mockRestore();
    }
  });

  it('names the parse failure when device.json is not valid JSON', async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, 'device.json'), '{not json');
    expect(await deviceCheckSummary(dir)).toBe('unavailable: device identity is not valid JSON');
  });
});

describe('doctor explicit fix', () => {
  it('requires --yes and refuses to mutate while a daemon is reachable', async () => {
    const dir = await fs.realpath(await tempDir());
    await fs.writeFile(path.join(dir, OPERATIONAL_HEALTH_FILENAME), '{bad');
    await expect(runDoctorCommand(config(dir), { fix: true, adapters: [], connectControl: unreachable })).rejects.toBeInstanceOf(
      DoctorConfirmationRequiredError,
    );
    await expect(
      runDoctorCommand(config(dir), { fix: true, confirmed: true, adapters: [], connectControl: () => connected() }),
    ).rejects.toBeInstanceOf(DoctorDaemonRunningError);
    expect(await fs.readFile(path.join(dir, OPERATIONAL_HEALTH_FILENAME), 'utf8')).toBe('{bad');
  });

  it('moves confirmed corrupt bytes to quarantine and writes a matching digest manifest', async () => {
    const dir = await fs.realpath(await tempDir());
    const sourcePath = path.join(dir, OPERATIONAL_HEALTH_FILENAME);
    const bytes = Buffer.from('{not-json-secret-evidence');
    await fs.writeFile(sourcePath, bytes, { mode: 0o600 });

    const result = await quarantineCorruptOperationalHealth(dir, {
      clock: () => new Date('2026-08-09T06:45:00.000Z'),
    });

    expect(result.status).toBe('quarantined');
    if (result.status !== 'quarantined') throw new Error('expected quarantine result');
    await expect(fs.stat(sourcePath)).rejects.toMatchObject({ code: 'ENOENT' });
    const evidencePath = path.join(dir, 'quarantine', result.evidenceName);
    expect(await fs.readFile(evidencePath)).toEqual(bytes);
    expect(result.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    const manifest = JSON.parse(await fs.readFile(path.join(dir, 'quarantine', result.manifestName), 'utf8')) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      sourcePath,
      evidenceFile: result.evidenceName,
      sha256: result.sha256,
      sizeBytes: bytes.length,
      reason: 'operational health state is corrupt JSON',
    });
  });

  it('anchors a relative storeDir before pinning quarantine as the process cwd', async () => {
    const dir = await fs.realpath(await tempDir());
    const relativeStoreDir = path.relative(process.cwd(), dir);
    const sourcePath = path.join(dir, OPERATIONAL_HEALTH_FILENAME);
    await fs.writeFile(sourcePath, '{relative-store-corrupt');

    const result = await quarantineCorruptOperationalHealth(relativeStoreDir);

    expect(result.status).toBe('quarantined');
    if (result.status !== 'quarantined') throw new Error('expected quarantine result');
    await expect(fs.stat(sourcePath)).rejects.toMatchObject({ code: 'ENOENT' });
    const manifest = JSON.parse(
      await fs.readFile(path.join(dir, 'quarantine', result.manifestName), 'utf8'),
    ) as { sourcePath: string };
    expect(manifest.sourcePath).toBe(sourcePath);
  });

  it('rejects a raced replacement before any unconfirmed inode enters quarantine', async () => {
    const dir = await fs.realpath(await tempDir());
    const sourcePath = path.join(dir, OPERATIONAL_HEALTH_FILENAME);
    await fs.writeFile(sourcePath, '{original-corrupt');
    const quarantineDir = path.join(dir, 'quarantine');
    const realChdir = process.chdir.bind(process);
    const chdir = vi.spyOn(process, 'chdir').mockImplementation((target) => {
      if (target === quarantineDir) {
        renameSync(sourcePath, `${sourcePath}.original`);
        writeFileSync(sourcePath, '{replacement-corrupt');
      }
      realChdir(target);
    });

    try {
      await expect(quarantineCorruptOperationalHealth(dir)).rejects.toThrow(/source identity changed/);
      expect(await fs.readFile(sourcePath, 'utf8')).toBe('{replacement-corrupt');
      expect(await fs.readdir(quarantineDir)).toEqual([]);
    } finally {
      chdir.mockRestore();
    }
  });

  it('rejects same-inode mutation after inspection instead of publishing a stale digest manifest', async () => {
    const dir = await fs.realpath(await tempDir());
    const sourcePath = path.join(dir, OPERATIONAL_HEALTH_FILENAME);
    const quarantineDir = path.join(dir, 'quarantine');
    await fs.writeFile(sourcePath, '{original-corrupt');
    const original = await fs.lstat(sourcePath, { bigint: true });
    const realChdir = process.chdir.bind(process);
    const chdir = vi.spyOn(process, 'chdir').mockImplementation((target) => {
      if (target === quarantineDir) writeFileSync(sourcePath, '{same-inode-mutated-corrupt');
      realChdir(target);
    });
    try {
      await expect(quarantineCorruptOperationalHealth(dir)).rejects.toThrow(/source identity changed/);
      const after = await fs.lstat(sourcePath, { bigint: true });
      expect(after.ino).toBe(original.ino);
      expect(await fs.readFile(sourcePath, 'utf8')).toBe('{same-inode-mutated-corrupt');
      expect(await fs.readdir(quarantineDir)).toEqual([]);
    } finally {
      chdir.mockRestore();
    }
  });

  it('refuses a symlinked quarantine directory without touching its target', async () => {
    const dir = await fs.realpath(await tempDir());
    const outside = await tempDir();
    await fs.writeFile(path.join(dir, OPERATIONAL_HEALTH_FILENAME), '{bad');
    await fs.symlink(outside, path.join(dir, 'quarantine'));
    await expect(quarantineCorruptOperationalHealth(dir)).rejects.toThrow(/not a real directory/);
    expect(await fs.readdir(outside)).toEqual([]);
    expect(await fs.readFile(path.join(dir, OPERATIONAL_HEALTH_FILENAME), 'utf8')).toBe('{bad');
  });

  it('accepts a quarantine directory that a concurrent attempt created first', async () => {
    const dir = await fs.realpath(await tempDir());
    await fs.writeFile(path.join(dir, OPERATIONAL_HEALTH_FILENAME), '{bad');
    const realMkdir = fs.mkdir.bind(fs);
    const mkdir = vi.spyOn(fs, 'mkdir').mockImplementation(async (target, options) => {
      if (target === path.join(dir, 'quarantine')) await realMkdir(target, options);
      return realMkdir(target, options);
    });
    try {
      await expect(quarantineCorruptOperationalHealth(dir)).resolves.toBeDefined();
    } finally {
      mkdir.mockRestore();
    }
  });

  it('pins the checked quarantine directory inode and refuses a raced symlink before writing evidence', async () => {
    const dir = await fs.realpath(await tempDir());
    const outside = await tempDir();
    const quarantineDir = path.join(dir, 'quarantine');
    const movedQuarantine = path.join(dir, 'quarantine-original');
    await fs.writeFile(path.join(dir, OPERATIONAL_HEALTH_FILENAME), '{bad');
    await fs.mkdir(quarantineDir);
    const realChdir = process.chdir.bind(process);
    const chdir = vi.spyOn(process, 'chdir').mockImplementation((target) => {
      if (target === quarantineDir) {
        renameSync(quarantineDir, movedQuarantine);
        symlinkSync(outside, quarantineDir);
      }
      realChdir(target);
    });
    try {
      await expect(quarantineCorruptOperationalHealth(dir)).rejects.toThrow(/quarantine path changed/);
      expect(await fs.readdir(outside)).toEqual([]);
      expect(await fs.readdir(movedQuarantine)).toEqual([]);
      expect(await fs.readFile(path.join(dir, OPERATIONAL_HEALTH_FILENAME), 'utf8')).toBe('{bad');
    } finally {
      chdir.mockRestore();
    }
  });

  it('doctor --fix --yes reports the move and recollects missing health without rebuilding it', async () => {
    const dir = await fs.realpath(await tempDir());
    await fs.writeFile(path.join(dir, OPERATIONAL_HEALTH_FILENAME), '{bad');
    const lines: string[] = [];
    await runDoctorCommand(config(dir), {
      fix: true,
      confirmed: true,
      adapters: [],
      connectControl: unreachable,
      log: (line) => lines.push(line),
    });
    expect(lines.some((line) => line.startsWith('fix: quarantined '))).toBe(true);
    await expect(fs.stat(path.join(dir, OPERATIONAL_HEALTH_FILENAME))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses symlink evidence without moving it or chmodding its external target', async () => {
    const dir = await fs.realpath(await tempDir());
    const outside = path.join(await tempDir(), 'outside-health');
    await fs.writeFile(outside, '{external-corrupt}', { mode: 0o644 });
    await fs.chmod(outside, 0o644);
    const sourcePath = path.join(dir, OPERATIONAL_HEALTH_FILENAME);
    await fs.symlink(outside, sourcePath);

    await expect(quarantineCorruptOperationalHealth(dir)).rejects.toThrow(/opened safely|unconfirmed corruption/);
    expect(await fs.readlink(sourcePath)).toBe(outside);
    expect(await fs.readFile(outside, 'utf8')).toBe('{external-corrupt}');
    if (process.platform !== 'win32') expect((await fs.stat(outside)).mode & 0o777).toBe(0o644);
  });

  it('refuses fix while the daemon ownership lease is held', async () => {
    const dir = await fs.realpath(await tempDir());
    const sourcePath = path.join(dir, OPERATIONAL_HEALTH_FILENAME);
    await fs.writeFile(sourcePath, '{bad');
    const lease = await acquireDaemonOwner(dir, 'daemon');
    try {
      await expect(quarantineCorruptOperationalHealth(dir)).rejects.toBeInstanceOf(DaemonOwnerActiveError);
      expect(await fs.readFile(sourcePath, 'utf8')).toBe('{bad');
    } finally {
      await lease.release();
    }
  });

  it('recovers an owner record whose live PID has a different process-start identity', async () => {
    const dir = await fs.realpath(await tempDir());
    await fs.writeFile(
      path.join(dir, DAEMON_OWNER_FILENAME),
      `${JSON.stringify({
        version: 2,
        pid: process.pid,
        nonce: '00000000-0000-4000-8000-000000000000',
        role: 'daemon',
        acquiredAt: '2026-08-09T00:00:00.000Z',
        processStartedAt: '2000-01-01T00:00:00.000Z',
        livenessPort: 1,
      })}\n`,
    );
    const lease = await acquireDaemonOwner(dir, 'doctor');
    await lease.release();
  });

  it('does not accept an owner record without process-start identity as a compatibility authority', async () => {
    const dir = await fs.realpath(await tempDir());
    await fs.writeFile(
      path.join(dir, DAEMON_OWNER_FILENAME),
      `${JSON.stringify({
        version: 2,
        pid: process.pid,
        nonce: '00000000-0000-4000-8000-000000000000',
        role: 'daemon',
        acquiredAt: '2026-08-09T00:00:00.000Z',
        livenessPort: 1,
      })}\n`,
    );
    const lease = await acquireDaemonOwner(dir, 'doctor');
    await lease.release();
  });

  it('reclaims an owner record after its PID was reused by an unrelated live process', async () => {
    const dir = await fs.realpath(await tempDir());
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    if (child.pid === undefined) throw new Error('test child did not start');
    try {
      await fs.writeFile(
        path.join(dir, DAEMON_OWNER_FILENAME),
        `${JSON.stringify({
          version: 2,
          pid: child.pid,
          nonce: '00000000-0000-4000-8000-000000000000',
          role: 'daemon',
          acquiredAt: '2026-08-09T00:00:00.000Z',
          processStartedAt: '2000-01-01T00:00:00.000Z',
          livenessPort: await unusedLoopbackPort(),
        })}\n`,
      );
      const lease = await acquireDaemonOwner(dir, 'doctor');
      await lease.release();
    } finally {
      child.kill();
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => child.once('exit', () => resolve()));
      }
    }
  });

  it('recovers a stale malformed reclaim marker after its bounded grace period', async () => {
    const dir = await fs.realpath(await tempDir());
    const reclaimPath = path.join(dir, `${DAEMON_OWNER_FILENAME}.reclaim`);
    await fs.writeFile(reclaimPath, '');
    const stale = new Date(Date.now() - 60_000);
    await fs.utimes(reclaimPath, stale, stale);
    const lease = await acquireDaemonOwner(dir, 'doctor');
    await lease.release();
    await expect(fs.stat(reclaimPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('admits only one concurrent stale-owner reclaimer', async () => {
    const dir = await fs.realpath(await tempDir());
    await fs.writeFile(
      path.join(dir, DAEMON_OWNER_FILENAME),
      `${JSON.stringify({
        version: 2,
        pid: 999_999_999,
        nonce: '00000000-0000-4000-8000-000000000000',
        role: 'daemon',
        acquiredAt: '2026-08-09T00:00:00.000Z',
        processStartedAt: '2000-01-01T00:00:00.000Z',
        livenessPort: 1,
      })}\n`,
    );

    const contenders = await Promise.allSettled([
      acquireDaemonOwner(dir, 'doctor'),
      acquireDaemonOwner(dir, 'doctor'),
    ]);
    const winners = contenders.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof acquireDaemonOwner>>> => result.status === 'fulfilled',
    );
    const losers = contenders.filter((result) => result.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect((losers[0] as PromiseRejectedResult).reason).toBeInstanceOf(DaemonOwnerActiveError);
    await winners[0]!.value.release();
  });

  it.skipIf(process.platform === 'win32')('fails closed without blocking when the owner path is a FIFO', async () => {
    const dir = await tempDir();
    const ownerPath = path.join(dir, DAEMON_OWNER_FILENAME);
    execFileSync('mkfifo', [ownerPath]);
    const started = Date.now();
    await expect(acquireDaemonOwner(dir, 'doctor')).rejects.toThrow(/not a real regular file/);
    expect(Date.now() - started).toBeLessThan(1_000);
    await fs.rm(ownerPath);
    const lease = await acquireDaemonOwner(dir, 'doctor');
    await lease.release();
  });

  it('does not treat a stale bare-PID reclaim marker as an alternate live-owner authority', async () => {
    const dir = await fs.realpath(await tempDir());
    const reclaimPath = path.join(dir, `${DAEMON_OWNER_FILENAME}.reclaim`);
    await fs.writeFile(reclaimPath, `${process.pid}\n`);
    const stale = new Date(Date.now() - 60_000);
    await fs.utimes(reclaimPath, stale, stale);
    const lease = await acquireDaemonOwner(dir, 'doctor');
    await lease.release();
    await expect(fs.stat(reclaimPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
