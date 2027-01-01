import os from 'node:os';
import path from 'node:path';
import { ClaudeAdapter } from '../adapters/claude/claude-adapter.js';
import { CodexAdapter } from '../adapters/codex/codex-adapter.js';
import { AgyAdapter } from '../adapters/antigravity/agy-adapter.js';
import { DshAdapter } from '../adapters/dsh/dsh-adapter.js';
import { GrokAdapter } from '../adapters/grok/grok-adapter.js';
import { PiAdapter } from '../adapters/pi/pi-adapter.js';
import { foundFromDetectResult, type DriverDetectResult } from '../adapters/runtime-session.js';
import {
  OpenError,
  type Found,
  type Launch,
  type Brain,
  type BrainAdapterPrepareInput,
  type BrainAdapterPrepareResult,
} from '@byok-sdk/brain';

/** The built-in brains a fake can stand in for. */
export type FakeBrainId = 'agy' | 'claude' | 'codex' | 'dsh' | 'grok' | 'pi';

async function fakeKey(): Promise<string> {
  throw new Error('a fake descriptor must never resolve a credential');
}

function realBrain(id: FakeBrainId): Brain {
  switch (id) {
    case 'agy': return new AgyAdapter();
    case 'claude': return new ClaudeAdapter();
    case 'codex': return new CodexAdapter();
    case 'dsh': return new DshAdapter({ home: path.join(os.tmpdir(), 'byok-fake-dsh'), model: { provider: 'deepseek', model: 'deepseek-v4-flash' }, resolveKey: fakeKey });
    case 'grok': return new GrokAdapter();
    case 'pi': return new PiAdapter();
    default: throw new TypeError(`unknown brain id: ${String(id)}`);
  }
}

/** Behavior accepted by {@link fakeBrain}. */
export interface FakeBrainBehavior {
  readonly probe?: Found | ((launch: Launch) => Promise<Found>);
  readonly detect?: DriverDetectResult | ((signal?: AbortSignal) => Promise<DriverDetectResult>);
  readonly prepare?: (input: BrainAdapterPrepareInput) => Promise<BrainAdapterPrepareResult>;
  readonly start?: Brain['start'];
  readonly accountStatus?: Brain['accountStatus'];
  readonly accountUsage?: Brain['accountUsage'];
}

/**
 * A Rust-aligned {@link Brain} double using the real adapter's flat
 * descriptor so capabilities follow the SDK without spawning a process.
 */
export function fakeBrain(id: FakeBrainId, behavior: FakeBrainBehavior = {}): Brain {
  const descriptor = realBrain(id).descriptor();
  return Object.freeze({
    descriptor: () => descriptor,
    async probe(launch: Launch): Promise<Found> {
      if (typeof behavior.probe === 'function') return behavior.probe(launch);
      if (behavior.probe !== undefined) return behavior.probe;
      const detected = typeof behavior.detect === 'function' ? await behavior.detect(launch.signal) : behavior.detect ?? { kind: 'available' as const };
      return foundFromDetectResult(descriptor.id, detected, launch.executable ?? `/usr/bin/${id}`);
    },
    async prepare(input: BrainAdapterPrepareInput): Promise<BrainAdapterPrepareResult> {
      return behavior.prepare === undefined
        ? { kind: 'reject', reason: `fake ${id} brain has no prepare behavior`, retryable: false }
        : behavior.prepare(input);
    },
    async start(launch: Launch, signal?: AbortSignal) {
      if (behavior.start === undefined) {
        throw OpenError.failed(`fake ${id} brain has no start behavior`);
      }
      return behavior.start(launch, signal);
    },
    ...(behavior.accountStatus === undefined ? {} : { accountStatus: behavior.accountStatus }),
    ...(behavior.accountUsage === undefined ? {} : { accountUsage: behavior.accountUsage }),
  });
}

export { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
export { stubBrainDescriptor } from '@byok-sdk/brain/testing';
export {
  type LoginShellSnapshot,
  setLoginShellSnapshotSource,
  setWindowsLogonRegistrySource,
} from '@byok-sdk/platform';
export type { WindowsLogonRegistry } from '@byok-sdk/platform';
