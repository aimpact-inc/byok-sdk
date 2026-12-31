import { testExecutionScratch } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { AgentEvent } from '@byok-sdk/wire';
import { startDurablePi } from '../adapters/pi-durable/session';
import { type MessageDraftDelta, sealRuntimeOperationManifest } from '@byok-sdk/runtime';
import { StubRuntimeAdapter } from './fixtures/stub-adapter';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import type { DriverSession } from '../adapters/runtime-session.js';

interface WorkerPlan {
  complete?: boolean;
  crash?: boolean;
  exitBeforeReceipt?: boolean;
  exitOnToolAck?: boolean;
  holdStart?: boolean;
  refuseStart?: boolean;
  retiredResultFrame?: boolean;
  projectionDigest?: string;
}
const roots: string[] = [];
const sessions: DriverSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture(plan: WorkerPlan[]) {
  const started = await start(plan);
  if ('startError' in started) throw started.startError;
  return started;
}
/** Starts the durable lane over the inert worker; a start failure is returned, not thrown. */
async function start(plan: WorkerPlan[], options: { blockConfigWrite?: boolean; signal?: AbortSignal } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fix-pi-durable-recovery-')));
  roots.push(root);
  const home = path.join(root, 'home');
  await mkdir(home);
  await writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
  const journal: string[] = [];
  const children: ChildProcess[] = [];
  const scratch = await testExecutionScratch();
  // A directory where the launch config goes makes its write fail after replica admission.
  if (options.blockConfigWrite) await mkdir(path.join(scratch.sdkDir, 'config.json'));
  const release = vi.fn(() => scratch.release());
  // The injected spawn launches only our inert fixture, never Pi.
  const starting = startDurablePi({
    input: { kind: 'instruction', env: {}, scratch, signal: options.signal,
      instruction: 'synthetic instruction', mcpEnv: {},
      manifest: sealRuntimeOperationManifest({
        taskId: 'task', cwd: home, workspace: { workspaceDir: home }, runtimeId: 'pi',
        descriptor: new StubRuntimeAdapter().descriptor, requiredToolsetIds: [], requiredSkillIds: [], forwardedEnvironmentNames: [],
        agentRef: { agentId: 'agent', profileRevision: 'revision' },
        lease: { leaseId: 'lease', canonicalHome: home },
        selection: { mode: 'byok-profile', modelId: 'test', providerProfile: { profileRef: 'probe', profileRevision: '1', profileHash: `sha256:${'a'.repeat(64)}`, requiredCapabilities: [] } },
      }),
      durableContext: { replicaRoot: path.join(root, 'replica'), tenantId: 'tenant', lifecycle: { ownsLease: () => true,
        record: async (kind: string, count: number) => { journal.push(`${kind}:${count}`); } } },
    },
    runtimeLaunch: { scratch, kind: 'pi-durable', credentialSource: 'keys-profile', command: process.execPath, fixedArgs: [], cwd: root,
      projectionDir: path.join(root, 'projection'), env: {}, release, sessionCwd: home },
    replicaRoot: path.join(root, 'replica'),
    launcher: { command: 'inert-test-launcher', profileDbPath: path.join(root, 'unused-profiles'), sessionDir: path.join(root, 'unused-sessions') },
    launcherArgs: [],
    spawnFn: ((_command: string, _args?: readonly string[], options?: SpawnOptions) => {
      const child = spawn(process.execPath, [path.join(import.meta.dirname, 'fixtures/fix-pi-durable-recovery-worker.mjs'), root, String(children.length)], options ?? {});
      children.push(child);
      return child;
    }) as typeof spawn,
  });
  let session: DriverSession;
  try { session = await starting; }
  catch (startError) { return { startError, children, release }; }
  sessions.push(session);
  const events: Array<AgentEvent | MessageDraftDelta> = [];
  let failure: unknown;
  const collect = async () => {
    try { for await (const event of session.events) events.push(event); }
    catch (error) { failure = error; }
  };
  return { root, session, journal, children, events, release, collect, failure: () => failure,
    starts: async () => (await readFile(path.join(root, 'starts.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)),
    modelCalls: async () => (await readFile(path.join(root, 'model-calls'), 'utf8')).trim().split('\n'),
  };
}
function assertFailed(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.failure()).toMatchObject({ phase: 'run', retry: 'non-retryable' });
  expect(f.events.filter(event => event.type === 'error')).toHaveLength(1);
  expect(f.events.filter(event => event.type === 'turn_end')).toHaveLength(0);
  expect(f.events.filter(event => event.type === 'artifact')).toHaveLength(0);
}

// Durable admission is POSIX-only; native Windows ownership is outside this test.
// Wire v3: completion is the worker's durable_complete alone. A result-document
// outcome is staged by the daemon through submit_result, so no generation
// carries or redelivers a document and the Session exposes none.
describe.skipIf(process.platform === 'win32')('F16-1 durable completion across worker generations', () => {
  it('recovers a completion after death before it, without a second model call', async () => {
    const f = await fixture([{ crash: true }, { complete: true }]);
    await f.collect();
    expect(f.failure()).toBeUndefined();
    expect(f.events).toEqual([{ type: 'turn_end' }]);
    expect(f.session).not.toHaveProperty('resultDocument');
    expect(f.journal).toEqual(['respawn-intent:1']);
    expect(f.children).toHaveLength(2);
    expect((await f.starts()).map(command => ({ resume: command.resume, projectionDigest: command.projectionDigest }))).toEqual([
      { resume: false }, { resume: true, projectionDigest: 'a'.repeat(64) },
    ]);
    expect(await f.modelCalls()).toEqual(['synthetic-model-call']);
    await f.session.close();
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.children.every(child => child.exitCode !== null || child.signalCode !== null)).toBe(true);
  });

  it('completes in the first generation', async () => {
    const f = await fixture([{ complete: true }]);
    await f.collect();
    expect(f.failure()).toBeUndefined();
    expect(f.events.map(event => event.type)).toEqual(['turn_end']);
    expect(f.children).toHaveLength(1);
    expect(await f.modelCalls()).toHaveLength(1);
  });

  it('completes through both permitted crash recoveries', async () => {
    const f = await fixture([{ crash: true }, { crash: true }, { complete: true }]);
    await f.collect();
    expect(f.failure()).toBeUndefined();
    expect(f.events.map(event => event.type)).toEqual(['turn_end']);
    expect(f.journal).toEqual(['respawn-intent:1', 'respawn-intent:2']);
    expect(await f.modelCalls()).toHaveLength(1);
  });

  it.each([false, true])('refuses the retired durable_result frame (recovered: %s)', async recovered => {
    const f = await fixture([...(recovered ? [{ crash: true }] : []), { retiredResultFrame: true, complete: true }]);
    await f.collect();
    assertFailed(f);
    expect(f.failure()).toMatchObject({ failure: { class: 'unknown' } });
    expect(f.children).toHaveLength(recovered ? 2 : 1);
  });

  it('fails once the two respawns are exhausted', async () => {
    const f = await fixture([{ crash: true }, { crash: true }, { crash: true }]);
    await f.collect();
    assertFailed(f);
    // The last worker ended on its own and could not be recovered (#869).
    expect(f.failure()).toMatchObject({ failure: { class: 'runtime_exited' } });
    expect(f.events.map(event => event.type)).toEqual(['error']);
    expect(f.journal).toEqual(['respawn-intent:1', 'respawn-intent:2']);
    expect(f.children).toHaveLength(3);
    expect(await f.modelCalls()).toHaveLength(1);
  });

  it('still refuses a changed provider projection on recovery', async () => {
    const f = await fixture([{ crash: true }, { complete: true, projectionDigest: 'b'.repeat(64) }]);
    await f.collect();
    assertFailed(f);
    // The respawned worker answered: its refusal, not an exit, ends the run.
    expect(f.failure()).toMatchObject({ failure: { class: 'unknown' } });
    expect(f.events.map(event => event.type)).toEqual(['error']);
    expect(f.children).toHaveLength(2);
  });
  it('fails as runtime_exited when the worker ends on its own while a tool acknowledgement awaits its reply', async () => {
    const f = await fixture([{ exitOnToolAck: true }]);
    await f.collect();
    assertFailed(f);
    expect(f.failure()).toMatchObject({ failure: { class: 'runtime_exited' } });
    expect(f.journal).toEqual(['tool-intent:0']);
    expect(f.children).toHaveLength(1);
  });

  it('fails as runtime_exited when a respawned worker ends on its own before its start receipt', async () => {
    const f = await fixture([{ crash: true }, { exitBeforeReceipt: true }]);
    await f.collect();
    assertFailed(f);
    expect(f.failure()).toMatchObject({ failure: { class: 'runtime_exited' } });
    expect(f.children).toHaveLength(2);
  });
});

// #869: the lane's start failures are typed, never an adapter contract violation.
describe.skipIf(process.platform === 'win32')('durable start contract', () => {
  it('reports a worker that ends on its own before its start receipt as runtime_exited', async () => {
    const started = await start([{ exitBeforeReceipt: true }]);
    expect(started).toHaveProperty('startError');
    const { startError, children, release } = started as { startError: unknown; children: ChildProcess[]; release: () => unknown };
    expect(startError).toBeInstanceOf(RuntimeExecutionFailure);
    expect(startError).toMatchObject({
      phase: 'start', retry: 'non-retryable',
      message: 'durable runtime start failed', failure: { class: 'runtime_exited' },
    });
    expect(children).toHaveLength(1);
    expect(release).toHaveBeenCalledOnce();
  });

  it('disposes the admitted replica and releases the launch when the config write fails', async () => {
    const started = await start([{ complete: true }], { blockConfigWrite: true });
    const { startError, children, release } = started as { startError: unknown; children: ChildProcess[]; release: () => unknown };
    expect(startError).toMatchObject({
      phase: 'start', retry: 'non-retryable',
      message: 'durable runtime start failed', failure: { class: 'unknown' },
    });
    expect(children).toHaveLength(0);
    expect(release).toHaveBeenCalledOnce();
  });

  it('fails a start the worker never answers once the start is aborted, and reaps the worker (#2308)', async () => {
    const deadline = new AbortController();
    const starting = start([{ holdStart: true }], { signal: deadline.signal });
    // The abort stands in for the daemon's startup deadline, after the worker took the start.
    await vi.waitFor(async () => expect(await readFile(path.join(roots.at(-1)!, 'starts.jsonl'), 'utf8')).not.toBe(''), { timeout: 10_000 });
    deadline.abort();
    const { startError, children, release } = await starting as { startError: Error; children: ChildProcess[]; release: () => unknown };
    expect(startError).toMatchObject({
      phase: 'start', retry: 'non-retryable',
      message: 'durable runtime start failed', failure: { class: 'unknown' },
    });
    expect((startError.cause as Error).message).toBe('the start was aborted before pi answered');
    expect(release).toHaveBeenCalledOnce();
    expect(children).toHaveLength(1);
    expect(children[0]!.exitCode !== null || children[0]!.signalCode !== null).toBe(true);
  });

  it('reports a refused start as unknown', async () => {
    const started = await start([{ refuseStart: true }]);
    const { startError, release } = started as { startError: unknown; release: () => unknown };
    expect(startError).toMatchObject({
      phase: 'start', retry: 'non-retryable',
      message: 'durable runtime start failed', failure: { class: 'unknown' },
    });
    expect(release).toHaveBeenCalledOnce();
  });
});
