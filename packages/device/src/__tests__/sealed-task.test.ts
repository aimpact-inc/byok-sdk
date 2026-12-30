import { freshTestAgentRef } from './fixtures/test-agent';
/**
 * #654 E3c: every outbound of a task that seals its output goes through one
 * per-task queue, so a plaintext type sent after a sealed one cannot pass it
 * while the sealed one is still being sealed. A task with sealing streams no
 * Agent message draft (decision D9).
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import {
  type SealedCategory,
  ScopeKey,
} from '@byok-sdk/wire/sealed-payload';
import { type Envelope, type TaskSealing, createEnvelope, decodeEnvelope, encodeEnvelope, sealedAgentMessageMaxContentLength } from '@byok-sdk/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHomeManager } from '../agent-home';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { AgentEgressController } from '../daemon/agent-egress-controller';
import { AgentMessageOutbox } from '../daemon/agent-message-outbox';
import { AgentSessionHandoffStore } from '../daemon/agent-session-handoff-store';
import { ApprovalRegistry } from '../daemon/approvals';
import { SealedTasks, type SealedScopeKeyring } from '../daemon/sealed-task';
import { McpToolsetRegistry } from '../daemon/toolset-registry';
import { TaskRunner } from '../daemon/task-runner';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { testScratchOwner } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';
import { sealSigner, openParts, sealParts } from '../../../wire/src/__tests__/support/seal-signer';

const SIGNER = await sealSigner();

// A sessionless v3 Agent offer is a fresh one in v4, and a fresh offer carries the egress policy.
const FRESH_OFFER = { session: { mode: 'fresh' as const }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY };

/** A keyring whose sealing key waits for `gate`, so a test can hold a seal open. */
class GatedKeyring implements SealedScopeKeyring {
  readonly scopeKey = ScopeKey.generate();
  gate: Promise<void> = Promise.resolve();
  /** The key is gone, as after a stale epoch. */
  lost = false;
  constructor(private readonly policy: readonly SealedCategory[] = []) {}
  async scopeCategories() { return this.policy; }
  /** The device holds no key of the content's epoch. */
  noOpeningKey = false;
  async openingKey() { return this.noOpeningKey ? undefined : this.scopeKey; }
  async senderKey() { return SIGNER.signingPublicJwk; }
  async acceptHeader() { return true; }
  async sealingKey() {
    await this.gate;
    if (this.lost) return undefined;
    return { scopeKey: this.scopeKey, epoch: 1, sender: SIGNER, chainHead: { seq: 1, hash: `sha256:${'0'.repeat(64)}` } };
  }
}

describe('SealedTasks input', () => {
  async function sealedInput(keyring: GatedKeyring, categories: TaskSealing['categories'], plaintext: Parameters<typeof sealParts>[0]['plaintext']) {
    const blobs = { download: async () => { throw new Error('unused'); }, upload: async () => { throw new Error('unused'); } };
    const agentRef = freshTestAgentRef();
    const sealing = { scopeId: 'scope-a', epoch: 1, categories };
    const { header, ciphertext } = await sealParts({
      scopeKey: keyring.scopeKey, scope: { id: 'scope-a', epoch: 1 }, chainHead: { seq: 1, hash: `sha256:${'0'.repeat(64)}` }, sender: SIGNER,
      category: 'task-input', plaintext, maxContentLength: 1024,
      binding: { tenantId: 'tenant-test', family: 'task.offer', direction: 'server-to-daemon', identity: { taskId: 'no-key' }, deviceId: 'dev_1',
        agentRef: { agentId: agentRef.agentId, profileRevision: agentRef.profileRevision }, categories: sealing.categories, notAfter: null },
    });
    const offer = createEnvelope('task.offer', {
      target: { lane: 'auto' }, agentRef, ...FRESH_OFFER, sealing, sealed: { ...header, ciphertext: Buffer.from(ciphertext).toString('base64url') },
    } as never, { taskId: 'no-key', seq: 1 });
    return () => new SealedTasks({ keyring, tenantId: 'tenant-test', deviceId: 'dev_1', blobs }).openOffer(offer);
  }

  it('declines an offer whose sender is certain with sealed_key_unavailable when it holds no key to open it', async () => {
    const keyring = new GatedKeyring();
    const open = await sealedInput(keyring, ['task-input'], { instruction: 'sealed instruction' });
    expect(await open()).toMatchObject({ ok: true, offer: { payload: { instruction: 'sealed instruction' } } });
    keyring.noOpeningKey = true;
    expect(await open()).toEqual({ ok: false, code: 'sealed_key_unavailable' });
  });

  it('checks the content of an offer before the key that seals its output', async () => {
    const keyring = new GatedKeyring();
    keyring.lost = true;
    const instruction = 'sealed instruction';
    expect(await (await sealedInput(keyring, ['task-input', 'task-output'], { instruction }))()).toEqual({ ok: false, code: 'sealed_key_unavailable' });
    expect(await (await sealedInput(keyring, ['task-input', 'task-output'], { instruction, foreign: true }))()).toEqual({ ok: false, code: 'sealed_open_failed' });
    expect(await (await sealedInput(keyring, ['task-input', 'task-output'], { instruction: 1 }))()).toEqual({ ok: false, code: 'sealed_open_failed' });
  });
});

describe('SealedTasks send order (#654 E3c)', () => {
  it('keeps a plaintext outbound behind an earlier sealed outbound of the same task', async () => {
    const keyring = new GatedKeyring();
    const tasks = new SealedTasks({
      keyring, tenantId: 'tenant-test', deviceId: 'dev_1',
      blobs: { download: async () => { throw new Error('unused'); }, upload: async () => { throw new Error('unused'); } },
    });
    const opened = await tasks.openOffer(createEnvelope('task.offer', {
      target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'plain instruction', sealing: { scopeId: 'scope-a', epoch: 1, categories: ['task-output'] },
    } as never, { taskId: 'ordered', seq: 1 }));
    expect(opened.ok).toBe(true);

    let release!: () => void;
    keyring.gate = new Promise<void>((resolve) => { release = resolve; });
    const awaitApproval = createEnvelope('task.await_approval', { summary: 'secret', approvalId: 'a1' }, { taskId: 'ordered' });
    const resolved = createEnvelope('task.approval_resolved', { approvalId: 'a1', decision: 'approve', resolvedBy: 'local', at: new Date().toISOString() } as never, { taskId: 'ordered' });
    expect(tasks.sealsOutbound(awaitApproval)).toBe(true);
    expect(tasks.sealsOutbound(resolved)).toBe(true);

    const order: string[] = [];
    const sealedOrder: boolean[] = [];
    const sent = (envelope: Envelope | undefined) => {
      order.push(envelope!.type);
      sealedOrder.push((envelope!.payload as { sealed?: unknown }).sealed !== undefined);
    };
    const first = tasks.sealOutbound(awaitApproval).then(sent);
    const second = tasks.sealOutbound(resolved).then(sent);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual([]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['task.await_approval', 'task.approval_resolved']);
    expect(sealedOrder).toEqual([true, false]);
  });
});

describe('SealedTasks memory after a terminal (#654 E3c)', () => {
  it('keeps no sealed terminal alive once it is handed on', async () => {
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const tasks = new SealedTasks({
      keyring: new GatedKeyring(), tenantId: 'tenant-test', deviceId: 'dev_1',
      blobs: { download: async () => { throw new Error('unused'); }, upload: async () => { throw new Error('unused'); } },
    });
    await tasks.openOffer(createEnvelope('task.offer', {
      target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'plain instruction', sealing: { scopeId: 'scope-a', epoch: 1, categories: ['task-output'] },
    } as never, { taskId: 'finished', seq: 1 }));

    const sendTerminal = async (): Promise<WeakRef<Envelope>> => {
      const sealed = await tasks.sealOutbound(createEnvelope('task.complete', { summary: 'r'.repeat(100_000), sessionRef: 'session', executor: { id: 'pi' } }, { taskId: 'finished' }));
      expect(sealed?.type).toBe('task.complete');
      expect(sealed?.payload).toHaveProperty('sealed');
      tasks.plainOf(sealed!);
      return new WeakRef(sealed!);
    };
    const terminal = await sendTerminal();
    await tasks.settled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    gc();
    expect(terminal.deref()).toBeUndefined();
    expect(tasks.sealsOutbound(createEnvelope('task.await_approval', { summary: 'late', approvalId: 'a2' }, { taskId: 'finished' }))).toBe(true);
  });
});

describe('Agent message drafts of a sealed task (#654 D9)', () => {
  const runners: TaskRunner[] = [];
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(runners.splice(0).map((runner) => runner.shutdownActiveTasks('test cleanup')));
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  async function runEgressTask(sealing?: TaskSealing, requiredToolsets?: string[]) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-sealed-draft-'));
    roots.push(root);
    const storeDir = path.join(root, 'store');
    const sent: Envelope[] = [];
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, {
      steer: true, resume: true, approvalInteractive: false, mcpToolsets: true, messageDraft: true,
    }, false);
    const toolsets = new McpToolsetRegistry({ local: { mcpServers: { connector: { command: process.execPath } } } });
    const policy = { ...DEFAULT_AGENT_EGRESS_POLICY, activity: { ...DEFAULT_AGENT_EGRESS_POLICY.activity, maxCoalesceMs: 10 } };
    const sealedTasks = new SealedTasks({
      keyring: new GatedKeyring(), tenantId: 'draft-tenant', deviceId: 'draft-device',
      blobs: { download: async () => { throw new Error('unused'); }, upload: async () => { throw new Error('unused'); } },
    });
    const runner = new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); },
      getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, advertisedCapabilities: advertiseEveryDeviceFlag, scratchRoot: testScratchOwner(),
      adapters: [adapter],
      agentHome: new AgentHomeManager({ hostStorageRoot: path.join(root, 'home') }),
      agentEgressPolicy: policy, agentEgress: new AgentEgressController({ policy }), agentSessionHandoffs: new AgentSessionHandoffStore(),
      deviceId: 'draft-device', tenantId: 'draft-tenant', productId: 'sealed-draft', storeDir,
      send: (envelope) => { sent.push(envelope); },
      blobClient: { resolveInstruction: async () => '', uploadArtifact: async () => { throw new Error('unused'); } },
      approvalRegistry: new ApprovalRegistry(),
      agentMessageMcpBin: { command: process.execPath, args: ['/sdk/byok-agent-message-mcp.js'] },
      agentMessageMcpPreflight: async () => {},
      getMcpToolsetSnapshot: () => toolsets.snapshot(),
      sealedTasks,
    });
    runners.push(runner);
    const payload = {
      session: { mode: 'fresh' }, instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: { agentId: 'draft-agent', profileRevision: '1' }, egressPolicy: policy,
      messageEgress: { mode: 'required', contract: 'draft.v1', contentType: 'text/plain', maxBytes: 4096 },
      ...(requiredToolsets === undefined ? {} : { requiredToolsets }),
    };
    await runner.handleEnvelope(sealing === undefined
      ? createEnvelope('task.offer', payload as never, { taskId: 'draft-task', seq: 1 })
      : createEnvelope('task.offer', { ...payload, sealing } as never, { taskId: 'draft-task', seq: 1 }));
    expect(adapter.sessions).toHaveLength(1);
    adapter.sessions[0]!.emit({ type: 'progress', text: 'secret draft text' });
    return { sent, runner, session: adapter.sessions[0]! };
  }

  it('streams drafts for a plaintext task (control)', async () => {
    const { sent } = await runEgressTask();
    await vi.waitFor(() => expect(sent.some((envelope) => envelope.type === 'agent.message.draft')).toBe(true));
  });

  it('creates no draft publisher for a task with sealing', async () => {
    const { sent } = await runEgressTask({ scopeId: 'scope-a', epoch: 1, categories: ['agent-message', 'task-output'] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent.filter((envelope) => envelope.type === 'agent.message.draft')).toEqual([]);
  });

  it.each(['task-output', 'agent-message'] as const)('keeps the MCP index unavailable for %s sealing', async (category) => {
    const categories: TaskSealing['categories'] = category === 'task-output' ? ['agent-message', 'task-output'] : ['agent-message'];
    const { sent, runner, session } = await runEgressTask({ scopeId: 'scope-a', epoch: 1, categories }, ['local']);
    const output = 'x'.repeat(category === 'task-output' ? 72 * 1024 : 10);
    session.emit({ type: 'tool_result', tool: 'read', mcp: { server: 'connector', tool: 'read' }, output });
    await vi.waitFor(() => {
      const results = sent.flatMap(envelope => envelope.type === 'task.progress' && envelope.payload.sealed === undefined ? envelope.payload.events : [])
        .filter(event => event.type === 'tool_result');
      expect(results).toHaveLength(1);
      if (category === 'task-output') expect(results).toMatchObject([{ spill: { unstoredReason: expect.any(String) } }]);
    });
    expect(runner.readTaskMcpObservations('draft-task')).toEqual({ status: 'unavailable' });
  });
});

describe('admission timings on a sealed task\'s decline (#1014)', () => {
  const admission = { totalMs: 30, resultHelperPreflightMs: 12 };
  const sealedTasks = async (keyring: SealedScopeKeyring, taskId: string) => {
    const tasks = new SealedTasks({ keyring, tenantId: 'tenant-test', deviceId: 'dev_1', blobs: { download: async () => { throw new Error('unused'); }, upload: async () => { throw new Error('unused'); } } });
    await tasks.openOffer(createEnvelope('task.offer', {
      target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'plain instruction', sealing: { scopeId: 'scope-a', epoch: 1, categories: ['task-output'] },
    } as never, { taskId, seq: 1 }));
    return tasks;
  };
  const decline = (taskId: string) => createEnvelope('task.decline', { reason: 'secret reason', retryable: true, admission }, { taskId });

  it('stays plaintext on the sealed branch', async () => {
    const tasks = await sealedTasks(new GatedKeyring(), 'sealed-decline');
    const sealed = await tasks.sealOutbound(decline('sealed-decline'));
    expect(sealed?.payload).toHaveProperty('sealed');
    expect(decodeEnvelope(encodeEnvelope(sealed!)).payload).toMatchObject({ retryable: true, admission });
    expect(JSON.stringify(sealed!.payload)).not.toContain('secret reason');
  });

  it('survives the closed decline sent when the output cannot be sealed', async () => {
    const keyless: SealedScopeKeyring = new GatedKeyring();
    const tasks = await sealedTasks(keyless, 'keyless-decline');
    keyless.sealingKey = async () => undefined;
    const closed = await tasks.sealOutbound(decline('keyless-decline'));
    expect(closed?.payload).toEqual({ reason: 'sealed_key_unavailable', code: 'sealed_key_unavailable', retryable: false, admission });
  });
});

describe('the failure class of a sealed task (#869)', () => {
  const sealedTasks = async (keyring: SealedScopeKeyring, taskId: string) => {
    const tasks = new SealedTasks({ keyring, tenantId: 'tenant-test', deviceId: 'dev_1', blobs: { download: async () => { throw new Error('unused'); }, upload: async () => { throw new Error('unused'); } } });
    await tasks.openOffer(createEnvelope('task.offer', {
      target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'plain instruction', sealing: { scopeId: 'scope-a', epoch: 1, categories: ['task-output'] },
    } as never, { taskId, seq: 1 }));
    return tasks;
  };
  const failure = { class: 'quota', resetsAt: '2026-10-24T05:00:00.000Z' } as const;

  it('stays plaintext on the sealed branch of task.fail', async () => {
    const tasks = await sealedTasks(new GatedKeyring(), 'sealed-fail');
    const sealed = await tasks.sealOutbound(createEnvelope('task.fail', { reason: 'secret reason', retryable: false, failure }, { taskId: 'sealed-fail' }));
    expect(sealed?.type).toBe('task.fail');
    expect(sealed?.payload).toHaveProperty('sealed');
    // The strict sealed decoder accepts it.
    expect(decodeEnvelope(encodeEnvelope(sealed!)).payload).toMatchObject({ retryable: false, failure });
    expect(JSON.stringify(sealed!.payload)).not.toContain('secret reason');
  });

  it('is unknown on a replacement failure the daemon makes, whatever the replaced task.fail carried', async () => {
    // The key is there when the offer opens and gone when the terminal seals.
    const keyless: SealedScopeKeyring = new GatedKeyring();
    const tasks = await sealedTasks(keyless, 'keyless');
    const other = await sealedTasks(keyless, 'keyless-2');
    keyless.sealingKey = async () => undefined;
    const withClass = await tasks.sealOutbound(createEnvelope('task.fail', { reason: 'r', retryable: false, failure }, { taskId: 'keyless' }));
    expect(withClass?.payload).toEqual({ reason: 'sealed_key_unavailable', retryable: false, failure: { class: 'unknown' } });
    const withoutClass = await other.sealOutbound(createEnvelope('task.fail', { reason: 'r', retryable: false }, { taskId: 'keyless-2' }));
    expect(withoutClass?.payload).toEqual({ reason: 'sealed_key_unavailable', retryable: false, failure: { class: 'unknown' } });
  });

  it('gives a sealed task.complete that cannot be sealed the unknown class', async () => {
    const keyless: SealedScopeKeyring = new GatedKeyring();
    const tasks = await sealedTasks(keyless, 'complete-unsealable');
    keyless.sealingKey = async () => undefined;
    const complete = createEnvelope('task.complete', { summary: 'done', sessionRef: 'session', executor: { id: 'pi' } }, { taskId: 'complete-unsealable' });
    expect((await tasks.sealOutbound(complete))?.payload).toEqual({ reason: 'sealed_key_unavailable', retryable: false, failure: { class: 'unknown' }, executor: { id: 'pi' } });
  });
});

describe('the replacement of a terminal the Host refused for good', () => {
  const tasks = new SealedTasks({
    keyring: new GatedKeyring(), tenantId: 'tenant-test', deviceId: 'dev_1',
    blobs: { download: async () => { throw new Error('unused'); }, upload: async () => { throw new Error('unused'); } },
  });
  const identity = { executor: { id: 'pi' }, agentRef: freshTestAgentRef() };
  const complete = createEnvelope('task.complete', { summary: 'secret', sessionRef: 'secret-session', ...identity }, { taskId: 'refused' });
  const refusedByHost = { reason: 'terminal_refused_by_host', retryable: false };

  it.each([
    ['task.complete', complete, 'task.fail', { ...refusedByHost, failure: { class: 'unknown' }, ...identity }],
    ['task.fail', createEnvelope('task.fail', { reason: 'secret', retryable: true, ...identity }, { taskId: 'refused' }), 'task.fail', { ...refusedByHost, retryable: true, failure: { class: 'unknown' }, ...identity }],
    // The Host takes no task.fail for a task without a claim, so these two keep their type.
    ['task.cancelled', createEnvelope('task.cancelled', { reason: 'secret', ...identity }, { taskId: 'refused' }), 'task.cancelled', identity],
    ['task.decline', createEnvelope('task.decline', { reason: 'secret', agentRef: identity.agentRef }, { taskId: 'refused' }), 'task.decline', { ...refusedByHost, agentRef: identity.agentRef }],
  ])('keeps only the identity of a %s', (_type, refused, type, payload) => {
    const replacement = tasks.refusedReplacement(refused, 'payload_invalid');
    expect(replacement).toMatchObject({ type, task_id: 'refused' });
    expect(replacement!.payload).toEqual(payload);
  });

  it.each([
    ['payload_invalid', true], ['limit_exceeded', true], ['unsupported', true], ['type_unsupported', true], ['unknown', true],
    ['not_permitted', false], ['state_conflict', false], ['protocol_version_unsupported', false],
  ])('answers a refusal for %s: %s', (reason, replaced) => {
    expect(tasks.refusedReplacement(complete, reason) !== undefined).toBe(replaced);
  });
});

describe('a terminal built for a sealed task in a run that may not seal it (#866 R1, R2)', () => {
  const tasks = () => new SealedTasks({
    keyring: new GatedKeyring(), tenantId: 'tenant-test', deviceId: 'dev_1',
    blobs: { download: async () => { throw new Error('unused'); }, upload: async () => { throw new Error('unused'); } },
  });
  const sealedOffer = createEnvelope('task.offer', {
    target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'plain instruction', sealing: { scopeId: 'scope-a', epoch: 1, categories: ['task-output'] },
  } as never, { taskId: 'recovered', seq: 1 });

  it.each([
    ['an interrupted task.fail with its recovery', createEnvelope('task.fail', {
      reason: 'daemon_interrupted', retryable: false, recovery: { kind: 'daemon_interrupted', offerId: sealedOffer.id },
    } as never, { taskId: 'recovered' })],
    ['a task.decline with its sealed code', createEnvelope('task.decline', { reason: 'sealed_open_failed', code: 'sealed_open_failed', retryable: false } as never, { taskId: 'recovered' })],
    ['a task.cancelled without a reason', createEnvelope('task.cancelled', {} as never, { taskId: 'recovered' })],
  ])('keeps %s, which is already a closed plaintext form', async (_label, terminal) => {
    expect(await tasks().sealRecovered(sealedOffer, terminal, false)).toBe(terminal);
  });

  it('gives any other terminal its closed plaintext form, with no free text', async () => {
    const fail = createEnvelope('task.fail', { reason: 'secret reason', retryable: true, agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' } } as never, { taskId: 'recovered' });
    const closed = await tasks().sealRecovered(sealedOffer, fail, false);
    expect(closed.type).toBe('task.fail');
    expect(closed.payload).toEqual({ reason: 'sealed_key_unavailable', retryable: false, failure: { class: 'unknown' }, agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' } });
    const cancelled = await tasks().sealRecovered(sealedOffer, createEnvelope('task.cancelled', { reason: 'secret reason' } as never, { taskId: 'recovered' }), false);
    expect(cancelled.payload).toEqual({});
  });

  it('keeps every terminal of a task whose offer does not seal output', async () => {
    const plainOffer = createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'plain instruction' }, { taskId: 'recovered', seq: 1 });
    const fail = createEnvelope('task.fail', { reason: 'plain reason', retryable: false }, { taskId: 'recovered' });
    expect(await tasks().sealRecovered(plainOffer, fail, false)).toBe(fail);
  });
});

describe('sealed payload v2 on the device (#1045 S2)', () => {
  const MESSAGE: TaskSealing = { scopeId: 'scope-a', epoch: 1, categories: ['agent-message', 'task-output', 'memory-projection'] };
  const requirement = { mode: 'required', contract: 'example.chat.v1', contentType: 'text/markdown', maxBytes: 1000 } as const;
  const sealedTasks = (keyring: GatedKeyring) => new SealedTasks({
    keyring, tenantId: 'tenant-test', deviceId: 'dev_1',
    blobs: { download: async () => { throw new Error('unused'); }, upload: async () => { throw new Error('unused'); } },
  });
  async function openTask(keyring: GatedKeyring, taskId: string) {
    const tasks = sealedTasks(keyring);
    const agentRef = freshTestAgentRef();
    expect((await tasks.openOffer(createEnvelope('task.offer', {
      target: { lane: 'auto' }, agentRef, ...FRESH_OFFER, instruction: 'plain instruction', sealing: MESSAGE,
    } as never, { taskId, seq: 1 }))).ok).toBe(true);
    return { tasks, agentRef };
  }
  it.each([
    ['refuses', 'sealed output with a plaintext message', ['task-output'], true, { ok: false, code: 'sealing_policy_mismatch' }],
    ['opens', 'sealed output with a sealed message', ['agent-message', 'task-output'], true, { ok: true }],
    ['opens', 'sealed output without a message', ['task-output'], false, { ok: true }],
  ] as const)('%s an offer that has %s', async (_verb, _label, categories, message, expected) => {
    expect(await sealedTasks(new GatedKeyring()).openOffer(createEnvelope('task.offer', {
      target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'plain instruction',
      ...(message ? { messageEgress: requirement } : {}), sealing: { scopeId: 'scope-a', epoch: 1, categories },
    } as never, { taskId: 'plain-message', seq: 1 }))).toMatchObject(expected);
  });

  const dirs: string[] = [];
  afterEach(async () => { for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });
  async function outbox() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-sealed-message-'));
    dirs.push(dir);
    return AgentMessageOutbox.open(dir);
  }

  it('sends an Agent message only sealed, once, and matches its disposition by contentMac', async () => {
    const keyring = new GatedKeyring();
    const { tasks, agentRef } = await openTask(keyring, 'message');
    expect(tasks.sealsMessages('message')).toBe(true);
    const messages = await outbox();
    const draft = await messages.appendDraft({
      taskId: 'message', tenantId: 'tenant-test', agentRef, requirement, contentType: 'text/markdown', body: 'secret reply',
      maxPendingEvents: 4, maxPendingBytes: 4096, seal: (input) => tasks.sealPublish('message', input),
    });
    const record = (await messages.activate('message', 'session-1'))!;
    const payload = messages.publishPayload(record);
    expect(payload).not.toHaveProperty('body');
    expect(payload).not.toHaveProperty('contentHash');
    expect(payload).not.toHaveProperty('byteCount');
    expect(JSON.stringify(payload)).not.toContain('secret reply');
    // The outbox keeps the sealed member, so a retry after a restart sends the same bytes.
    expect((await AgentMessageOutbox.open(messages.homeDir)).publishPayload(record)).toEqual(payload);
    if (payload.sealed === undefined) throw new Error('sealed publish expected');
    const { ciphertext, ciphertextRef: _ref, ...header } = payload.sealed;
    const opened = await openParts({
      header, ciphertext: Buffer.from(ciphertext!, 'base64url'), senderSigningPublicJwk: SIGNER.signingPublicJwk, scopeKey: () => keyring.openingKey(),
      binding: {
        tenantId: 'tenant-test', family: 'agent.message.publish', direction: 'daemon-to-server',
        identity: { taskId: 'message', messageId: draft.messageId, cursor: draft.cursor }, deviceId: 'dev_1', agentRef, categories: MESSAGE.categories, notAfter: null,
      },
      sealing: { scopeId: 'scope-a', epoch: 1 }, maxContentLength: sealedAgentMessageMaxContentLength(requirement.maxBytes),
    });
    expect(opened).toMatchObject({ ok: true, plaintext: { body: 'secret reply' } });
    const exact = { agentRef, sessionRef: 'session-1', contract: requirement.contract, messageId: draft.messageId, cursor: draft.cursor, receiptId: '10000000-0000-4000-8000-000000000001' };
    expect(await messages.applyDisposition('message', { ...exact, contentHash: draft.contentHash, outcome: 'accepted' })).toBe('mismatch');
    expect(await messages.applyDisposition('message', { ...exact, contentMac: payload.sealed.contentMac, outcome: 'accepted' })).toBe('accepted');
  });

  it('sends no Agent message, and no plaintext, when the sealing key is gone', async () => {
    const keyring = new GatedKeyring();
    const { tasks, agentRef } = await openTask(keyring, 'no-key');
    keyring.lost = true;
    const messages = await outbox();
    await expect(messages.appendDraft({
      taskId: 'no-key', tenantId: 'tenant-test', agentRef, requirement, contentType: 'text/markdown', body: 'secret reply',
      maxPendingEvents: 4, maxPendingBytes: 4096, seal: (input) => tasks.sealPublish('no-key', input),
    })).rejects.toThrow(/no sealing key/);
    expect(messages.records()).toEqual([]);
    expect(await fs.readFile(path.join(messages.homeDir, '.byok', 'messages', 'outbox-v1.jsonl'), 'utf8').catch(() => '')).not.toContain('secret reply');
  });

  it('moves the memory evidence of a memory-projection task into the sealed terminal, and drops it from the closed plaintext form', async () => {
    const keyring = new GatedKeyring();
    const { tasks } = await openTask(keyring, 'memory');
    const evidence = { agentHomeMemoryChange: { outcome: 'reader-attributed', paths: ['notes/plan.md'] }, residentMemoryOverLimit: { byteCount: 12288 } } as const;
    const fail = createEnvelope('task.fail', { reason: 'sealed_key_unavailable', retryable: false, ...evidence } as never, { taskId: 'memory' });
    const sealed = (await tasks.sealOutbound(fail))!;
    expect(sealed.payload).toHaveProperty('sealed');
    expect(sealed.payload).not.toHaveProperty('agentHomeMemoryChange');
    expect(sealed.payload).not.toHaveProperty('residentMemoryOverLimit');
    expect(tasks.unsealable(fail, MESSAGE.categories)!.payload).not.toHaveProperty('agentHomeMemoryChange');
    expect(tasks.unsealable(fail, MESSAGE.categories)!.payload).not.toHaveProperty('residentMemoryOverLimit');
    expect(tasks.unsealable(fail, ['task-output'])!.payload).toMatchObject(evidence);
    const cancelled = createEnvelope('task.cancelled', { reason: 'operator', ...evidence } as never, { taskId: 'memory' });
    expect(tasks.unsealable(cancelled, MESSAGE.categories)!.payload).toEqual({});
    expect(tasks.unsealable(cancelled, ['task-output'])!.payload).toEqual(evidence);
  });
});
