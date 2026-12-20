import { createRuntimeReaders } from '../../runtime/runtime-readers.js';
import { sessionCredentialRedactor } from '../../runtime/claude-session-runtime.js';
import { runWithByokOarHost } from '../../runtime/oar-host.js';
import { createOwnedLineProcessSpawn } from '../../runtime/owned-line-process.js';
import { createOwnedTerminalSpawn } from '../../runtime/owned-terminal-process.js';
import { withoutProviderCredentials } from '../provider-credential-environment.js';
import { resolveRuntimeInvocation, runtimeInvocationHost } from '../runtime-invocation.js';
import { oarStartClassifier, runtimeStartFailure } from '../runtime-start-failure.js';
import type { RuntimeAdapter } from '../../types.js';
import type { RuntimeListModelsOptions } from '../../runtime/runtime-reader-types.js';
import type { AcpRecord, StartAcpSession } from '../../runtime/acp-session-runtime.js';
import type { OwnedSessionChild } from '../acp-dialect.js';
import { haltGate } from '../session-kit.js';
import type { OpenCodeAdapterOptions } from './opencode-adapter.js';
import { opencodeVersionToken } from './opencode-version.js';

export function createModelReader(adapter: RuntimeAdapter, options: OpenCodeAdapterOptions,
  command: (env: Readonly<Record<string, string>>) => string) {
  const readers = createRuntimeReaders(adapter, {
    nativeAssetRoot: options.nativeAssetRoot, spawnFn: options.spawnFn, command,
    version: opencodeVersionToken, environment: env => ({ env: withoutProviderCredentials(env) }),
  });
  return (request: RuntimeListModelsOptions) => readers.listModels(request, async (installation, reader) => {
    const { opencodeListModels } = await import('#byok-oar-readers');
    return opencodeListModels(installation, reader);
  });
}

export async function sessionCapabilities(installation: Parameters<StartAcpSession>[0]) {
  return (await import('#byok-acp-runtime')).opencodeSessionCapabilities(installation);
}

export async function startFailureMapper() {
  const acp = await import('#byok-acp-runtime');
  const classify = oarStartClassifier(acp);
  return (error: unknown, exitedOnItsOwn: boolean) => runtimeStartFailure(error, {
    classify: cause => cause instanceof acp.AcpError && (cause.kind === 'timeout' || cause.kind === 'startup_directory')
      ? { retry: 'retryable', failure: { class: 'unknown' } }
      : classify(cause),
    exitedOnItsOwn, runtime: 'opencode',
  });
}

interface OpenHooks {
  signal?: AbortSignal;
  checkOpen(): void;
  own(child: OwnedSessionChild): void;
  onExit(child?: OwnedSessionChild, error?: unknown): void;
  failed(): boolean;
  onReady(id: string): void;
  onRecord(record: AcpRecord): void;
}

export async function openSession(installation: Parameters<StartAcpSession>[0], session: Parameters<StartAcpSession>[1],
  options: OpenCodeAdapterOptions, hooks: OpenHooks) {
  const acp = await import('#byok-acp-runtime');
  hooks.checkOpen();
  const { env } = session;
  const redactor = sessionCredentialRedactor({ env, mcpServers: session.mcpServers });
  const spawn = createOwnedLineProcessSpawn({ nativeAssetRoot: options.nativeAssetRoot, spawnFn: options.spawnFn, label: 'opencode acp', stderrRedactor: redactor });
  return runWithByokOarHost({
    spawnLineProcess: (bin, args, opts) => {
      hooks.signal?.throwIfAborted();
      hooks.checkOpen();
      const invocation = resolveRuntimeInvocation(bin, runtimeInvocationHost(opts.env));
      const child = spawn(invocation.command, [...invocation.args, ...args], opts);
      hooks.own(child);
      void child.exited.then(() => { if (child.exitedOnItsOwn) hooks.onExit(child); }, error => hooks.onExit(child, error));
      const exited = new Promise<number | null>(resolve => child.onExit(resolve));
      return { ...haltGate(child, hooks.failed), exited };
    },
    spawnTerminal: (bin, args, opts) => {
      const spawnTerminal = createOwnedTerminalSpawn({ nativeAssetRoot: options.nativeAssetRoot, spawnFn: options.spawnFn });
      if (opts.shell) return spawnTerminal(bin, args, opts);
      const invocation = resolveRuntimeInvocation(bin, runtimeInvocationHost(opts.env));
      return spawnTerminal(invocation.command, [...invocation.args, ...args], opts);
    },
    runExecutable: async (bin, args, opts) => {
      hooks.signal?.throwIfAborted();
      const invocation = resolveRuntimeInvocation(bin, runtimeInvocationHost(opts.env));
      const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
      const child = spawn(invocation.command, [...invocation.args, ...args], {
        ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
        env: opts.env,
        onOutput(stream, chunk) { chunks[stream].push(chunk); },
      });
      const timer = setTimeout(() => { child.kill(); }, opts.timeoutMs);
      const abort = () => { child.kill(); };
      opts.signal?.addEventListener('abort', abort, { once: true });
      try {
        await child.spawned;
        const exitCode = await child.exited;
        return { ok: exitCode === 0, exitCode, stdout: Buffer.concat(chunks.stdout).toString(), stderr: Buffer.concat(chunks.stderr).toString() };
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', abort);
      }
    },
    ...(hooks.signal === undefined ? {} : { startupSignal: hooks.signal }),
    onReady: hooks.onReady,
    onRecord: hooks.onRecord,
  }, () => acp.opencodeSession(installation, session));
}
