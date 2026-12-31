import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { ResultContract, ResultSchema } from '@byok-sdk/wire';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { type EmbeddedHost, openEmbeddedHost } from '@byok-sdk/host/node';
import { runConclusion, runId } from '@byok-sdk/kernel';
import { RunIdReusedError } from '@byok-sdk/store';
import { type OpenedDevice, openDevice } from '@byok-sdk/device';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import type { AgentEgressPolicy } from '@byok-sdk/wire';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalBtwHost, GOAL_RESULT_CONTRACT, BTW_RESULT_CONTRACT, GOAL_RESULT_SCHEMA, BTW_RESULT_SCHEMA, type BotTarget, type RunHost, onlyAttempt, submitInput } from './goal-btw';
import { SqliteGoalBtwStore, HostFormatError, HostRevisionConflict } from './goal-btw-store';
import { BotStubAdapter, waitForReady, waitForTaskCleanup } from './goal-btw.test-support';

const policy: AgentEgressPolicy = {
  policyRevision: 'example-bot-v1', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
  reliable: { maxPendingEventsPerAgent: 16, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 16384 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
};
const KEEP_MS = 7n * 24n * 60n * 60n * 1000n;
const admit = (contract: string, schema: unknown, result: unknown) => new ResultContract(contract, new ResultSchema(schema)).admit(result);
const result = (outcome: string, rest: object = {}) => ({ contract: GOAL_RESULT_CONTRACT, outcome, ...rest });

describe('copy-and-own goal/btw Host, public SDK over real HTTP', () => {
  let root: string; let sdk: EmbeddedHost; let device: OpenedDevice; let adapter: BotStubAdapter;
  let closeHttp: () => Promise<void>; let store: SqliteGoalBtwStore; let host: GoalBtwHost;
  let deviceId: string; let now: number; let dbPath: string;
  let extraStores: SqliteGoalBtwStore[];
  const accepted: (outcome: unknown) => boolean = () => true; // Fixture acceptance, not a production semantic proof.
  const target = (agentId = 'main-agent'): BotTarget => ({
    deviceId, agentRef: { agentId, profileRevision: '1' }, target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, egressPolicy: policy,
  });
  const runOf = (taskId: string) => sdk.runs.get(sdk.tenant, runId(taskId));
  const offerOf = (taskId: string) => sdk.runs.offer(sdk.tenant, onlyAttempt(taskId));
  const terminalOf = (taskId: string) => sdk.runs.terminal(sdk.tenant, onlyAttempt(taskId));
  /** Asked for. The device can still be about to stop. */
  async function isCancelled(taskId: string): Promise<boolean> {
    const run = await runOf(taskId);
    return run?.phase.phase === 'stopping' || (run !== null && runConclusion(run)?.kind === 'cancelled');
  }
  let sessionsByTask: Map<string, BotStubAdapter['sessionList'][number]>;
  const session = (taskId: string) => sessionsByTask.get(taskId)!;
  /** The Host of the SDK with another `submit`. */
  const withSubmit = (submit: RunHost['runs']['submit']): RunHost => ({ tenant: sdk.tenant, runs: {
    submit, get: (...args) => sdk.runs.get(...args), terminal: (...args) => sdk.runs.terminal(...args), cancel: (...args) => sdk.runs.cancel(...args),
  } });
  function newGoal(id = 'goal', budget = 3, deadline = now + 10_000, agent = 'main-agent') {
    return host.startGoal({ id, objective: 'Complete the approved task', target: target(agent), maxSteps: budget, deadline });
  }
  async function running(taskId: string): Promise<void> {
    const before = sessionsByTask.has(taskId) ? undefined : sessionsByTask.size;
    await vi.waitFor(async () => expect((await sdk.runs.attempt(sdk.tenant, onlyAttempt(taskId)))?.phase.phase).toBe('running'), { timeout: 5000 });
    if (before !== undefined) {
      await vi.waitFor(() => expect(adapter.sessionList.length).toBeGreaterThan(before), { timeout: 5000 });
      sessionsByTask.set(taskId, adapter.sessionList[before]!);
    }
    expect(sessionsByTask.has(taskId)).toBe(true);
  }
  async function terminal(taskId: string): Promise<void> {
    await vi.waitFor(async () => expect(await terminalOf(taskId)).not.toBeNull(), { timeout: 5000 });
  }
  async function startStep(id = 'goal', taskId = 'step-1') {
    const goal = newGoal(id);
    const reserved = host.reserveGoalStep(id, goal.revision, taskId, 'Frozen Host transcript prefix');
    const sent = await host.sendGoalStep(id, reserved.revision); await running(taskId); return sent;
  }
  async function side(id = 'side', taskId = 'side-1', mainTaskId = 'step-1') {
    const reserved = await host.reserveBtw({ id, taskId, mainTaskId, mainDestination: 'main-thread', destination: `btw:${id}`,
      snapshotRevision: 'prefix-v1', snapshot: 'Only the Host-selected prefix', question: 'Explain the API', target: target('side-agent') });
    const sent = await host.sendBtw(id, reserved.revision); await running(taskId); return sent;
  }
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'gb-')); now = 1_000_000; extraStores = [];
    sdk = await openEmbeddedHost({ path: ':memory:', productId: 'goal-btw-test', keepMs: KEEP_MS, longPollHoldMs: 100 });
    const listening = await new Promise<{ url: string; close: () => Promise<void> }>(resolve => {
      const http = serve({ fetch: sdk.fetch, port: 0, hostname: '127.0.0.1' }, info => resolve({
        url: `http://127.0.0.1:${info.port}`, close: () => new Promise<void>(done => { http.close(() => done()); if ('closeAllConnections' in http) http.closeAllConnections(); }),
      }));
    });
    closeHttp = listening.close;
    adapter = new BotStubAdapter(); sessionsByTask = new Map();
    const storeDir = path.join(root, 'sdk');
    device = await openDevice({
      rootPath: storeDir,
      settings: { productId: 'goal-btw-test', deviceName: 'ci-smoke', serverUrl: listening.url },
      runtimes: [{ runtime: adapter }],
      providerSecrets: new InMemoryKeyStore(),
      engine: { localAgentRelease: { version: '0.0.0-example-stub' }, productName: 'Example Bot', deviceName: 'ci-smoke',
        productId: 'goal-btw-test', serverUrl: listening.url, storeDir,
        agentHome: { hostStorageRoot: path.join(root, 'homes') }, agentEgress: { policy } },
      engineOverrides: { deviceCredentials: new InMemoryDeviceCredentialBackend(), longPoll: { retryDelayMs: 10, idleDelayMs: 10 } },
    });
    const pair = await sdk.createPairingCode();
    deviceId = (await device.pair(pair.code)).installation;
    await device.start(); await waitForReady(device);
    dbPath = path.join(root, 'host.sqlite'); store = new SqliteGoalBtwStore(dbPath, 'goal-btw-test');
    host = new GoalBtwHost(sdk, store, () => now, (_goal, verdict) => accepted(verdict));
  });
  afterEach(async () => {
    await device?.close(); await sdk?.close(); await closeHttp?.(); store?.close(); extraStores?.forEach(s => s.close());
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('T2: reserved input -> real offer -> continue -> fresh step -> complete, no native followUp', async () => {
    const sent = await startStep();
    expect((await runOf('step-1'))?.submission.installation).toBe(deviceId);
    const offer = await offerOf('step-1');
    expect(offer).toMatchObject({ target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, session: { mode: 'fresh' },
      agentRef: target().agentRef, terminalProjection: { mode: 'result-document', contract: GOAL_RESULT_CONTRACT, schema: GOAL_RESULT_SCHEMA } });
    expect(offer).not.toHaveProperty('sessionRef'); expect(offer).not.toHaveProperty('messageEgress');
    session('step-1').finish(result('continue')); await terminal('step-1');
    const continued = await host.reconcileGoal('goal', sent.revision);
    expect(continued.value).toMatchObject({ status: 'active', steps: 1, lastTaskId: 'step-1', pending: null });
    await waitForTaskCleanup(device, session('step-1'));
    const second = host.reserveGoalStep('goal', continued.revision, 'step-2', 'Host accepted the first step');
    const sent2 = await host.sendGoalStep('goal', second.revision); await running('step-2');
    session('step-2').finish(result('complete')); await terminal('step-2');
    expect((await host.reconcileGoal('goal', sent2.revision)).value.status).toBe('complete');
    expect(adapter.starts).toHaveLength(2);
    expect(adapter.starts.every(s => s.resume === undefined)).toBe(true);
    expect(adapter.sessionList.every(s => s.steered === 0 && s.followedUp === 0)).toBe(true);
  });

  it('T1: B answers while A keeps running; work for the same A home waits before adapter start', async () => {
    await startStep(); const main = host.goal('goal'); const sent = await side();
    expect((await runOf('step-1'))?.phase.phase).toBe('working');
    const starts = adapter.starts.length;
    const { deviceId, ...selection } = target('main-agent');
    await submitInput(sdk, { deviceId, taskId: 'same-home-side', payload: { ...selection, session: { mode: 'fresh' }, instruction: 'side question',
      terminalProjection: { mode: 'result-document', contract: BTW_RESULT_CONTRACT, schema: BTW_RESULT_SCHEMA } } });
    expect((await runOf('same-home-side'))?.phase.phase).toBe('queued');
    expect(adapter.starts).toHaveLength(starts);
    session('side-1').finish({ contract: BTW_RESULT_CONTRACT, answer: 'An independent answer' }); await terminal('side-1');
    expect((await host.reconcileBtw('side', sent.revision)).value).toMatchObject({ status: 'complete', answer: 'An independent answer', destination: 'btw:side' });
    expect(host.goal('goal')).toEqual(main);
    expect((await runOf('step-1'))?.phase.phase).toBe('working'); expect((await runOf('same-home-side'))?.phase.phase).toBe('queued');
    expect(adapter.starts[0]!.cwd).not.toBe(adapter.starts[1]!.cwd);
    expect(session('step-1').steered).toBe(0);
  });

  it('refuses a profile-only different home and shared-destination btw', async () => {
    await startStep();
    const base = { id: 'bad', taskId: 'bad-task', mainTaskId: 'step-1', mainDestination: 'main', destination: 'side',
      snapshotRevision: '1', snapshot: '', question: 'question', target: target('side-agent') };
    await expect(host.reserveBtw({ ...base, target: { ...target('main-agent'), agentRef: { agentId: 'main-agent', profileRevision: '2' } } })).rejects.toThrow('different Agent home');
    await expect(host.reserveBtw({ ...base, destination: 'main' })).rejects.toThrow('independent');
    expect(adapter.starts).toHaveLength(1); expect(await runOf('bad-task')).toBeNull();
  });

  it('cancel btw targets only B and leaves A running', async () => {
    const main = await startStep(); const sent = await side();
    await host.cancelBtw('side', sent.revision); await terminal('side-1');
    expect(await isCancelled('side-1')).toBe(true);
    expect(await isCancelled('step-1')).toBe(false);
    expect(host.goal('goal')).toEqual(main);
  });

  it('cancel main leaves an existing btw free to complete', async () => {
    const main = await startStep(); const sent = await side();
    await host.cancelGoal('goal', main.revision);
    expect(await isCancelled('side-1')).toBe(false);
    session('side-1').finish({ contract: BTW_RESULT_CONTRACT, answer: 'Side survived' }); await terminal('side-1');
    expect((await host.reconcileBtw('side', sent.revision)).value.status).toBe('complete');
    expect(host.goal('goal').value.status).toBe('cancelled');
  });

  it('SQLite restart after reserve recovers the exact taskId and cannot submit twice', async () => {
    const goal = newGoal(); const reservation = host.reserveGoalStep('goal', goal.revision, 'restart-step', 'frozen');
    store.close(); store = new SqliteGoalBtwStore(dbPath, 'goal-btw-test'); host = new GoalBtwHost(sdk, store, () => now, () => true);
    expect(host.goal('goal')).toEqual(reservation);
    const sent = await host.recoverGoalStep('goal', reservation.revision); await running('restart-step');
    await host.recoverGoalStep('goal', sent.revision);
    expect(adapter.starts).toHaveLength(1);
    await expect(host.sendGoalStep('goal', sent.revision)).rejects.toThrow('explicit recovery');
  });

  it('recovery after SDK offer commit but lost acknowledgement reads the existing offer', async () => {
    const goal = newGoal(); const reserved = host.reserveGoalStep('goal', goal.revision, 'lost-ack', 'frozen');
    reserved.value.pending!.phase = 'sending';
    const sending = store.write('goal:goal', reserved.revision, reserved.value);
    await submitInput(sdk, sending.value.pending!.input); await running('lost-ack');
    store.close(); store = new SqliteGoalBtwStore(dbPath, 'goal-btw-test'); host = new GoalBtwHost(sdk, store, () => now, () => true);
    await host.recoverGoalStep('goal', sending.revision);
    expect(adapter.starts).toHaveLength(1); expect((await runOf('lost-ack'))?.attempts).toBe(1);
  });

  it('CAS across two SQLite connections permits one reservation; IDs survive settlement', () => {
    const goal = newGoal(); const secondStore = new SqliteGoalBtwStore(dbPath, 'goal-btw-test'); extraStores.push(secondStore);
    const secondHost = new GoalBtwHost(sdk, secondStore, () => now, () => true);
    const won = host.reserveGoalStep('goal', goal.revision, 'cas-first', '');
    expect(() => secondHost.reserveGoalStep('goal', goal.revision, 'cas-loser', '')).toThrow(HostRevisionConflict);
    expect(host.goal('goal')).toEqual(won);
    const other = newGoal('other', 3, now + 10000, 'other-agent');
    expect(() => host.reserveGoalStep('other', other.revision, 'cas-first', '')).toThrow('Host taskId has already been reserved');
    expect(host.goal('other').value.steps).toBe(0);
  });

  it('a step for a busy home waits, and starts once when the home is free', async () => {
    await startStep('occupier', 'occupying');
    const goal = newGoal(); const r = host.reserveGoalStep('goal', goal.revision, 'waiting-step', ''); const sent = await host.sendGoalStep('goal', r.revision);
    expect((await runOf('waiting-step'))?.phase.phase).toBe('queued'); expect(adapter.starts).toHaveLength(1);
    expect(await host.reconcileGoal('goal', sent.revision)).toEqual(sent);
    session('occupying').finish(result('complete')); await running('waiting-step');
    expect(adapter.starts).toHaveLength(2);
    expect((await runOf('occupying'))?.attempts).toBe(1);
    expect((await runOf('waiting-step'))?.attempts).toBe(1);
  });

  it.each(['failed', 'cancelled', 'declined'] as const)('%s is blocked with no automatic new execution', async mode => {
    const goal = mode === 'declined'
      ? host.startGoal({ id: 'goal', objective: 'Complete the approved task', target: { ...target(), egressPolicy: { ...policy, policyRevision: 'different' } }, maxSteps: 3, deadline: now + 10_000 })
      : newGoal();
    const r = host.reserveGoalStep('goal', goal.revision, 'blocked-step', ''); const sent = await host.sendGoalStep('goal', r.revision);
    if (mode === 'failed') { await running('blocked-step'); session('blocked-step').fail(); }
    if (mode === 'cancelled') { await running('blocked-step'); await sdk.runs.cancel(sdk.tenant, runId('blocked-step'), 'external cancel', BigInt(Date.now())); }
    await terminal('blocked-step');
    expect(runConclusion((await runOf('blocked-step'))!)?.kind).toBe(mode);
    const starts = adapter.starts.length;
    expect((await host.reconcileGoal('goal', sent.revision)).value.status).toBe('blocked');
    expect(adapter.starts).toHaveLength(starts);
    expect(() => host.reserveGoalStep('goal', host.goal('goal').revision, 'unapproved-retry', '')).toThrow('not active');
  });

  it('pause while in-flight retains complete verdict; resume is refused', async () => {
    const sent = await startStep(); const paused = host.pauseGoal('goal', sent.revision);
    session('step-1').finish(result('complete')); await terminal('step-1');
    const complete = await host.reconcileGoal('goal', paused.revision);
    expect(complete.value.status).toBe('complete');
    expect(() => host.resumeGoal('goal', complete.revision)).toThrow('cannot be resumed');
  });

  it('wait uses persisted notBefore and injected Host time without a background loop', async () => {
    const sent = await startStep(); session('step-1').finish(result('wait', { reason: 'external event', resumeAt: now + 100 })); await terminal('step-1');
    const waiting = await host.reconcileGoal('goal', sent.revision);
    expect(waiting.value.status).toBe('waiting');
    expect(() => host.reserveGoalStep('goal', waiting.revision, 'too-soon', '')).toThrow('not active');
    now += 100;
    const ready = host.reserveGoalStep('goal', waiting.revision, 'due-step', 'external event arrived');
    expect(ready.value.pending!.phase).toBe('reserved'); expect(adapter.starts).toHaveLength(1);
  });

  it('maxSteps is a cumulative bound, and repeated/late verdicts do not advance twice', async () => {
    const goal = newGoal('goal', 1); const r = host.reserveGoalStep('goal', goal.revision, 'budget-step', ''); const sent = await host.sendGoalStep('goal', r.revision);
    await running('budget-step'); session('budget-step').finish(result('continue')); await terminal('budget-step');
    const exhausted = await host.reconcileGoal('goal', sent.revision);
    expect(exhausted.value).toMatchObject({ status: 'exhausted', steps: 1 });
    expect(await host.reconcileGoal('goal', exhausted.revision)).toEqual(exhausted);
    await expect(host.reconcileGoal('goal', sent.revision)).rejects.toThrow(HostRevisionConflict);
    expect(() => host.reserveGoalStep('goal', exhausted.revision, 'over-budget', '')).toThrow('Goal is not active');
  });

  it('deadline tick cancels only its pending task, leaves another goal and btw running, and never dispatches', async () => {
    const main = await startStep(); const sideRun = await side();
    const another = newGoal('other', 3, now + 30_000, 'other-agent'); const reserved = host.reserveGoalStep('other', another.revision, 'other-step', '');
    await host.sendGoalStep('other', reserved.revision); await running('other-step');
    const starts = adapter.starts.length; now += 10_000;
    const timedOut = await host.tickGoal('goal', main.revision);
    expect(timedOut.value.status).toBe('exhausted'); expect(await isCancelled('step-1')).toBe(true);
    expect(await isCancelled('other-step')).toBe(false); expect(await isCancelled('side-1')).toBe(false);
    expect(host.btw('side')).toEqual(sideRun); expect(adapter.starts).toHaveLength(starts);
  });

  it('cancel after SDK offer exists wins against a late complete result', async () => {
    const sent = await startStep(); const cancelled = await host.cancelGoal('goal', sent.revision);
    session('step-1').finish(result('complete')); await terminal('step-1');
    const state = await host.reconcileGoal('goal', cancelled.revision);
    expect(state.value.status).toBe('cancelled'); expect(adapter.starts).toHaveLength(1);
  });

  it('cancel in sending-before-offer window is persisted and replayed to exactly that task', async () => {
    let enter!: () => void; let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; }); const gate = new Promise<void>(resolve => { release = resolve; });
    const delayed = new GoalBtwHost(withSubmit(async (...work) => {
      enter(); await gate; return sdk.runs.submit(...work);
    }), store, () => now, () => true);
    const goal = newGoal(); const reservation = host.reserveGoalStep('goal', goal.revision, 'cancel-before-offer', '');
    const pending = delayed.sendGoalStep('goal', reservation.revision); await entered;
    expect(await runOf('cancel-before-offer')).toBeNull();
    const sending = host.goal('goal'); const cancelled = await host.cancelGoal('goal', sending.revision);
    expect(cancelled.value.status).toBe('cancelled'); release(); await pending;
    expect(await isCancelled('cancel-before-offer')).toBe(true);
    await host.recoverGoalStep('goal', host.goal('goal').revision);
    expect(adapter.starts.length).toBeLessThanOrEqual(1); expect(host.goal('goal').value.status).toBe('cancelled');
    expect(adapter.sessionList.every(s => s.steered === 0)).toBe(true);
  });

  it('malformed verdict is blocked by the frozen result schema', async () => {
    const sent = await startStep(); session('step-1').finish({ contract: GOAL_RESULT_CONTRACT, outcome: 'complete', surprise: true }); await terminal('step-1');
    expect((await terminalOf('step-1'))?.envelope.type).toBe('task.fail');
    expect((await host.reconcileGoal('goal', sent.revision)).value.status).toBe('blocked');
  });

  it('Host acceptance can refuse a well-formed model completion claim', async () => {
    const refusing = new GoalBtwHost(sdk, store, () => now, () => false); const sent = await startStep();
    session('step-1').finish(result('complete')); await terminal('step-1');
    expect((await refusing.reconcileGoal('goal', sent.revision)).value).toMatchObject({ status: 'blocked', reason: 'goal_result_not_accepted' });
  });

  it('frozen schemas require the exact contract, JSON data and declared fields', () => {
    expect(admit(GOAL_RESULT_CONTRACT, GOAL_RESULT_SCHEMA, { contract: 'some-other-contract', outcome: 'complete' }).ok).toBe(false);
    expect(admit(GOAL_RESULT_CONTRACT, GOAL_RESULT_SCHEMA, '```json\n{}\n```').ok).toBe(false);
    expect(admit(BTW_RESULT_CONTRACT, BTW_RESULT_SCHEMA, { contract: BTW_RESULT_CONTRACT, answer: 'x', extra: 1 }).ok).toBe(false);
    const valid = admit(GOAL_RESULT_CONTRACT, GOAL_RESULT_SCHEMA, result('complete'));
    expect(valid.ok).toBe(true);
    if (!valid.ok) throw new Error('valid goal outcome was refused');
    expect(valid.document).toEqual(result('complete'));
  });

  it('sending a reserved step after its deadline never creates an SDK offer', async () => {
    const goal = newGoal('goal', 3, now + 100); const reserved = host.reserveGoalStep('goal', goal.revision, 'expired-before-send', '');
    now += 100;
    const stopped = await host.sendGoalStep('goal', reserved.revision);
    expect(stopped.value.status).toBe('exhausted'); expect(await runOf('expired-before-send')).toBeNull();
    expect(adapter.starts).toHaveLength(0);
  });

  it.each(['continue', 'wait'])('paused %s remains paused until explicit resume', async outcome => {
    const sent = await startStep(); const paused = host.pauseGoal('goal', sent.revision);
    session('step-1').finish(result(outcome, outcome === 'wait' ? { reason: 'waiting', resumeAt: now + 100 } : {})); await terminal('step-1');
    const settled = await host.reconcileGoal('goal', paused.revision);
    expect(settled.value.status).toBe('paused');
    expect(() => host.reserveGoalStep('goal', settled.revision, 'paused-extra', '')).toThrow('Goal is not active');
    expect(host.resumeGoal('goal', settled.revision).value.status).toBe('active'); expect(adapter.starts).toHaveLength(1);
  });

  it('cancel reserved-before-send persists intent without dispatching even on recovery', async () => {
    const goal = newGoal(); const reserved = host.reserveGoalStep('goal', goal.revision, 'never-sent', '');
    const stopped = await host.cancelGoal('goal', reserved.revision);
    await host.recoverGoalStep('goal', stopped.revision);
    expect(await runOf('never-sent')).toBeNull(); expect(adapter.starts).toHaveLength(0);
  });

  it('explicit recovery refuses an existing SDK offer whose frozen input changed', async () => {
    const sent = await startStep(); const changed = structuredClone(sent.value);
    changed.pending!.input.payload.instruction = 'a different instruction';
    const corrupt = store.write('goal:goal', sent.revision, changed);
    await expect(host.recoverGoalStep('goal', corrupt.revision)).rejects.toBeInstanceOf(RunIdReusedError);
    expect(adapter.starts).toHaveLength(1);
  });

  it('a racing second sender cannot dispatch or consume a second goal step', async () => {
    const goal = newGoal(); const reserved = host.reserveGoalStep('goal', goal.revision, 'sender-race', '');
    const attempts = await Promise.allSettled([host.sendGoalStep('goal', reserved.revision), host.sendGoalStep('goal', reserved.revision)]);
    expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.filter(a => a.status === 'rejected')).toHaveLength(1);
    await running('sender-race'); expect(adapter.starts).toHaveLength(1); expect(host.goal('goal').value.steps).toBe(1);
  });

  it('past wait time passes the extractor shape check but is blocked by Host policy', async () => {
    const sent = await startStep(); session('step-1').finish(result('wait', { reason: 'past deadline', resumeAt: now - 1 })); await terminal('step-1');
    expect((await terminalOf('step-1'))?.envelope.type).toBe('task.complete');
    expect((await host.reconcileGoal('goal', sent.revision)).value).toMatchObject({ status: 'blocked', reason: 'invalid_goal_result' });
  });

  it('btw cannot reserve against a main task that is not running', async () => {
    const input = { id: 'not-running', taskId: 'side-not-running', mainTaskId: 'missing-main', mainDestination: 'main', destination: 'side',
      snapshotRevision: '1', snapshot: '', question: 'question', target: target('side-agent') };
    await expect(host.reserveBtw(input)).rejects.toThrow('main task is not running');
    const sent = await startStep(); await host.cancelGoal('goal', sent.revision);
    await expect(host.reserveBtw({ ...input, mainTaskId: 'step-1' })).rejects.toThrow('main task is not running');
    expect(await runOf('side-not-running')).toBeNull();
  });

  it('a submission that fails retains sending input for exact-ID recovery', async () => {
    let reject = true;
    const onceRejected = new GoalBtwHost(withSubmit(async (...work) => {
      if (reject) { reject = false; throw new Error('simulated pre-submit rejection'); }
      return sdk.runs.submit(...work);
    }), store, () => now, () => true);
    const goal = newGoal(); const reserved = host.reserveGoalStep('goal', goal.revision, 'retry-same-id', 'immutable context');
    await expect(onceRejected.sendGoalStep('goal', reserved.revision)).rejects.toThrow('simulated pre-submit rejection');
    const unknown = host.goal('goal'); expect(unknown.value.pending!.phase).toBe('sending');
    expect(unknown.value.pending!.input).toEqual(reserved.value.pending!.input); expect(unknown.value.steps).toBe(1);
    await onceRejected.recoverGoalStep('goal', unknown.revision); await running('retry-same-id');
    expect(adapter.starts).toHaveLength(1);
    expect((await runOf('retry-same-id'))?.attempts).toBe(1);
  });

  it('Host namespace isolates shared SQLite files', () => {
    newGoal(); const other = new SqliteGoalBtwStore(dbPath, 'different-host'); extraStores.push(other);
    expect(other.read('goal:goal')).toBeUndefined();
    expect(() => newGoal()).toThrow(HostRevisionConflict);
    expect(host.goal('goal').value.steps).toBe(0);
  });
});

describe('goal/btw Host database format', () => {
  it.each([
    ['a store from before host_format', `CREATE TABLE bot_state (host_id TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(host_id, key));
        CREATE TABLE bot_execution_ids (host_id TEXT NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY(host_id, task_id));`],
    // `_` is a LIKE wildcard: NOT LIKE 'sqlite_%' would count this file as new (#2318).
    ['a file whose only table is named like an SQLite one', 'CREATE TABLE sqliteX_notes (v TEXT)'],
  ])('refuses %s without writing to it', async (_label, ddl) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'goal-btw-format-'));
    try {
      const file = path.join(dir, 'host.sqlite');
      const old = new DatabaseSync(file);
      old.exec(ddl);
      old.close();
      const sha = () => createHash('sha256').update(readFileSync(file)).digest('hex');
      const before = sha();
      expect(() => new SqliteGoalBtwStore(file, 'host')).toThrow(HostFormatError);
      expect(sha()).toBe(before);
      expect(readdirSync(dir)).toEqual(['host.sqlite']);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
