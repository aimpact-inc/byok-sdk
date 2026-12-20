import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as errors from '@botiverse/oar';
import { grokRuntime } from '@botiverse/oar/runtimes/grok';

const runtime = grokRuntime.withPlacement('isolated');
export { errors };

export function sessionCapabilities(command) {
  const { images } = runtime.sessionCapabilities({ kind: 'available', via: 'executable', command });
  return { images };
}

export function observe(raw, record, exited) {
  raw.rawEvents(record, { sessionId: raw.id, afterSeq: -1 });
  raw.events(event => { if (event.kind === 'exited') exited(); });
}

export function openSession({ pipe, nonce }, options) {
  const command = fileURLToPath(new URL('./relay-entry.js', import.meta.url));
  // OAR overlays process.env. The relay only needs the host's interpreter and its private channel.
  const env = {
    ...Object.fromEntries(Object.keys(process.env).map(key => [key, null])),
    PATH: path.dirname(process.execPath),
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    BYOK_GROK_PIPE: pipe, BYOK_GROK_NONCE: nonce,
  };
  return runtime.session({ kind: 'available', via: 'executable', command }, { ...options, env });
}
