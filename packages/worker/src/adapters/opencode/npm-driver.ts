import path from 'node:path';
import * as errors from '@botiverse/oar/browser';
import { opencodeRuntime } from '@botiverse/oar/runtimes/opencode';
import type { AcpRecord, RawAcpSession, StartAcpSession } from '../acp-types.js';
import { modelCatalogCache, BRAIN_READ_TIMEOUT_MS } from '../../runtime/model-catalog.js';
import type { BrainListModelsOptions, BrainModelCatalog } from '@byok-sdk/brain';
import type { BrainEnvironment } from '../../runtime/environment.js';
import { probeBrainVersion } from '../detect-outcome.js';
import { npmChild } from '../npm-child.js';
import { readNpmBrain } from '../npm-reader.js';
import { withoutProviderCredentials } from '../provider-credential-environment.js';
import { findBrainCommandOnPath, resolveBrainInvocation, brainInvocationHost } from '../runtime-invocation.js';
import { oarStartClassifier, brainStartFailure } from '../runtime-start-failure.js';
import { openOpenCodeSession, observeOpenCodeRecords } from './npm-session.mjs';
import { opencodeVersionToken } from './opencode-version.js';

// Private lazy entry (`#byok-npm-opencode`), so a Host bundle contains the brain it starts.

type Installation = Parameters<StartAcpSession>[0];
type SessionOptions = Parameters<StartAcpSession>[1];
type NpmSession = Awaited<ReturnType<typeof opencodeRuntime.session>>;

const brain = opencodeRuntime.withPlacement('isolated');

export function createModelReader(adapter: { brainEnvironment(): Promise<BrainEnvironment> }, command: (env: Readonly<Record<string, string>>) => string) {
  const catalog = modelCatalogCache();
  return async ({ signal: caller, refresh }: BrainListModelsOptions): Promise<BrainModelCatalog> => {
    caller?.throwIfAborted();
    const deadline = AbortSignal.timeout(BRAIN_READ_TIMEOUT_MS);
    const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
    try {
      const stopped = Promise.withResolvers<never>();
      const abort = () => stopped.reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      const { env: base } = await Promise.race([stopped.promise, adapter.brainEnvironment!()])
        .finally(() => signal.removeEventListener('abort', abort));
      signal.throwIfAborted();
      const env = withoutProviderCredentials(base);
      const bin = command(base);
      const host = brainInvocationHost(env);
      const executable = path.isAbsolute(bin) ? bin : findBrainCommandOnPath(bin, host);
      const unsupported = { kind: 'unsupported', reason: 'brain installation unavailable' } as const;
      if (!executable) return unsupported;
      const invocation = resolveBrainInvocation(executable, host);
      const probe = await probeBrainVersion(invocation.command, BRAIN_READ_TIMEOUT_MS, env, invocation.args, signal);
      signal.throwIfAborted();
      if (probe.kind !== 'available') return unsupported;
      const version = opencodeVersionToken(probe.stdout || probe.stderr);
      if (!version) return unsupported;
      const installation = { kind: 'available', via: 'executable', command: executable, version } as const;
      return await catalog(executable + '\0' + version, refresh, () => readNpmBrain('opencode.models', installation, {
        env, signal, timeoutMs: BRAIN_READ_TIMEOUT_MS,
      }));
    } catch {
      if (caller?.aborted) throw new Error('brain read cancelled');
      if (deadline.aborted) throw new Error('brain read timed out');
      throw new Error('brain reader failed');
    }
  };
}

export function sessionCapabilities(installation: Installation): { steer?: boolean; images?: boolean } {
  const { steer, images } = brain.sessionCapabilities!(installation);
  return { ...(steer === undefined ? {} : { steer }), ...(images === undefined ? {} : { images }) };
}

export function startFailureMapper() {
  const classify = oarStartClassifier(errors);
  return (error: unknown) => brainStartFailure(error, {
    classify, exitedOnItsOwn: (error as { kind?: unknown } | undefined)?.kind === 'process_exited', brain: 'opencode',
  });
}

export function openSession(installation: Installation, options: SessionOptions, signal?: AbortSignal): Promise<RawAcpSession> {
  const relay = npmChild('opencode-relay');
  // OAR overlays the parent environment. Remove all ambient values first so
  // only the task environment reaches the executable.
  const env = { ...Object.fromEntries(Object.keys(process.env).map(key => [key, null])),
    ...options.env, BYOK_OC_BIN: installation.command, ...relay.env };
  return openOpenCodeSession(brain, { ...installation, command: relay.script ?? process.execPath }, { ...options, env }, signal);
}

export function observe(session: RawAcpSession, onRecord: (record: AcpRecord) => void, onExit: () => void): void {
  observeOpenCodeRecords(session, onRecord);
  (session as NpmSession).events(event => { if (event.kind === 'exited') onExit(); });
}
