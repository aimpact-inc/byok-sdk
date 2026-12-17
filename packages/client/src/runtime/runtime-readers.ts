import path from 'node:path';
import { findRuntimeCommandOnPath, resolveRuntimeInvocation, runtimeInvocationHost } from '../adapters/runtime-invocation.js';
import type { RuntimeAdapter } from '../types.js';
import { isRuntimeExecutionFailure } from '../runtime-failure.js';
import { sessionCredentialRedactor } from './claude-session-runtime.js';
import { runWithByokOarHost } from './oar-host.js';
import { withQueryDeadline, type OwnQueryProcess } from './oar-process-tree.js';
import { createOwnedLineProcessSpawn } from './owned-line-process.js';
import type { ModelReader, OwnedReaderOptions, ReaderCommandOptions, ReaderCommandResult, UsageReader, VersionRefusal } from './oar-reader-contract.js';
import type { RuntimeAccountUsage, RuntimeAccountUsageOptions, RuntimeListModelsOptions, RuntimeModelCatalog, RuntimeReadOptions } from './runtime-reader-types.js';

export const RUNTIME_READ_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** Bounds the whole query, including environment resolution and native startup. */
export async function boundRuntimeRead<T>(caller: AbortSignal | undefined, query: (
  signal: AbortSignal, stopped: Promise<never>, own: OwnQueryProcess,
) => Promise<T>): Promise<T> {
  caller?.throwIfAborted();
  try {
    return await withQueryDeadline('runtime read', RUNTIME_READ_TIMEOUT_MS, async (signal, own) => {
      const stopped = Promise.withResolvers<never>();
      void stopped.promise.catch(() => {});
      const abort = () => stopped.reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      try {
        return await query(signal, stopped.promise, own);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    }, undefined, caller);
  } catch (error) {
    if (caller?.aborted) throw new Error('runtime read cancelled');
    if (error instanceof DOMException && error.name === 'TimeoutError') throw new Error('runtime read timed out');
    throw error;
  }
}

type ReaderEnv = Readonly<Record<string, string>>;
interface ReaderEnvironment {
  readonly env: ReaderEnv;
  readonly credentials?: readonly string[];
  readonly close?: () => Promise<void>;
}
interface ReaderConfig {
  readonly nativeAssetRoot?: string;
  readonly spawnFn?: NonNullable<Parameters<typeof createOwnedLineProcessSpawn>[0]>['spawnFn'];
  readonly command: (env: ReaderEnv) => string;
  readonly version: (stdout: string) => string | undefined;
  readonly versionRefusal?: (version: string | undefined) => VersionRefusal | null;
  readonly environment?: (env: ReaderEnv) => ReaderEnvironment | Promise<ReaderEnvironment>;
  readonly authenticate?: (env: ReaderEnv, signal: AbortSignal) => Promise<{
    readonly env: ReaderEnv;
    readonly credentials: readonly string[];
    readonly close?: () => Promise<void>;
  }>;
}

type ActiveReader = OwnedReaderOptions & { readonly signal: AbortSignal };
type AuthenticateReader = <T>(env: ReaderEnv, signal: AbortSignal, use: (authenticated: ReaderEnv) => Promise<T>) => Promise<T>;
type AuthenticatedModelReader = (
  ...args: [...Parameters<ModelReader>, withAuthentication: (read: (reader: OwnedReaderOptions) => Promise<RuntimeModelCatalog>) => Promise<RuntimeModelCatalog>]
) => Promise<RuntimeModelCatalog>;

/** Each adapter owns one cache entry for its current executable and version. */
/**
 * The runtime environment for one account's configuration directory (ADR-066).
 * Refuses a directory for a runtime that declares no account variable, and a
 * relative one: the runtime would resolve it against its working directory.
 */
export function accountEnvironment(adapter: RuntimeAdapter, env: Record<string, string>, configDir: string | undefined): Record<string, string> {
  if (configDir === undefined) return env;
  const variable = adapter.descriptor.accounts?.configDirEnv;
  if (variable === undefined) throw new TypeError(`runtime "${adapter.descriptor.id}" does not run several accounts`);
  if (!path.isAbsolute(configDir)) throw new TypeError('account configuration directory must be an absolute path');
  return { ...env, [variable]: configDir };
}

export function createRuntimeReaders(adapter: RuntimeAdapter, config: ReaderConfig) {
  let cache: { key: string; catalog: RuntimeModelCatalog } | undefined;
  const read = <T>(options: RuntimeAccountUsageOptions, query: (
    installation: Parameters<ModelReader>[0], reader: ActiveReader, key: string | undefined,
    redactValue: <Value>(value: Value) => Value, authenticate: AuthenticateReader,
  ) => Promise<T>, unsupported: (refusal?: VersionRefusal) => T) => boundRuntimeRead(options.signal, async (signal, stopped, own) => {
    const { env: runtimeEnv } = await adapter.runtimeEnvironment();
    const base = accountEnvironment(adapter, runtimeEnv, options.configDir);
    signal.throwIfAborted();
    const { env, credentials, close } = await (config.environment?.(base) ?? { env: base });
    const children: { readonly exited: Promise<unknown> }[] = [];
    let cleanupPromise: Promise<void> | undefined;
    const cleanup = (): Promise<void> => {
      cleanupPromise ??= Promise.allSettled(children.map(child => child.exited)).then(async outcomes => {
        const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
        if (rejected !== undefined) throw rejected.reason;
        await close?.();
      });
      return cleanupPromise;
    };
    // Attach reader environment cleanup to the owned query lifetime so roots are removed only after child quiescence.
    own({
      kill: () => { void cleanup().catch(() => {}); },
      get exited() { return cleanup(); },
    });
    signal.throwIfAborted();
    const redactor = sessionCredentialRedactor({ env: base });
    for (const value of sessionCredentialRedactor({ env }).values()) redactor.add(value);
    for (const value of credentials ?? []) redactor.addExplicit(value);
    const spawn = createOwnedLineProcessSpawn({ nativeAssetRoot: config.nativeAssetRoot, spawnFn: config.spawnFn, label: `${adapter.descriptor.id} reader`, stderrRedactor: redactor });
    const authenticate: AuthenticateReader = async (baseEnv, requestSignal, use) => {
      if (config.authenticate === undefined) return use(baseEnv);
      const { env: authenticated, credentials, close: closeAuth } = await config.authenticate(baseEnv, requestSignal);
      try {
        requestSignal.throwIfAborted();
        for (const value of credentials) redactor.addExplicit(value);
        return await Promise.race([stopped, use(authenticated)]);
      } finally {
        await closeAuth?.();
      }
    };
    const ownedSpawn: typeof spawn = (command, args, processOptions) => {
      signal.throwIfAborted();
      const invocation = resolveRuntimeInvocation(command, runtimeInvocationHost(processOptions.env));
      const child = spawn(invocation.command, [...invocation.args, ...args], processOptions);
      children.push(child);
      return own(child);
    };
    async function run(command: string, args: readonly string[], commandOptions: ReaderCommandOptions): Promise<ReaderCommandResult> {
      return withQueryDeadline('runtime reader command', commandOptions.timeoutMs, async (_signal, ownCommand) => {
        const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
        let bytes = 0;
        let overflow = false;
        const child = ownCommand(ownedSpawn(command, args, { ...commandOptions, onOutput(stream, chunk) {
          bytes += chunk.length;
          if (bytes > MAX_OUTPUT_BYTES) { overflow = true; child.kill(); }
          else chunks[stream].push(chunk);
        } }));
        await child.spawned;
        const exitCode = await child.exited;
        if (overflow) throw new Error('runtime reader output exceeded its byte limit');
        if (!child.exitedOnItsOwn) throw new Error('runtime reader command did not complete');
        return { ok: exitCode === 0, exitCode, stdout: Buffer.concat(chunks.stdout).toString(), stderr: Buffer.concat(chunks.stderr).toString() };
      }, undefined, commandOptions.signal);
    }
    try {
      const command = config.command(base);
      const host = runtimeInvocationHost(env);
      const executable = path.isAbsolute(command) ? command : findRuntimeCommandOnPath(command, host);
      const reader = { env, signal, timeoutMs: RUNTIME_READ_TIMEOUT_MS, spawn: ownedSpawn, run, redact: redactor.redact };
      if (executable === undefined) return unsupported();
      const probe = await run(executable, ['--version'], reader);
      if (!probe.ok) return unsupported();
      const version = config.version(probe.stdout || probe.stderr);
      const refusal = config.versionRefusal?.(version);
      if (refusal) return unsupported(refusal);
      const installation = { kind: 'available', via: 'executable', command: executable, ...(version === undefined ? {} : { version }) } as const;
      const key = version === undefined ? undefined : `${adapter.descriptor.id}\0${executable}\0${version}`;
      // Cancellation must also unwind the resource scope if the reader has not settled.
      return await Promise.race([
        stopped,
        runWithByokOarHost(
          { spawnLineProcess: ownedSpawn, runExecutable: run, signal, redact: redactor.redact },
          () => query(installation, reader, key, redactor.redactValue, authenticate),
        ),
      ]);
    } catch (error) {
      if (signal.aborted || isRuntimeExecutionFailure(error)) throw error;
      // Native exception text/causes can also contain credentials from a runtime's own store.
      throw new Error('runtime reader failed');
    }
  });

  return {
    listModels(options: RuntimeListModelsOptions, reader: AuthenticatedModelReader): Promise<RuntimeModelCatalog> {
      return read(options, async (installation, owned, key, redactValue, authenticate) => {
        if (!options.refresh && key !== undefined && cache?.key === key) return structuredClone(cache.catalog);
        cache = undefined;
        const withAuthentication = (use: (reader: OwnedReaderOptions) => Promise<RuntimeModelCatalog>) =>
          authenticate(owned.env, owned.signal, env => use({ ...owned, env }));
        const result = redactValue(await reader(installation, owned, withAuthentication));
        owned.signal.throwIfAborted();
        // Unauthenticated details can include native credential-store diagnostics.
        if (result.kind === 'unauthenticated') return { kind: 'unauthenticated' };
        if (result.kind === 'ok' && key !== undefined) cache = { key, catalog: structuredClone(result) };
        return result;
      }, refusal => refusal ?? { kind: 'unsupported', reason: 'runtime installation unavailable' });
    },
    accountUsage(options: RuntimeAccountUsageOptions, reader: UsageReader): Promise<RuntimeAccountUsage> {
      return read(options, async (installation, owned, _key, redactValue, authenticate) => {
        if (config.authenticate === undefined) {
          return redactValue(await reader(installation, owned));
        }
        const run: OwnedReaderOptions['run'] = (command, args, commandOptions) => {
          const signal = commandOptions.signal === undefined || commandOptions.signal === owned.signal
            ? owned.signal : AbortSignal.any([owned.signal, commandOptions.signal]);
          return authenticate(commandOptions.env, signal, env => owned.run(command, args, { ...commandOptions, env, signal }));
        };
        return redactValue(await runWithByokOarHost({ runExecutable: run }, () => reader(installation, { env: owned.env, timeoutMs: owned.timeoutMs })));
      }, refusal => refusal === undefined
        ? { kind: 'unsupported', reason: 'unsupported_installation' }
        : { kind: 'unsupported', reason: 'version_unsupported', requiredVersion: refusal.requiredVersion,
          ...(refusal.installedVersion === undefined ? {} : { installedVersion: refusal.installedVersion }) });
    },
  };
}
