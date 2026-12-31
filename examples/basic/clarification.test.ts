import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { type EmbeddedHost, openEmbeddedHost } from '@byok-sdk/host/node';
import { runConclusion, runId } from '@byok-sdk/kernel';
import { type OpenedDevice, openDevice } from '@byok-sdk/device';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import type { AgentEgressPolicy } from '@byok-sdk/wire';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { BotStubAdapter, waitForReady, waitForTaskCleanup } from './goal-btw.test-support';
import { HostFormatError, HostRevisionConflict, SqliteGoalBtwStore } from './goal-btw-store';
import { type BotTarget, type RunHost, onlyAttempt, submitInput } from './goal-btw';
import { SqliteClarificationStore } from './clarification-store';
import { ClarificationHost, CLARIFICATION_CONTRACT, CLARIFICATION_SCHEMA, parseClarification, type QuestionBinding } from './clarification';

const policy: AgentEgressPolicy = {
  policyRevision: 'clarification-v1', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
  reliable: { maxPendingEventsPerAgent: 16, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 16384 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
};
const result = (outcome: string, extra: object = {}) => ({ contract: CLARIFICATION_CONTRACT,outcome,...extra });
const question = (kind: 'text'|'single_choice' = 'single_choice') => result('needs_input', {
  questionId: 'model-proposal',question: 'Choose export scope',checkpoint: 'before_export',answerKind: kind,
  ...(kind === 'single_choice' ? { options: [{ id: 'current',label: 'This month' },{ id: 'all',label: 'All history' }] } : {}),
});

describe('Host clarification: real HTTP daemon, SQLite CAS, injected clock', () => {
  let root: string; let db: string; let now: number; let deviceId: string;
  let sdk: EmbeddedHost; let device: OpenedDevice; let adapter: BotStubAdapter;
  let fixtureUrl: string; let closeHttp: () => Promise<void>; let store: SqliteClarificationStore; let host: ClarificationHost;
  let extraStores: SqliteClarificationStore[];
  const principal = { tenantId: 'tenant-a',userId: 'user-a' };
  const target = (agentId = 'agent-a'): BotTarget => ({ deviceId,agentRef: { agentId,profileRevision: '1' },target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },egressPolicy: policy });
  const start = (id = 'run', taskId = 'step-1', agentId = 'agent-a', budget = 3) => host.start({ id,sessionId: 'conversation-a',respondentId: 'user-a',destination: 'thread-a',target: target(agentId),
    contextRevision: 'context-1',context: 'Frozen product context',objective: 'Export approved scope',maxExecutions: budget,deadline: now + 10_000,questionTtlMs: 1000 },taskId);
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
  const row = () => host.run('run');
  const binding = (): QuestionBinding => structuredClone(row().value.tickets.at(-1)!.binding);
  const answer = (overrides: Partial<{ answerId: string;value: string;taskId: string;nextContextRevision: string }> = {}, b = binding()) => host.answer(principal,b,{ answerId: 'answer-1',value: 'current',taskId: 'step-2',nextContextRevision: 'context-2',...overrides });
  async function running(taskId: string) {
    const before = sessionsByTask.has(taskId) ? undefined : sessionsByTask.size;
    await vi.waitFor(async () => expect((await sdk.runs.attempt(sdk.tenant, onlyAttempt(taskId)))?.phase.phase).toBe('running'),{ timeout: 5000 });
    if (before !== undefined) {
      await vi.waitFor(() => expect(adapter.sessionList.length).toBeGreaterThan(before),{ timeout: 5000 });
      sessionsByTask.set(taskId, adapter.sessionList[before]!);
    }
  }
  async function terminal(taskId: string) { await vi.waitFor(async () => expect(await terminalOf(taskId)).not.toBeNull(),{ timeout: 5000 }); }
  async function first() { const r = start(); await host.send('run',r.revision); await running('step-1'); }
  async function waiting(kind: 'text'|'single_choice' = 'single_choice') {
    await first(); session('step-1').finish(question(kind)); await terminal('step-1');
    const r = await host.reconcile('run',row().revision);
    await waitForTaskCleanup(device, session('step-1')); return r;
  }
  function reopen() {
    store.close(); store = new SqliteClarificationStore(db,'tenant-a'); host = new ClarificationHost(sdk,store,() => now);
  }
  function secondHost(cap = 100) {
    const s = new SqliteClarificationStore(db,'tenant-a',cap); extraStores.push(s); return { store: s,host: new ClarificationHost(sdk,s,() => now) };
  }
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(),'cq-')); db = path.join(root,'host.sqlite'); now = 1_000_000; extraStores = [];
    sdk = await openEmbeddedHost({ path: ':memory:', productId: 'clarification-test', keepMs: 7n * 24n * 60n * 60n * 1000n, longPollHoldMs: 100 });
    const listening = await new Promise<{ url: string;close: () => Promise<void> }>(resolve => {
      const http = serve({ fetch: sdk.fetch,port: 0,hostname: '127.0.0.1' },info => resolve({ url: `http://127.0.0.1:${info.port}`,
        close: () => new Promise<void>(done => { http.close(() => done()); if ('closeAllConnections' in http) http.closeAllConnections(); }) }));
    }); closeHttp = listening.close; fixtureUrl = listening.url;
    adapter = new BotStubAdapter(); sessionsByTask = new Map();
    const storeDir = path.join(root, 'sdk');
    device = await openDevice({
      rootPath: storeDir,
      settings: { productId: 'clarification-test', deviceName: 'ci-smoke', serverUrl: listening.url },
      runtimes: [{ runtime: adapter }],
      providerSecrets: new InMemoryKeyStore(),
      engine: { localAgentRelease: { version: '0.0.0-example-stub' }, productName: 'Example Bot', deviceName: 'ci-smoke', productId: 'clarification-test', serverUrl: listening.url,
        storeDir, agentHome: { hostStorageRoot: path.join(root, 'homes') }, agentEgress: { policy } },
      engineOverrides: { deviceCredentials: new InMemoryDeviceCredentialBackend(), longPoll: { retryDelayMs: 10, idleDelayMs: 10 } },
    });
    const pair = await sdk.createPairingCode(); deviceId = (await device.pair(pair.code)).installation;
    await device.start(); await waitForReady(device);
    store = new SqliteClarificationStore(db,'tenant-a'); host = new ClarificationHost(sdk,store,() => now);
  });
  afterEach(async () => {
    await device?.close(); await sdk?.close(); await closeHttp?.(); store?.close(); extraStores?.forEach(s => s.close());
    if (root) await rm(root,{ recursive: true,force: true });
  });

  it('single_choice: terminal -> ticket -> idempotent notification -> answer -> fresh completion', async () => {
    const r = await waiting(); const b = binding();
    expect(r.value.status).toBe('waiting_input'); expect(b.questionId).not.toBe('model-proposal'); expect(b.tenantId).toBe(principal.tenantId);
    expect(await offerOf('step-1')).not.toHaveProperty('messageEgress');
    const delivered = new Map<string,string>();
    const deliver = async (n: { deliveryId: string;binding: QuestionBinding }) => { delivered.set(n.deliveryId,n.binding.destination); };
    await host.notify('run',r.revision,deliver); await host.notify('run',row().revision,deliver);
    expect(delivered.size).toBe(1); expect(delivered.get(b.questionId)).toBe('thread-a');
    const receipt = answer({},b); const reserved = row();
    expect(answer({ taskId: 'must-not-reserve',nextContextRevision: 'unused' },b)).toEqual(receipt); expect(row()).toEqual(reserved);
    expect(await runOf('step-2')).toBeNull();
    await host.send('run',reserved.revision); await running('step-2');
    const offer = await offerOf('step-2'); expect(offer?.instruction).toContain('Validated clarification answer'); expect(offer?.instruction).toContain('"answer":"current"');
    expect(offer).not.toHaveProperty('sessionRef'); expect(offer).not.toHaveProperty('messageEgress');
    session('step-2').finish(result('complete')); await terminal('step-2');
    expect((await host.reconcile('run',row().revision)).value.status).toBe('complete');
    expect(adapter.starts).toHaveLength(2); expect(adapter.sessionList.every(s => s.steered === 0 && s.followedUp === 0)).toBe(true);
  });
  it('text answer is frozen into the next input; invalid choices/text are refused', async () => {
    await waiting('text'); const b = binding();
    expect(() => answer({ value: ' '.repeat(2) },b)).toThrow('Invalid answer');
    expect(() => answer({ value: 'a'.repeat(4097) },b)).toThrow('Invalid answer');
    answer({ value: 'Only approved invoices' },b);
    expect(row().value.pending?.input.payload.instruction).toContain('Only approved invoices');
    expect(() => answer({ value: 'different body' },b)).toThrow('Answer id conflicts');
  });
  it('two SQLite connections admit exactly one answer/continuation and reject revision CAS replay', async () => {
    const r = await waiting(); const b = binding(); const other = secondHost();
    const firstReceipt = answer({},b);
    expect(other.host.answer(principal,b,{ answerId: 'answer-1',value: 'current',taskId: 'ignored',nextContextRevision: 'ignored' })).toEqual(firstReceipt);
    expect(() => other.host.answer(principal,b,{ answerId: 'answer-2',value: 'all',taskId: 'third',nextContextRevision: 'context-3' })).toThrow('stale or question is closed');
    await expect(other.host.reconcile('run',r.revision)).rejects.toBeInstanceOf(HostRevisionConflict);
    expect(other.host.run('run').value.generation).toBe(2); expect(await runOf('third')).toBeNull();
  });
  it.each(['tenantId','sessionId','sourceTaskId','generation','contextRevision','questionId','questionRevision','agentId','profileRevision','deviceId','destination'] as const)('rejects wrong or stale binding %s without dispatch', async field => {
    await waiting(); const b = binding(); const wrong = { ...b,[field]: typeof b[field] === 'number' ? Number(b[field]) + 1 : `${b[field]}-wrong` };
    expect(() => answer({},wrong)).toThrow(field === 'tenantId' ? 'tenant unauthorized' : 'stale or question is closed');
    expect(row().value.status).toBe('waiting_input'); expect(await runOf('step-2')).toBeNull();
  });
  it('unauthorized respondent, invalid option, same context revision and task reuse leave ticket open', async () => {
    await waiting(); const b = binding(); const value = row();
    expect(() => host.answer({ ...principal,userId: 'attacker' },b,{ answerId: 'a',value: 'current',taskId: 'x',nextContextRevision: 'next' })).toThrow('respondent unauthorized');
    expect(() => answer({ value: 'unknown' },b)).toThrow('Invalid option answer');
    expect(() => answer({ nextContextRevision: 'context-1' },b)).toThrow('new context revision');
    expect(() => answer({ taskId: 'step-1' },b)).toThrow('Host taskId has already been reserved');
    expect(row()).toEqual(value);
  });
  it('stale SQLite writer cannot overwrite ticket/answer state across connections', async () => {
    await waiting(); const other = secondHost(); const snapshot = row(); const stale = other.host.run('run');
    store.write('run',snapshot.revision,snapshot.value,true);
    expect(() => other.store.write('run',stale.revision,stale.value,true)).toThrow(HostRevisionConflict);
  });
  it('old question from a previous generation cannot answer the new question', async () => {
    await waiting(); const old = binding(); answer({},old);
    await host.send('run',row().revision); await running('step-2');
    session('step-2').finish(question('text')); await terminal('step-2'); await host.reconcile('run',row().revision);
    expect(binding().generation).toBe(2); expect(binding().questionId).not.toBe(old.questionId);
    expect(() => answer({ answerId: 'late',taskId: 'third',nextContextRevision: 'context-3' },old)).toThrow('stale or question is closed');
    expect(row().value.tickets).toHaveLength(2); expect(await runOf('third')).toBeNull();
  });
  it('context change closes the ticket; old answer and late terminal cannot revive it', async () => {
    await waiting(); const b = binding(); await host.changeContext('run',row().revision,'context-changed');
    expect(row().value).toMatchObject({ status: 'obsolete',tickets: [{ state: 'obsolete' }] });
    expect(() => answer({},b)).toThrow('stale or question is closed');
    await host.reconcile('run',row().revision); expect(row().value.tickets).toHaveLength(1);
  });
  it('duplicate source terminal and old generation replay never creates a second question', async () => {
    const r = await waiting(); await host.reconcile('run',r.revision); expect(row()).toEqual(r);
    answer(); await host.reconcile('run',row().revision); expect(row().value.tickets).toHaveLength(1);
    expect(row().value.pending?.input.taskId).toBe('step-2');
  });
  it('notification failure/restart reuses deliveryId and never reexecutes the question source', async () => {
    await waiting(); const delivered = new Set<string>(); let firstId = '';
    await expect(host.notify('run',row().revision,async n => { firstId = n.deliveryId; delivered.add(n.deliveryId); throw new Error('ack lost'); })).rejects.toThrow('ack lost');
    reopen(); await host.notify('run',row().revision,async n => { expect(n.deliveryId).toBe(firstId); delivered.add(n.deliveryId); });
    expect(delivered.size).toBe(1); expect(adapter.starts).toHaveLength(1); expect(row().value.tickets[0]?.notification).toBe('delivered');
  });
  it('notification acknowledgement cannot overwrite a concurrent answer', async () => {
    await waiting(); await host.notify('run',row().revision,async () => { answer(); });
    expect(row().value.status).toBe('continuation_reserved'); expect(row().value.tickets[0]?.notification).toBe('closed');
  });
  it('restart after initial reserve and continuation reserve recovers exactly the same taskIds', async () => {
    start(); reopen(); await host.recover('run',row().revision); await running('step-1');
    await host.recover('run',row().revision); expect(adapter.starts).toHaveLength(1);
    session('step-1').finish(question()); await terminal('step-1'); await host.reconcile('run',row().revision);
    await waitForTaskCleanup(device,session('step-1'));
    answer(); const saved = row(); reopen(); expect(row()).toEqual(saved);
    await host.recover('run',row().revision); await running('step-2'); await host.recover('run',row().revision);
    expect(adapter.starts).toHaveLength(2);
    expect((await runOf('step-1'))?.attempts).toBe(1);
    expect((await runOf('step-2'))?.attempts).toBe(1);
  });
  it('synchronous dispatch failure leaves sending; exact recovery creates one offer/start', async () => {
    let reject = true;
    host = new ClarificationHost(withSubmit(async (...work) => { if (reject) { reject = false; throw new Error('pre-offer failure'); } return sdk.runs.submit(...work); }),store,() => now);
    start(); await expect(host.send('run',row().revision)).rejects.toThrow('pre-offer failure');
    expect(row().value.pending?.phase).toBe('sending'); expect(await runOf('step-1')).toBeNull();
    await host.recover('run',row().revision); await running('step-1'); await host.recover('run',row().revision);
    expect(adapter.starts).toHaveLength(1); expect((await runOf('step-1'))?.attempts).toBe(1);
  });
  it('restart after offer delivery but before Host dispatch returns does not duplicate start', async () => {
    host = new ClarificationHost(withSubmit(async (...work) => { await sdk.runs.submit(...work); throw new Error('response lost'); }),store,() => now);
    start(); await expect(host.send('run',row().revision)).rejects.toThrow('response lost'); await running('step-1'); reopen(); await host.recover('run',row().revision);
    expect(adapter.starts).toHaveLength(1);
  });
  it.each(['before_offer','after_offer'] as const)('cancel in sending %s hits exact task or zero starts', async window => {
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>(r => { release = r; }); const seen = new Promise<void>(r => { entered = r; });
    host = new ClarificationHost(withSubmit(async (...work) => {
      const applied = window === 'after_offer' ? await sdk.runs.submit(...work) : undefined; entered(); await gate;
      return applied ?? await sdk.runs.submit(...work);
    }),store,() => now);
    start(); const sending = host.send('run',row().revision); await seen;
    await host.cancel('run',row().revision); release(); await sending;
    await vi.waitFor(async () => expect(await isCancelled('step-1')).toBe(true),{ timeout: 5000 });
    expect(row().value.status).toBe('cancelled');
    expect(adapter.starts.length).toBeLessThanOrEqual(1);
    expect((await runOf('step-1'))?.attempts).toBe(1);
    await host.recover('run',row().revision); expect(await runOf('step-2')).toBeNull();
  });
  it('cancel waiting input rejects answers; a historical receipt after cancel cannot dispatch', async () => {
    await waiting(); const b = binding(); const receipt = answer({},b); await host.cancel('run',row().revision);
    expect(answer({},b)).toEqual(receipt); await host.recover('run',row().revision);
    expect(await runOf('step-2')).toBeNull(); expect(adapter.starts).toHaveLength(1);
  });
  it('cancel an open ticket rejects new answers and suppresses notification', async () => {
    await waiting(); const b = binding(); await host.cancel('run',row().revision);
    expect(() => answer({},b)).toThrow('stale or question is closed');
    const deliver = vi.fn(); await host.notify('run',row().revision,deliver); expect(deliver).not.toHaveBeenCalled();
    expect(row().value.tickets[0]?.state).toBe('cancelled');
  });
  it('deadline before initial send yields zero offer/start', async () => {
    start(); now += 10_000; await host.send('run',row().revision);
    expect(row().value.status).toBe('expired'); expect(await runOf('step-1')).toBeNull(); expect(adapter.starts).toHaveLength(0);
  });
  it('cancel before needs_input arrives never mints a ticket', async () => {
    await first(); await host.cancel('run',row().revision);
    session('step-1').finish(question()); await terminal('step-1'); await host.reconcile('run',row().revision);
    expect(row().value.tickets).toHaveLength(0); expect(row().value.status).toBe('cancelled');
  });
  it('fake clock expiry, tenant cap and keyset paging keep unanswered questions bounded', async () => {
    store.close(); store = new SqliteClarificationStore(db,'tenant-a',1); host = new ClarificationHost(sdk,store,() => now);
    await waiting(); start('other','other-task','agent-b'); await host.send('other',host.run('other').revision); await running('other-task');
    session('other-task').finish(question()); await terminal('other-task');
    await expect(host.reconcile('other',host.run('other').revision)).rejects.toThrow('pending question cap reached');
    expect(store.pending('',1)).toEqual(['run']); expect(store.pending('run',1)).toEqual([]);
    now += 1000; expect(() => answer()).toThrow('stale or question is closed'); await host.tick('run',row().revision);
    expect(row().value.status).toBe('expired'); expect(store.pending()).toEqual([]);
    await host.reconcile('other',host.run('other').revision); expect(store.pending()).toEqual(['other']); expect(adapter.starts).toHaveLength(2);
  });
  it('deadline tick only cancels this pending task, leaving another Run running', async () => {
    await first(); start('other','other-task','agent-b'); await host.send('other',host.run('other').revision); await running('other-task');
    now += 10_000; await host.tick('run',row().revision);
    expect(await isCancelled('step-1')).toBe(true); expect(await isCancelled('other-task')).toBe(false);
    expect(adapter.starts).toHaveLength(2); expect(row().value.status).toBe('expired');
  });
  it.each(['failed','cancelled','declined'] as const)('execution %s blocks without retry/new execution', async kind => {
    start(); if (kind === 'declined') adapter.rejectNext = true;
    await host.send('run',row().revision);
    if (kind !== 'declined') { await running('step-1'); if (kind === 'failed') session('step-1').fail(); else await sdk.runs.cancel(sdk.tenant,runId('step-1'),'external cancel',BigInt(Date.now())); }
    await terminal('step-1'); await host.reconcile('run',row().revision);
    expect(row().value.status).toBe('blocked'); expect(row().value.tickets).toHaveLength(0); expect(adapter.starts).toHaveLength(kind === 'declined' ? 0 : 1);
    expect(await runOf('step-2')).toBeNull();
  });
  it('waits for daemon cleanup after session close before the next same-Agent step', async () => {
    await first();
    const stub = session('step-1');
    const close = stub.close.bind(stub);
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const closed = new Promise<void>(resolve => { entered = resolve; });
    stub.close = async () => { await close(); entered(); await blocked; };
    let cleanup: Promise<void> | undefined;
    try {
      stub.finish(question()); await terminal('step-1');
      await host.reconcile('run',row().revision); await closed;
      expect(stub.closed).toBe(true);
      expect(device.status().activeTaskCount).toBe(1);
      let cleaned = false;
      cleanup = waitForTaskCleanup(device,stub).then(() => { cleaned = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(cleaned).toBe(false);
      release(); await cleanup;
      expect(cleaned).toBe(true);
      expect(device.status().activeTaskCount).toBe(0);
      answer(); await host.send('run',row().revision); await running('step-2');
      expect(adapter.starts).toHaveLength(2);
      expect((await runOf('step-1'))?.attempts).toBe(1);
      expect((await runOf('step-2'))?.attempts).toBe(1);
    } finally { release(); await cleanup; }
  });
  it('a step for a busy home waits, and starts once when the home is free', async () => {
    await first(); start('other','other-task'); const sent = await host.send('other',host.run('other').revision);
    expect((await runOf('other-task'))?.phase.phase).toBe('queued'); expect(adapter.starts).toHaveLength(1);
    expect(await host.reconcile('other',sent.revision)).toEqual(sent);
    session('step-1').finish(result('complete')); await running('other-task');
    expect(adapter.starts).toHaveLength(2);
    expect((await runOf('step-1'))?.attempts).toBe(1);
    expect((await runOf('other-task'))?.attempts).toBe(1);
  });
  it('execution budget prevents an unbounded question/answer loop', async () => {
    const r = start('run','step-1','agent-a',1); await host.send('run',r.revision); await running('step-1');
    session('step-1').finish(question()); await terminal('step-1');
    expect((await host.reconcile('run',row().revision)).value).toMatchObject({ status: 'blocked',reason: 'execution_budget_exhausted',tickets: [] });
  });
  it('malformed terminal is rejected by the frozen result schema and blocks Host', async () => {
    await first(); session('step-1').finish(result('needs_input',{ question: 'missing fields' })); await terminal('step-1');
    expect((await host.reconcile('run',row().revision)).value.status).toBe('blocked'); expect(row().value.tickets).toHaveLength(0);
  });
  it.each(['empty','unchecked','capability'] as const)('result channel %s fails closed with zero tickets', async mode => {
    await device.close();
    const secondStoreDir = path.join(root, 'second-sdk');
    device = await openDevice({
      rootPath: secondStoreDir,
      settings: { productId: 'clarification-test', deviceName: 'ci-smoke', serverUrl: fixtureUrl },
      runtimes: [{ runtime: adapter }],
      providerSecrets: new InMemoryKeyStore(),
      engine: { localAgentRelease: { version: '0.0.0-example-stub' }, productName: 'Example Bot', deviceName: 'ci-smoke', productId: 'clarification-test', serverUrl: fixtureUrl,
        storeDir: secondStoreDir, ...(mode !== 'capability' ? { agentHome: { hostStorageRoot: path.join(root, 'second-homes') }, agentEgress: { policy } } : {}) },
      engineOverrides: { deviceCredentials: new InMemoryDeviceCredentialBackend(), longPoll: { retryDelayMs: 10, idleDelayMs: 10 } },
    });
    const code = await sdk.createPairingCode(); deviceId = (await device.pair(code.code)).installation;
    await device.start(); await waitForReady(device);
    start();
    if (mode === 'capability') {
      await expect(host.send('run',row().revision)).rejects.toThrow('agent-home-contract');
      expect(await runOf('step-1')).toBeNull(); expect(adapter.starts).toHaveLength(0);
    } else {
      await host.send('run',row().revision);
      await running('step-1'); session('step-1').finish(mode === 'unchecked' ? { ...question(), options: [{ id: 'same', label: 'one' }, { id: 'same', label: 'two' }] } : question(), mode !== 'empty');
      await terminal('step-1');
      if (mode !== 'unchecked') expect((await terminalOf('step-1'))?.envelope.type).not.toBe('task.complete');
      expect((await host.reconcile('run',row().revision)).value.status).toBe('blocked');
      if (mode === 'unchecked') expect(row().value.reason).toBe('invalid_clarification_result');
    }
    expect(row().value.tickets).toHaveLength(0);
  });
  it('mismatched egress is a daemon failure, not a question', async () => {
    await first(); session('step-1').finish(result('complete')); await terminal('step-1');
    // Egress mismatch is a frozen offer admission failure on the running fixture.
    start('other','other-task','agent-b');
    const { deviceId, ...selection } = target('agent-b');
    const bad = { deviceId, taskId: 'bad-egress', payload: { ...selection,session: { mode: 'fresh' as const },egressPolicy: { ...policy,policyRevision: 'different' },instruction: 'test',terminalProjection: { mode: 'result-document' as const,contract: CLARIFICATION_CONTRACT, schema: CLARIFICATION_SCHEMA } } };
    await submitInput(sdk,bad); await terminal('bad-egress');
    expect((await terminalOf('bad-egress'))?.envelope.type).not.toBe('task.complete'); expect(adapter.starts).toHaveLength(1);
  });
});

describe('strict clarification parser / contract dispatch', () => {
  it.each([
    null,[],{},result('complete',{ extra: true }),result('unknown'),result('needs_input',{ questionId: 'x',question: 'q',checkpoint: 'c',answerKind: 'multi_choice' }),
    { ...question(),options: [{ id: 'same',label: 'one' },{ id: 'same',label: 'two' }] },
    { ...question('text'),options: [] },{ ...question('text'),question: 'q'.repeat(4097) },
    { ...question(),contract: 'Unknown.v1' },
  ])('rejects invalid JSON document %#', doc => { expect(() => parseClarification(doc)).toThrow(); });
  it('rejects non-document text and unknown contracts', () => {
    expect(() => parseClarification('prefix '+JSON.stringify(result('complete')))).toThrow();
    expect(() => parseClarification({ contract: 'another.v1', outcome: 'complete' })).toThrow();
  });
});

describe('clarification Host database format', () => {
  it('shares a Host database with goal/btw and refuses another clarification format without writing to it', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cq-format-'));
    try {
      const file = path.join(dir, 'host.sqlite');
      new SqliteGoalBtwStore(file, 'host').close();
      new SqliteClarificationStore(file, 'tenant-a').close();
      const old = new DatabaseSync(file);
      old.exec("PRAGMA journal_mode=DELETE; UPDATE host_format SET version=0 WHERE owner='clarification'");
      old.close();
      const sha = () => createHash('sha256').update(readFileSync(file)).digest('hex');
      const before = sha();
      expect(() => new SqliteClarificationStore(file, 'tenant-a')).toThrow(HostFormatError);
      expect(sha()).toBe(before);
      expect(readdirSync(dir)).toEqual(['host.sqlite']);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
