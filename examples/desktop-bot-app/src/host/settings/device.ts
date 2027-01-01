import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as scheduleTimeout, clearTimeout as cancelTimeout } from 'node:timers';
import {
  type DiagnoseDeviceOptions,
  type DiagnosticStatus,
  type DiagnosticsSnapshot,
  diagnoseDevice,
  exportDeviceSupportBundle,
} from '@byok-sdk/cli';
import type { DeviceEngineOptions, DeviceStatus, OpenedDevice } from '@byok-sdk/device';
import { ensureSecureDir } from '@byok-sdk/platform';
import { OpenError, type Brain, type BrainObservation } from '@byok-sdk/brain';
import { BridgeError } from '../../bridge/protocol.ts';
import type { DeviceParams, DeviceView, BrainView } from './types.ts';

export type { DeviceParams, DeviceView, BrainView };

const SEVERITY: Record<DiagnosticStatus, number> = { pass: 0, warn: 1, fail: 2 };
/** Covers Claude's worst case (10 s version + 25 s auth status), matching the SDK's brain probe budget. */
const BRAIN_PROBE_TIMEOUT_MS = 35_000;

const shutdownError = () => new BridgeError('method_failed', 'Host is shutting down');

function raceShutdown<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(shutdownError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(shutdownError());
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function projectBrain(brain: BrainObservation): BrainView {
  const minimumVersion = brain.versionVerdict?.minimumVersion ?? brain.unsupportedVersion?.requiredVersion;
  return {
    id: brain.id,
    present: brain.present,
    outcome: brain.outcome,
    ...(brain.reason === undefined ? {} : { reason: brain.reason }),
    ...(brain.version === undefined ? {} : { version: brain.version }),
    ...(brain.versionVerdict === undefined ? {} : { verdict: brain.versionVerdict.state }),
    ...(minimumVersion === undefined ? {} : { minimumVersion }),
    ...(brain.unsupportedVersion === undefined ? {} : { unsupportedVersion: { ...brain.unsupportedVersion } }),
    ...(brain.upgrade === undefined ? {} : { upgrade: { ...brain.upgrade } }),
    ...(brain.authPresent === undefined ? {} : { authPresent: brain.authPresent }),
    ...(brain.executablePath === undefined ? {} : { executablePath: brain.executablePath }),
    ...(brain.executableSource === undefined ? {} : { executableSource: brain.executableSource }),
  };
}

export function deviceView(
  status: DeviceStatus,
  doctor: DiagnosticsSnapshot,
  brains: readonly BrainObservation[] = status.brains,
): DeviceView {
  const worst = doctor.checks.reduce<DiagnosticStatus>((acc, check) => (SEVERITY[check.status] > SEVERITY[acc] ? check.status : acc), 'pass');
  return {
    paired: status.paired,
    ...(status.installation === undefined ? {} : { deviceId: status.installation }),
    lifecycle: status.lifecycle,
    activeTaskCount: status.activeTaskCount,
    pendingTerminalCommits: status.pendingTerminalCommits,
    brains: brains.map(projectBrain),
    clockSkew: doctor.clockSkew,
    doctor: { generatedAt: doctor.generatedAt, worst, checks: doctor.checks },
  };
}

async function probeWithTimeout(
  brain: Brain,
  timeoutMs: number,
  shutdownSignal: AbortSignal | undefined,
): Promise<BrainObservation> {
  const descriptor = brain.descriptor();
  if (shutdownSignal?.aborted) throw shutdownError();
  let timer: ReturnType<typeof scheduleTimeout> | undefined;
  const controller = new AbortController();
  const onShutdown = () => controller.abort();
  shutdownSignal?.addEventListener('abort', onShutdown, { once: true });
  const base = { id: descriptor.id, steer: descriptor.steer, resume: descriptor.resume };
  const probe = brain.probe({
    cwd: '', scratch: '', state: '', env: {}, subscription: false, mcpServers: [], readOnly: false,
    withoutAsking: descriptor.onlyWithoutAsking, images: false, skills: [], signal: controller.signal,
  }).then(
    (found): BrainObservation => ({
      ...base, present: true, outcome: 'available', executablePath: found.executable,
      ...(found.version === undefined ? {} : { version: found.version }),
    }),
    (error): BrainObservation => {
      if (error instanceof OpenError && error.unavailable !== undefined) {
        const outcome = error.unavailable.cause === 'timed_out' ? 'timeout'
          : error.unavailable.cause === 'not_installed' ? 'not-found'
          : error.unavailable.cause === 'not_executable' ? 'not-executable'
          : error.unavailable.cause === 'too_old' ? 'refused'
          : 'probe-failed';
        return { ...base, present: false, outcome, ...(outcome === 'refused' ? { reason: 'version_unsupported' as const } : {}) };
      }
      return { ...base, present: false, outcome: controller.signal.aborted ? 'timeout' : 'probe-failed' };
    },
  );
  try {
    return await raceShutdown(
      Promise.race([
        probe,
        new Promise<BrainObservation>((resolve) => {
          timer = scheduleTimeout(() => {
            controller.abort();
            resolve({ ...base, present: false, outcome: 'timeout' });
          }, timeoutMs);
          timer.unref();
        }),
      ]),
      shutdownSignal,
    );
  } finally {
    if (timer !== undefined) cancelTimeout(timer);
    shutdownSignal?.removeEventListener('abort', onShutdown);
  }
}

async function probeAdapters(
  adapters: readonly Brain[],
  existing: readonly BrainObservation[],
  timeoutMs: number,
  shutdownSignal: AbortSignal | undefined,
): Promise<BrainObservation[]> {
  const existingById = new Map(existing.map(brain => [brain.id, brain]));
  const probed = await Promise.all(
    adapters.map(async (adapter): Promise<BrainObservation | undefined> => {
      // Pi uses BYOK key profiles on the desktop; keep its existing observation instead of reading standalone Pi auth files.
      if (adapter.descriptor().id === 'pi') return existingById.get('pi');
      return probeWithTimeout(adapter, timeoutMs, shutdownSignal);
    }),
  );
  return probed.filter((brain): brain is BrainObservation => brain !== undefined);
}

/** The Host's device-page read. `config` is the DeviceEngineOptions the Host composed its device from. */
export interface DeviceSettings {
  device(params?: DeviceParams): Promise<DeviceView>;
}

export interface DeviceSettingsOptions extends DiagnoseDeviceOptions {
  readonly shutdownSignal?: AbortSignal;
}

export function deviceSettings(
  daemon: OpenedDevice,
  config: DeviceEngineOptions,
  adapters: readonly Brain[],
  options?: DeviceSettingsOptions,
): DeviceSettings {
  const timeoutMs = options?.brainProbeTimeoutMs ?? BRAIN_PROBE_TIMEOUT_MS;
  const shutdownSignal = options?.shutdownSignal;
  return {
    device: async (params?: DeviceParams) => {
      if (params?.checkAuth === true) {
        if (shutdownSignal?.aborted) throw shutdownError();
        const status = daemon.status();
        const [doctor, brains] = await raceShutdown(
          Promise.all([
            diagnoseDevice(config, options),
            probeAdapters(adapters, status.brains, timeoutMs, shutdownSignal),
          ]),
          shutdownSignal,
        );
        return deviceView(daemon.status(), doctor, brains);
      }
      return deviceView(daemon.status(), await diagnoseDevice(config, options));
    },
  };
}

/** The Host's own state in a problem report: what the stopped screen no longer shows (its reason and store check). */
export type ReportHostState =
  | { readonly state: 'running' }
  | { readonly state: 'stopped'; readonly reason: string; readonly storeRefused: boolean };

/** Where Export problem report put its file: `inReports` when it went to the reports folder (the user's Downloads). */
export interface ProblemReport {
  readonly path: string;
  readonly inReports: boolean;
}

/**
 * Export problem report (`settings.exportDiagnostics`): the SDK's allowlisted support bundle for `config` with the
 * Host's own state beside it, in one new file. It goes to `reportsDir` (the user's Downloads) when that folder exists,
 * so people can find it and send it, else to `<hostStorageRoot>/host/diagnostics`; the renderer never names the path.
 * A running Host passes its daemon's config, a stopped one the config it would have run with and why it stopped.
 */
export async function exportDiagnostics(
  hostStorageRoot: string, config: DeviceEngineOptions, report: { readonly reportsDir?: string | undefined; readonly host: ReportHostState },
): Promise<ProblemReport> {
  const fallback = path.join(hostStorageRoot, 'host', 'diagnostics');
  await mkdir(fallback, { recursive: true, mode: 0o700 });
  const inReports = report.reportsDir !== undefined && await isDirectory(report.reportsDir);
  const directory = inReports ? report.reportsDir! : fallback;
  const stamp = new Date().toISOString().replaceAll(':', '-');
  const file = path.join(directory, `${config.productName}-problem-report-${stamp}.json`);
  // As the SDK's writeSupportBundle does: harden an EMPTY private folder first, write inside it (a file created there
  // inherits its restrictive DACL on Windows, so no other local user can open it, even in a shared Downloads), then
  // link the finished report into place.
  const privateDir = path.join(directory, `.${path.basename(file)}.${process.pid}.${randomUUID()}.private`);
  try {
    await mkdir(privateDir, { mode: 0o700 });
    await ensureSecureDir(privateDir);
    const bundleFile = path.join(privateDir, 'support-bundle.json');
    await exportDeviceSupportBundle(config, { outputPath: bundleFile });
    const supportBundle: unknown = JSON.parse(await readFile(bundleFile, 'utf8'));
    const staged = path.join(privateDir, 'report.json');
    const body = { generatedAt: new Date().toISOString(), host: report.host, supportBundle };
    await writeFile(staged, `${JSON.stringify(body, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await link(staged, file);
  } finally {
    await rm(privateDir, { recursive: true, force: true }).catch(() => undefined);
  }
  return { path: file, inReports };
}

async function isDirectory(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory();
  } catch {
    return false;
  }
}
