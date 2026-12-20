import type { OwnedReaderOptions } from './oar-reader-contract.js';
import { runWithByokOarHost } from './oar-host.js';

/** Vendored readers take their processes, cancellation and redaction from the host scope, not from their options. */
export function withOarReaderHost<T>(reader: OwnedReaderOptions, read: () => Promise<T>): Promise<T> {
  return runWithByokOarHost({ spawnLineProcess: reader.spawn, runExecutable: reader.run, signal: reader.signal, redact: reader.redact }, read);
}
