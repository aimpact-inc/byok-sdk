import path from 'node:path';
import {
  ModelConfirmationError,
  RuntimeFailureError,
  SessionNotFoundError,
  SessionUnavailableError,
  UnsupportedOptionError,
} from '@botiverse/oar/browser';
import { codexRuntime } from '@botiverse/oar/runtimes/codex';
import type { RuntimeInputOptions } from '@byok-sdk/runtime';
import { npmChild } from '../npm-child.js';
import type { OarMcpServerInput } from '../shared-rules.js';
import type { CodexRecord } from './projection.js';

// Private lazy entry (`#byok-npm-codex`), so a Host bundle contains the runtime it starts.
export const errors = {
  ModelConfirmationError,
  RuntimeFailureError,
  SessionNotFoundError,
  SessionUnavailableError,
  UnsupportedOptionError,
};

export interface CodexControl {
  response: { body: { kind: string; code?: string | number | null; reason?: string } };
}

export interface RawCodexSession {
  readonly id: string;
  readonly capabilities: { readonly images: boolean };
  prompt(input: string, options?: RuntimeInputOptions): Promise<CodexControl>;
  steer(input: string, options?: RuntimeInputOptions): Promise<CodexControl>;
  abort(): Promise<CodexControl>;
  dispose(): Promise<void>;
}

export interface CodexOpenOptions {
  readonly cwd: string;
  readonly retainedBytes?: number;
  readonly resume?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly serviceTier?: string;
  readonly serviceTierFallback?: 'default';
  readonly additionalDirectories?: readonly string[];
  readonly mcpServers?: readonly OarMcpServerInput[];
  readonly launchArgs?: readonly string[];
  /** OAR then sends no approval policy, so the user's own applies. Absent: `never`. */
  readonly nativePermissions?: 'inherit';
}

type NpmCodexSession = Awaited<ReturnType<typeof codexRuntime.session>>;

const runtime = codexRuntime.withPlacement('isolated');

export function sessionCapabilities(command: string): { readonly steer: boolean; readonly images: boolean } {
  const { steer, images } = runtime.sessionCapabilities!({ kind: 'available', via: 'executable', command });
  return { steer: steer === true, images: images === true };
}

export function observe(
  session: RawCodexSession,
  onRecord: (record: CodexRecord) => void,
  onExit: () => void,
): void {
  const raw = session as unknown as NpmCodexSession;
  raw.rawEvents(record => {
    onRecord(record);
    if (
      record.sessionId === raw.id
      && record.agentPath.length === 0
      && record.kind === 'response'
      && record.body.kind === 'exited'
    ) {
      onExit();
    }
  }, { sessionId: raw.id, afterSeq: -1 });
}

export function openSession(
  channel: { readonly pipe: string; readonly nonce: string; readonly codexHome?: string },
  options: CodexOpenOptions,
): Promise<RawCodexSession> {
  const relay = npmChild('acp-relay', true);
  // OAR overlays process.env. Clear ambient variables so only the relay channel reaches the child;
  // OAR_CODEX_SANDBOX=inherit keeps the sandbox with the adapter; `nativePermissions` decides the approval policy.
  const env: Record<string, string | null> = {
    ...Object.fromEntries(Object.keys(process.env).map(key => [key, null])),
    PATH: path.dirname(process.execPath),
    ...(process.platform === 'win32' && process.env.SystemRoot !== undefined ? { SystemRoot: process.env.SystemRoot } : {}),
    OAR_CODEX_SANDBOX: 'inherit',
    ...(channel.codexHome === undefined ? {} : { CODEX_HOME: channel.codexHome }),
    BYOK_ACP_PIPE: channel.pipe,
    BYOK_ACP_NONCE: channel.nonce,
    ...relay.env,
  };
  return runtime.session(
    { kind: 'available', via: 'executable', command: relay.script ?? process.execPath },
    { ...options, env },
  ) as unknown as Promise<RawCodexSession>;
}
