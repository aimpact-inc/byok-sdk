import path from 'node:path';
import { findBrainCommandOnPath, resolveBrainInvocation, brainInvocationHost } from '../adapters/runtime-invocation.js';
import type { Brain } from '@byok-sdk/brain';
import type { BrainEnvironment } from './environment.js';
import { isBrainExecutionFailure } from '@byok-sdk/brain/internal';
import { sessionCredentialRedactor } from './credential-redactor.js';
import { createOwnedLineProcessSpawn } from '@byok-sdk/platform';
import {
  BRAIN_READ_TIMEOUT_MS,
  accountEnvironment,
  boundBrainRead,
  withQueryDeadline,
} from '@byok-sdk/brain/internal';
import type { OwnedReaderOptions, ReaderCommandOptions, ReaderCommandResult, ReaderInstallation, VersionRefusal } from './oar-reader-contract.js';
import type {
  BrainAccountUsage,
  BrainAccountUsageOptions,
  BrainListModelsOptions,
  BrainModelCatalog,
  BrainReadOptions,
} from '@byok-sdk/brain';
import { modelCatalogCache, MAX_READER_BYTES } from './model-catalog.js';

export { accountEnvironment, boundBrainRead, BRAIN_READ_TIMEOUT_MS };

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
  readonly versionRefusal?: (version: string | undefined) => VersionRefusal | null | Promise<VersionRefusal | null>;
  readonly environment?: (env: ReaderEnv) => ReaderEnvironment | Promise<ReaderEnvironment>;
  readonly authenticate?: (env: ReaderEnv, signal: AbortSignal) => Promise<{
    readonly env: ReaderEnv;
    readonly credentials: readonly string[];
    readonly close?: () => Promise<void>;
  }>;
}

type ActiveReader = OwnedReaderOptions & { readonly signal: AbortSignal };
type AuthenticateReader = <T>(env: ReaderEnv, signal: AbortSignal, use: (authenticated: ReaderEnv) => Promise<T>) => Promise<T>;
type UsageQuery = (installation: ReaderInstallation, reader: ActiveReader) => Promise<BrainAccountUsage>;
type AuthenticatedModelReader = (
  installation: ReaderInstallation, reader: ActiveReader,
  withAuthentication: (read: (reader: OwnedReaderOptions) => Promise<BrainModelCatalog>) => Promise<BrainModelCatalog>,
) => Promise<BrainModelCatalog>;

type ReaderAdapter = Pick<Brain, 'descriptor'> & { brainEnvironment(): Promise<BrainEnvironment> };

export function createBrainReaders(adapter: ReaderAdapter, config: ReaderConfig) {
  const catalog = modelCatalogCache();
  const read = <T>(options: BrainAccountUsageOptions, query: (
    installation: ReaderInstallation, reader: ActiveReader, key: string | undefined,
    redactValue: <Value>(value: Value) => Value, authenticate: AuthenticateReader,
  ) => Promise<T>, unsupported: (refusal?: VersionRefusal) => T) => boundBrainRead(options.signal, async (signal, stopped, own) => {
    const { env: brainEnv } = await adapter.brainEnvironment();
    const base = accountEnvironment(adapter, brainEnv, options.configDir);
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
    const spawn = createOwnedLineProcessSpawn({ nativeAssetRoot: config.nativeAssetRoot, spawnFn: config.spawnFn, label: `${adapter.descriptor().id} reader`, stderrRedactor: redactor });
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
      const invocation = resolveBrainInvocation(command, brainInvocationHost(processOptions.env));
      const child = spawn(invocation.command, [...invocation.args, ...args], processOptions);
      children.push(child);
      return own(child);
    };
    async function run(command: string, args: readonly string[], commandOptions: ReaderCommandOptions): Promise<ReaderCommandResult> {
      // A reader may pass its own signal. The read's cancellation stops its commands either way.
      const caller = commandOptions.signal === undefined || commandOptions.signal === signal
        ? signal : AbortSignal.any([signal, commandOptions.signal]);
      return withQueryDeadline('brain reader command', commandOptions.timeoutMs, async (_signal, ownCommand) => {
        const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
        let bytes = 0;
        let overflow = false;
        const child = ownCommand(ownedSpawn(command, args, { ...commandOptions, onOutput(stream, chunk) {
          bytes += chunk.length;
          if (bytes > MAX_READER_BYTES) { overflow = true; child.kill(); }
          else chunks[stream].push(chunk);
        } }));
        await child.spawned;
        const exitCode = await child.exited;
        if (overflow) throw new Error('brain reader output exceeded its byte limit');
        if (!child.exitedOnItsOwn) throw new Error('brain reader command did not complete');
        return { ok: exitCode === 0, exitCode, stdout: Buffer.concat(chunks.stdout).toString(), stderr: Buffer.concat(chunks.stderr).toString() };
      }, undefined, caller);
    }
    try {
      const command = config.command(base);
      const host = brainInvocationHost(env);
      const executable = path.isAbsolute(command) ? command : findBrainCommandOnPath(command, host);
      const reader = { env, signal, timeoutMs: BRAIN_READ_TIMEOUT_MS, spawn: ownedSpawn, run, redact: redactor.redact };
      if (executable === undefined) return unsupported();
      const probe = await run(executable, ['--version'], reader);
      if (!probe.ok) return unsupported();
      const version = config.version(probe.stdout || probe.stderr);
      const refusal = await config.versionRefusal?.(version);
      if (refusal) return unsupported(refusal);
      const installation = { kind: 'available', via: 'executable', command: executable, ...(version === undefined ? {} : { version }) } as const;
      const key = version === undefined ? undefined : `${adapter.descriptor().id}\0${executable}\0${version}`;
      // Cancellation must also unwind the resource scope if the reader has not settled.
      return await Promise.race([stopped, query(installation, reader, key, redactor.redactValue, authenticate)]);
    } catch (error) {
      if (signal.aborted || isBrainExecutionFailure(error)) throw error;
      // Native exception text/causes can also contain credentials from a brain's own store.
      throw new Error('brain reader failed');
    }
  });

  return {
    listModels(options: BrainListModelsOptions, reader: AuthenticatedModelReader): Promise<BrainModelCatalog> {
      return read(options, (installation, owned, key, redactValue, authenticate) => catalog(key, options.refresh, async () => {
        const withAuthentication = (use: (reader: OwnedReaderOptions) => Promise<BrainModelCatalog>) =>
          authenticate(owned.env, owned.signal, env => use({ ...owned, env }));
        const result = redactValue(await reader(installation, owned, withAuthentication));
        owned.signal.throwIfAborted();
        return result;
      }), refusal => refusal ?? { kind: 'unsupported', reason: 'brain installation unavailable' });
    },
    accountUsage(options: BrainAccountUsageOptions, reader: UsageQuery): Promise<BrainAccountUsage> {
      return read(options, async (installation, owned, _key, redactValue, authenticate) => {
        if (config.authenticate === undefined) {
          return redactValue(await reader(installation, owned));
        }
        const run: OwnedReaderOptions['run'] = (command, args, commandOptions) => {
          const signal = commandOptions.signal === undefined || commandOptions.signal === owned.signal
            ? owned.signal : AbortSignal.any([owned.signal, commandOptions.signal]);
          return authenticate(commandOptions.env, signal, env => owned.run(command, args, { ...commandOptions, env, signal }));
        };
        return redactValue(await reader(installation, { ...owned, run }));
      }, refusal => refusal === undefined
        ? { kind: 'unsupported', reason: 'unsupported_installation' }
        : { kind: 'unsupported', reason: 'version_unsupported', requiredVersion: refusal.requiredVersion,
          ...(refusal.installedVersion === undefined ? {} : { installedVersion: refusal.installedVersion }) });
    },
  };
}
