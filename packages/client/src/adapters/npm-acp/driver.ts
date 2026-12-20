import path from 'node:path';
import { ModelConfirmationError, RuntimeFailureError, SessionNotFoundError, SessionUnavailableError, UnsupportedOptionError } from '@botiverse/oar/browser';
import { grokRuntime } from '@botiverse/oar/runtimes/grok';
import { antigravityRuntime } from '@botiverse/oar/runtimes/antigravity';
import type { AcpRecord, RawAcpSession, StartAcpSession } from '../../runtime/acp-session-runtime.js';
import { npmChild } from '../npm-child.js';

// Private lazy entry (`#byok-npm-acp`), so a Host bundle contains the runtimes it starts.
// The package root would also load Pi and Cursor; its `browser` entry exports the same error classes.
export { acpClientRequests } from '../../runtime/acp-terminal.js';
export const errors = { ModelConfirmationError, RuntimeFailureError, SessionNotFoundError, SessionUnavailableError, UnsupportedOptionError };

type NpmSession = Awaited<ReturnType<typeof grokRuntime.session>>;

function driver(profile: typeof grokRuntime | typeof antigravityRuntime) {
  const runtime = profile.withPlacement('isolated');
  return {
    minVersion: runtime.minVersion!,
    sessionCapabilities(command: string): { images?: boolean; steer?: boolean } {
      return runtime.sessionCapabilities!({ kind: 'available', via: 'executable', command });
    },
    observe(session: RawAcpSession, record: (record: AcpRecord) => void, exited: () => void): void {
      const raw = session as NpmSession;
      raw.rawEvents(record, { sessionId: raw.id, afterSeq: -1 });
      raw.events(event => { if (event.kind === 'exited') exited(); });
    },
    openSession({ pipe, nonce, geminiHome }: { pipe: string; nonce: string; geminiHome?: string },
      options: Omit<Parameters<StartAcpSession>[1], 'env'>): Promise<RawAcpSession> {
      const relay = npmChild('acp-relay');
      // OAR overlays process.env. Only the selected state directory is needed for agy's --gemini-dir.
      const env = {
        ...Object.fromEntries(Object.keys(process.env).map(key => [key, null])),
        PATH: path.dirname(process.execPath),
        ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
        ...(geminiHome === undefined ? {} : { GEMINI_HOME: geminiHome }),
        BYOK_ACP_PIPE: pipe, BYOK_ACP_NONCE: nonce, ...relay.env,
      };
      return runtime.session({ kind: 'available', via: 'executable', command: relay.script ?? process.execPath }, { ...options, env });
    },
  };
}

export const grok = driver(grokRuntime);
export const antigravity = driver(antigravityRuntime);
