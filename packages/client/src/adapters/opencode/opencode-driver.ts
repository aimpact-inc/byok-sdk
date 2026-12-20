import { createRequire } from 'node:module';
import type { AcpRecord, RawAcpSession, StartAcpSession } from '../../runtime/acp-session-runtime.js';
import type { RuntimeListModelsOptions, RuntimeModelCatalog } from '../../runtime/runtime-reader-types.js';
import type { RuntimeAdapter } from '../../types.js';
import type { RuntimeExecutionFailure } from '../../runtime-failure.js';

type Installation = Parameters<StartAcpSession>[0];
type SessionOptions = Parameters<StartAcpSession>[1];

interface OpenCodeDriver {
  createModelReader(adapter: RuntimeAdapter, command: (env: Readonly<Record<string, string>>) => string):
    (request: RuntimeListModelsOptions) => Promise<RuntimeModelCatalog>;
  sessionCapabilities(installation: Installation): { steer?: boolean; images?: boolean };
  startFailureMapper(): (error: unknown) => RuntimeExecutionFailure;
  openSession(installation: Installation, options: SessionOptions, signal?: AbortSignal): Promise<RawAcpSession>;
  observe(session: RawAcpSession, onRecord: (record: AcpRecord) => void, onExit: () => void): void;
}

// The installed ESM driver owns its npm imports and its two executable siblings.
// Resolve from the client package even when the Host is a relocated CJS or SEA bundle.
export function openCodeDriver(): OpenCodeDriver {
  const manifest = createRequire(import.meta.url).resolve('@byok-sdk/client/package.json');
  return createRequire(manifest)('./dist/adapters/opencode/npm-driver.js');
}
