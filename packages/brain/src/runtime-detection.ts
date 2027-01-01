import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { BrainUpgradeAdvice } from './runtime-contract/types.js';
import type { BrainUnsupportedVersion } from './runtime/runtime-reader-types.js';
import { BRAIN_IDS, type ExecutionTarget, type BrainId } from './runtime-contract/types.js';
import { SERVICE_ENVIRONMENT_UNAVAILABLE_CODES, type ServiceEnvironmentUnavailableCode } from './service-environment-unavailable.js';
import { BRAIN_DETECTION_FAILURE_KINDS, type BrainAdapterDescriptor, type BrainDetectResult, type BrainDetectionRefusalReason, type BrainExecutableSource, type BrainVersionVerdict } from './types.js';

/** How one restart changed an installed brain's version token (#1103 §2.6). */
export type BrainVersionChangeDirection = 'upgrade' | 'downgrade' | 'changed' | 'unknown';

/** The local, restart-only version comparison; never sent on the wire or into audit. */
export interface BrainVersionChange {
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly direction: BrainVersionChangeDirection;
  readonly observedAt: string;
}

/** Content-free observation of one configured adapter, including unavailable outcomes. */
export interface BrainObservation {
  id: string;
  present: boolean;
  outcome: BrainDetectResult['kind'];
  reason?: BrainDetectionRefusalReason;
  /** With `reason: 'brain_environment_unavailable'`: why the login-shell capture or, on win32, the logon registry read failed. */
  code?: ServiceEnvironmentUnavailableCode;
  version?: string;
  /** Minimum version refusal, for local status and doctor only. */
  unsupportedVersion?: BrainUnsupportedVersion;
  /** Required upgrade advice when detection refused a version below the minimum. */
  upgrade?: BrainUpgradeAdvice;
  /**
   * The effective version policy's verdict (#1103, #2772). Local-only:
   * `Daemon.status()` and control `status` carry it inline; the wire carries
   * only the protocol's `HarnessInfo` fields. Optional: an adapter without a
   * policy has no verdict, and a reader must not infer `allow` from its absence.
   */
  versionVerdict?: BrainVersionVerdict;
  /**
   * #1103 §2.6: this run's comparison with the last stored token. Local-only
   * (status, doctor, startup stderr); never on the wire, in audit or in a
   * support bundle. Absent on a first run, an unchanged version, or an
   * unavailable brain.
   */
  versionChange?: BrainVersionChange;
  /**
   * #1103 O10: the absolute executable detection ran, and who chose it.
   * Local-only (`Daemon.status()`, control `status`, `doctor`); never on the
   * wire, in audit or in a support bundle, because the path can name the local
   * user. Absent when detection did not run an executable it can name: an
   * unavailable brain, a bare command the OS finds on PATH at spawn (source
   * `path` only), or a Pi lane that launches an SDK entry.
   */
  executablePath?: string;
  executableSource?: BrainExecutableSource;
  authPresent?: boolean;
  /** Local-only classification of a confirmed native sign-in. */
  subscriptionAuth?: boolean;
  steer: boolean;
  resume: boolean;
  images?: boolean;
}

/** The daemon and explicit local probes project the same detection authority. */
export function projectBrainObservation(descriptor: BrainAdapterDescriptor, detected: BrainDetectResult): BrainObservation {
  const bounded = (value: string, max: number): string => value.replace(/[\r\n\t]/g, ' ').slice(0, max);
  const verdict = detected.kind === 'available' && detected.versionVerdict !== undefined
    ? Object.freeze(
        detected.versionVerdict.state === 'block'
          ? {
              state: 'block' as const,
              minimumVersion: bounded(detected.versionVerdict.minimumVersion, 256),
              matched: bounded(detected.versionVerdict.matched, 256),
            }
          : {
              state: 'allow' as const,
              minimumVersion: bounded(detected.versionVerdict.minimumVersion, 256),
            },
      )
    : undefined;
  const capabilities = detectedBrainCapabilities(descriptor, detected);
  return {
    id: bounded(descriptor.id, 128),
    present: detected.kind === 'available',
    outcome: detected.kind,
    ...(detected.kind === 'refused' ? { reason: detected.reason } : {}),
    ...(detected.kind === 'refused' && detected.reason === 'version_unsupported' && detected.unsupportedVersion !== undefined
      ? { unsupportedVersion: detected.unsupportedVersion } : {}),
    ...(detected.kind === 'refused' && detected.reason === 'brain_environment_unavailable' ? { code: detected.code } : {}),
    ...(detected.kind === 'available' && detected.version !== undefined ? { version: bounded(detected.version, 256) } : {}),
    ...(verdict === undefined ? {} : { versionVerdict: verdict }),
    ...(detected.kind === 'available' && detected.executablePath !== undefined ? { executablePath: detected.executablePath } : {}),
    ...(detected.kind === 'available' && detected.executableSource !== undefined ? { executableSource: detected.executableSource } : {}),
    ...(detected.kind === 'available' && detected.authPresent !== undefined ? { authPresent: detected.authPresent } : {}),
    ...(detected.kind === 'available' && detected.subscriptionAuth !== undefined ? { subscriptionAuth: detected.subscriptionAuth } : {}),
    steer: capabilities.steer,
    resume: capabilities.resume,
    ...(capabilities.images === undefined ? {} : { images: capabilities.images }),
  };
}

/** Keys of the redacted audit observation; see `DaemonRecord` `brains-detected`. */
const AUDIT_OBSERVATION_KEYS: readonly string[] = Object.freeze(['id', 'present', 'outcome', 'reason', 'code', 'version', 'authPresent', 'steer', 'resume', 'images']);
/** Live status adds the local-only evidence audit never holds. */
const STATUS_OBSERVATION_KEYS: readonly string[] = Object.freeze([...AUDIT_OBSERVATION_KEYS, 'subscriptionAuth', 'versionVerdict', 'versionChange', 'executablePath', 'executableSource', 'unsupportedVersion', 'upgrade']);

/** Side arrays an earlier daemon's control `status` sent beside `brains[]`. */
const REMOVED_STATUS_SIDE_ARRAYS: readonly string[] = Object.freeze(['brainVersionVerdicts', 'brainVersionChanges', 'brainExecutables']);

/** A control `status` from an earlier daemon release; its brain evidence is refused, not dropped. */
export class ControlStatusShapeUnsupportedError extends Error {
  constructor(readonly fields: readonly string[]) {
    super(`daemon status carries ${fields.join(', ')} from an earlier release; run status and doctor from the daemon's release`);
    this.name = 'ControlStatusShapeUnsupportedError';
  }
}

/** The brains of a control `status` result. */
export function parseControlStatusBrains(status: { readonly brains?: unknown; readonly brainVersionVerdicts?: unknown; readonly brainVersionChanges?: unknown; readonly brainExecutables?: unknown }): BrainObservation[] | undefined {
  const removed = REMOVED_STATUS_SIDE_ARRAYS.filter((key) => Object.hasOwn(status, key));
  if (removed.length > 0) throw new ControlStatusShapeUnsupportedError(removed);
  return parseBrainObservations(status.brains, 'status');
}

/**
 * Reject unreadable observations; never infer availability from another
 * discovery shape. `audit` reads the redacted `brains-detected` record;
 * `status` reads the control `status` result, which carries the verdict,
 * restart comparison and executable inline.
 */
export function parseBrainObservations(value: unknown, source: 'audit' | 'status'): BrainObservation[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const allowed = source === 'audit' ? AUDIT_OBSERVATION_KEYS : STATUS_OBSERVATION_KEYS;
  const observations: BrainObservation[] = [];
  for (const raw of value) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const r = raw as Record<string, unknown>;
    if (Object.keys(r).some(key => !allowed.includes(key))
      || typeof r.id !== 'string' || r.id.length === 0 || r.id.length > 128 || /[\r\n\t]/.test(r.id)
      || typeof r.steer !== 'boolean' || typeof r.resume !== 'boolean'
      || (r.images !== undefined && typeof r.images !== 'boolean')
      || r.present !== (r.outcome === 'available')
      || (r.version !== undefined && (typeof r.version !== 'string' || r.version.length > 256 || /[\r\n\t]/.test(r.version)))
      || (r.versionChange !== undefined && !isVersionChange(r.versionChange))) return undefined;
    let detected: BrainDetectResult;
    try {
      detected = validateBrainDetectResult({
        kind: r.outcome,
        ...(r.reason === undefined ? {} : { reason: r.reason }),
        ...(r.unsupportedVersion === undefined ? {} : { unsupportedVersion: r.unsupportedVersion }),
        ...(r.code === undefined ? {} : { code: r.code }),
        ...(r.version === undefined ? {} : { version: r.version }),
        ...(r.authPresent === undefined ? {} : { authPresent: r.authPresent }),
        ...(r.subscriptionAuth === undefined ? {} : { subscriptionAuth: r.subscriptionAuth }),
        ...(r.versionVerdict === undefined ? {} : { versionVerdict: r.versionVerdict }),
        ...(r.executablePath === undefined ? {} : { executablePath: r.executablePath }),
        ...(r.executableSource === undefined ? {} : { executableSource: r.executableSource }),
      });
    } catch { return undefined; }
    const verdict = detected.kind === 'available' ? detected.versionVerdict : undefined;
    if (r.upgrade !== undefined && !isBrainUpgradeAdvice(r.upgrade)) return undefined;
    const change = r.versionChange as BrainVersionChange | undefined;
    // SAFETY: the preceding checks validate every allowed observation field.
    observations.push({
      ...r,
      ...(verdict === undefined ? {} : { versionVerdict: verdict }),
      ...(change === undefined ? {} : {
        versionChange: Object.freeze({
          fromVersion: change.fromVersion,
          toVersion: change.toVersion,
          direction: change.direction,
          observedAt: change.observedAt,
        }),
      }),
    } as unknown as BrainObservation);
  }
  return observations;
}

const REFUSAL_REASONS: readonly BrainDetectionRefusalReason[] = Object.freeze(['app_server_unavailable', 'acp_unavailable', 'platform_unsupported', 'agent_user_context_unavailable', 'version_unsupported']);
const ENVIRONMENT_CODES: readonly string[] = SERVICE_ENVIRONMENT_UNAVAILABLE_CODES;
const MAX_VERSION_CHARS = 256;
const MAX_EXECUTABLE_PATH_CHARS = 4096;
const EXECUTABLE_SOURCES: readonly string[] = Object.freeze(['config', 'path', 'env', 'managed'] satisfies BrainExecutableSource[]);

/** Both optional; a path must be absolute, printable and explained by a source. */
function isExecutableFields(executablePath: unknown, executableSource: unknown): boolean {
  if (executableSource !== undefined && !EXECUTABLE_SOURCES.includes(executableSource as string)) return false;
  if (executablePath === undefined) return true;
  return executableSource !== undefined && typeof executablePath === 'string'
    && executablePath.length > 0 && executablePath.length <= MAX_EXECUTABLE_PATH_CHARS
    && !/[\u0000-\u001f\u007f]/.test(executablePath) && path.isAbsolute(executablePath);
}

function isVersionText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_VERSION_CHARS;
}

function isBrainUpgradeAdvice(value: unknown): value is BrainUpgradeAdvice {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const advice = value as Record<string, unknown>;
  return Object.keys(advice).every(key => ['state', 'installedVersion', 'minimumVersion', 'command'].includes(key))
    && advice.state === 'required'
    && isVersionText(advice.minimumVersion)
    && (advice.installedVersion === undefined || isVersionText(advice.installedVersion))
    && isVersionText(advice.command) && !/[\r\n\0]/u.test(advice.command);
}

function isVersionChange(value: unknown): value is BrainVersionChange {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const change = value as Record<string, unknown>;
  if (Object.keys(change).some((key) => !['fromVersion', 'toVersion', 'direction', 'observedAt'].includes(key))) return false;
  if (!isVersionText(change.fromVersion) || !isVersionText(change.toVersion)) return false;
  if (change.direction !== 'upgrade' && change.direction !== 'downgrade'
    && change.direction !== 'changed' && change.direction !== 'unknown') return false;
  return typeof change.observedAt === 'string' && change.observedAt.length > 0
    && change.observedAt.length <= 64 && !Number.isNaN(Date.parse(change.observedAt));
}

function isVersionVerdict(value: unknown): value is BrainVersionVerdict {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const verdict = value as Record<string, unknown>;
  if (Object.keys(verdict).some((key) => !['state', 'minimumVersion', 'matched'].includes(key))) return false;
  if (verdict.state !== 'allow' && verdict.state !== 'block') return false;
  if (!isVersionText(verdict.minimumVersion)) return false;
  if (verdict.state === 'allow') return verdict.matched === undefined;
  return isVersionText(verdict.matched);
}

/** Reject legacy/mixed authoring shapes; copy only validated, known facts. */
export function detectedBrainCapabilities(descriptor: BrainAdapterDescriptor, detected: BrainDetectResult) {
  return detected.kind === 'available' && detected.sessionCapabilities !== undefined
    ? { ...descriptor.capabilities, ...detected.sessionCapabilities }
    : descriptor.capabilities;
}

/**
 * Launch data an adapter verified while producing one `available` observation,
 * keyed by that observation object. Only the adapter that bound it can read
 * it, and only once, so a forged, copied or reused `detected` never skips a
 * probe and one observation serves one `prepare()`.
 */
const verifiedDetections = new WeakMap<object, { readonly adapter: object; readonly payload: unknown }>();

/** Binds `payload` (the exact command or invocation the probe ran) to an `available` observation. Returns `result`. */
export function bindVerifiedDetection<R extends BrainDetectResult>(adapter: object, result: R, payload: unknown): R {
  if (result.kind === 'available') verifiedDetections.set(result, { adapter, payload });
  return result;
}

/** The payload `adapter` bound to this observation, consumed on read; `undefined` for any other observation. */
export function takeVerifiedDetection<T>(adapter: object, result: BrainDetectResult | undefined): T | undefined {
  if (result === undefined || result.kind !== 'available') return undefined;
  const entry = verifiedDetections.get(result);
  if (entry === undefined || entry.adapter !== adapter) return undefined;
  verifiedDetections.delete(result);
  return entry.payload as T;
}

export function validateBrainDetectResult(value: unknown): BrainDetectResult {
  const result = validateBrainDetectResultShape(value);
  // The validated copy carries the binding of the observation it copies.
  const entry = verifiedDetections.get(value as object);
  if (entry !== undefined && result !== value) {
    verifiedDetections.delete(value as object);
    verifiedDetections.set(result, entry);
  }
  return result;
}

function validateBrainDetectResultShape(value: unknown): BrainDetectResult {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('invalid brain detection result');
  }
  const result = value as Record<string, unknown>;
  if (!Object.hasOwn(result, 'kind')) throw new TypeError('invalid brain detection result');
  const { kind, version, rawVersion, authPresent, subscriptionAuth, versionVerdict, executablePath, executableSource, sessionCapabilities } = result;
  if (kind === 'available') {
    if (Object.keys(result).some((key) => !['kind', 'version', 'rawVersion', 'authPresent', 'subscriptionAuth', 'versionVerdict', 'executablePath', 'executableSource', 'sessionCapabilities'].includes(key))
      || (sessionCapabilities !== undefined && (sessionCapabilities === null || typeof sessionCapabilities !== 'object'
        || Array.isArray(sessionCapabilities) || Object.entries(sessionCapabilities).some(([key, flag]) =>
          (key !== 'steer' && key !== 'images') || typeof flag !== 'boolean')))
      || !isExecutableFields(executablePath, executableSource)
      || (version !== undefined && typeof version !== 'string')
      || (rawVersion !== undefined && typeof rawVersion !== 'string')
      || (authPresent !== undefined && typeof authPresent !== 'boolean')
      || (subscriptionAuth !== undefined && (authPresent !== true || typeof subscriptionAuth !== 'boolean'))
      || (versionVerdict !== undefined && !isVersionVerdict(versionVerdict))) {
      throw new TypeError('invalid brain detection result');
    }
    const verdict = versionVerdict as BrainVersionVerdict | undefined;
    return Object.freeze({
      kind,
      ...(version === undefined ? {} : { version }),
      ...(rawVersion === undefined ? {} : { rawVersion }),
      ...(sessionCapabilities === undefined ? {} : { sessionCapabilities: Object.freeze({ ...sessionCapabilities }) }),
      ...(authPresent === undefined ? {} : { authPresent }),
      ...(subscriptionAuth === undefined ? {} : { subscriptionAuth }),
      ...(executablePath === undefined ? {} : { executablePath: executablePath as string }),
      ...(executableSource === undefined ? {} : { executableSource: executableSource as BrainExecutableSource }),
      ...(verdict === undefined ? {} : {
        versionVerdict: Object.freeze(
          verdict.state === 'block'
            ? { state: 'block' as const, minimumVersion: verdict.minimumVersion, matched: verdict.matched }
            : { state: 'allow' as const, minimumVersion: verdict.minimumVersion },
        ),
      }),
    });
  }
  if (kind === 'refused' && result.reason === 'brain_environment_unavailable') {
    if (Object.keys(result).length !== 3 || !ENVIRONMENT_CODES.includes(result.code as string)) throw new TypeError('invalid brain detection result');
    return Object.freeze({ kind, reason: 'brain_environment_unavailable', code: result.code as ServiceEnvironmentUnavailableCode });
  }
  if (kind === 'refused' && result.reason === 'version_unsupported' && result.unsupportedVersion !== undefined) {
    const fields = result.unsupportedVersion as Partial<BrainUnsupportedVersion> | null;
    if (Object.keys(result).length !== 3 || !fields || typeof fields !== 'object'
      || Object.keys(fields).some(key => key !== 'installedVersion' && key !== 'requiredVersion')
      || !isVersionText(fields.requiredVersion) || (fields.installedVersion !== undefined && !isVersionText(fields.installedVersion))) {
      throw new TypeError('invalid brain detection result');
    }
    return Object.freeze({ kind, reason: 'version_unsupported', unsupportedVersion: Object.freeze({ requiredVersion: fields.requiredVersion,
      ...(fields.installedVersion === undefined ? {} : { installedVersion: fields.installedVersion }) }) });
  }
  if (kind === 'refused') {
    if (Object.keys(result).length !== 2 || !Object.hasOwn(result, 'reason')
      || !REFUSAL_REASONS.includes(result.reason as BrainDetectionRefusalReason)) throw new TypeError('invalid brain detection result');
    return Object.freeze({ kind, reason: result.reason as Exclude<BrainDetectionRefusalReason, 'brain_environment_unavailable'> });
  }
  if (BRAIN_DETECTION_FAILURE_KINDS.some((candidate) => candidate === kind)
    && Object.keys(result).every((key) => key === 'kind')) {
    return Object.freeze({ kind: kind as Exclude<typeof BRAIN_DETECTION_FAILURE_KINDS[number], 'refused'> });
  }
  throw new TypeError('invalid brain detection result');
}

type AdmissionDetect = (signal?: AbortSignal) => Promise<BrainDetectResult>;
type AdmissionHost = {
  readonly detect: AdmissionDetect;
  readonly driverDescriptor?: { readonly platforms?: readonly NodeJS.Platform[] };
};
const admissionDetects = new WeakMap<object, { readonly protoDetect: AdmissionDetect; readonly detect: AdmissionDetect }>();

/**
 * A built-in adapter's detection for task admission, which never reads
 * `authPresent` (#2468): it skips the login probe, so one offer runs the slow
 * login read only once, at launch.
 */
export function registerAdmissionDetect(adapter: object, protoDetect: AdmissionDetect, detect: AdmissionDetect): void {
  admissionDetects.set(adapter, { protoDetect, detect });
}

/** Runs admission detection, refusing platforms outside `adapter.driverDescriptor?.platforms`. */
export async function observeAdmissionDetection(adapter: AdmissionHost, signal?: AbortSignal): Promise<BrainDetectResult> {
  const entry = admissionDetects.get(adapter);
  const detect = entry !== undefined && adapter.detect === entry.protoDetect ? entry.detect : (s?: AbortSignal) => adapter.detect(s);
  const platforms = adapter.driverDescriptor?.platforms;
  if (platforms !== undefined && !platforms.includes(process.platform)) {
    return validateBrainDetectResult({ kind: 'refused', reason: 'platform_unsupported' });
  }
  return validateBrainDetectResult(await detect(signal));
}

/** Whether `id` is a frozen wire brain id. Every other adapter id is selected by a `harness` target. */
export function isWireBrainId(id: string): id is BrainId {
  return (BRAIN_IDS as readonly string[]).includes(id);
}

/** Explicitly request an adapter's device-owned configuration. */
export function taskBrainTarget(descriptor: Pick<BrainAdapterDescriptor, 'id'>): Extract<ExecutionTarget, { lane: 'harness' }> {
  return { lane: 'harness', harnessId: descriptor.id, selection: { mode: 'device-default' } };
}
