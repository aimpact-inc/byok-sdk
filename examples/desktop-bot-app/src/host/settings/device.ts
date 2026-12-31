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
import { OpenError, type Runtime, type RuntimeObservation } from '@byok-sdk/runtime';
import { BridgeError } from '../../bridge/protocol.ts';
import type { DeviceParams, DeviceView, RuntimeView } from './types.ts';

export type { DeviceParams, DeviceView, RuntimeView };

const SEVERITY: Record<DiagnosticStatus, number> = { pass: 0, warn: 1, fail: 2 };
/** Covers Claude's worst case (10 s version + 25 s auth status), matching the SDK's runtime probe budget. */
const RUNTIME_PROBE_TIMEOUT_MS = 35_000;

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

function projectRuntime(runtime: RuntimeObservation): RuntimeView {
  const minimumVersion = runtime.versionVerdict?.minimumVersion ?? runtime.unsupportedVersion?.requiredVersion;
  return {
    id: runtime.id,
    present: runtime.present,
    outcome: runtime.outcome,
    ...(runtime.reason === undefined ? {} : { reason: runtime.reason }),
    ...(runtime.version === undefined ? {} : { version: runtime.version }),
    ...(runtime.versionVerdict === undefined ? {} : { verdict: runtime.versionVerdict.state }),
    ...(minimumVersion === undefined ? {} : { minimumVersion }),
    ...(runtime.unsupportedVersion === undefined ? {} : { unsupportedVersion: { ...runtime.unsupportedVersion } }),
    ...(runtime.upgrade === undefined ? {} : { upgrade: { ...runtime.upgrade } }),
    ...(runtime.authPresent === undefined ? {} : { authPresent: runtime.authPresent }),
    ...(runtime.executablePath === undefined ? {} : { executablePath: runtime.executablePath }),
    ...(runtime.executableSource === undefined ? {} : { executableSource: runtime.executableSource }),
  };
}

export function deviceView(
  status: DeviceStatus,
  doctor: DiagnosticsSnapshot,
  runtimes: readonly RuntimeObservation[] = status.runtimes,
): DeviceView {
  const worst = doctor.checks.reduce<DiagnosticStatus>((acc, check) => (SEVERITY[check.status] > SEVERITY[acc] ? check.status : acc), 'pass');
  return {
    paired: status.paired,
    ...(status.installation === undefined ? {} : { deviceId: status.installation }),
    lifecycle: status.lifecycle,
    activeTaskCount: status.activeTaskCount,
    pendingTerminalCommits: status.pendingTerminalCommits,
    runtimes: runtimes.map(projectRuntime),
    clockSkew: doctor.clockSkew,
    doctor: { generatedAt: doctor.generatedAt, worst, checks: doctor.checks },
  };
}

async function probeWithTimeout(
  runtime: Runtime,
  timeoutMs: number,
  shutdownSignal: AbortSignal | undefined,
): Promise<RuntimeObservation> {
  const descriptor = runtime.descriptor();
  if (shutdownSignal?.aborted) throw shutdownError();
  let timer: ReturnType<typeof scheduleTimeout> | undefined;
  const controller = new AbortController();
  const onShutdown = () => controller.abort();
  shutdownSignal?.addEventListener('abort', onShutdown, { once: true });
  const base = { id: descriptor.id, steer: descriptor.steer, resume: descriptor.resume };
  const probe = runtime.probe({
    cwd: '', scratch: '', state: '', env: {}, subscription: false, mcpServers: [], readOnly: false,
    withoutAsking: descriptor.onlyWithoutAsking, images: false, skills: [], signal: controller.signal,
  }).then(
    (found): RuntimeObservation => ({
      ...base, present: true, outcome: 'available', executablePath: found.executable,
      ...(found.version === undefined ? {} : { version: found.version }),
    }),
    (error): RuntimeObservation => {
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
        new Promise<RuntimeObservation>((resolve) => {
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
  adapters: readonly Runtime[],
  existing: readonly RuntimeObservation[],
  timeoutMs: number,
  shutdownSignal: AbortSignal | undefined,
): Promise<RuntimeObservation[]> {
  const existingById = new Map(existing.map(runtime => [runtime.id, runtime]));
  const probed = await Promise.all(
    adapters.map(async (adapter): Promise<RuntimeObservation | undefined> => {
      // Pi uses BYOK key profiles on the desktop; keep its existing observation instead of reading standalone Pi auth files.
      if (adapter.descriptor().id === 'pi') return existingById.get('pi');
      return probeWithTimeout(adapter, timeoutMs, shutdownSignal);
    }),
  );
  return probed.filter((runtime): runtime is RuntimeObservation => runtime !== undefined);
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
  adapters: readonly Runtime[],
  options?: DeviceSettingsOptions,
): DeviceSettings {
  const timeoutMs = options?.runtimeProbeTimeoutMs ?? RUNTIME_PROBE_TIMEOUT_MS;
  const shutdownSignal = options?.shutdownSignal;
  return {
    device: async (params?: DeviceParams) => {
      if (params?.checkAuth === true) {
        if (shutdownSignal?.aborted) throw shutdownError();
        const status = daemon.status();
        const [doctor, runtimes] = await raceShutdown(
          Promise.all([
            diagnoseDevice(config, options),
            probeAdapters(adapters, status.runtimes, timeoutMs, shutdownSignal),
          ]),
          shutdownSignal,
        );
        return deviceView(daemon.status(), doctor, runtimes);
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
