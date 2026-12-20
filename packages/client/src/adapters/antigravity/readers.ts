import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { OwnedReaderOptions, ReaderInstallation, VersionRefusal } from '../../runtime/oar-reader-contract.js';
import { compareRuntimeSemver } from '../../runtime/compare-runtime-semver.js';
import { agyMinimumVersion, openCommandPipe } from '../npm-acp/transport.js';
import { readNpmRuntime, type ReaderResults } from '../npm-reader.js';
import { runDetectCommand } from '../detect-outcome.js';

const operations = {
  'agy.models': ['acp', 'conversations'],
  'agy.usage': ['models', '/usage', '/credits'],
  'agy.auth': ['models'],
} as const;

type Query = keyof typeof operations;
type Reader = Pick<OwnedReaderOptions, 'env' | 'timeoutMs' | 'signal' | 'run'> & Partial<Pick<OwnedReaderOptions, 'spawn'>>;
type Agent = ReturnType<OwnedReaderOptions['spawn']>;

/** The relay closed its end. `EOF` is the write error of a closed pipe on Windows. */
const relayHungUp = (error: unknown): boolean => ['EPIPE', 'ECONNRESET', 'EOF'].includes((error as NodeJS.ErrnoException | undefined)?.code ?? '');

/**
 * OAR owns model menus, conversation cleanup, sign-in and quota interpretation.
 * Only BYOK launches the CLI, with a fresh proxy for each keyed quota command.
 * The reader worker gets no account state for its optional token and plan probes.
 */
async function read<K extends Query>(query: K, installation: ReaderInstallation, reader: Reader): Promise<ReaderResults[K]> {
  reader.signal?.throwIfAborted();
  const stop = new AbortController();
  const signal = reader.signal ? AbortSignal.any([reader.signal, stop.signal]) : stop.signal;
  const channels: Record<string, Awaited<ReturnType<typeof openCommandPipe>>> = {};
  const tasks: Promise<void>[] = [];
  let agent: Agent | undefined;
  const failed = (error: unknown) => stop.abort(error);
  // OAR hangs up once it has its answer, and agy can still be sending. The worker reports a read that really broke.
  const channelFailed = (error: unknown) => { if (!relayHungUp(error)) failed(error); };
  const isolated = query === 'agy.models' ? undefined : await mkdtemp(path.join(tmpdir(), 'byok-agy-read-'));
  try {
    for (const operation of operations[query]) {
      signal.throwIfAborted();
      channels[operation] = await openCommandPipe((socket, args) => {
        signal.throwIfAborted();
        if ((args[0] === '-p' ? args[1] : args[0]) !== operation) throw new Error('Unexpected agy reader command');
        if (operation === 'acp') {
          if (!reader.spawn) throw new Error('Missing agy model reader');
          const child = agent = reader.spawn(installation.command, args, { cwd: process.cwd(), env: reader.env });
          child.onLine(line => { if (socket.writable) socket.write(line + '\n'); });
          child.onExit(() => socket.end());
          socket.once('close', child.kill);
          return line => { void child.spawned.then(() => child.write(line + '\n')).catch(failed); };
        }
        tasks.push((async () => {
          // session/close can leave a conversation. Join the actual ACP tree before OAR cleans it.
          if (operation === 'conversations') await agent?.dispose();
          signal.throwIfAborted();
          const result = await reader.run(installation.command, args, { env: reader.env, signal, timeoutMs: reader.timeoutMs });
          if (!socket.destroyed) socket.end(JSON.stringify(result));
        })().catch(failed));
        return undefined;
      }, channelFailed);
    }
    const env: Record<string, string> = { BYOK_AGY_READS: JSON.stringify(channels) };
    if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    if (isolated) {
      env.HOME = env.USERPROFILE = env.XDG_RUNTIME_DIR = isolated;
    } else {
      // OAR's cleanup decision depends on whether --gemini-dir is this CLI home's default.
      for (const key of ['HOME', 'USERPROFILE', 'GEMINI_HOME']) {
        const value = reader.env[key];
        if (value !== undefined) env[key] = value;
      }
    }
    signal.throwIfAborted();
    return await readNpmRuntime(query, installation, { env, timeoutMs: reader.timeoutMs, signal });
  } catch (error) {
    if (stop.signal.aborted) throw stop.signal.reason;
    throw error;
  } finally {
    stop.abort();
    await Promise.allSettled(tasks);
    try { await agent?.dispose(); }
    finally {
      try { await Promise.all(Object.values(channels).map(channel => channel.dispose())); }
      finally { if (isolated) await rm(isolated, { recursive: true, force: true }); }
    }
  }
}

export const agyModels = (installation: ReaderInstallation, reader: OwnedReaderOptions) => read('agy.models', installation, reader);
export const agyUsage = (installation: ReaderInstallation, reader: OwnedReaderOptions) => read('agy.usage', installation, reader);

export async function agySignIn(installation: ReaderInstallation, env: Record<string, string>, timeoutMs: number, caller?: AbortSignal) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  try {
    return await read('agy.auth', installation, {
      env, timeoutMs, signal,
      async run(command, args, options) {
        const result = await runDetectCommand(command, args, options);
        if (result.kind === 'aborted') throw result.reason;
        if (result.kind === 'ok') return { ok: true, exitCode: 0, stdout: result.stdout, stderr: result.stderr };
        if (result.kind === 'nonzero') return { ok: false, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
        return { ok: false, exitCode: null, stdout: '', stderr: '' };
      },
    });
  } catch {
    caller?.throwIfAborted();
    return 'unknown';
  }
}

/** The native CLI must report a bare stable release, including when a Host lowers the SDK floor. */
export async function agyVersionRefusal(version: string | undefined): Promise<VersionRefusal | null> {
  const requiredVersion = await agyMinimumVersion();
  if (version && /^\d+\.\d+\.\d+$/.test(version) && (compareRuntimeSemver(version, requiredVersion) ?? -1) >= 0) return null;
  const installedVersion = version && /^\d+\.\d+\.\d+(?:-[A-Za-z\d.-]+)?$/.test(version) ? version : undefined;
  return {
    kind: 'unsupported', code: 'version_unsupported', requiredVersion,
    ...(installedVersion === undefined ? {} : { installedVersion }),
    reason: `Antigravity requires a stable agy CLI ${requiredVersion} or newer with native ACP; this installation reports ${installedVersion ?? "an unrecognized CLI version"}`,
  };
}
