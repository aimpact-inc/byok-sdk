import path from 'node:path';
import {
  ModelConfirmationError,
  RuntimeFailureError,
  SessionNotFoundError,
  SessionUnavailableError,
  UnsupportedOptionError,
} from '@botiverse/oar/browser';
import { claudeRuntime } from '@botiverse/oar/runtimes/claude';
import { npmChild } from '../npm-child.js';

// Private lazy entry (`#byok-npm-claude`), so a Host bundle contains the runtimes it starts.
export const errors = {
  ModelConfirmationError,
  RuntimeFailureError,
  SessionNotFoundError,
  SessionUnavailableError,
  UnsupportedOptionError,
};

const runtime = claudeRuntime.withPlacement('isolated');

export type NpmClaudeSession = Awaited<ReturnType<typeof runtime.session>>;
export type NpmClaudeSessionOptions = Omit<Parameters<typeof runtime.session>[1], 'env'>;

export interface ClaudeRelayChannel {
  readonly pipe: string;
  readonly nonce: string;
  readonly version: string;
  readonly home?: string;
  readonly claudeConfigDir?: string;
}

export function sessionCapabilities(command: string, version?: string): { readonly images: boolean; readonly steer: boolean } {
  const capabilities = runtime.sessionCapabilities!({
    kind: 'available',
    via: 'executable',
    command,
    ...(version === undefined ? {} : { version }),
  });
  return { images: capabilities.images === true, steer: capabilities.steer === true };
}

export function openSession(channel: ClaudeRelayChannel, options: NpmClaudeSessionOptions): Promise<NpmClaudeSession> {
  const relay = npmChild('acp-relay', true);
  // OAR overlays process.env. Null every ambient key and pass only the relay channel and explicit Claude home/config paths.
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const env: Record<string, string | null> = {
    ...Object.fromEntries(Object.keys(process.env).map(key => [key, null] as const)),
    PATH: path.dirname(process.execPath),
    ...(process.platform === 'win32' && process.env.SystemRoot !== undefined ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(channel.home === undefined ? {} : { [homeKey]: channel.home }),
    ...(channel.claudeConfigDir === undefined ? {} : { CLAUDE_CONFIG_DIR: channel.claudeConfigDir }),
    BYOK_ACP_PIPE: channel.pipe,
    BYOK_ACP_NONCE: channel.nonce,
    ...relay.env,
  };
  return runtime.session(
    { kind: 'available', via: 'executable', command: relay.script ?? process.execPath, version: channel.version },
    { ...options, env },
  );
}
