/** The messages beside the way of a run: questions, steers, texts for an agent, reliable events, and the end of a device. */
import { createHash, randomUUID } from 'node:crypto';
import { agentId, attemptId, lane, runId, tenantId } from '@byok-sdk/kernel';
import { ApprovalRefusedError, type Follower, Home, Runs, SteerNotTakenError, SteerReusedError, readRequest } from '@byok-sdk/host';
import type { RunStore } from '@byok-sdk/store';
import {
  type AgentHomeProjectionPayload,
  type AgentInputPreparationPayload,
  type AgentMessagePublishPlainPayload,
  type AgentRef,
  type Envelope,
  type UnrecognizedToken,
  createEnvelope,
  pairDeviceDigest,
} from '@byok-sdk/wire';
import { steerRefusalEnvelopeId } from '@byok-sdk/wire/internal';
import { expect, it } from 'vitest';
import {
  AGENT,
  CAPABILITIES,
  DAY,
  type Device,
  EXECUTOR,
  KEEP,
  OFFER,
  type Poll,
  SEALED_TASK,
  type Stage,
  about,
  claim,
  complete,
  sealed,
  sealedOffer,
  started,
} from './app-device.js';

const SHA = `sha256:${'a'.repeat(64)}`;
const HOME_AGENT = agentId(AGENT.agentId);
const SELECTION: AgentInputPreparationPayload['selection'] = {
  model: {
    id: 'model', name: 'Model', api: 'openai-completions', provider: 'provider', baseUrl: 'https://provider.example/v1',
    reasoning: false, input: ['text'], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 4_096,
  },
  options: { cacheRetention: 'none', maxTokens: 1_024 },
};

const question = (attempt: string, approvalId: string, summary = 'private question') =>
  about('task.await_approval', attempt, { approvalId, summary });
const resolved = (attempt: string, approvalId: string, decision: 'approve' | 'reject', at: string) =>
  about('task.approval_resolved', attempt, { approvalId, decision, resolvedBy: 'local', at });
const draft = (attempt: string, offset: number, text: string) => about('agent.message.draft', attempt, { agentRef: AGENT, revision: 1, offset, text });
const message = (attempt: string, body = 'private message', messageId: string = randomUUID()) => about('agent.message.publish', attempt, {
  agentRef: AGENT, sessionRef: 'session', contract: 'reply.v1', messageId, cursor: 1, contentType: 'text/plain',
  body, contentHash: SHA, byteCount: new TextEncoder().encode(body).byteLength,
});
const event = (eventId: string, cursor = 1, payload: unknown = { text: 'event' }) => createEnvelope('agent.egress.reliable', {
  agentRef: AGENT, sessionRef: 'session', policyRevision: 'policy', eventId, cursor, payload: payload as never, contentHash: SHA, byteCount: 16,
});
async function refusedSteer(attempt: string, steerMessageId: string, reason = 'turn_over', id?: string): Promise<Envelope> {
  return { ...about('task.steer_refused', attempt, { steerMessageId, reason: reason as UnrecognizedToken }), id: id ?? await steerRefusalEnvelopeId(steerMessageId) } as Envelope;
}
const types = (poll: Poll) => poll.body.events.map(({ type }) => type);

export function messageCases(stage: Stage): void {
  const { now, at, pair, submit, dump, privateRows } = stage;

  const homePayloads = ({ body }: Poll) =>
    body.events.flatMap((event) => (event.type === 'agent.home.projection' ? [event.payload] : []));

  async function answerHome(device: Device, payload: AgentHomeProjectionPayload, outcome = 'applied', path = payload.requestId) {
    const { requestId, agentRef, projectionHash } = payload;
    const body = JSON.stringify({ requestId, agentRef, projectionHash, outcome });
    const response = await device.request(stage.host, `/byok/agent-home-projections/${path}/completion`, { method: 'PUT', body });
    return [response.status, response.status === 500 ? null : await response.json()];
  }

  async function running(device: Device, run: string, more?: Parameters<Stage['submit']>[2]) {
    await submit(device, run, more);
    await device.poll(stage.host);
    const attempt = attemptId(`${run}.1`);
    expect(await device.say(stage.host, claim(device, attempt), started(attempt))).toEqual(['accepted', 'accepted']);
    return attempt;
  }

  it('asks the user for one approval at a time, and takes the answer from either side once', async () => {
    const device = await pair(tenantId('app-approval'));
    const { tenant } = device;
    await submit(device, 'ask');
    await device.poll(stage.host);
    const attempt = attemptId('ask.1');
    expect(await device.say(stage.host, question(attempt, 'first'), resolved(attempt, 'first', 'approve', at())))
      .toEqual(['rejected: not_permitted', 'rejected: not_permitted']);
    expect(await device.say(stage.host, claim(device, attempt), question(attempt, 'first'), started(attempt)))
      .toEqual(['accepted', 'rejected: state_conflict', 'accepted']);
    const askedAt = at();
    expect(await device.say(stage.host, question(attempt, 'first'), question(attempt, 'first'), question(attempt, 'second'), question(attempt, ' ')))
      .toEqual(['accepted', 'duplicate', 'rejected: state_conflict', 'rejected: payload_invalid']);
    await stage.restart();
    const { runs } = stage.host;
    expect(await runs.approval(tenant, attempt)).toEqual({ attempt, request: { approvalId: 'first', summary: 'private question' }, askedAt });
    await expect(runs.decideApproval(tenant, attempt, 'second', { decision: 'approve' }, now())).rejects.toBeInstanceOf(ApprovalRefusedError);

    const verdict = { decision: 'reject', reason: 'private reason' } as const;
    expect(await runs.decideApproval(tenant, attempt, 'first', verdict, now())).toBe('committed');
    expect(await runs.decideApproval(tenant, attempt, 'first', verdict, now())).toBe('replayed');
    await expect(runs.decideApproval(tenant, attempt, 'first', { decision: 'approve' }, now())).rejects.toMatchObject({ refusal: 'Conflict' });
    expect(await runs.approval(tenant, attempt)).toBeNull();
    expect(await device.say(stage.host, question(attempt, 'second'), resolved(attempt, 'second', 'approve', at()))).toEqual(['accepted', 'accepted']);
    expect(await device.say(stage.host, question(attempt, 'first'), resolved(attempt, 'second', 'approve', at()))).toEqual(['duplicate', 'duplicate']);

    // The later question does not take the answer to the first one back.
    const answers = await device.poll(stage.host, '?cursor=1');
    expect(answers.body.events).toMatchObject([{ type: 'task.reject', task_id: attempt, payload: { approvalId: 'first', reason: 'private reason' } }]);
    stage.clock.advance(1_000);
    expect((await device.poll(stage.host, '?cursor=1')).text).toBe(answers.text);

    await device.say(stage.host, question(attempt, 'third'));
    await runs.cancel(tenant, runId('ask'), 'not needed', now());
    expect(await runs.approval(tenant, attempt)).toBeNull();
    expect(types(await device.poll(stage.host, '?cursor=1'))).toEqual(['task.cancel']);
    expect(await device.say(stage.host, question(attempt, 'fourth'))).toEqual(['rejected: state_conflict']);
    expect(privateRows(await dump(), device.tenant)).not.toContainEqual(expect.stringMatching(/private (question|reason)/u));
  });

  it('steers only a running turn that can take it, and records the first refusal of each steer', async () => {
    const device = await pair(tenantId('app-steer'));
    const { tenant } = device;
    const text = { text: 'private steer' };
    await submit(device, 'steer');
    const attempt = attemptId('steer.1');
    const code = (work: Promise<unknown>) => work.then(() => 'taken', (error: unknown) => (error as SteerNotTakenError).code);
    expect(await code(stage.host.runs.steer(tenant, attempt, text, now()))).toBe('task_not_running');
    await device.say(stage.host, claim(device, attempt), started(attempt));
    await submit(device, 'steer-none', { home: { access: 'reader', lane: lane('none') } });
    await device.poll(stage.host);
    const incapable = claim(device, 'steer-none.1') as Extract<Envelope, { type: 'task.claim' }>;
    await device.say(stage.host, { ...incapable, payload: { ...incapable.payload, capabilities: { steer: false } } }, started('steer-none.1'));
    expect(await code(stage.host.runs.steer(tenant, attemptId('steer-none.1'), text, now()))).toBe('steer_unsupported_runtime');
    expect(await code(stage.host.runs.steer(tenant, attempt, { text: 'x'.repeat(65_537) }, now()))).toBe('coordination_input_invalid');

    const [first, second] = [await stage.host.runs.steer(tenant, attempt, text, now()), await stage.host.runs.steer(tenant, attempt, text, now())];
    const told = await device.poll(stage.host, '?cursor=2');
    expect(told.body.events).toMatchObject([
      { type: 'task.steer', id: first, task_id: attempt, payload: text }, { type: 'task.steer', id: second },
    ]);
    const refusal = await refusedSteer(attempt, first);
    expect(await device.say(
      stage.host,
      await refusedSteer(attempt, first, 'turn_over', randomUUID()),
      await refusedSteer(attempt, randomUUID()),
      await refusedSteer('steer-none.1', first),
      await refusedSteer(attempt, second),
      refusal,
      await refusedSteer(attempt, first, 'another_reason'),
    )).toEqual([
      'rejected: payload_invalid', 'rejected: not_permitted', 'rejected: not_permitted', 'accepted', 'accepted', 'duplicate',
    ]);
    const refusals = [
      { message: second, reason: 'turn_over', recordedAt: at(), revision: 1 }, { message: first, reason: 'turn_over', recordedAt: at(), revision: 2 },
    ];
    expect(await stage.host.runs.steerRefusals(tenant, attempt, 0, 10)).toEqual(refusals);
    expect(await stage.host.runs.steerRefusals(tenant, attempt, 0, 1)).toEqual(refusals.slice(0, 1));
    expect(await stage.host.runs.steerRefusals(tenant, attempt, 1, 10)).toEqual(refusals.slice(1));

    await device.say(stage.host, complete(attempt), complete('steer-none.1'));
    expect(await code(stage.host.runs.steer(tenant, attempt, text, now()))).toBe('task_terminal');
    stage.clock.advance(7 * DAY);
    expect((await stage.host.runs.clean(KEEP, now())).failed).toEqual([]);
    expect(await device.say(stage.host, refusal)).toEqual(['duplicate']);
    expect(privateRows(await dump(), device.tenant)).toEqual([]);
  });

  it('knows a sealed steer by its own id, and holds its blob', async () => {
    const device = await pair(tenantId('app-sealed-steer'));
    const { tenant } = device;
    const attempt = await running(device, 'sealed-steer', { offer: sealedOffer(undefined, SEALED_TASK) });
    const { hash, references } = await stage.commitBlob(tenant, '1');
    const steer = { steerId: randomUUID(), sealed: sealed('task-input', hash) };
    // The Host keeps no plain text of a sealed task, and a device cannot open a sealed text of a plain one.
    await expect(stage.host.runs.steer(tenant, attempt, { text: 'private steer' }, now())).rejects.toMatchObject({ code: 'coordination_input_invalid' });
    expect(privateRows(await dump(), tenant)).toEqual([]);
    const plain = await running(device, 'plain-steer', { home: { access: 'reader', lane: lane('plain') } });
    await expect(stage.host.runs.steer(tenant, plain, steer, now())).rejects.toMatchObject({ code: 'coordination_input_invalid' });
    const id = await stage.host.runs.steer(tenant, attempt, steer, now());
    // The same text sealed again has another ciphertext, and the first one stays.
    const again = { ...steer, sealed: { ...steer.sealed, salt: Buffer.alloc(32, 1).toString('base64url') } };
    expect(await stage.host.runs.steer(tenant, attempt, again, now())).toBe(id);
    const other = { ...steer, sealed: { ...steer.sealed, contentMac: `hmac-sha256:${'e'.repeat(64)}` } };
    await expect(stage.host.runs.steer(tenant, attempt, other, now())).rejects.toBeInstanceOf(SteerReusedError);
    expect((await device.poll(stage.host, '?cursor=2')).body.events).toMatchObject([{ type: 'task.steer', id, payload: steer }]);
    expect(await references()).toBe(1);
    expect(await device.say(stage.host, about('task.fail', attempt, { executor: EXECUTOR, reason: 'daemon_interrupted', retryable: false, agentRef: AGENT })))
      .toEqual(['accepted']);
    stage.clock.advance(7 * DAY);
    await stage.host.runs.clean(KEEP, now());
    await expect(stage.host.runs.steer(tenant, attempt, steer, now())).rejects.toMatchObject({ code: 'task_terminal' });
  });

  it('gives the message of an agent to the product once, and tells the device what became of it', async () => {
    const consumed: unknown[] = [];
    let isDown = true;
    const agentMessage = {
      consume: async (input: unknown) => {
        consumed.push(input);
        if (isDown) throw new Error('The product is down.');
        return { outcome: 'accepted' as const };
      },
    };
    const device = await pair(tenantId('app-message'));
    const { tenant } = device;
    await device.greet(stage.host, [...CAPABILITIES, 'agent-message-egress']);
    await stage.restart({ agentMessage });
    const messageEgress = { mode: 'required', contract: 'reply.v1', contentType: 'text/plain', maxBytes: 100 } as const;
    const offer = { ...OFFER, messageEgress };
    await submit(device, 'message', { offer });
    const attempt = attemptId('message.1');
    const first = await device.poll(stage.host);
    expect(first.text).not.toContain('private destination');
    const said = message(attempt);
    expect(await device.say(stage.host, said)).toEqual(['rejected: state_conflict']);
    await device.say(stage.host, claim(device, attempt));
    stage.clock.advance(1_000);
    const drafted = at();
    expect(await device.say(stage.host, draft(attempt, 0, 'private dr'), draft(attempt, 10, 'aft'))).toEqual(['accepted', 'accepted']);
    expect((await stage.host.cloud.agentMessageDraft.read(tenant, attempt))?.text).toBe('private draft');
    expect(await stage.host.runs.facts(tenant, attempt)).toMatchObject({ firstOutputAt: drafted });
    stage.clock.advance(1_000);
    expect(await device.say(stage.host, message(attempt, 'x'.repeat(101)))).toEqual(['rejected: limit_exceeded']);

    const post = (entry: Envelope) => device.request(stage.host, '/byok/messages', { method: 'POST', body: JSON.stringify({ messages: [entry] }) });
    expect((await post(said)).status).toBe(500);
    expect(await device.say(stage.host, message(attempt, 'private other'))).toEqual(['rejected: state_conflict']);
    isDown = false;
    // The product can have taken it, so a process without a consumer cannot tell the device that it is held.
    await stage.restart();
    expect((await post(said)).status).toBe(500);
    await stage.restart({ agentMessage });
    expect(await device.say(stage.host, said)).toEqual(['accepted']);
    const input = { tenant, installation: device.id, run: runId('message'), attempt, payload: said.payload };
    expect(consumed).toEqual([input, input]);
    expect(await device.say(stage.host, { ...said, id: randomUUID() }, draft(attempt, 13, 'late'))).toEqual(['duplicate', 'rejected: not_permitted']);
    expect(consumed).toHaveLength(2);
    const { messageId, contentHash, cursor, contract } = said.payload as AgentMessagePublishPlainPayload;
    const told = await device.poll(stage.host, '?cursor=1');
    expect(told.body.events).toMatchObject([{
      type: 'agent.message.disposition', task_id: attempt, payload: { agentRef: AGENT, messageId, contentHash, cursor, contract, outcome: 'accepted' },
    }]);
    expect((await stage.host.runs.agentMessage(tenant, attempt))?.disposition).toEqual(told.body.events[0]!.payload);
    await device.say(stage.host, complete(attempt));
    expect(await stage.host.cloud.agentMessageDraft.read(tenant, attempt)).toBeUndefined();

    // Without a consumer the message is kept for the product.
    await stage.restart();
    const held = await running(device, 'message-held', { offer });
    await device.say(stage.host, message(held));
    expect(await stage.host.runs.agentMessage(tenant, held)).toMatchObject({ disposition: { outcome: 'held', reasonCode: 'consumer_unavailable' } });
    await device.say(stage.host, complete(held));
    stage.clock.advance(7 * DAY);
    expect((await stage.host.runs.clean(KEEP, now())).failed).toEqual([]);
    expect(await device.say(stage.host, said)).toEqual(['rejected: not_permitted']);
    expect(privateRows(await dump(), device.tenant)).toEqual([]);
  });

  it('holds the blob of a sealed artifact, and stores nothing of a plain one', async () => {
    const device = await pair(tenantId('app-artifact'));
    const { tenant } = device;
    const attempt = await running(device, 'artifact', { offer: sealedOffer(undefined, SEALED_TASK) });
    const hash = `sha256:${'2'.repeat(64)}`;
    const artifact = about('task.artifact', attempt, { name: 'file', contentType: 'text/plain', artifactId: randomUUID(), sealed: sealed('task-output', hash) } as never);
    expect(await device.say(stage.host, artifact)).toEqual(['rejected: payload_invalid']);
    const { references } = await stage.commitBlob(tenant, '2');
    expect(await device.say(stage.host, artifact, artifact)).toEqual(['accepted', 'duplicate']);
    expect(await references()).toBe(1);
    await device.say(stage.host, about('task.complete', attempt, { executor: EXECUTOR, sessionRef: 'session', agentRef: AGENT, sealed: sealed('task-output') } as never));
    expect(await device.say(stage.host, artifact)).toEqual(['duplicate']);

    const plain = await running(device, 'artifact-plain', { home: { access: 'reader', lane: lane('plain') } });
    const file = about('task.artifact', plain, { name: 'file', contentType: 'text/plain', inline: 'private file' } as never);
    expect(await device.say(stage.host, file, file)).toEqual(['accepted', 'duplicate']);
    expect(await dump()).not.toContain('private file');
    stage.clock.advance(7 * DAY);
    await stage.host.runs.clean(KEEP, now());
    expect(await references()).toBe(0);
  });

  it('keeps one text for each agent on a device, and takes the answer to the newest one', async () => {
    const device = await pair(tenantId('app-home'));
    const { tenant, id } = device;
    const give = (text: string) => stage.host.runs.giveHome(tenant, id, HOME_AGENT, text, now());
    const homeNow = async () => (await Home.load(stage.host.store, tenant, id, HOME_AGENT))!.home;
    await expect(give('private older')).rejects.toMatchObject({ code: 'agent_capability_missing' });
    expect(await Home.load(stage.host.store, tenant, id, HOME_AGENT)).toBeNull();
    // Nobody knows yet what a device can do that has not said hello.
    const silent = await pair(tenantId('app-home-silent'), undefined, false);
    expect((await stage.host.runs.giveHome(silent.tenant, silent.id, HOME_AGENT, 'private home', now())).home.waitsSince).toBe(now());
    await device.greet(stage.host, [...CAPABILITIES, 'agent-home-projection']);

    const older = await give('private older');
    expect(older.home).toMatchObject({ installation: id, agent: HOME_AGENT, text: 'private older', isThere: false, refusedAt: null, waitsSince: now() });
    const first = await device.poll(stage.host);
    const json = '{"persona":"private older","schemaVersion":"bot-profile.v1"}';
    expect(first.body.events).toMatchObject([{ type: 'agent.home.projection', payload: {
      agentRef: { agentId: HOME_AGENT, profileRevision: String(older.home.revision) },
      projection: JSON.parse(json), projectionHash: `sha256:${createHash('sha256').update(json).digest('hex')}`,
    } }]);
    stage.clock.advance(1_000);
    expect((await give('private older')).check).toEqual(older.check);
    expect((await device.poll(stage.host)).text).toBe(first.text);
    // Also when the clock of the Host stands still.
    stage.clock.advance(-1_000);
    const newer = await give('private newer');
    expect(newer.home.revision).toBe(older.home.revision + 1n);
    expect((await Home.load(stage.host.store, tenant, id, HOME_AGENT))?.check).toEqual(newer.check);
    const asked = homePayloads(first)[0]!;
    const [current, ...others] = homePayloads(await device.poll(stage.host));
    expect([current!.agentRef.profileRevision, others]).toEqual([String(newer.home.revision), []]);
    expect(privateRows(await dump(), device.tenant).join()).not.toContain('private older');

    expect(await answerHome(device, asked)).toEqual([404, { error: 'agent_home_projection_request_not_found' }]);
    expect(await answerHome(device, current!, 'applied', asked.requestId)).toEqual([422, { error: 'agent_home_projection_receipt_mismatch' }]);
    const readback = {
      tenantId: tenant, deviceId: id, requestId: current!.requestId, agentRef: current!.agentRef, projectionHash: current!.projectionHash,
      status: 'applied', completedAt: at(),
    };
    expect(await answerHome(device, current!)).toEqual([200, readback]);
    stage.clock.advance(1_000);
    expect(await answerHome(device, current!)).toEqual([200, readback]);
    expect(await answerHome(device, current!, 'stale')).toEqual([409, { error: 'agent_home_projection_completion_conflict' }]);
    expect(await homeNow()).toMatchObject({ text: 'private newer', isThere: true, refusedAt: null, waitsSince: null });
    // The device can lose the answer and ask again from its old cursor.
    expect((await device.poll(stage.host, '?cursor=0')).body.events).toEqual([]);
    expect((await give('private newer')).home.revision).toBe(newer.home.revision);

    await give('private refused');
    await answerHome(device, homePayloads(await device.poll(stage.host))[0]!, 'conflict');
    const refused = await homeNow();
    expect(refused).toMatchObject({ isThere: false, refusedAt: now(), waitsSince: null });
    // Whoever gives it again asks the device again.
    expect((await give('private refused')).home).toMatchObject({ refusedAt: null, waitsSince: now() });
    expect((await homeNow()).revision).toBeGreaterThan(refused.revision);

    // The limit counts the bytes of the whole JSON.
    const limit = 65_536 - Buffer.byteLength('{"persona":"","schemaVersion":"bot-profile.v1"}');
    const largest = `${'\u00e9'.repeat(Math.floor(limit / 2))}${'x'.repeat(limit % 2)}`;
    expect([Home.fits(largest), Home.fits(`${largest}x`)]).toEqual([true, false]);
    await expect(give(`${largest}x`)).rejects.toMatchObject({ code: 'coordination_input_invalid' });
    expect((await homeNow()).text).toBe('private refused');
  });

  it('commits what a follower adds to the answer of a device about its text', async () => {
    const product = (key: string, expected: number | null, text: string) => ({ area: 'product', key, expected, body: JSON.stringify(text) });
    const heard: unknown[] = [];
    let isBroken = true;
    const follower: Follower = {
      follow: () => ({}),
      home: async (store, tenant, home, time) => {
        if (isBroken) throw new Error('not now');
        const row = (await store.loadRow(tenant, 'product', 'waiting'))!;
        heard.push([home.text, home.isThere, time, JSON.parse(row.value)]);
        // Somebody else writes the row in between.
        if (heard.length === 1) await store.writeRows(tenant, { rows: [product('waiting', row.revision, 'changed')] });
        return [product('waiting', row.revision, 'freed')];
      },
    };
    await stage.restart({ follower });
    expect(stage.host.runs.follower).toBe(follower);
    const device = await pair(tenantId('app-home-follower'));
    const { tenant, id } = device;
    await device.greet(stage.host, [...CAPABILITIES, 'agent-home-projection']);
    await stage.host.store.writeRows(tenant, { rows: [product('waiting', null, 'waits')] });
    await stage.host.runs.giveHome(tenant, id, HOME_AGENT, 'private home', now());
    const [payload] = homePayloads(await device.poll(stage.host));

    expect((await answerHome(device, payload!))[0]).toBe(500);
    expect((await Home.load(stage.host.store, tenant, id, HOME_AGENT))?.home.isThere).toBe(false);
    isBroken = false;
    for (let times = 0; times < 2; times += 1) expect(await answerHome(device, payload!)).toMatchObject([200, { status: 'applied' }]);
    expect(heard).toEqual([['private home', true, now(), 'waits'], ['private home', true, now(), 'changed']]);
    expect((await stage.host.store.loadRow(tenant, 'product', 'waiting'))?.value).toBe('"freed"');
    expect((await Home.load(stage.host.store, tenant, id, HOME_AGENT))?.home.isThere).toBe(true);
    await stage.restart();
  });

  it('gives a text once more after a run went without it', async () => {
    await stage.restart({
      follower: {
        follow: async ({ store, tenant, said, change: { attempt }, now: time }) => {
          if (said?.type !== 'task.complete') return {};
          const offer = readRequest((await store.loadRequest(tenant, attempt!.run!))!);
          const { home, check } = (await Home.load(store, tenant, attempt!.installation, HOME_AGENT))!;
          const row = home.afterRun(check, offer.agentRef, said.payload.agentHomeProjection, time);
          return row === null ? {} : { rows: [row] };
        },
      },
    });
    const device = await pair(tenantId('app-home-lost'));
    const { tenant, id } = device;
    await device.greet(stage.host, [...CAPABILITIES, 'agent-home-projection']);
    const give = async () => (await stage.host.runs.giveHome(tenant, id, HOME_AGENT, 'private home', now())).home;
    const takeHome = async () => {
      const { revision } = await give();
      const [payload] = homePayloads(await device.poll(stage.host)).slice(-1);
      expect(payload!.agentRef.profileRevision).toBe(String(revision));
      expect(await answerHome(device, payload!)).toMatchObject([200, { status: 'applied' }]);
      return payload!;
    };
    let runs = 0;
    /** Whether the device still has the text after a run that was offered with `agentRef` and had `text`. */
    const isThereAfter = async (agentRef: AgentRef, text?: Pick<AgentHomeProjectionPayload, 'agentRef' | 'projectionHash'>) => {
      const run = `home-lost-${runs += 1}`;
      await submit(device, run, { offer: { ...OFFER, agentRef } });
      const had = text === undefined ? {} : { agentHomeProjection: { profileRevision: text.agentRef.profileRevision, projectionHash: text.projectionHash } };
      expect(await device.say(
        stage.host,
        about('task.claim', `${run}.1`, { deviceId: id, executor: EXECUTOR, agentRef, capabilities: { steer: true } }),
        about('task.complete', `${run}.1`, { executor: EXECUTOR, summary: 'done', sessionRef: 'session', agentRef, ...had }),
      )).toEqual(['accepted', 'accepted']);
      return (await Home.load(stage.host.store, tenant, id, HOME_AGENT))!.home.isThere;
    };

    const first = await takeHome();
    expect(await isThereAfter(first.agentRef, first)).toBe(true);
    // This run was offered before the text came.
    expect(await isThereAfter({ ...first.agentRef, profileRevision: '1' })).toBe(true);
    expect(await isThereAfter(first.agentRef)).toBe(false);
    const second = await takeHome();
    // A second time is no reason, until a run shows that the device uses the text.
    expect(await isThereAfter(second.agentRef, { ...second, projectionHash: SHA })).toBe(true);
    expect((await give()).revision).toBe(BigInt(second.agentRef.profileRevision));
    expect(await isThereAfter(second.agentRef, second)).toBe(true);
    expect(await isThereAfter(second.agentRef)).toBe(false);
    await stage.restart();
  });

  it('prepares an input once, notifies follower.preparation atomically, and lets go of it after its time', async () => {
    const prepCalls: Array<{ installation: string; status: string; requestId: string }> = [];
    let isBroken = true;
    await stage.restart({
      follower: {
        follow: () => ({}),
        preparation: (_store, _tenant, installation, rb) => {
          if (isBroken) throw new Error('not now');
          prepCalls.push({ installation, status: rb.status, requestId: rb.requestId });
          return [{ area: 'preparation-follow', key: rb.requestId, expected: null, body: JSON.stringify({ status: rb.status }) }];
        },
      },
    });
    const device = await pair(tenantId('app-prepare'));
    const { tenant, id } = device;
    await device.greet(stage.host, [...CAPABILITIES, 'agent-input-preparation-v9']);
    const request = {
      requestId: randomUUID(), agentRef: AGENT, profileId: 'profile', policyRevision: 'policy', source: { revision: 'source', digest: SHA },
      selection: SELECTION, deadlineAt: '2030-01-01T00:00:00.000Z', context: { inline: '{"prompt":"private prompt"}' },
      requiredToolsets: ['team'], agentMemory: 'none' as const,
    };
    expect(await stage.host.runs.prepareInput(tenant, id, request, now())).toMatchObject({ status: 'pending' });
    await stage.host.runs.prepareInput(tenant, id, request, now());
    await expect(stage.host.runs.prepareInput(tenant, id, { ...request, profileId: 'other' }, now()))
      .rejects.toMatchObject({ code: 'input_preparation_request_conflict' });
    const asked = await device.poll(stage.host);
    expect(asked.body.events).toMatchObject([{ type: 'agent.input.preparation', payload: request }]);

    const path = `/byok/input-preparations/${request.requestId}`;
    const status = async (query = `?agentId=${AGENT.agentId}&profileRevision=${AGENT.profileRevision}`) => {
      const response = await device.request(stage.host, `${path}${query}`);
      return [response.status, await response.json()];
    };
    const answer = async (reason: string, policyRevision = 'policy') => {
      const body = JSON.stringify({ outcome: 'rejected', requestId: request.requestId, agentRef: AGENT, profileId: 'profile', policyRevision, reason });
      return (await device.request(stage.host, `${path}/completion`, { method: 'PUT', body })).status;
    };
    expect(await status()).toMatchObject([200, { status: 'pending' }]);
    expect(await status('?agentId=other&profileRevision=1')).toEqual([404, { error: 'input_preparation_request_not_found' }]);
    // A device that cannot do it any more still has to answer.
    await device.greet(stage.host);
    expect(await answer('limit_exceeded', 'other')).toBe(422);
    // A thrown follower hook commits neither the readback nor its row.
    expect(await answer('limit_exceeded')).toBe(500);
    expect(await status()).toMatchObject([200, { status: 'pending' }]);
    expect(await stage.host.runs.store.loadRow(tenant, 'preparation-follow', request.requestId)).toBeNull();
    isBroken = false;
    expect([await answer('limit_exceeded'), await answer('limit_exceeded'), await answer('scope_denied')]).toEqual([200, 200, 409]);
    expect(prepCalls).toEqual([{ installation: id, status: 'rejected', requestId: request.requestId }]);
    expect(await stage.host.runs.store.loadRow(tenant, 'preparation-follow', request.requestId)).toEqual({
      revision: 1,
      value: JSON.stringify({ status: 'rejected' }),
    });
    const readback = { status: 'rejected', reason: 'limit_exceeded', completedAt: at() };
    expect(await status()).toMatchObject([200, readback]);
    expect((await device.poll(stage.host, '?cursor=0')).body.events).toEqual([]);

    stage.clock.advance(DAY - 1);
    await stage.host.runs.prunePreparations(BigInt(DAY), now());
    expect(await stage.host.runs.inputPreparation(tenant, id, AGENT, request.requestId)).toMatchObject(readback);
    stage.clock.advance(1);
    await stage.host.runs.prunePreparations(BigInt(DAY), now());
    expect(await stage.host.runs.inputPreparation(tenant, id, AGENT, request.requestId)).toBeUndefined();
    expect(privateRows(await dump(), device.tenant)).toEqual([]);
  });

  it('reads content of an agent, and keeps only the receipt', async () => {
    const device = await pair(tenantId('app-content'));
    const { tenant, id } = device;
    await device.greet(stage.host, [...CAPABILITIES, 'agent-content-workspace-read']);
    const same = {
      requestId: randomUUID(), surface: 'workspace', actor: { kind: 'user', id: 'user' }, agentRef: AGENT, sessionRef: 'session', runtime: 'codex',
      cwd: '/work', policyRevision: 'policy', target: 'private.txt', mimeType: 'text/plain', decodeAs: 'utf8',
    } as const;
    const read = { ...same, policy: { maxBytes: 100, allowedMimeTypes: ['text/plain'] } };
    expect(await stage.host.runs.readContent(tenant, id, read, now())).toBe('committed');
    expect(await stage.host.runs.readContent(tenant, id, read, now())).toBe('replayed');
    await expect(stage.host.runs.readContent(tenant, id, { ...read, target: 'other.txt' }, now())).rejects.toMatchObject({ code: 'agent_content_request_mismatch' });
    expect((await device.poll(stage.host)).body.events).toMatchObject([{ type: 'agent.content.read', payload: read }]);

    const receipt = { ...same, eventId: same.requestId, cursor: 3, decision: 'denied', byteCount: 0, reason: 'byte-limit' } as const;
    const say = (payload: object) => device.say(stage.host, createEnvelope('agent.content.receipt', payload as never));
    const unknown = randomUUID();
    expect([
      ...await say({ ...receipt, eventId: unknown }), ...await say({ ...receipt, requestId: unknown, eventId: unknown }),
      ...await say({ ...receipt, target: 'other.txt' }), ...await say(receipt), ...await say(receipt), ...await say({ ...receipt, cursor: 4 }),
    ]).toEqual([
      'rejected: payload_invalid', 'rejected: not_permitted', 'rejected: not_permitted', 'accepted', 'duplicate', 'rejected: state_conflict',
    ]);
    const acks = (await device.poll(stage.host, '?cursor=1')).body.events;
    const { agentRef, sessionRef, policyRevision, eventId, cursor } = receipt;
    const ack = { type: 'agent.egress.ack', id: same.requestId, payload: { agentRef, sessionRef, policyRevision, eventId, cursor, receiptId: same.requestId } };
    expect(acks).toMatchObject([ack, ack]);
    expect(await stage.host.runs.contentReceipt(tenant, id, AGENT, same.requestId)).toEqual(receipt);
  });

  it('acknowledges every reliable event, and leaves no message behind when the device has them', async () => {
    const device = await pair(tenantId('app-egress'));
    const { tenant, id } = device;
    // Four pages of the Host.
    const events = Array.from({ length: 200 }, (_, index) => event(randomUUID(), index + 1));
    const chunks = Array.from({ length: 2 }, (_, index) => events.slice(index * 100, (index + 1) * 100));
    for (const chunk of chunks) {
      expect(new Set(await device.say(stage.host, ...chunk))).toEqual(new Set(['accepted']));
      // The device has a budget for each second.
      stage.clock.advance(1_000);
    }
    const acknowledged: unknown[] = [];
    let position = 0;
    for (;;) {
      const { body } = await device.poll(stage.host, `?cursor=0&afterSeq=${position}`);
      if (body.events.length === 0) break;
      acknowledged.push(...body.events.map(({ payload }) => (payload as { eventId: string }).eventId));
      position = body.cursor;
    }
    expect(acknowledged).toEqual(events.map(({ payload }) => (payload as { eventId: string }).eventId));
    await device.poll(stage.host, `?cursor=${position}`);
    expect(await stage.host.store.deliveries(tenant, id, 0, 10)).toEqual([]);
    const before = await dump();
    await device.poll(stage.host, `?cursor=${position}`);
    expect(await dump()).toBe(before);

    const [{ payload }] = events as [Extract<Envelope, { type: 'agent.egress.reliable' }>];
    expect(await device.say(stage.host, event(payload.eventId, 1), event(payload.eventId, 1, { text: 'other' }))).toEqual(['duplicate', 'rejected: state_conflict']);
    const { receiptId } = (await stage.host.runs.egress(tenant, id, AGENT, payload.eventId))!;
    expect((await device.poll(stage.host, `?cursor=${position}`)).body.events).toMatchObject([{ type: 'agent.egress.ack', id: receiptId, payload: { receiptId } }]);
  });

  it('tells a device once that a key is there', async () => {
    const device = await pair(tenantId('app-key'));
    const notice = { scopeId: 'scope', epoch: 2 };
    expect(await stage.host.runs.notifyKeyPackage(device.tenant, device.id, notice, now())).toBe('committed');
    expect(await stage.host.runs.notifyKeyPackage(device.tenant, device.id, notice, now())).toBe('replayed');
    expect((await device.poll(stage.host)).body.events).toMatchObject([{ type: 'e2ee.key_package.available', payload: notice }]);
  });

  it('finishes a revocation that stopped between two runs, and starts nothing on the way', async () => {
    const device = await pair(tenantId('app-revoke'));
    const { tenant, id } = device;
    await device.greet(stage.host, [...CAPABILITIES, 'agent-home-projection']);
    await stage.host.runs.giveHome(tenant, id, HOME_AGENT, 'private home', now());
    await running(device, 'revoke-holder');
    await submit(device, 'revoke-queued');
    let commits = 0;
    await stage.restart({
      wrap: (store) => Object.assign(Object.create(store) as RunStore, {
        commit: async (...args: Parameters<RunStore['commit']>) => {
          if ((commits += 1) > 1) throw new Error('The process stopped.');
          return store.commit(...args);
        },
      }),
    });
    await expect(stage.host.app.revokeDevice(tenant, id)).rejects.toThrow('The process stopped.');
    expect((await device.poll(stage.host)).status).toBe(401);
    expect(await stage.conclusion(device, 'revoke-queued')).toEqual({ kind: 'cancelled', reason: 'device_revoked' });
    expect(await stage.conclusion(device, 'revoke-holder')).toBeNull();

    await stage.restart();
    await expect(submit(device, 'revoke-late')).rejects.toMatchObject({ code: 'not_registered' });
    expect(await stage.host.app.finishRevocations()).toEqual([]);
    expect(await stage.conclusion(device, 'revoke-holder')).toEqual({ kind: 'cancelled', reason: 'device_revoked' });
    expect(await stage.host.runs.facts(tenant, attemptId('revoke-queued.1'))).toBeNull();
    expect((await stage.host.cloud.devices.revocations()).filter((revocation) => revocation.tenant === tenant)).toEqual([]);
    expect(privateRows(await dump(), device.tenant).join()).not.toContain('private home');
  });

  it('answers 401 to a device that is revoked during its request', async () => {
    const device = await pair(tenantId('app-revoke-late'));
    const { tenant, id } = device;
    await stage.restart({
      wrap: (store) => Object.assign(Object.create(store) as RunStore, {
        commit: async (...args: Parameters<RunStore['commit']>) => {
          await stage.host.cloud.devices.revoke(tenant, id);
          return store.commit(...args);
        },
      }),
    });
    const body = JSON.stringify({ messages: [event(randomUUID())] });
    expect((await device.request(stage.host, '/byok/messages', { method: 'POST', body })).status).toBe(401);
    await stage.restart();
    expect(await stage.host.app.finishRevocations()).toEqual([]);
  });

  it('removes the draft of a message with the device, and when a user asks', async () => {
    const device = await pair(tenantId('app-draft-end'));
    const { tenant, id } = device;
    await device.greet(stage.host, [...CAPABILITIES, 'agent-message-egress']);
    const messageEgress = { mode: 'required', contract: 'reply.v1', contentType: 'text/plain', maxBytes: 100 } as const;
    const terms = { offer: { ...OFFER, messageEgress } };
    const read = (attempt: string) => stage.host.cloud.agentMessageDraft.read(tenant, attempt);
    const redacted = await running(device, 'draft-redacted', terms);
    await device.say(stage.host, draft(redacted, 0, 'private draft'), complete(redacted));
    // A process that stopped after the report leaves such a draft.
    await stage.host.cloud.agentMessageDraft.apply(tenant, {
      agentRef: AGENT, revision: 1, offset: 0, text: 'private draft', taskId: redacted, deviceId: id, maxBytes: 100, now: at(),
    });
    expect(await stage.host.runs.redact(tenant, runId('draft-redacted'))).toBe(true);
    expect(await read(redacted)).toBeUndefined();
    const open = await running(device, 'draft-open', terms);
    await device.say(stage.host, draft(open, 0, 'private draft'));
    expect((await read(open))?.text).toBe('private draft');
    await stage.host.app.revokeDevice(tenant, id);
    expect(await read(open)).toBeUndefined();
  });

  it('closes the former device of a machine that pairs again', async () => {
    const tenant = tenantId('app-machine');
    const machineId = 'b'.repeat(64);
    const former = await pair(tenant, { machineId, expectedDeviceDigest: null });
    await submit(former, 'former');
    const expectedDeviceDigest = await pairDeviceDigest({ tenantId: tenant, productId: 'product', deviceId: former.id });
    const next = await pair(tenant, { machineId, expectedDeviceDigest });
    expect(await stage.conclusion(former, 'former')).toEqual({ kind: 'cancelled', reason: 'device_superseded' });
    expect((await former.poll(stage.host)).status).toBe(401);
    await submit(next, 'next');
    expect(stage.offered(await next.poll(stage.host))).toEqual(['task.offer next.1']);
  });

  it('does not show a run for review that the Host ended while it waited for the next attempt', async () => {
    const device = await pair(tenantId('app-ended-waiting'));
    const { tenant } = device;
    const { board } = stage.host.core;
    await board.create(tenant, { itemId: 'waiting', channel: 'channel', title: 'title', status: 'in_progress' });
    const attempt = await running(device, 'waiting', { retry: { delays: [1_000n], failures: true } });
    const failed = about('task.fail', attempt, { reason: 'no', retryable: true, agentRef: AGENT, executor: EXECUTOR });
    expect(await device.say(stage.host, failed)).toEqual(['accepted']);
    await stage.host.runs.cancel(tenant, runId('waiting'), 'not needed', now());
    expect(await device.say(stage.host, failed)).toEqual(['duplicate']);
    expect((await board.get(tenant, 'waiting'))?.status).toBe('in_progress');
  });

  it('shows a run for review when its device answered, and removes its content when a user asks', async () => {
    const device = await pair(tenantId('app-review'));
    const { tenant } = device;
    const status = async (item: string) => (await stage.host.core.board.get(tenant, item))?.status;
    for (const itemId of ['review', 'review-stopped', 'review-cancelled']) {
      await stage.host.core.board.create(tenant, { itemId, channel: 'channel', title: 'title', status: 'in_progress' });
    }
    const attempt = await running(device, 'review');
    await expect(stage.host.runs.redact(tenant, runId('review'))).rejects.toMatchObject({ code: 'coordination_input_invalid' });
    const done = complete(attempt);
    await device.say(stage.host, done);
    expect(await status('review')).toBe('in_review');
    // The device can end the work itself.
    const stopped = await running(device, 'review-stopped');
    await device.say(stage.host, about('task.cancelled', stopped, { executor: EXECUTOR, reason: 'user_stopped', agentRef: AGENT } as never));
    expect(await status('review-stopped')).toBe('in_review');
    const cancelled = await running(device, 'review-cancelled');
    await stage.host.runs.cancel(tenant, runId('review-cancelled'), 'not needed', now());
    await device.say(stage.host, complete(cancelled, 'late'));
    expect(await status('review-cancelled')).toBe('in_progress');

    expect(await stage.host.runs.redact(tenant, runId('review'))).toBe(true);
    expect(await stage.host.runs.redact(tenant, runId('review'))).toBe(false);
    expect(await device.say(stage.host, done)).toEqual(['duplicate']);
    expect(privateRows(await dump(), tenant).filter((row) => !row.includes('review-cancelled') && !row.includes('review-stopped'))).toEqual([]);
  });
}
