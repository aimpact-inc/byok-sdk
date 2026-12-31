import { isDriverHost } from '@byok-sdk/device/internal';
import {
  OpenError,
  type Found,
  type Launch,
  type Runtime,
  type RuntimeObservation,
} from '@byok-sdk/runtime';
import {
  projectRuntimeObservationWithUpgrade,
  validateRuntimeDetectResult,
  type RuntimeDetectResult,
} from '@byok-sdk/runtime/internal';

/** Covers Claude's worst case (10 s version + 25 s auth status, #2468), so a slow login read reports the runtime's own outcome. */
export const RUNTIME_PROBE_TIMEOUT_MS = 35_000;
const MAX_RUNTIME_ID_CHARS = 128;

function boundedSingleLine(value: string, maxChars: number): string {
  return value.replace(/[\r\n\t]/g, ' ').slice(0, maxChars);
}

class RuntimeProbeTimeout extends Error {}

function probeLaunchFor(onlyWithoutAsking: boolean, signal: AbortSignal): Launch {
  return {
    cwd: '',
    scratch: '',
    state: '',
    env: {},
    subscription: false,
    mcpServers: [],
    readOnly: false,
    withoutAsking: onlyWithoutAsking,
    images: false,
    skills: [],
    signal,
  };
}

async function probeWithTimeout(runtime: Runtime, timeoutMs: number): Promise<Found> {
  let timer: NodeJS.Timeout | undefined;
  const controller = new AbortController();
  try {
    const launch = probeLaunchFor(runtime.descriptor().onlyWithoutAsking, controller.signal);
    return await Promise.race([
      runtime.probe(launch),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new RuntimeProbeTimeout());
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Fresh, parallel local observations. The deadline aborts the `AbortSignal`
 * passed via `Launch.signal`; a runtime that ignores it is still observed as
 * `timeout` at the deadline. Never expose arbitrary runtime errors or interpret
 * an old/malformed result as available.
 */
async function detectWithTimeout(
  detect: (signal?: AbortSignal) => Promise<RuntimeDetectResult>,
  timeoutMs: number,
): Promise<RuntimeDetectResult> {
  let timer: NodeJS.Timeout | undefined;
  const controller = new AbortController();
  try {
    return await Promise.race([
      detect(controller.signal),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new RuntimeProbeTimeout());
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function probeRuntimes(
  runtimes: readonly Runtime[],
  options: { timeoutMs?: number } = {},
): Promise<RuntimeObservation[]> {
  const timeoutMs = options.timeoutMs ?? RUNTIME_PROBE_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('runtime probe timeout must be a positive integer');
  }
  return Promise.all(
    runtimes.map(async (runtime): Promise<RuntimeObservation> => {
      if (isDriverHost(runtime)) {
        const descriptor = runtime.driverDescriptor;
        const id = boundedSingleLine(descriptor.id, MAX_RUNTIME_ID_CHARS);
        try {
          const raw = descriptor.platforms !== undefined && !descriptor.platforms.includes(process.platform)
            ? ({ kind: 'refused', reason: 'platform_unsupported' } as const)
            : await detectWithTimeout((signal) => runtime.detect(signal), timeoutMs);
          return projectRuntimeObservationWithUpgrade(descriptor, validateRuntimeDetectResult(raw));
        } catch (error) {
          const outcome = error instanceof RuntimeProbeTimeout ? 'timeout' : 'probe-failed';
          return projectRuntimeObservationWithUpgrade(descriptor, { kind: outcome });
        }
      }
      let id = 'unavailable';
      let steer = false;
      let resume = false;
      try {
        const descriptor = runtime.descriptor();
        id = boundedSingleLine(descriptor.id, MAX_RUNTIME_ID_CHARS);
        steer = descriptor.steer;
        resume = descriptor.resume;
        const found = await probeWithTimeout(runtime, timeoutMs);
        return {
          id,
          present: true,
          outcome: 'available',
          ...(found.version === undefined ? {} : { version: found.version }),
          executablePath: found.executable,
          steer,
          resume,
        };
      } catch (error) {
        if (error instanceof OpenError && error.unavailable !== undefined) {
          switch (error.unavailable.cause) {
            case 'timed_out':
              return { id, present: false, outcome: 'timeout', steer, resume };
            case 'not_installed':
              return { id, present: false, outcome: 'not-found', steer, resume };
            case 'not_executable':
              return { id, present: false, outcome: 'not-executable', steer, resume };
            case 'too_old':
              return { id, present: false, outcome: 'refused', reason: 'version_unsupported', steer, resume };
            case 'unrecognized':
              return { id, present: false, outcome: 'probe-failed', steer, resume };
          }
        }
        return {
          id,
          present: false,
          outcome: error instanceof RuntimeProbeTimeout ? 'timeout' : 'probe-failed',
          steer,
          resume,
        };
      }
    }),
  );
}
