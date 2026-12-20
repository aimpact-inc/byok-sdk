import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as errors from '@botiverse/oar';
import { grokRuntime } from '@botiverse/oar/runtimes/grok';
import { antigravityRuntime } from '@botiverse/oar/runtimes/antigravity';

const command = fileURLToPath(new URL('./relay-entry.js', import.meta.url));

function driver(profile) {
  const runtime = profile.withPlacement('isolated');
  return {
    errors, minVersion: runtime.minVersion,
    sessionCapabilities(command) {
      return runtime.sessionCapabilities({ kind: 'available', via: 'executable', command });
    },
    observe(raw, record, exited) {
      raw.rawEvents(record, { sessionId: raw.id, afterSeq: -1 });
      raw.events(event => { if (event.kind === 'exited') exited(); });
    },
    openSession({ pipe, nonce, geminiHome }, options) {
      // OAR overlays process.env. Only the selected state directory is needed for agy's --gemini-dir.
      const env = {
        ...Object.fromEntries(Object.keys(process.env).map(key => [key, null])),
        PATH: path.dirname(process.execPath),
        ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
        ...(geminiHome === undefined ? {} : { GEMINI_HOME: geminiHome }),
        BYOK_ACP_PIPE: pipe, BYOK_ACP_NONCE: nonce,
      };
      return runtime.session({ kind: 'available', via: 'executable', command }, { ...options, env });
    },
  };
}

export const grok = driver(grokRuntime);
export const antigravity = driver(antigravityRuntime);
