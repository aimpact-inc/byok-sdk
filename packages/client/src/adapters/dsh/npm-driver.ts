import { promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import {
  ModelConfirmationError,
  RuntimeFailureError,
  SessionNotFoundError,
  SessionUnavailableError,
  UnsupportedOptionError,
} from '@botiverse/oar/browser';
import { dshRuntime } from '@botiverse/oar/runtimes/dsh';
import { npmChild } from '../npm-child.js';
import type { OarMcpServerInput } from '../shared-rules.js';
import type { DshRecord } from './projection.js';

// Private lazy entry (`#byok-npm-dsh`), so a Host bundle loads `@botiverse/oar/runtimes/dsh` only on first use.

export const errors = {
  ModelConfirmationError,
  RuntimeFailureError,
  SessionNotFoundError,
  SessionUnavailableError,
  UnsupportedOptionError,
};

const runtime = dshRuntime.withPlacement('isolated');

export const minVersion: string = runtime.minVersion!;

type NpmSession = Awaited<ReturnType<typeof runtime.session>>;

export interface DshControl {
  readonly response: { readonly body: { readonly kind: string; readonly code?: string | number | null; readonly reason?: string } };
}

export interface RawDshSession {
  readonly id: string;
  readonly capabilities: { readonly images?: boolean };
  prompt(input: string): Promise<DshControl>;
  steer?(input: string): Promise<DshControl>;
  queue(input: string): Promise<DshControl>;
  abort(): Promise<DshControl>;
  records(): readonly DshRecord[];
  dispose(): Promise<void>;
}

export interface DshOpenTransport {
  readonly pipe: string;
  readonly nonce: string;
  readonly dshHome: string;
}

export interface DshOpenOptions {
  readonly cwd: string;
  readonly model: string;
  readonly effort?: string;
  readonly resume?: string;
  readonly mcpServers?: readonly OarMcpServerInput[];
  readonly retainedBytes: number;
  readonly sessionLogUpload: 'off';
  readonly appendSystemPrompt?: string;
}

export function sessionCapabilities(installation: { readonly kind: 'available'; readonly via: 'executable'; readonly command: string; readonly version: string }): { readonly images: boolean } {
  const declared = runtime.sessionCapabilities!(installation) as { readonly images?: boolean };
  return { images: declared.images === true };
}

/**
 * Wait for DSH's cross-process cold-profile SQLite lock before entering npm
 * `dshRuntime.session`, which does not accept an `AbortSignal`.
 */
export async function waitForProfile(dshHome: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const directory = path.join(dshHome, 'profiles', 'acp');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(directory, '.oar-startup.sqlite'));
  try {
    for (;;) {
      signal?.throwIfAborted();
      try {
        db.exec('BEGIN IMMEDIATE');
        db.exec('ROLLBACK');
        return;
      } catch (error) {
        if (!(error instanceof Error && 'errcode' in error && (error as { errcode?: unknown }).errcode === 5)) {
          throw error;
        }
      }
      await wait(25, undefined, { signal });
    }
  } finally {
    if (db.isOpen) db.close();
  }
}

/** Pre-validate `provider/model` so npm OAR's `UnsupportedOptionError` never prints `JSON.stringify(model)`. */
export function assertDshSessionModel(model: string): void {
  const separator = model.indexOf('/');
  if (separator <= 0 || separator === model.length - 1) {
    throw new UnsupportedOptionError('model', 'DSH requires a model in provider/model form');
  }
}

export async function openSession(
  transport: DshOpenTransport,
  installation: { readonly version: string },
  options: DshOpenOptions,
  signal?: AbortSignal,
): Promise<RawDshSession> {
  const cancelled = () => new DOMException('dsh start was cancelled', 'AbortError');
  if (signal?.aborted) throw cancelled();
  assertDshSessionModel(options.model);
  const relay = npmChild('acp-relay', true);
  // OAR overlays process.env; clear ambient keys and pass only the relay channel and DSH_HOME.
  const env: Record<string, string | null> = {
    ...Object.fromEntries(Object.keys(process.env).map(key => [key, null])),
    PATH: path.dirname(process.execPath),
    ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    DSH_HOME: transport.dshHome,
    TMPDIR: null,
    TEMP: null,
    TMP: null,
    BYOK_ACP_PIPE: transport.pipe,
    BYOK_ACP_NONCE: transport.nonce,
    ...relay.env,
  };
  const opening = runtime.session(
    { kind: 'available', via: 'executable', command: relay.script ?? process.execPath, version: installation.version },
    { ...options, env },
  );
  if (signal === undefined) return await opening as unknown as RawDshSession;

  let abandoned = false;
  const settled = opening.then(
    session => {
      if (abandoned) {
        void session.dispose().catch(() => {});
        return undefined;
      }
      return session;
    },
    error => {
      if (abandoned) return undefined;
      throw error;
    },
  );
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      abandoned = true;
      reject(cancelled());
    };
  });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const session = await Promise.race([settled, aborted]);
    if (signal.aborted || session === undefined) {
      abandoned = true;
      if (session !== undefined) await session.dispose().catch(() => {});
      throw cancelled();
    }
    return session as unknown as RawDshSession;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export function observe(session: RawDshSession, onRecord: (record: DshRecord) => void, onExit: () => void): void {
  const raw = session as unknown as NpmSession;
  raw.rawEvents(record => onRecord(record as unknown as DshRecord), { sessionId: raw.id, afterSeq: -1 });
  raw.events(event => { if (event.kind === 'exited') onExit(); });
}
