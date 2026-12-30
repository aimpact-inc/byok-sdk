import { describe, expect, it } from 'vitest';
import { attemptId, runId, tenantId } from '@byok-sdk/kernel';
import type { AgentMessageDraftApplyInput, AgentMessageDraftStore, Clock } from '@byok-sdk/store';
import {
  AGENT, type AppProcess, CAPABILITIES, DAY, EXECUTOR, NO_RETRY, OFFER, about, claim, complete, fail,
} from '../rules/app-device';
import { openHost, pairDevice } from './host';

const AGENT_MESSAGE_DRAFT_TTL_MS = 10 * 60_000;

export interface AgentMessageDraftCompositionHandle {
  readonly store: AgentMessageDraftStore;
  /** The composition that `store` belongs to. {@link dispose} closes it. */
  readonly process: Omit<AppProcess, 'close'>;
  readonly clock: Clock;
  advanceTime(ms: number): void;
  dispose?(): void | Promise<void>;
}
export interface AgentMessageDraftCompositionFactory {
  create(): AgentMessageDraftCompositionHandle | Promise<AgentMessageDraftCompositionHandle>;
}
const tenant = tenantId('draft-tenant');
const other = tenantId('draft-other');
const agentRef = { agentId: 'draft-agent', profileRevision: '1' };
const taskId = 'draft-task';
const deviceId = 'draft-device';
const input = (h: AgentMessageDraftCompositionHandle, changes: Partial<AgentMessageDraftApplyInput> = {}): AgentMessageDraftApplyInput => ({
  taskId, deviceId, agentRef, revision: 1, offset: 0, text: '你好', maxBytes: 16, now: h.clock.now().toISOString(), ...changes,
});

export function runAgentMessageDraftConformance(name: string, factory: AgentMessageDraftCompositionFactory): void {
  const check = (title: string, body: (h: AgentMessageDraftCompositionHandle) => Promise<void>) => it(title, async () => {
    const h = await factory.create();
    try { await body(h); } finally { await h.dispose?.(); }
  });
  describe(`Agent message draft conformance [${name}]`, () => {
    check('appends bytes in order, retries stay stale, and tenants stay isolated', async h => {
      expect(await h.store.apply(tenant, input(h))).toBe('applied');
      const first = await h.store.read(tenant, taskId);
      expect(first).toEqual({ taskId, deviceId, agentRef, revision: 1, text: '你好', byteCount: 6, state: 'open',
        updatedAt: h.clock.now().toISOString(), expiresAt: new Date(h.clock.now().getTime() + AGENT_MESSAGE_DRAFT_TTL_MS).toISOString() });
      h.advanceTime(50);
      expect(await h.store.apply(tenant, input(h))).toBe('stale');
      expect(await h.store.read(tenant, taskId)).toEqual(first);
      expect(await h.store.apply(tenant, input(h, { offset: 6, text: '!' }))).toBe('applied');
      expect(await h.store.read(tenant, taskId)).toMatchObject({ text: '你好!', byteCount: 7, updatedAt: h.clock.now().toISOString() });
      expect(await h.store.read(other, taskId)).toBeUndefined();
      await h.store.delete(other, taskId);
      expect(await h.store.read(tenant, taskId)).toBeDefined();
    });
    check('marks a gap, blocks the same revision, and resets only from offset zero', async h => {
      expect(await h.store.apply(tenant, input(h, { offset: 2 }))).toBe('gap');
      expect(await h.store.read(tenant, taskId)).toBeUndefined();
      await h.store.apply(tenant, input(h));
      expect(await h.store.apply(tenant, input(h, { offset: 7 }))).toBe('gap');
      expect(await h.store.apply(tenant, input(h, { offset: 6 }))).toBe('gap');
      expect(await h.store.apply(tenant, input(h, { offset: 0 }))).toBe('stale');
      expect(await h.store.apply(tenant, input(h, { revision: 2, offset: 1 }))).toBe('gap');
      expect(await h.store.read(tenant, taskId)).toMatchObject({ revision: 1, text: '你好', state: 'gap' });
      expect(await h.store.apply(tenant, input(h, { revision: 2, text: 'new' }))).toBe('applied');
      expect(await h.store.apply(tenant, input(h, { revision: 1, offset: 100 }))).toBe('stale');
      expect(await h.store.read(tenant, taskId)).toMatchObject({ revision: 2, text: 'new', byteCount: 3, state: 'open' });
    });
    check('bounds initial and appended text and honors the overflow marker once', async h => {
      expect(await h.store.apply(tenant, input(h, { maxBytes: 5 }))).toBe('overflow');
      expect(await h.store.read(tenant, taskId)).toMatchObject({ text: '', byteCount: 0, state: 'overflow' });
      expect(await h.store.apply(tenant, input(h, { text: 'x' }))).toBe('overflow');
      expect(await h.store.apply(tenant, input(h, { revision: 2, maxBytes: 6 }))).toBe('applied');
      expect(await h.store.apply(tenant, input(h, { revision: 2, offset: 6, text: 'x', maxBytes: 6 }))).toBe('overflow');
      expect(await h.store.read(tenant, taskId)).toMatchObject({ text: '你好', byteCount: 6, state: 'overflow' });
      expect(await h.store.apply(tenant, input(h, { revision: 3, overflow: true }))).toBe('applied');
      expect(await h.store.apply(tenant, input(h, { revision: 3, offset: 6, text: '' }))).toBe('overflow');
      expect(await h.store.read(tenant, taskId)).toMatchObject({ revision: 3, text: '你好', state: 'overflow' });
    });
    check('refreshes TTL only on apply and sweeps at the expiry boundary', async h => {
      await h.store.apply(tenant, input(h));
      h.advanceTime(AGENT_MESSAGE_DRAFT_TTL_MS - 1);
      await h.store.apply(tenant, input(h, { offset: 6, text: 'x' }));
      const row = await h.store.read(tenant, taskId);
      h.advanceTime(1);
      await h.store.sweepExpired(h.clock.now().toISOString());
      expect(await h.store.read(tenant, taskId)).toEqual(row);
      h.advanceTime(AGENT_MESSAGE_DRAFT_TTL_MS - 1);
      await h.store.sweepExpired(h.clock.now().toISOString());
      expect(await h.store.read(tenant, taskId)).toBeUndefined();
      // Move the read clock back to prove physical deletion, not just read filtering.
      h.advanceTime(-AGENT_MESSAGE_DRAFT_TTL_MS);
      expect(await h.store.read(tenant, taskId)).toBeUndefined();
    });
    check('preserves NUL and escaped text without changing byte offsets', async h => {
      expect(await h.store.apply(tenant, input(h, { text: 'a\0b' }))).toBe('applied');
      expect(await h.store.apply(tenant, input(h, { offset: 3, text: '\\\n"é' }))).toBe('applied');
      expect(await h.store.read(tenant, taskId)).toMatchObject({ text: 'a\0b\\\n"é', byteCount: 8 });
    });
    check('preserves protocol safe integer revisions and treats large offsets as gaps', async h => {
      expect(await h.store.apply(tenant, input(h, { revision: 2 ** 31, offset: Number.MAX_SAFE_INTEGER }))).toBe('gap');
      expect(await h.store.apply(tenant, input(h, { revision: 2 ** 31 }))).toBe('applied');
      expect(await h.store.read(tenant, taskId)).toMatchObject({ revision: 2 ** 31, text: '你好' });
      expect(await h.store.apply(tenant, input(h, { revision: 2 ** 31, offset: Number.MAX_SAFE_INTEGER }))).toBe('gap');
      expect(await h.store.read(tenant, taskId)).toMatchObject({ state: 'gap' });
      expect(await h.store.apply(tenant, input(h, { revision: Number.MAX_SAFE_INTEGER }))).toBe('applied');
      expect(await h.store.read(tenant, taskId)).toMatchObject({ revision: Number.MAX_SAFE_INTEGER, text: '你好', state: 'open' });
    });
    check('serializes concurrent retries without duplicate bytes', async h => {
      const results = await Promise.all(Array.from({ length: 8 }, () => h.store.apply(tenant, input(h))));
      expect(results.filter(result => result === 'applied')).toHaveLength(1);
      expect(results.filter(result => result === 'stale')).toHaveLength(7);
      expect(await h.store.read(tenant, taskId)).toMatchObject({ text: '你好', byteCount: 6 });
      await h.store.delete(tenant, taskId);
      await h.store.delete(tenant, taskId);
      expect(await h.store.read(tenant, taskId)).toBeUndefined();
    });
    const attempt = attemptId('drafted.1');
    const draft = (offset: number, text: string) =>
      about('agent.message.draft', attempt, { agentRef: AGENT, revision: 1, offset, text });
    /** A run whose offer asks for an agent message, on a paired device. `wrap` changes the draft store of the Host. */
    async function offered(h: AgentMessageDraftCompositionHandle, wrap = (store: AgentMessageDraftStore) => store) {
      const cloud = { ...h.process.cloud, agentMessageDraft: wrap(h.store) };
      const host = openHost({ ...h.process, cloud, close: async () => undefined }, h.clock);
      const device = await pairDevice(host, tenant);
      await device.greet(host, [...CAPABILITIES, 'agent-message-egress']);
      await host.runs.submit(tenant, {
        run: runId('drafted'),
        installation: device.id,
        offer: { ...OFFER, messageEgress: { mode: 'required', contract: 'draft.v1', contentType: 'text/plain', maxBytes: 100 } },
        messageContext: { destinationBinding: 'chat' },
        home: { access: 'writer' },
        wait: BigInt(DAY),
        retry: NO_RETRY,
      }, BigInt(h.clock.now().getTime()));
      return { host, device };
    }
    const cancelled = about('task.cancelled', attempt, { executor: EXECUTOR, agentRef: AGENT });
    for (const [title, isClaimed, terminal] of [
      ['task.complete', true, complete(attempt)],
      ['task.fail', true, fail(attempt)],
      ['task.cancelled', true, cancelled],
      ['task.decline', false, about('task.decline', attempt, { agentRef: AGENT, reason: 'stop', retryable: false })],
    ] as const) {
      check(`deletes on inbound ${title} and refuses the draft of another device`, async h => {
        const { host, device } = await offered(h);
        const stranger = await pairDevice(host, tenant);
        await stranger.greet(host);
        expect(await stranger.say(host, draft(0, '你好'))).toEqual(['rejected: not_permitted']);
        expect(await h.store.read(tenant, attempt)).toBeUndefined();
        expect(await device.say(host, draft(0, '你好'))).toEqual(['accepted']);
        expect(await h.store.read(tenant, attempt)).toMatchObject({ text: '你好' });
        if (isClaimed) expect(await device.say(host, claim(device, attempt))).toEqual(['accepted']);
        expect(await device.say(host, terminal)).toEqual(['accepted']);
        expect(await h.store.read(tenant, attempt)).toBeUndefined();
        expect(await device.say(host, draft(6, '!'))).toEqual(['rejected: not_permitted']);
        expect(await h.store.read(tenant, attempt)).toBeUndefined();
      });
    }
    check('keeps the draft after a cancellation by the Host until the device ends the work', async h => {
      const { host, device } = await offered(h);
      await device.say(host, claim(device, attempt), draft(0, 'before'));
      await host.runs.cancel(tenant, runId('drafted'), 'not needed', BigInt(h.clock.now().getTime()));
      expect(await h.store.read(tenant, attempt)).toMatchObject({ text: 'before', state: 'open' });
      expect(await device.say(host, draft(6, ' after'))).toEqual(['accepted']);
      expect(await h.store.read(tenant, attempt)).toMatchObject({ text: 'before after', state: 'open' });
      expect(await device.say(host, cancelled)).toEqual(['accepted']);
      expect(await h.store.read(tenant, attempt)).toBeUndefined();
    });
    check('leaves no draft when the work ends between the check and the write', async h => {
      let end = async (): Promise<void> => undefined;
      const { host, device } = await offered(h, store => ({
        apply: async (...input) => { await end(); return store.apply(...input); },
        read: (...input) => store.read(...input),
        delete: (...input) => store.delete(...input),
        sweepExpired: (...input) => store.sweepExpired(...input),
      }));
      await device.say(host, claim(device, attempt));
      const ended: string[] = [];
      end = async () => void ended.push(...await device.say(host, complete(attempt)));
      await device.say(host, draft(0, 'late'));
      expect(ended).toEqual(['accepted']);
      expect(await h.store.read(tenant, attempt)).toBeUndefined();
    });
  });
}
