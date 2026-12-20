import { readNpmRuntime } from '../npm-reader.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as errors from '@botiverse/oar';
import { opencodeRuntime } from '@botiverse/oar/runtimes/opencode';
import { modelCatalogCache, RUNTIME_READ_TIMEOUT_MS } from '../../runtime/model-catalog.js';
import { findRuntimeCommandOnPath, resolveRuntimeInvocation, runtimeInvocationHost } from '../runtime-invocation.js';
import { withoutProviderCredentials } from '../provider-credential-environment.js';
import { probeRuntimeVersion } from '../detect-outcome.js';
import { oarStartClassifier, runtimeStartFailure } from '../runtime-start-failure.js';
import { opencodeVersionToken } from './opencode-version.js';
import { openOpenCodeSession, observeOpenCodeRecords } from './npm-session.mjs';

const runtime = opencodeRuntime.withPlacement('isolated');

export function createModelReader(adapter, command) {
  const catalog = modelCatalogCache();
  return async ({ signal: caller, refresh }) => {
    caller?.throwIfAborted();
    const deadline = AbortSignal.timeout(RUNTIME_READ_TIMEOUT_MS);
    const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
    try {
      const stopped = Promise.withResolvers();
      const abort = () => stopped.reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      const { env: base } = await Promise.race([stopped.promise, adapter.runtimeEnvironment()])
        .finally(() => signal.removeEventListener('abort', abort));
      signal.throwIfAborted();
      const env = withoutProviderCredentials(base);
      const bin = command(base);
      const host = runtimeInvocationHost(env);
      const executable = path.isAbsolute(bin) ? bin : findRuntimeCommandOnPath(bin, host);
      const unsupported = { kind: 'unsupported', reason: 'runtime installation unavailable' };
      if (!executable) return unsupported;
      const invocation = resolveRuntimeInvocation(executable, host);
      const probe = await probeRuntimeVersion(invocation.command, RUNTIME_READ_TIMEOUT_MS, env, invocation.args, signal);
      signal.throwIfAborted();
      if (probe.kind !== 'available') return unsupported;
      const version = opencodeVersionToken(probe.stdout || probe.stderr);
      if (!version) return unsupported;
      const installation = { kind: 'available', via: 'executable', command: executable, version };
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

export function sessionCapabilities(installation) {
  const { steer, images } = runtime.sessionCapabilities(installation);
  return { ...(steer === undefined ? {} : { steer }), ...(images === undefined ? {} : { images }) };
}

export function startFailureMapper() {
  const classify = oarStartClassifier(errors);
  return error => runtimeStartFailure(error, {
    classify, exitedOnItsOwn: error?.kind === 'process_exited', runtime: 'opencode',
  });
}

export function openSession(installation, options, signal) {
  const command = fileURLToPath(new URL('./relay-entry.js', import.meta.url));
  // OAR overlays the parent environment. Remove all ambient values first so
  // only the task environment reaches the executable.
  const env = { ...Object.fromEntries(Object.keys(process.env).map(key => [key, null])),
    ...options.env, BYOK_OC_BIN: installation.command };
  return openOpenCodeSession(runtime, { ...installation, command }, { ...options, env }, signal);
}

export function observe(session, onRecord, onExit) {
  observeOpenCodeRecords(session, onRecord);
  session.events(event => { if (event.kind === 'exited') onExit(); });
}
