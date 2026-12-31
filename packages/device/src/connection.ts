import type {
  Envelope,
  EventsPollResponse,
  HarnessInfo,
  MessagesSendRequestSchema,
  MessagesSendResponse,
  RuntimeUnavailableEntry,
} from '@byok-sdk/wire';
import type { z } from 'zod';
import {
  DaemonHaltError,
  type DaemonHaltReason,
  type DaemonLifecycle,
} from './daemon/daemon-lifecycle.js';
import type { Identity, Installation } from './identity.js';
import type { Scan } from './runtimes.js';
import { CAPABILITIES, SEALED_CAPABILITY } from './tasks.js';

export type MessagesSendRequest = z.infer<typeof MessagesSendRequestSchema>;

export interface EventsPollQuery {
  readonly afterSeq?: number;
  readonly limit?: number;
  readonly waitMs?: number;
}

export type Halt =
  | { readonly kind: 'cursor_too_old' }
  | { readonly kind: 'hello_refused'; readonly reason: string }
  | { readonly kind: 'identity'; readonly reason: string }
  | { readonly kind: 'revoked' };

export class HaltError extends Error {
  readonly halt: Halt;
  readonly reason: DaemonHaltReason;

  constructor(halt: Halt, reason: DaemonHaltReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'HaltError';
    this.halt = halt;
    this.reason = reason;
  }
}

export type Lost =
  | { readonly kind: 'unavailable'; readonly reason: string; readonly retryAfterMs?: number }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'halt'; readonly halt: Halt };

export interface Transport {
  connect(cursor: number): Promise<void>;
  events(query: EventsPollQuery): Promise<EventsPollResponse>;
  messages(request: MessagesSendRequest): Promise<MessagesSendResponse>;
}

export interface Receiver {
  receive(envelope: Envelope): Promise<void>;
}

export interface Introduction {
  readonly capabilities: readonly string[];
  readonly clientVersion?: string;
  readonly harnesses: readonly HarnessInfo[];
  readonly runtimeUnavailable?: readonly RuntimeUnavailableEntry[];
  readonly configuredToolsets?: readonly string[];
}

export function createIntroduction(
  clientVersion: string | undefined,
  scan: Scan,
  options: {
    readonly capabilities?: readonly string[];
    readonly configuredToolsets?: readonly string[];
  } = {},
): Introduction {
  const capabilities = (options.capabilities ?? CAPABILITIES).filter((c) => c !== SEALED_CAPABILITY);
  const harnesses: HarnessInfo[] = [];
  const runtimeUnavailable: RuntimeUnavailableEntry[] = [];
  for (const entry of scan.entries) {
    if (entry.found !== undefined) {
      harnesses.push({
        id: entry.id,
        ...(entry.found.version === undefined ? {} : { version: entry.found.version }),
        capabilities: {
          resume: entry.descriptor.resume,
          steer: entry.descriptor.steer,
          approvalInteractive: entry.descriptor.toolGate,
          mcpToolsets: entry.descriptor.mcpServers,
          images: entry.descriptor.images,
          skills: entry.descriptor.skills,
          selectionModes: entry.descriptor.subscription
            ? ['subscription']
            : entry.descriptor.provider
              ? ['byok-profile']
              : ['device-default'],
          effort: entry.descriptor.effort,
        },
      });
    } else if (entry.unavailable !== undefined) {
      runtimeUnavailable.push({
        id: entry.id,
        cause: entry.unavailable === 'too_old'
          ? 'version_too_old'
          : entry.unavailable === 'not_installed'
            ? 'not_found'
            : entry.unavailable === 'not_executable'
              ? 'not_executable'
              : entry.unavailable === 'timed_out'
                ? 'timeout'
                : 'unrecognized',
        retryable: entry.unavailable === 'timed_out',
        ...(entry.reason === undefined ? {} : { reason: entry.reason }),
      } as RuntimeUnavailableEntry);
    }
  }
  return {
    capabilities,
    ...(clientVersion === undefined ? {} : { clientVersion }),
    harnesses,
    ...(runtimeUnavailable.length === 0 ? {} : { runtimeUnavailable }),
    ...(options.configuredToolsets === undefined ? {} : { configuredToolsets: options.configuredToolsets }),
  };
}

export function haltFromReason(reason: DaemonHaltReason, detail?: string): Halt {
  if (reason === 'device_revoked') return { kind: 'revoked' };
  if (reason === 'replay_cursor_too_old') return { kind: 'cursor_too_old' };
  if (reason === 'protocol_negotiation_failed' || reason === 'handshake_rejected') {
    return { kind: 'hello_refused', reason: detail ?? reason };
  }
  return { kind: 'identity', reason: detail ?? reason };
}

export class HttpTransport {
  readonly #identity: Identity;
  #introduction: Introduction;

  constructor(identity: Identity, introduction: Introduction) {
    this.#identity = identity;
    this.#introduction = introduction;
  }

  get identity(): Identity {
    return this.#identity;
  }

  get introduction(): Introduction {
    return this.#introduction;
  }

  introduce(introduction: Introduction): void {
    this.#introduction = introduction;
  }

  installation(): Installation | undefined {
    return this.#identity.installation();
  }
}

export interface ConnectionLifecycleSource {
  lifecycle(): DaemonLifecycle;
  start(): Promise<void>;
  whenOpen(options: { readonly signal: AbortSignal }): Promise<void>;
  stop(): Promise<void>;
  onTrouble(listener: (message: string) => void): () => void;
}

/**
 * Rust-aligned `Connection` facade (`open`, `run`, `trouble`) over the device's
 * 0.57.1 mailbox/reconnect engine.
 */
export class Connection {
  readonly #source: ConnectionLifecycleSource;
  #trouble = '';
  readonly #listeners = new Set<(message: string) => void>();

  private constructor(source: ConnectionLifecycleSource) {
    this.#source = source;
    source.onTrouble((message) => {
      this.#trouble = message;
      for (const listener of this.#listeners) {
        try { listener(message); } catch { /* observers cannot break connection */ }
      }
    });
  }

  static open(source: ConnectionLifecycleSource): Connection {
    return new Connection(source);
  }

  trouble(): string {
    return this.#trouble;
  }

  onTrouble(listener: (message: string) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  async start(): Promise<void> {
    await this.#source.start();
  }

  async whenOpen(options: { readonly signal: AbortSignal }): Promise<void> {
    await this.#source.whenOpen(options);
  }

  async run(options: { readonly signal: AbortSignal }): Promise<Halt | undefined> {
    try {
      await this.#source.whenOpen(options);
      await new Promise<void>((resolve) => {
        if (options.signal.aborted) return resolve();
        options.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return undefined;
    } catch (error) {
      if (error instanceof DaemonHaltError) {
        return haltFromReason(error.reason, error.message);
      }
      throw error;
    }
  }

  async stop(): Promise<void> {
    await this.#source.stop();
  }

  lifecycle(): DaemonLifecycle {
    return this.#source.lifecycle();
  }
}
