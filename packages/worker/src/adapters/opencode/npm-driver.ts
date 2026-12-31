import path from 'node:path';
import * as errors from '@botiverse/oar/browser';
import { opencodeRuntime } from '@botiverse/oar/runtimes/opencode';
import type { AcpRecord, RawAcpSession, StartAcpSession } from '../acp-types.js';
import { modelCatalogCache, RUNTIME_READ_TIMEOUT_MS } from '../../runtime/model-catalog.js';
import type { RuntimeListModelsOptions, RuntimeModelCatalog } from '@byok-sdk/runtime';
import type { RuntimeEnvironment } from '../../runtime/environment.js';
import { probeRuntimeVersion } from '../detect-outcome.js';
import { npmChild } from '../npm-child.js';
import { readNpmRuntime } from '../npm-reader.js';
import { withoutProviderCredentials } from '../provider-credential-environment.js';
import { findRuntimeCommandOnPath, resolveRuntimeInvocation, runtimeInvocationHost } from '../runtime-invocation.js';
import { oarStartClassifier, runtimeStartFailure } from '../runtime-start-failure.js';
import { openOpenCodeSession, observeOpenCodeRecords } from './npm-session.mjs';
import { opencodeVersionToken } from './opencode-version.js';

// Private lazy entry (`#byok-npm-opencode`), so a Host bundle contains the runtime it starts.

type Installation = Parameters<StartAcpSession>[0];
type SessionOptions = Parameters<StartAcpSession>[1];
type NpmSession = Awaited<ReturnType<typeof opencodeRuntime.session>>;

const runtime = opencodeRuntime.withPlacement('isolated');

export function createModelReader(adapter: { runtimeEnvironment(): Promise<RuntimeEnvironment> }, command: (env: Readonly<Record<string, string>>) => string) {
  const catalog = modelCatalogCache();
  return async ({ signal: caller, refresh }: RuntimeListModelsOptions): Promise<RuntimeModelCatalog> => {
    caller?.throwIfAborted();
    const deadline = AbortSignal.timeout(RUNTIME_READ_TIMEOUT_MS);
    const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
    try {
      const stopped = Promise.withResolvers<never>();
      const abort = () => stopped.reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      const { env: base } = await Promise.race([stopped.promise, adapter.runtimeEnvironment!()])
        .finally(() => signal.removeEventListener('abort', abort));
      signal.throwIfAborted();
      const env = withoutProviderCredentials(base);
      const bin = command(base);
      const host = runtimeInvocationHost(env);
      const executable = path.isAbsolute(bin) ? bin : findRuntimeCommandOnPath(bin, host);
      const unsupported = { kind: 'unsupported', reason: 'runtime installation unavailable' } as const;
      if (!executable) return unsupported;
      const invocation = resolveRuntimeInvocation(executable, host);
      const probe = await probeRuntimeVersion(invocation.command, RUNTIME_READ_TIMEOUT_MS, env, invocation.args, signal);
      signal.throwIfAborted();
      if (probe.kind !== 'available') return unsupported;
      const version = opencodeVersionToken(probe.stdout || probe.stderr);
      if (!version) return unsupported;
      const installation = { kind: 'available', via: 'executable', command: executable, version } as const;
      return await catalog(executable + '\0' + version, refresh, () => readNpmRuntime('opencode.models', installation, {
        env, signal, timeoutMs: RUNTIME_READ_TIMEOUT_MS,
      }));
    } catch {
      if (caller?.aborted) throw new Error('runtime read cancelled');
      if (deadline.aborted) throw new Error('runtime read timed out');
      throw new Error('runtime reader failed');
    }
  };
}

export function sessionCapabilities(installation: Installation): { steer?: boolean; images?: boolean } {
  const { steer, images } = runtime.sessionCapabilities!(installation);
  return { ...(steer === undefined ? {} : { steer }), ...(images === undefined ? {} : { images }) };
}

export function startFailureMapper() {
  const classify = oarStartClassifier(errors);
  return (error: unknown) => runtimeStartFailure(error, {
    classify, exitedOnItsOwn: (error as { kind?: unknown } | undefined)?.kind === 'process_exited', runtime: 'opencode',
  });
}

export function openSession(installation: Installation, options: SessionOptions, signal?: AbortSignal): Promise<RawAcpSession> {
  const relay = npmChild('opencode-relay');
  // OAR overlays the parent environment. Remove all ambient values first so
  // only the task environment reaches the executable.
  const env = { ...Object.fromEntries(Object.keys(process.env).map(key => [key, null])),
    ...options.env, BYOK_OC_BIN: installation.command, ...relay.env };
  return openOpenCodeSession(runtime, { ...installation, command: relay.script ?? process.execPath }, { ...options, env }, signal);
}

export function observe(session: RawAcpSession, onRecord: (record: AcpRecord) => void, onExit: () => void): void {
  observeOpenCodeRecords(session, onRecord);
  (session as NpmSession).events(event => { if (event.kind === 'exited') onExit(); });
}
