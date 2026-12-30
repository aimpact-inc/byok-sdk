import os from 'node:os';
import path from 'node:path';
import { ClaudeAdapter } from '../adapters/claude/claude-adapter.js';
import { CodexAdapter } from '../adapters/codex/codex-adapter.js';
import { AgyAdapter } from '../adapters/antigravity/agy-adapter.js';
import { DshAdapter } from '../adapters/dsh/dsh-adapter.js';
import { GrokAdapter } from '../adapters/grok/grok-adapter.js';
import { PiAdapter } from '../adapters/pi/pi-adapter.js';
import { buildRuntimeEnvironment, type RuntimeEnvironment } from '../runtime/environment.js';
import {
  OpenError,
  type Found,
  type Launch,
  type Runtime,
  type RuntimeAdapter,
  type RuntimeAdapterDescriptor,
  type RuntimeAdapterPrepareInput,
  type RuntimeAdapterPrepareResult,
  type RuntimeDetectResult,
} from '@byok-sdk/runtime';
import { foundFromDetectResult } from '@byok-sdk/runtime/internal';

/** The built-in adapters a fake can stand in for. */
export type FakeRuntimeAdapterId = 'agy' | 'claude' | 'codex' | 'dsh' | 'grok' | 'pi';

/** What the fake does. It never spawns a process. */
export interface FakeRuntimeAdapterBehavior {
  /** Default: `{ kind: 'available' }`. A function is called on every probe. */
  readonly detect?: RuntimeDetectResult | ((signal?: AbortSignal) => Promise<RuntimeDetectResult>);
  /** Default: a non-retryable reject, so a fake starts nothing the test did not supply. */
  readonly prepare?: (input: RuntimeAdapterPrepareInput) => Promise<RuntimeAdapterPrepareResult>;
  /** Default: the `allowlist` runtime environment, which takes no login-shell snapshot. */
  readonly runtimeEnvironment?: () => Promise<RuntimeEnvironment>;
}

async function fakeKey(): Promise<string> {
  throw new Error('a fake descriptor must never resolve a credential');
}

function realAdapter(id: FakeRuntimeAdapterId): RuntimeAdapter & { toRuntime(): Runtime } {
  switch (id) {
    case 'agy': return new AgyAdapter();
    case 'claude': return new ClaudeAdapter();
    case 'codex': return new CodexAdapter();
    case 'dsh': return new DshAdapter({ home: path.join(os.tmpdir(), 'byok-fake-dsh'), model: { provider: 'deepseek', model: 'deepseek-v4-flash' }, resolveKey: fakeKey });
    case 'grok': return new GrokAdapter();
    case 'pi': return new PiAdapter();
    default: throw new TypeError(`unknown runtime adapter id: ${String(id)}`);
  }
}

/** The real adapter's default descriptor. Construction reads no file and spawns nothing. */
function realDescriptor(id: FakeRuntimeAdapterId): RuntimeAdapterDescriptor {
  return realAdapter(id).descriptor;
}

/** Behavior accepted by {@link fakeRuntime}. */
export interface FakeRuntimeBehavior {
  readonly probe?: Found | ((launch: Launch) => Promise<Found>);
  readonly detect?: RuntimeDetectResult | ((signal?: AbortSignal) => Promise<RuntimeDetectResult>);
  readonly prepare?: (input: RuntimeAdapterPrepareInput) => Promise<RuntimeAdapterPrepareResult>;
  readonly start?: Runtime['start'];
  readonly accountStatus?: Runtime['accountStatus'];
  readonly accountUsage?: Runtime['accountUsage'];
}

/**
 * A Rust-aligned {@link Runtime} double using the real adapter's flat
 * descriptor so capabilities follow the SDK without spawning a process.
 */
export function fakeRuntime(id: FakeRuntimeAdapterId, behavior: FakeRuntimeBehavior = {}): Runtime {
  const descriptor = realAdapter(id).toRuntime().descriptor();
  return Object.freeze({
    descriptor: () => descriptor,
    async probe(launch: Launch): Promise<Found> {
      if (typeof behavior.probe === 'function') return behavior.probe(launch);
      if (behavior.probe !== undefined) return behavior.probe;
      const detected = typeof behavior.detect === 'function' ? await behavior.detect(launch.signal) : behavior.detect ?? { kind: 'available' as const };
      return foundFromDetectResult(descriptor.id, detected, launch.executable ?? `/usr/bin/${id}`);
    },
    async prepare(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> {
      return behavior.prepare === undefined
        ? { kind: 'reject', reason: `fake ${id} runtime has no prepare behavior`, retryable: false }
        : behavior.prepare(input);
    },
    async start(launch: Launch, signal?: AbortSignal) {
      if (behavior.start === undefined) {
        throw OpenError.failed(`fake ${id} runtime has no start behavior`);
      }
      return behavior.start(launch, signal);
    },
    ...(behavior.accountStatus === undefined ? {} : { accountStatus: behavior.accountStatus }),
    ...(behavior.accountUsage === undefined ? {} : { accountUsage: behavior.accountUsage }),
  });
}

/**
 * A runtime adapter double whose descriptor is the real adapter's default
 * descriptor, so its capabilities, selection target and platforms follow the
 * SDK. Only `detect`, `prepare` and `runtimeEnvironment` are the test's.
 */
export function fakeRuntimeAdapter(id: FakeRuntimeAdapterId, behavior: FakeRuntimeAdapterBehavior = {}): RuntimeAdapter {
  const descriptor = realDescriptor(id);
  const { detect, prepare, runtimeEnvironment } = behavior;
  return Object.freeze({
    descriptor,
    runtimeEnvironment: runtimeEnvironment ?? (() => buildRuntimeEnvironment({ base: 'allowlist' })),
    detect: async (signal?: AbortSignal) => typeof detect === 'function' ? detect(signal) : detect ?? { kind: 'available' },
    prepare: async (input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> => prepare === undefined
      ? { kind: 'reject', reason: `fake ${id} adapter has no prepare behavior`, retryable: false }
      : prepare(input),
  });
}

export { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
export { stubRuntimeDescriptor } from '@byok-sdk/runtime/testing';
export {
  type LoginShellSnapshot,
  setLoginShellSnapshotSource,
  setWindowsLogonRegistrySource,
} from '@byok-sdk/platform';
export type { WindowsLogonRegistry } from '@byok-sdk/platform';
