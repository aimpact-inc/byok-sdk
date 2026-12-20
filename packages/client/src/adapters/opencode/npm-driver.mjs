// Build-time input for the standalone npm qualification, never a runtime fallback.
import { fork } from 'node:child_process';
import path from 'node:path';
import { isSea } from 'node:sea';
import { fileURLToPath } from 'node:url';
import * as errors from '@botiverse/oar';
import { opencodeRuntime } from '@botiverse/oar/runtimes/opencode';
import { modelCatalogCache, RUNTIME_READ_TIMEOUT_MS, MAX_READER_BYTES } from '../../runtime/model-catalog.js';
import { findRuntimeCommandOnPath, resolveRuntimeInvocation, runtimeInvocationHost } from '../runtime-invocation.js';
import { withoutProviderCredentials } from '../provider-credential-environment.js';
import { probeRuntimeVersion } from '../detect-outcome.js';
import { oarStartClassifier, runtimeStartFailure } from '../runtime-start-failure.js';
import { opencodeVersionToken } from './opencode-version.js';
import { openOpenCodeSession, observeOpenCodeRecords } from './npm-session.mjs';

const runtime = opencodeRuntime.withPlacement('isolated');

function readModels(installation, env, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // A SEA would re-enter the host on fork. Use the Node runtime shipped beside it.
    const execPath = isSea() ? path.join(path.dirname(process.execPath), process.platform === 'win32' ? 'node.exe' : 'node') : process.execPath;
    const child = fork(new URL('./npm-models.mjs', import.meta.url), [], {
      execPath, env: {}, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let catalog;
    const stop = () => { if (child.connected) child.disconnect(); };
    signal.addEventListener('abort', stop, { once: true });
    child.once('message', message => { catalog = message; });
    child.once('error', error => {
      if (child.pid) stop();
      else {
        signal.removeEventListener('abort', stop);
        reject(error);
      }
    });
    // IPC disconnect can leave 'close' pending even after the worker has exited.
    child.once('exit', code => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(signal.reason);
      else if (code !== 0 || !catalog) reject(new Error('runtime reader failed'));
      else resolve(catalog);
    });
    child.send({ installation, env, timeoutMs: RUNTIME_READ_TIMEOUT_MS, maxBytes: MAX_READER_BYTES }, error => {
      if (error) stop();
    });
  });
}

export function createModelReader(adapter, _options, command) {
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
      return await catalog(executable + '\0' + version, refresh, () => readModels(installation, env, signal));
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
  return (error, exitedOnItsOwn) => runtimeStartFailure(error, {
    classify, exitedOnItsOwn: exitedOnItsOwn || error?.kind === 'process_exited', runtime: 'opencode',
  });
}

export async function openSession(installation, options, _adapter, hooks) {
  hooks.checkOpen();
  const command = fileURLToPath(new URL('./opencode-qualification-entry.mjs', import.meta.url));
  const env = { ...Object.fromEntries(Object.keys(process.env).map(key => [key, null])),
    ...options.env, BYOK_OC_BIN: installation.command };
  const raw = await openOpenCodeSession(runtime, { ...installation, command }, { ...options, env }, hooks.signal);
  try {
    hooks.onReady(raw.id);
    observeOpenCodeRecords(raw, hooks.onRecord);
    raw.events(event => { if (event.kind === 'exited') hooks.onExit(); });
    return raw;
  } catch (error) {
    await raw.dispose();
    throw error;
  }
}
