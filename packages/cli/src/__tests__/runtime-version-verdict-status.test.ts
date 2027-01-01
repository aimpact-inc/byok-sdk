import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Daemon, type DaemonConfig } from '@byok-sdk/device/internal';
import { connectControlClient } from '@byok-sdk/device/internal/cli-control';
import type { ControlStatusResult } from '@byok-sdk/device/internal/cli-control';
import { projectBrainObservation } from '@byok-sdk/brain';
import {
  parseControlStatusBrains,
  parseBrainObservations,
  validateBrainDetectResult,
} from '@byok-sdk/brain/internal';
import { ControlStatusShapeUnsupportedError } from '../../../brain/src/runtime-detection.js';
import { runStatusCommand } from '../bin/commands/status';
import { runDoctorCommand } from '../bin/commands/doctor';
import { formatBrainLines } from '../diagnostics/format';
import { collectDiagnostics } from '../diagnostics/diagnostics';
import { createSupportBundle } from '../diagnostics/support-bundle';
import { createAuditAppender, readAuditRecords } from '@byok-sdk/device/internal';
import { createDaemonRecordProjector } from '@byok-sdk/device';
import type { DaemonEvent } from '@byok-sdk/device';
import { freezeBrainAdapterDescriptor } from '@byok-sdk/brain';
import { StubBrainAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from '../../../device/src/__tests__/fixtures/test-server';
import { waitForDaemonOpen } from '../../../device/src/__tests__/fixtures/lifecycle-barrier';
import { createTestEngineWithAdapters } from './fixtures/test-device';

const ALLOW = { state: 'allow' as const, minimumVersion: '1.8.0' };
const BLOCK = { state: 'block' as const, minimumVersion: '0.175.0', matched: '0.175.1' };
const UNSUPPORTED = { installedVersion: '2.1.100', requiredVersion: '2.1.336' };

const adapters = () => [
  new StubBrainAdapter('pi', { kind: 'available', version: '1.8.0', versionVerdict: ALLOW }),
  new StubBrainAdapter('claude', { kind: 'refused', reason: 'version_unsupported', unsupportedVersion: UNSUPPORTED }),
  new StubBrainAdapter('codex', { kind: 'available', version: 'codex-cli 0.175.1', versionVerdict: BLOCK, authPresent: true, subscriptionAuth: false }),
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
    const brainAdapters = adapters();
    daemon = createTestEngineWithAdapters(config, brainAdapters);
    const events: DaemonEvent[] = [];
    const appender = createAuditAppender(dir);
    const projector = createDaemonRecordProjector();
    const unsubscribe = daemon.subscribe((event) => { events.push(event); for (const record of projector.project(event)) appender.append(record); });
    try {
      await daemon.pair('pairing-code');
      await daemon.start();
      await waitForDaemonOpen(daemon);

      const statusBrains = daemon.status().brains;
      expect(statusBrains.map(({ versionVerdict }) => versionVerdict)).toEqual([ALLOW, undefined, BLOCK]);
      expect(statusBrains[2]?.subscriptionAuth).toBe(false);
      expect(statusBrains[1]).toMatchObject({
        id: 'claude',
        present: false,
        outcome: 'refused',
        reason: 'version_unsupported',
        unsupportedVersion: UNSUPPORTED,
        upgrade: { state: 'required', installedVersion: '2.1.100', minimumVersion: '2.1.336', command: "upgradeBrain({ installRoot, brainId: 'claude' })" },
      });

      const connection = await connectControlClient({ storeDir: dir, productId: config.productId });
      if (!connection.ok) throw new Error('expected an online daemon');
      try {
        const live = await connection.client.request<ControlStatusResult>('status');
        expect(parseBrainObservations(live.brains, 'status')?.map(({ versionVerdict }) => versionVerdict))
          .toEqual([ALLOW, undefined, BLOCK]);
        expect(parseBrainObservations(live.brains, 'status')?.[2]?.subscriptionAuth).toBe(false);
      } finally {
        connection.client.close();
      }

      const statusLines: string[] = [];
      await runStatusCommand(config, { log: (line) => statusLines.push(line) });
      expect(statusLines).toContain(
        'live-brains: pi=available claude=refused:version_unsupported(installedVersion=2.1.100 requiredVersion=2.1.336) codex=available:blocked',
      );

      const snapshot = await collectDiagnostics(config, dir);
      expect(snapshot.brainSource).toBe('daemon');
      expect(snapshot.brains.map(({ versionVerdict }) => versionVerdict)).toEqual([ALLOW, undefined, BLOCK]);

      const doctorText: string[] = [];
      await runDoctorCommand(config, { log: (line) => doctorText.push(line) });
      const blockLine = doctorText.find((line) => line.includes('state=block'));
      expect(blockLine).toContain('brain-version:');
      expect(blockLine).toContain('minimumVersion=0.175.0');
      expect(blockLine).toContain('matched=0.175.1');
      expect(blockLine).toContain('blocked by the device version policy');
      const unsupportedLine = doctorText.find((line) => line.includes('state=version_unsupported'));
      expect(unsupportedLine).toContain('installedVersion=2.1.100 requiredVersion=2.1.336');
      const upgradeLine = doctorText.find((line) => line.includes('brain-upgrade:'));
      expect(upgradeLine).toContain('upgrade=required minimum=2.1.336 action="upgradeBrain({ installRoot, brainId: \'claude\' })"');

      const doctorJson: string[] = [];
      await runDoctorCommand(config, { json: true, log: (line) => doctorJson.push(line) });
      const parsed = JSON.parse(doctorJson.join('')) as { diagnostics: { brains: Array<{ versionVerdict?: unknown }> } };
      expect(parsed.diagnostics.brains.map(({ versionVerdict }) => versionVerdict)).toEqual([ALLOW, undefined, BLOCK]);

      const bundle = await createSupportBundle(config, dir);
      expect(JSON.stringify(bundle)).not.toContain('versionVerdict');
      expect(JSON.stringify(bundle)).not.toContain('unsupportedVersion');
      expect(JSON.stringify(bundle)).not.toContain('subscriptionAuth');
      expect(bundle.brains.map(({ outcome }) => outcome)).toEqual(['available', 'refused', 'available']);

      await appender.flush();
      const records = await readAuditRecords(dir);
      const detected = records.find((record) => record.kind === 'brains-detected');
      if (detected?.kind !== 'brains-detected') throw new Error('expected a brains-detected record');
      expect(detected.brains.every((brain) => !('versionVerdict' in brain) && !('unsupportedVersion' in brain) && !('upgrade' in brain))).toBe(true);
      expect(JSON.stringify(detected)).not.toContain('versionVerdict');
      expect(JSON.stringify(detected)).not.toContain('subscriptionAuth');
      expect(events.some((event) => event.kind === 'brains-detected')).toBe(true);
    } finally {
      unsubscribe();
      await appender.flush();
    }
  });

  it('projects allow, version_unsupported, and block on the detailed brains lines', () => {
    const descriptor = (id: string) => freezeBrainAdapterDescriptor({
      id, selectionModes: ['device-default'],
      capabilities: { steer: true, resume: true, approvalInteractive: false },
    });
    const observations = [
      projectBrainObservation(descriptor('pi'), {
        kind: 'available', version: '1.8.0', versionVerdict: ALLOW,
      }),
      {
        ...projectBrainObservation(descriptor('claude'), {
          kind: 'refused', reason: 'version_unsupported', unsupportedVersion: UNSUPPORTED,
        }),
        upgrade: { state: 'required' as const, installedVersion: '2.1.100', minimumVersion: '2.1.336', command: 'byok-agent brain upgrade claude' },
      },
      projectBrainObservation(descriptor('codex'), {
        kind: 'available', version: 'codex-cli 0.175.1', versionVerdict: BLOCK,
      }),
    ];
    expect(formatBrainLines(observations)).toEqual([
      'pi: present version=1.8.0 versionVerdict=allow capabilities=steer,resume',
      'claude: refused:version_unsupported installedVersion=2.1.100 requiredVersion=2.1.336 upgrade=required minimum=2.1.336 action="byok-agent brain upgrade claude"',
      'codex: present version=codex-cli 0.175.1 versionVerdict=block blockedBy=device-version-policy(matched=0.175.1,minimum=0.175.0) capabilities=steer,resume',
    ]);
  });
});

describe('#1103 / #2772: brain observation parsing', () => {
  it('reads the redacted audit observation and rejects local-only verdict or upgrade fields in audit mode', () => {
    const audited = { id: 'claude', present: false, outcome: 'refused', reason: 'version_unsupported', steer: true, resume: true };
    expect(parseBrainObservations([audited], 'audit')).toEqual([audited]);
    expect(parseBrainObservations([{ id: 'pi', present: false, outcome: 'not-found', steer: true, resume: true }], 'audit')).toEqual([
      { id: 'pi', present: false, outcome: 'not-found', steer: true, resume: true },
    ]);
    expect(parseBrainObservations([{ id: 'codex', present: true, outcome: 'available', versionVerdict: ALLOW, steer: true, resume: true }], 'audit')).toBeUndefined();
    expect(parseBrainObservations([{ id: 'codex', present: true, outcome: 'available', qualifiedVersion: '0.175.0', steer: true, resume: true }], 'audit')).toBeUndefined();
  });

  it('accepts and copies an inline status verdict and required upgrade advice', () => {
    const observed = { id: 'codex', present: true, outcome: 'available', version: 'codex-cli 0.175.1', versionVerdict: BLOCK, steer: true, resume: true };
    expect(parseBrainObservations([observed], 'status')).toEqual([observed]);
    const refused = {
      id: 'claude', present: false, outcome: 'refused', reason: 'version_unsupported',
      unsupportedVersion: UNSUPPORTED,
      upgrade: { state: 'required', installedVersion: '2.1.100', minimumVersion: '2.1.336', command: 'byok-agent brain upgrade claude' },
      steer: true, resume: true,
    };
    expect(parseBrainObservations([refused], 'status')).toEqual([refused]);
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
      { id: 'claude', present: true, outcome: 'available', upgrade: { state: 'available', minimumVersion: '2.1.336', command: 'byok-agent brain upgrade claude' }, steer: true, resume: true },
    ]) expect(parseBrainObservations([value], 'status')).toBeUndefined();
    const unknown = [{ id: 'codex', present: true, outcome: 'available' as const, version: '0.175.0', steer: true, resume: true }];
    expect(parseBrainObservations(unknown, 'status')).toEqual(unknown);
  });

  it('refuses a control status from an earlier daemon that sends the side arrays', () => {
    const brains = [{ id: 'codex', present: true, outcome: 'available' as const, version: '0.175.0', steer: true, resume: true }];
    expect(parseControlStatusBrains({ brains })).toEqual(brains);
    expect(() => parseControlStatusBrains({ brains, brainVersionVerdicts: [{ id: 'codex', versionVerdict: ALLOW }] }))
      .toThrow(ControlStatusShapeUnsupportedError);
  });

  it('rejects a detect result that carries the removed warn state or advisory', () => {
    expect(validateBrainDetectResult({ kind: 'available', versionVerdict: ALLOW })).toEqual({ kind: 'available', versionVerdict: ALLOW });
    expect(() => validateBrainDetectResult({ kind: 'available', versionVerdict: { state: 'warn', minimumVersion: '2.1.336' } })).toThrow();
    expect(() => validateBrainDetectResult({
      kind: 'available', versionVerdict: ALLOW,
      advisory: { reason: 'brain_version_unqualified', qualifiedVersion: '2.1.336' },
    })).toThrow();
  });
});
