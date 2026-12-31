import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Daemon, type DaemonConfig } from '@byok-sdk/device/internal';
import { connectControlClient } from '@byok-sdk/device/internal/cli-control';
import type { ControlStatusResult } from '@byok-sdk/device/internal/cli-control';
import { projectRuntimeObservation } from '@byok-sdk/runtime';
import {
  parseControlStatusRuntimes,
  parseRuntimeObservations,
  validateRuntimeDetectResult,
} from '@byok-sdk/runtime/internal';
import { ControlStatusShapeUnsupportedError } from '../../../runtime/src/runtime-detection.js';
import { runStatusCommand } from '../bin/commands/status';
import { runDoctorCommand } from '../bin/commands/doctor';
import { formatRuntimeLines } from '../diagnostics/format';
import { collectDiagnostics } from '../diagnostics/diagnostics';
import { createSupportBundle } from '../diagnostics/support-bundle';
import { createAuditAppender, readAuditRecords } from '@byok-sdk/device/internal';
import { createDaemonRecordProjector } from '@byok-sdk/device';
import type { DaemonEvent } from '@byok-sdk/device';
import { freezeRuntimeAdapterDescriptor } from '@byok-sdk/runtime';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from '../../../device/src/__tests__/fixtures/test-server';
import { waitForDaemonOpen } from '../../../device/src/__tests__/fixtures/lifecycle-barrier';
import { createTestEngineWithAdapters } from './fixtures/test-device';

const ALLOW = { state: 'allow' as const, minimumVersion: '1.8.0' };
const BLOCK = { state: 'block' as const, minimumVersion: '0.175.0', matched: '0.175.1' };
const UNSUPPORTED = { installedVersion: '2.1.100', requiredVersion: '2.1.336' };

const adapters = () => [
  new StubRuntimeAdapter('pi', { kind: 'available', version: '1.8.0', versionVerdict: ALLOW }),
  new StubRuntimeAdapter('claude', { kind: 'refused', reason: 'version_unsupported', unsupportedVersion: UNSUPPORTED }),
  new StubRuntimeAdapter('codex', { kind: 'available', version: 'codex-cli 0.175.1', versionVerdict: BLOCK, authPresent: true, subscriptionAuth: false }),
];

const dirs: string[] = [];
async function directory(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-verdict-status-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('#1103 / #2772: version verdicts and below-minimum refusals in local status and doctor', () => {
  let server: TestServer | undefined;
  let daemon: Daemon | undefined;
  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    await server?.close();
    server = undefined;
  });

  it('serves allow/block/version_unsupported through Daemon.status(), control status, doctor JSON/text and keeps them out of audit and support bundles', async () => {
    server = await TestServer.start();
    const dir = await directory();
    const config: DaemonConfig = {
      localAgentRelease: { version: '0.0.0-test' }, productName: 'Verdict', productId: 'verdict-status',
      serverUrl: server.url, storeDir: dir,
    };
    const runtimeAdapters = adapters();
    daemon = createTestEngineWithAdapters(config, runtimeAdapters);
    const events: DaemonEvent[] = [];
    const appender = createAuditAppender(dir);
    const projector = createDaemonRecordProjector();
    const unsubscribe = daemon.subscribe((event) => { events.push(event); for (const record of projector.project(event)) appender.append(record); });
    try {
      await daemon.pair('pairing-code');
      await daemon.start();
      await waitForDaemonOpen(daemon);

      const statusRuntimes = daemon.status().runtimes;
      expect(statusRuntimes.map(({ versionVerdict }) => versionVerdict)).toEqual([ALLOW, undefined, BLOCK]);
      expect(statusRuntimes[2]?.subscriptionAuth).toBe(false);
      expect(statusRuntimes[1]).toMatchObject({
        id: 'claude',
        present: false,
        outcome: 'refused',
        reason: 'version_unsupported',
        unsupportedVersion: UNSUPPORTED,
        upgrade: { state: 'required', installedVersion: '2.1.100', minimumVersion: '2.1.336', command: "upgradeRuntime({ installRoot, runtimeId: 'claude' })" },
      });

      const connection = await connectControlClient({ storeDir: dir, productId: config.productId });
      if (!connection.ok) throw new Error('expected an online daemon');
      try {
        const live = await connection.client.request<ControlStatusResult>('status');
        expect(parseRuntimeObservations(live.runtimes, 'status')?.map(({ versionVerdict }) => versionVerdict))
          .toEqual([ALLOW, undefined, BLOCK]);
        expect(parseRuntimeObservations(live.runtimes, 'status')?.[2]?.subscriptionAuth).toBe(false);
      } finally {
        connection.client.close();
      }

      const statusLines: string[] = [];
      await runStatusCommand(config, { log: (line) => statusLines.push(line) });
      expect(statusLines).toContain(
        'live-runtimes: pi=available claude=refused:version_unsupported(installedVersion=2.1.100 requiredVersion=2.1.336) codex=available:blocked',
      );

      const snapshot = await collectDiagnostics(config, dir);
      expect(snapshot.runtimeSource).toBe('daemon');
      expect(snapshot.runtimes.map(({ versionVerdict }) => versionVerdict)).toEqual([ALLOW, undefined, BLOCK]);

      const doctorText: string[] = [];
      await runDoctorCommand(config, { log: (line) => doctorText.push(line) });
      const blockLine = doctorText.find((line) => line.includes('state=block'));
      expect(blockLine).toContain('runtime-version:');
      expect(blockLine).toContain('minimumVersion=0.175.0');
      expect(blockLine).toContain('matched=0.175.1');
      expect(blockLine).toContain('blocked by the device version policy');
      const unsupportedLine = doctorText.find((line) => line.includes('state=version_unsupported'));
      expect(unsupportedLine).toContain('installedVersion=2.1.100 requiredVersion=2.1.336');
      const upgradeLine = doctorText.find((line) => line.includes('runtime-upgrade:'));
      expect(upgradeLine).toContain('upgrade=required minimum=2.1.336 action="upgradeRuntime({ installRoot, runtimeId: \'claude\' })"');

      const doctorJson: string[] = [];
      await runDoctorCommand(config, { json: true, log: (line) => doctorJson.push(line) });
      const parsed = JSON.parse(doctorJson.join('')) as { diagnostics: { runtimes: Array<{ versionVerdict?: unknown }> } };
      expect(parsed.diagnostics.runtimes.map(({ versionVerdict }) => versionVerdict)).toEqual([ALLOW, undefined, BLOCK]);

      const bundle = await createSupportBundle(config, dir);
      expect(JSON.stringify(bundle)).not.toContain('versionVerdict');
      expect(JSON.stringify(bundle)).not.toContain('unsupportedVersion');
      expect(JSON.stringify(bundle)).not.toContain('subscriptionAuth');
      expect(bundle.runtimes.map(({ outcome }) => outcome)).toEqual(['available', 'refused', 'available']);

      await appender.flush();
      const records = await readAuditRecords(dir);
      const detected = records.find((record) => record.kind === 'runtimes-detected');
      if (detected?.kind !== 'runtimes-detected') throw new Error('expected a runtimes-detected record');
      expect(detected.runtimes.every((runtime) => !('versionVerdict' in runtime) && !('unsupportedVersion' in runtime) && !('upgrade' in runtime))).toBe(true);
      expect(JSON.stringify(detected)).not.toContain('versionVerdict');
      expect(JSON.stringify(detected)).not.toContain('subscriptionAuth');
      expect(events.some((event) => event.kind === 'runtimes-detected')).toBe(true);
    } finally {
      unsubscribe();
      await appender.flush();
    }
  });

  it('projects allow, version_unsupported, and block on the detailed runtimes lines', () => {
    const descriptor = (id: string) => freezeRuntimeAdapterDescriptor({
      id, selectionModes: ['device-default'],
      capabilities: { steer: true, resume: true, approvalInteractive: false },
    });
    const observations = [
      projectRuntimeObservation(descriptor('pi'), {
        kind: 'available', version: '1.8.0', versionVerdict: ALLOW,
      }),
      {
        ...projectRuntimeObservation(descriptor('claude'), {
          kind: 'refused', reason: 'version_unsupported', unsupportedVersion: UNSUPPORTED,
        }),
        upgrade: { state: 'required' as const, installedVersion: '2.1.100', minimumVersion: '2.1.336', command: 'byok-agent runtime upgrade claude' },
      },
      projectRuntimeObservation(descriptor('codex'), {
        kind: 'available', version: 'codex-cli 0.175.1', versionVerdict: BLOCK,
      }),
    ];
    expect(formatRuntimeLines(observations)).toEqual([
      'pi: present version=1.8.0 versionVerdict=allow capabilities=steer,resume',
      'claude: refused:version_unsupported installedVersion=2.1.100 requiredVersion=2.1.336 upgrade=required minimum=2.1.336 action="byok-agent runtime upgrade claude"',
      'codex: present version=codex-cli 0.175.1 versionVerdict=block blockedBy=device-version-policy(matched=0.175.1,minimum=0.175.0) capabilities=steer,resume',
    ]);
  });
});

describe('#1103 / #2772: runtime observation parsing', () => {
  it('reads the redacted audit observation and rejects local-only verdict or upgrade fields in audit mode', () => {
    const audited = { id: 'claude', present: false, outcome: 'refused', reason: 'version_unsupported', steer: true, resume: true };
    expect(parseRuntimeObservations([audited], 'audit')).toEqual([audited]);
    expect(parseRuntimeObservations([{ id: 'pi', present: false, outcome: 'not-found', steer: true, resume: true }], 'audit')).toEqual([
      { id: 'pi', present: false, outcome: 'not-found', steer: true, resume: true },
    ]);
    expect(parseRuntimeObservations([{ id: 'codex', present: true, outcome: 'available', versionVerdict: ALLOW, steer: true, resume: true }], 'audit')).toBeUndefined();
    expect(parseRuntimeObservations([{ id: 'codex', present: true, outcome: 'available', qualifiedVersion: '0.175.0', steer: true, resume: true }], 'audit')).toBeUndefined();
  });

  it('accepts and copies an inline status verdict and required upgrade advice', () => {
    const observed = { id: 'codex', present: true, outcome: 'available', version: 'codex-cli 0.175.1', versionVerdict: BLOCK, steer: true, resume: true };
    expect(parseRuntimeObservations([observed], 'status')).toEqual([observed]);
    const refused = {
      id: 'claude', present: false, outcome: 'refused', reason: 'version_unsupported',
      unsupportedVersion: UNSUPPORTED,
      upgrade: { state: 'required', installedVersion: '2.1.100', minimumVersion: '2.1.336', command: 'byok-agent runtime upgrade claude' },
      steer: true, resume: true,
    };
    expect(parseRuntimeObservations([refused], 'status')).toEqual([refused]);
  });

  it('rejects malformed or legacy verdicts and does not infer allow from an absent one', () => {
    for (const value of [
      { id: 'codex', present: true, outcome: 'available', versionVerdict: { state: 'invented', minimumVersion: '0.175.0' }, steer: true, resume: true },
      { id: 'codex', present: true, outcome: 'available', versionVerdict: { state: 'warn', minimumVersion: '0.175.0' }, steer: true, resume: true },
      { id: 'codex', present: true, outcome: 'available', versionVerdict: { state: 'block', minimumVersion: '0.175.0' }, steer: true, resume: true },
      { id: 'codex', present: true, outcome: 'available', versionVerdict: { state: 'allow', minimumVersion: '0.175.0', matched: '0.175.0' }, steer: true, resume: true },
      { id: 'claude', present: true, outcome: 'available', qualifiedVersion: '2.1.336', steer: true, resume: true },
      { id: 'codex', present: true, outcome: 'available', versionVerdict: { ...BLOCK, extra: true }, steer: true, resume: true },
      { id: 'codex', present: true, outcome: 'available', versionVerdict: { ...BLOCK, matched: 'x'.repeat(257) }, steer: true, resume: true },
      { id: 'claude', present: true, outcome: 'available', upgrade: { state: 'available', minimumVersion: '2.1.336', command: 'byok-agent runtime upgrade claude' }, steer: true, resume: true },
    ]) expect(parseRuntimeObservations([value], 'status')).toBeUndefined();
    const unknown = [{ id: 'codex', present: true, outcome: 'available' as const, version: '0.175.0', steer: true, resume: true }];
    expect(parseRuntimeObservations(unknown, 'status')).toEqual(unknown);
  });

  it('refuses a control status from an earlier daemon that sends the side arrays', () => {
    const runtimes = [{ id: 'codex', present: true, outcome: 'available' as const, version: '0.175.0', steer: true, resume: true }];
    expect(parseControlStatusRuntimes({ runtimes })).toEqual(runtimes);
    expect(() => parseControlStatusRuntimes({ runtimes, runtimeVersionVerdicts: [{ id: 'codex', versionVerdict: ALLOW }] }))
      .toThrow(ControlStatusShapeUnsupportedError);
  });

  it('rejects a detect result that carries the removed warn state or advisory', () => {
    expect(validateRuntimeDetectResult({ kind: 'available', versionVerdict: ALLOW })).toEqual({ kind: 'available', versionVerdict: ALLOW });
    expect(() => validateRuntimeDetectResult({ kind: 'available', versionVerdict: { state: 'warn', minimumVersion: '2.1.336' } })).toThrow();
    expect(() => validateRuntimeDetectResult({
      kind: 'available', versionVerdict: ALLOW,
      advisory: { reason: 'runtime_version_unqualified', qualifiedVersion: '2.1.336' },
    })).toThrow();
  });
});
