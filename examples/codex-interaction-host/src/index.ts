import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  RuntimeStartupDisposalFailure,
  isRuntimeStartupDisposalFailure,
  sealRuntimeOperationManifest,
} from '@byok-sdk/runtime';
import { type ExecutionScratch, createExecutionScratch } from '@byok-sdk/platform';
import { CodexAdapter } from '@byok-sdk/worker/codex';
import { type CodexInteractionSession, TerminalInteractionHost } from './terminal-host';
import { fixtureScenarios, type FixtureScenario } from './scenarios';

export { TerminalInteractionHost } from './terminal-host';
export { fixtureScenarios, type FixtureScenario } from './scenarios';
export interface FixtureHostOptions {
  readonly scenario: FixtureScenario;
  readonly input: Readable;
  readonly output: Writable;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Synthetic protocol frames only. Never use this facility for a live transport. */
  readonly fixtureReceiptPath?: string;
}

/**
 * Offline-only executable composition. There is intentionally no caller-provided
 * executable, instruction, workspace, provider, credentials, MCP config or live mode.
 */
export async function startFixtureHost(options: FixtureHostOptions): Promise<{
  host: TerminalInteractionHost; session: CodexInteractionSession; done: Promise<void>; close(): Promise<void>;
}> {
  if (!fixtureScenarios.includes(options.scenario)) throw new Error('unknown fixture scenario');
  options.signal?.throwIfAborted();
  const host = new TerminalInteractionHost(randomUUID(), randomUUID(), options.output, options.timeoutMs);
  let workspace: string | undefined;
  let scratchRoot: string | undefined;
  let scratch: ExecutionScratch | undefined;
  const removeWorkspace = async () => { await scratch?.release(); if (scratchRoot) await rm(scratchRoot, { recursive: true, force: true }); if (workspace) await rm(workspace, { recursive: true, force: true }); };
  const instruction = 'Synthetic native-interaction fixture. Do not execute any command.';
  const env = { PATH: process.env.PATH, FAKE_HOST_SCENARIO: options.scenario,
    ...(options.fixtureReceiptPath ? { FAKE_HOST_RECEIPT: options.fixtureReceiptPath } : {}) };
  let started: CodexInteractionSession | undefined;
  let detachAbort = () => {};
  try {
    const command = fileURLToPath(new URL('../fixtures/fake-codex.mjs', import.meta.url));
    // The fixture is a node script: its version probe needs the Host's PATH, declared through the public policy.
    const adapter = new CodexAdapter({ resolveBin: () => ({ command, source: 'path' }),
      runtimeEnvironment: { pass: ['PATH'] }, nativeInteractions: host.nativeInteractions });
    workspace = await mkdtemp(path.join(tmpdir(), 'byok-codex-reference-'));
    // macOS tmpdir() resolves past the 61-byte scratch root limit; /tmp resolves to /private/tmp.
    scratchRoot = await mkdtemp(path.join(await realpath(process.platform === 'win32' ? tmpdir() : '/tmp'), 's-'));
    scratch = await createExecutionScratch({ root: scratchRoot });
    const prepared = await adapter.prepare({ offer: { instruction, target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } } },
      descriptor: adapter.driverDescriptor, requiredToolsetIds: [] });
    if (prepared.kind === 'reject') throw new Error('fixture adapter refused');
    host.assertOutputAvailable();
    options.signal?.throwIfAborted();
    const manifest = sealRuntimeOperationManifest({ taskId: host.taskId, runtimeId: 'codex',
      descriptor: adapter.driverDescriptor, requiredToolsetIds: [], requiredSkillIds: [],
      workspace: { workspaceDir: workspace }, forwardedEnvironmentNames: Object.keys(env).sort() });
    started = await prepared.operation.start({ scratch, kind: 'instruction', manifest, instruction, env, signal: options.signal });
    const session = started;
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      if (closing) return closing;
      const attempt = (async () => {
        host.stop();
        options.signal?.removeEventListener('abort', abort);
        // Retain ownership/listeners/workspace until SDK disposal completes.
        await session.close();
        await removeWorkspace();
        host.releaseOutput();
      })();
      closing = attempt;
      void attempt.catch(() => { if (closing === attempt) closing = undefined; });
      return attempt;
    };
    const abort = () => { void close().catch(() => host.write('disposal-failed', {})); };
    options.signal?.addEventListener('abort', abort, { once: true });
    detachAbort = () => options.signal?.removeEventListener('abort', abort);
    if (options.signal?.aborted) { await close(); options.signal.throwIfAborted(); }
    host.bind(session);
    host.write('host', { mode: 'offline-fixture-only', hostSessionId: host.hostSessionId, taskId: host.taskId,
      generation: session.interactions!.generation, sessionRef: session.sessionRef,
      warning: 'Provider requests are untrusted display data. Only local input can answer. Receipts prove a local transport write, not tool execution.' });
    host.assertOutputAvailable();
    host.connectInput(options.input, () => { void close().catch(() => host.write('disposal-failed', {})); });
    host.assertOutputAvailable();
    const done = (async () => {
      try {
        for await (const event of session.events) {
          // Never turn assistant/provider output into control input or persisted logs.
          if (event.type === 'turn_end') { host.write('turn-ended', {}); break; }
        }
      } catch (error) {
        host.write('session-ended', { status: 'failed' }); throw error;
      } finally { await close(); }
    })();
    return { host, session, done, close };
  } catch (error) {
    host.stop(); detachAbort();
    const cleanup = async () => { await removeWorkspace(); host.releaseOutput(); };
    // Startup/output/setup failure may still own a process. Keep the recovery
    // handle, listeners and workspace until disposal has a confirmed receipt.
    if (isRuntimeStartupDisposalFailure(error)) {
      throw new RuntimeStartupDisposalFailure(async () => { await error.retryDisposal(); await cleanup(); }, { cause: error });
    }
    if (started) {
      const owned = started;
      try { await owned.close(); } catch (cause) {
        throw new RuntimeStartupDisposalFailure(async () => { await owned.close(); await cleanup(); }, { cause });
      }
    }
    await cleanup(); throw error;
  }
}
