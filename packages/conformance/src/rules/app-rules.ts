/** A Host from a request to its result, over a real database: `Runs` for the product, `App` for the device. */
import { randomUUID } from 'node:crypto';
import {
  type Run,
  type TenantId,
  attemptId,
  contentHash,
  installationId,
  lane,
  runConclusion,
  runId,
  tenantId,
} from '@byok-sdk/kernel';
import { App, Runs, Schedule, type Work, createHmacTokenSigner, createWebCrypto } from '@byok-sdk/host';
import { JoinRefusedError, RunIdReusedError, type RunStore, StoreNotRegisteredError } from '@byok-sdk/store';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateEd25519KeyPair } from '@byok-sdk/wire/crypto';
import {
  AGENT,
  type AppDatabase,
  CAPABILITIES,
  DAY,
  Device,
  EXECUTOR,
  type Host,
  KEEP,
  NO_RETRY,
  OFFER,
  type Opened,
  PADDED,
  PRODUCT,
  type Poll,
  SEALED_TASK,
  type Stage,
  about,
  claim,
  complete,
  fail,
  sealed,
  sealedOffer,
  started,
} from './app-device.js';
import { actionCases } from './action-rules.js';
import { messageCases } from './app-message-rules.js';

const COMMIT = 'agent-memory-commit-on-success';

export function runAppConformance(name: string, create: () => Promise<AppDatabase>, options: { readonly sharesDatabase: boolean }): void {
  describe(`Host [${name}]`, () => {
    let database: AppDatabase;
    let host: Host;
    const secret = crypto.getRandomValues(new Uint8Array(32));

    async function open({ follower, agentMessage, wrap = (store) => store, ...appOptions }: Opened = {}): Promise<Host> {
      const process = await database.open();
      const runs = new Runs(wrap(process.store), {
        devices: process.cloud.devices, drafts: process.cloud.agentMessageDraft, board: process.core.board, ...(follower === undefined ? {} : { follower }), ...(agentMessage === undefined ? {} : { agentMessage }),
      });
      const app = new App({
        runs, stores: process.cloud, core: process.core, proofReceiptRetention: { authority: process.proofReceiptAuthority }, crypto: createWebCrypto(), clock: database.clock,
        tokenSigner: createHmacTokenSigner(secret, database.clock), accessTokenTtlSeconds: 1_000 * 86_400, longPollHoldMs: 0, ...appOptions,
      });
      return { ...process, app, runs };
    }

    async function restart(...more: Parameters<typeof open>): Promise<void> {
      await host.close();
      host = await open(...more);
    }

    async function pair(tenant: TenantId, machine: Parameters<Stage['pair']>[1] = undefined, isGreeting = true): Promise<Device> {
      const { code } = await host.app.createPairingCode(tenant, { productId: PRODUCT });
      const { publicKeyBase64Url } = await generateEd25519KeyPair();
      const response = await host.app.fetch(new Request('http://host.test/byok/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pairingCode: code, deviceName: 'Device', devicePublicKey: publicKeyBase64Url, expectedDeviceDigest: null, ...machine }),
      }));
      expect(response.status).toBe(200);
      const { deviceId, accessToken } = await response.json() as { deviceId: string; accessToken: string };
      const device = new Device(tenant, installationId(deviceId), accessToken);
      if (isGreeting) expect(await device.greet(host)).toEqual(['accepted']);
      return device;
    }

    const now = () => BigInt(database.clock.now().getTime());
    const at = () => database.clock.now().toISOString();
    const work = (device: Device, run: string, more: Partial<Work> = {}): Work => ({
      run: runId(run), installation: device.id, offer: OFFER, home: { access: 'writer' }, wait: BigInt(DAY), retry: NO_RETRY, ...more,
    });
    const submit = (device: Device, run: string, more?: Partial<Work>) => host.runs.submit(device.tenant, work(device, run, more), now());
    const conclusion = async (device: Device, run: string) =>
      runConclusion(await host.runs.get(device.tenant, runId(run)) as Run);
    const dump = async () => {
      await host.close();
      const text = await database.dump();
      host = await open();
      return text;
    };
    const privateRows = (text: string, tenant: TenantId) =>
      text.split('\n').filter((row) => row.includes('private ') && row.includes(tenant));
    async function commitBlob(tenant: TenantId, digit: string) {
      const hash = contentHash(`sha256:${digit.repeat(64)}`);
      const byteSize = BigInt(PADDED + 16);
      await host.core.objects.putManifest(tenant, { hash, byteSize });
      await host.core.objects.commit(tenant, { hash, observedByteSize: byteSize });
      return { hash, references: async () => (await host.core.objects.get(tenant, hash))?.refCount };
    }
    const offered = (poll: Poll) => poll.body.events.map(({ type, task_id }) => `${type} ${task_id}`);

    beforeAll(async () => {
      database = await create();
      host = await open();
    }, 60_000);

    afterAll(async () => {
      await host.close();
      await database.dispose();
    });

    it('carries one request to its result, with a new process after every commit, and then forgets the content', async () => {
      const device = await pair(tenantId('app-path'));
      const offeredAt = at();
      expect(await submit(device, 'path', { offer: { ...OFFER, target: { lane: 'auto' } } })).toBe('committed');
      await restart();

      const first = await device.poll(host);
      expect(first.body).toMatchObject({ cursor: 1, events: [{ type: 'task.offer', task_id: 'path.1', seq: 1, ts: offeredAt }] });
      expect(first.body.events[0]!.payload).toEqual({ ...OFFER, target: { lane: 'auto' } });
      database.clock.advance(1_000);
      expect((await device.poll(host)).text).toBe(first.text);

      expect(await device.say(host, claim(device, 'path.1'))).toEqual(['accepted']);
      const claimedAt = at();
      await restart();
      expect(await device.say(host, claim(device, 'path.1'), started('path.1'))).toEqual(['duplicate', 'accepted']);
      await restart();
      database.clock.advance(1_000);
      const done = complete('path.1');
      expect(await device.say(host, done)).toEqual(['accepted']);
      const terminalAt = at();
      await restart();
      expect(await device.say(host, done, complete('path.1', 'another result'))).toEqual(['duplicate', 'rejected: state_conflict']);

      const attempt = attemptId('path.1');
      expect(await conclusion(device, 'path')).toMatchObject({ kind: 'completed' });
      expect(await host.runs.terminal(device.tenant, attempt)).toEqual({ envelope: done, recordedAt: terminalAt });
      expect(await host.runs.facts(device.tenant, attempt)).toEqual({ offeredAt, claimedAt, terminalAt, capabilities: { steer: true } });
      expect((await device.poll(host, '?cursor=1')).body).toMatchObject({ events: [], cursor: 1 });

      // The period starts at the end of the run.
      database.clock.advance(7 * DAY - 1);
      expect(await host.runs.clean(KEEP, now())).toEqual({ next: null, failed: [] });
      expect(await host.runs.offer(device.tenant, attempt)).not.toBeNull();
      database.clock.advance(1);
      expect(await host.runs.clean(KEEP, now())).toEqual({ next: null, failed: [] });
      expect(await host.runs.offer(device.tenant, attempt)).toBeNull();
      expect(await host.runs.terminal(device.tenant, attempt)).toBeNull();
      expect((await device.poll(host)).body).toMatchObject({ events: [], cursor: 0 });
      expect(await device.say(host, claim(device, 'path.1'), done, complete('path.1', 'another result')))
        .toEqual(['rejected: state_conflict', 'duplicate', 'rejected: state_conflict']);
      expect(await submit(device, 'path', { offer: { ...OFFER, target: { lane: 'auto' } } })).toBe('replayed');
    });

    it('leaves no text of a request, a result, a failure or a cancellation in the database after clean', async () => {
      const device = await pair(tenantId('app-clean'));
      await submit(device, 'clean-done');
      await device.say(host, claim(device, 'clean-done.1'), complete('clean-done.1'));
      await submit(device, 'clean-failed');
      await device.say(host, claim(device, 'clean-failed.1'), fail('clean-failed.1'));
      await submit(device, 'clean-cancelled');
      await host.runs.cancel(device.tenant, runId('clean-cancelled'), 'private cancellation', now());
      await device.say(host, about('task.cancelled', 'clean-cancelled.1', { reason: 'private stop', agentRef: AGENT }));
      expect(await conclusion(device, 'clean-failed')).toEqual({ kind: 'failed', reason: 'private failure' });
      expect(await conclusion(device, 'clean-cancelled')).toEqual({ kind: 'cancelled', reason: 'private cancellation' });
      // The device never got this offer, so it does not answer.
      await submit(device, 'clean-unanswered');
      await host.runs.cancel(device.tenant, runId('clean-unanswered'), 'private early cancellation', now());
      await submit(device, 'clean-retired');
      await host.runs.apply(device.tenant, {
        kind: 'execute', run: runId('clean-retired'), command: { type: 'retire', cause: 'private cause' },
      }, now());
      await submit(device, 'clean-open', { offer: { ...OFFER, instruction: 'open work' }, wait: BigInt(30 * DAY) });
      expect(await dump()).toContain('private ');
      await expect(host.runs.clean(KEEP - 1n, now())).rejects.toBeInstanceOf(RangeError);

      database.clock.advance(7 * DAY);
      expect((await host.runs.clean(KEEP, now())).failed).toEqual([]);
      const text = await dump();
      expect(privateRows(text, device.tenant)).toEqual([]);
      expect(text).toContain('open work');
      expect(offered(await device.poll(host))).toEqual(['task.offer clean-open.1']);
      expect(await device.say(host, fail('clean-failed.1'), fail('clean-failed.1', 'private other')))
        .toEqual(['duplicate', 'rejected: state_conflict']);
    });

    it('stores nothing of a report that loses against clean', async () => {
      const device = await pair(tenantId('app-late'));
      await submit(device, 'late');
      await host.runs.cancel(device.tenant, runId('late'), 'not needed', now());
      database.clock.advance(7 * DAY);
      let isArmed = true;
      await restart({
        wrap: (store) => Object.assign(Object.create(store) as RunStore, {
          loadRequest: async (...args: Parameters<RunStore['loadRequest']>) => {
            const request = await store.loadRequest(...args);
            if (isArmed) {
              isArmed = false;
              expect((await new Runs(store, { devices: host.cloud.devices, drafts: host.cloud.agentMessageDraft, board: host.core.board }).clean(KEEP, now())).failed).toEqual([]);
            }
            return request;
          },
        }),
      });
      expect(await device.say(host, about('task.cancelled', 'late.1', { reason: 'private late', agentRef: AGENT })))
        .toEqual(['rejected: state_conflict']);
      expect(isArmed).toBe(false);
      expect(privateRows(await dump(), device.tenant)).toEqual([]);
    });

    it('ends a run whose time is over', async () => {
      const device = await pair(tenantId('app-expired'));
      await submit(device, 'expired', { wait: 60_000n });
      database.clock.advance(60_000);
      expect(await host.runs.advance(now())).toEqual([]);
      expect(await conclusion(device, 'expired')).toEqual({ kind: 'expired' });
      expect((await device.poll(host)).body.events.map(({ type }) => type)).toEqual(['task.cancel']);
    });

    it('offers the same request again after a failure that can pass', async () => {
      const device = await pair(tenantId('app-retry'));
      await submit(device, 'retry', { retry: { delays: [5_000n], failures: true } });
      const first = await device.poll(host);
      await device.say(host, claim(device, 'retry.1'), fail('retry.1'));
      expect(await host.runs.nextWake()).toBe(now() + 5_000n);
      expect((await device.poll(host, '?cursor=1')).body.events).toEqual([]);

      database.clock.advance(5_000);
      await restart();
      expect(await host.runs.advance(now())).toEqual([]);
      const second = await device.poll(host, '?cursor=1');
      expect(offered(second)).toEqual(['task.offer retry.2']);
      expect(second.body.events[0]!.payload).toEqual(first.body.events[0]!.payload);
      expect(second.body.events[0]!.id).not.toBe(first.body.events[0]!.id);
      expect(await host.runs.facts(device.tenant, attemptId('retry.2'))).toEqual({ offeredAt: at() });
      await device.say(host, claim(device, 'retry.2'), complete('retry.2'));
      expect(await conclusion(device, 'retry')).toMatchObject({ kind: 'completed' });
    });

    it('withholds a cancelled offer, and finds the message behind a page of them', async () => {
      const device = await pair(tenantId('app-cancel'));
      const readers = ['a', 'b', 'c'].map((key) => `cancel-${key}`);
      for (const run of readers) {
        await submit(device, run, { home: { access: 'reader', lane: lane(run) } });
      }
      await submit(device, 'cancel-live');
      // Before the cancellations are stored: three offers of cancelled work, then the live one, then three cancels.
      for (const run of readers) await host.runs.cancel(device.tenant, runId(run), 'not needed', now());
      await restart({ eventsPageLimit: 2 });
      const live = await device.poll(host);
      expect(offered(live)).toEqual(['task.offer cancel-live.1']);
      expect(live.body.cursor).toBe(4);
      const cancels = await device.poll(host, '?cursor=0&afterSeq=4');
      expect(offered(cancels)).toEqual(['task.cancel cancel-a.1', 'task.cancel cancel-b.1']);
      expect(cancels.body.events[0]!.payload).toEqual({ reason: 'not needed' });
      expect((await device.poll(host, '?cursor=0&afterSeq=4')).text).toBe(cancels.text);

      expect(await device.say(host, claim(device, 'cancel-a.1'))).toEqual(['rejected: state_conflict']);
      expect(await device.say(host, about('task.cancelled', 'cancel-a.1', { agentRef: AGENT }))).toEqual(['accepted']);
      expect(await conclusion(device, 'cancel-a')).toEqual({ kind: 'cancelled', reason: 'not needed' });
    });

    it('takes a repeated submission as what it meant, whatever the device advertises by now', async () => {
      const device = await pair(tenantId('app-repeat'));
      await device.greet(host, [...CAPABILITIES, COMMIT]);
      const conditional = { offer: { ...OFFER, agentMemory: 'read-write' as const, agentMemoryCommit: 'on-success-if-advertised' as const } };
      expect(await submit(device, 'repeat', conditional)).toBe('committed');
      expect((await device.poll(host)).body.events[0]!.payload).toMatchObject({ agentMemoryCommit: 'on-success' });
      await device.greet(host, []);
      const reversed = Object.fromEntries(Object.entries(conditional.offer).reverse()) as typeof conditional.offer;
      expect(await submit(device, 'repeat', { offer: reversed })).toBe('replayed');
      await expect(submit(device, 'repeat', { offer: { ...conditional.offer, instruction: 'other' } })).rejects.toBeInstanceOf(RunIdReusedError);
      await host.runs.cancel(device.tenant, runId('repeat'), 'not needed', now());
      database.clock.advance(7 * DAY);
      await host.runs.clean(KEEP, now());
      expect(await submit(device, 'repeat', conditional)).toBe('replayed');
      await expect(submit(device, 'repeat-new')).rejects.toMatchObject({ code: 'agent_capability_missing' });
      expect(await host.runs.get(device.tenant, runId('repeat-new'))).toBeNull();
      await expect(submit(new Device(device.tenant, installationId('nobody'), ''), 'repeat-nobody')).rejects.toBeInstanceOf(StoreNotRegisteredError);
    });

    it('takes one of the same steps that come at the same time', async () => {
      const device = await pair(tenantId('app-together'));
      const { tenant } = device;
      const together = <T>(step: (index: number) => Promise<T>) => Promise.all(Array.from({ length: 16 }, (_, index) => step(index)));
      const once = (answers: readonly unknown[], first: string, then: string) =>
        expect([...answers].sort()).toEqual([first, ...answers.slice(1).fill(then)].sort());
      once(await together(() => submit(device, 'together')), 'committed', 'replayed');
      once((await together(() => device.say(host, claim(device, 'together.1')))).flat(), 'accepted', 'duplicate');
      once(await together((index) => host.runs.cancel(tenant, runId('together'), `reason ${index}`, now())), 'committed', 'replayed');
      const told = await device.poll(host);
      expect(offered(told)).toEqual(['task.cancel together.1']);
      await device.say(host, about('task.cancelled', 'together.1', { executor: EXECUTOR, agentRef: AGENT }));
      expect(await conclusion(device, 'together')).toEqual({ kind: 'cancelled', ...told.body.events[0]!.payload });

      // Two executors on the device take the same work.
      const harnesses = [EXECUTOR.id, 'claude'].map((id) => ({ id, capabilities: { selectionModes: ['device-default' as const], effort: false } }));
      await device.say(host, createEnvelope('conn.hello', {
        protocolVersions: [9], capabilities: [...CAPABILITIES], deviceId: device.id, productId: PRODUCT, harnesses,
      }));
      await submit(device, 'together-claims', { offer: { ...OFFER, target: { lane: 'auto' } } });
      const claims = [claim(device, 'together-claims.1'), about('task.claim', 'together-claims.1', {
        deviceId: device.id, agentRef: AGENT, executor: { id: 'claude' },
      })];
      const answers = (await Promise.all(claims.map((said) => device.say(host, said)))).flat();
      expect([...answers].sort()).toEqual(['accepted', 'rejected: not_permitted']);
      expect(await device.say(host, ...claims)).toEqual(answers.map((answer) => (answer === 'accepted' ? 'duplicate' : answer)));
      const winner = { id: answers[0] === 'accepted' ? EXECUTOR.id : 'claude' };
      expect(await device.say(host, about('task.fail', 'together-claims.1', { reason: 'no', retryable: false, agentRef: AGENT, executor: winner }))).toEqual(['accepted']);

      // A result and a cancellation at the same time: whoever came first stays, and the board says the same.
      await host.core.board.create(tenant, { itemId: 'together-end', channel: 'channel', title: 'title', status: 'in_progress' });
      await submit(device, 'together-end');
      await device.say(host, claim(device, 'together-end.1'));
      const [, said] = await Promise.all([
        host.runs.cancel(tenant, runId('together-end'), 'stop', now()).catch((error: unknown) => expect(error).toMatchObject({ refusal: 'Ended' })),
        device.say(host, complete('together-end.1')),
      ]);
      expect(said).toEqual(['accepted']);
      const { kind } = await conclusion(device, 'together-end') as { kind: string };
      expect(`${kind} ${(await host.core.board.get(tenant, 'together-end'))?.status}`).toMatch(/^(completed in_review|cancelled in_progress)$/u);
    });

    it('refuses a retry of input that is sealed for one attempt, and holds the blob of a sealed offer', async () => {
      const device = await pair(tenantId('app-sealed'));
      const retry = { delays: [1_000n], failures: false };
      await expect(submit(device, 'sealed', { offer: sealedOffer(), retry })).rejects.toMatchObject({ code: 'coordination_input_invalid' });
      await submit(device, 'sealed', { offer: sealedOffer() });
      const first = await device.poll(host);
      expect(first.body.events[0]!.payload).toEqual(sealedOffer());
      expect((await device.poll(host)).text).toBe(first.text);
      await device.say(host, claim(device, 'sealed.1'), complete('sealed.1'));

      const hash = contentHash(`sha256:${'b'.repeat(64)}`);
      await expect(submit(device, 'sealed-blob', { offer: sealedOffer(hash) })).rejects.toMatchObject({ code: 'object_not_here' });
      const { references } = await commitBlob(device.tenant, 'b');
      await submit(device, 'sealed-blob', { offer: sealedOffer(hash) });
      expect(await references()).toBe(1);
      await device.say(host, claim(device, 'sealed-blob.1'), complete('sealed-blob.1'));
      expect(await references()).toBe(1);
      database.clock.advance(7 * DAY);
      await host.runs.clean(KEEP, now());
      expect(await references()).toBe(0);
    });

    it('keeps the files that a result names for as long as its text, and takes the board item away with them', async () => {
      const device = await pair(tenantId('app-artifacts'));
      const { tenant } = device;
      const { references } = await commitBlob(tenant, 'c');
      const blob = (digit: string) => ({ blobId: digit, contentHash: `sha256:${digit.repeat(64)}`, size: PADDED + 16, contentType: 'text/plain' });
      const { board } = host.core;
      for (const run of ['kept', 'asked']) {
        await board.create(tenant, { itemId: run, channel: 'channel', title: 'private title', status: 'in_progress' });
        await submit(device, run);
        const done = complete(`${run}.1`);
        // The device never uploaded the second one, and its work counts all the same.
        const named = { ...done, payload: { ...done.payload, artifactRefs: [blob('c'), blob('d')] } } as Envelope;
        expect(await device.say(host, claim(device, `${run}.1`), named)).toEqual(['accepted', 'accepted']);
        expect(await conclusion(device, run)).toMatchObject({ kind: 'completed' });
      }
      expect(await references()).toBe(2);
      expect(await host.runs.redact(tenant, runId('asked'))).toBe(true);
      expect(await references()).toBe(1);
      expect(await board.get(tenant, 'asked')).toBeUndefined();
      expect((await board.get(tenant, 'kept'))?.status).toBe('in_review');
      database.clock.advance(7 * DAY);
      expect((await host.runs.clean(KEEP, now())).failed).toEqual([]);
      expect(await references()).toBe(0);
      expect(await board.get(tenant, 'kept')).toBeUndefined();
    });

    it('refuses an offer that hides that it is sealed', async () => {
      const device = await pair(tenantId('app-sealed-hidden'));
      const { sealing, sealed } = sealedOffer();
      for (const hidden of [{ sealing }, { sealed }, { sealing, sealed }]) {
        const inherited = Object.assign(Object.create(hidden) as object, work(device, 'hidden').offer);
        const covered = Object.defineProperties({ ...work(device, 'hidden').offer }, Object.fromEntries(Object.entries(hidden).map(([key, value]) => [key, { value }])));
        for (const offer of [inherited, covered]) await expect(submit(device, 'hidden', { offer: offer as Work['offer'] })).rejects.toThrow();
      }
      expect((await device.poll(host)).body.events).toEqual([]);
    });

    it('takes a sealed result for sealed work only, and holds its blob', async () => {
      const device = await pair(tenantId('app-sealed-result'));
      await submit(device, 'plain-work');
      await submit(device, 'sealed-work', { offer: sealedOffer(undefined, SEALED_TASK), home: { access: 'reader', lane: lane('sealed') } });
      await device.say(host, claim(device, 'plain-work.1'), claim(device, 'sealed-work.1'));
      const hash = `sha256:${'e'.repeat(64)}`;
      const sealedResult = (attempt: string) => about('task.complete', attempt, {
        executor: EXECUTOR, sessionRef: 'session', agentRef: AGENT, sealed: sealed('task-output', hash),
      } as never);
      expect(await device.say(host, sealedResult('plain-work.1'), complete('sealed-work.1'), sealedResult('sealed-work.1')))
        .toEqual(['rejected: unsupported', 'rejected: not_permitted', 'rejected: payload_invalid']);
      const { references } = await commitBlob(device.tenant, 'e');
      expect(await device.say(host, sealedResult('sealed-work.1'))).toEqual(['accepted']);
      expect(await references()).toBe(1);
      database.clock.advance(7 * DAY);
      await host.runs.clean(KEEP, now());
      expect(await references()).toBe(0);
    });

    it('takes the report of an interrupted device only for the offer that it had', async () => {
      const device = await pair(tenantId('app-interrupted'));
      await submit(device, 'interrupted');
      const { id } = (await device.poll(host)).body.events[0]!;
      await device.say(host, claim(device, 'interrupted.1'));
      const interrupted = (offerId: string, reason = 'daemon_interrupted') => about('task.fail', 'interrupted.1', {
        executor: EXECUTOR, reason, retryable: false, agentRef: AGENT, recovery: { kind: 'daemon_interrupted', offerId },
      } as never);
      expect(await device.say(host, interrupted(randomUUID()), interrupted(id, 'other'), interrupted(id)))
        .toEqual(['rejected: not_permitted', 'rejected: payload_invalid', 'accepted']);
    });

    it('does not blame a report for the work that a follower adds to it', async () => {
      const hash = `sha256:${'f'.repeat(64)}`;
      let device: Device;
      await restart({
        follower: {
          follow: ({ change }) => (change.attempt?.phase.phase === 'settled'
            ? { work: [work(device, 'follow-next', { offer: sealedOffer(hash), home: { access: 'reader', lane: lane('next') } })] }
            : {}),
        },
      });
      device = await pair(tenantId('app-follow'));
      await submit(device, 'follow');
      await device.say(host, claim(device, 'follow.1'));
      const done = complete('follow.1');
      const failed = await device.request(host, '/byok/messages', { method: 'POST', body: JSON.stringify({ messages: [done] }) });
      expect(failed.status).toBe(500);
      await commitBlob(device.tenant, 'f');
      expect(await device.say(host, done)).toEqual(['accepted']);
      expect(offered(await device.poll(host))).toContain('task.offer follow-next.1');
      await restart();
    });

    it('commits what a join and a follower add with the step, and nothing after a refusal', async () => {
      const followed: string[] = [];
      await restart({
        follower: {
          follow: ({ step, said, change }) => {
            followed.push(`${step.kind} ${said?.type ?? '-'}`);
            // It may use what it was given as its own.
            if (said?.type === 'task.claim') delete said.payload.capabilities;
            return change.attempt?.phase.phase === 'settled'
              ? { rows: [{ area: 'product', key: `end-${change.attempt.id}`, expected: null, body: '{}' }] }
              : {};
          },
        },
      });
      const device = await pair(tenantId('app-join'));
      const refused = host.runs.apply(device.tenant, { kind: 'submit', work: work(device, 'joined') }, now(), () => {
        throw new JoinRefusedError('later');
      });
      await expect(refused).rejects.toMatchObject({ code: 'join_refused', refusal: 'later' });
      expect(await host.runs.get(device.tenant, runId('joined'))).toBeNull();

      await host.runs.apply(device.tenant, { kind: 'submit', work: work(device, 'joined') }, now(), () => ({
        rows: [{ area: 'product', key: 'joined', expected: null, body: '{"turn":1}' }],
        work: [work(device, 'chained', { home: { access: 'reader', lane: lane('other') } })],
      }));
      expect((await host.store.loadRow(device.tenant, 'product', 'joined'))?.value).toBe('{"turn":1}');
      expect(offered(await device.poll(host))).toEqual(['task.offer joined.1', 'task.offer chained.1']);
      expect(await host.runs.facts(device.tenant, attemptId('chained.1'))).toEqual({ offeredAt: at() });
      await device.say(host, claim(device, 'joined.1'), complete('joined.1'));
      expect(await host.store.loadRow(device.tenant, 'product', 'end-joined.1')).not.toBeNull();
      expect(followed).toEqual(['submit -', 'report task.claim', 'report task.complete']);
      expect((await host.runs.facts(device.tenant, attemptId('joined.1')))?.capabilities).toEqual({ steer: true });
      await restart();
    });

    it('answers a device only about its own work', async () => {
      const tenant = tenantId('app-own');
      const [device, other, stranger] = [await pair(tenant), await pair(tenant), await pair(tenantId('app-own-other'))];
      await submit(device, 'own');
      expect(offered(await other.poll(host))).toEqual([]);
      for (const outsider of [other, stranger]) {
        expect(await outsider.say(host, claim(outsider, 'own.1'), complete('own.1'))).toEqual(['rejected: not_permitted', 'rejected: not_permitted']);
      }
      const claimed = claim(device, 'own.1') as Extract<Envelope, { type: 'task.claim' }>;
      const with_ = (payload: Partial<typeof claimed.payload>) => ({ ...claimed, id: randomUUID(), payload: { ...claimed.payload, ...payload } });
      expect(await device.say(
        host,
        complete('own.1'),
        about('task.progress', 'own.1', { seq: 1, events: [] }),
        with_({ deviceId: other.id }),
        with_({ agentRef: { ...AGENT, profileRevision: 'older' } }),
        with_({ executor: { id: 'claude' } }),
        about('task.claim', 'no-such-task', claimed.payload),
        { ...claimed, task_id: 'nul\0byte' },
        createEnvelope('task.offer', (await host.runs.offer(tenant, attemptId('own.1')))!, { taskId: 'own.1', seq: 1 }),
      )).toEqual([
        'rejected: not_permitted', 'rejected: not_permitted', 'rejected: not_permitted', 'rejected: not_permitted',
        'rejected: not_permitted', 'rejected: not_permitted', 'rejected: payload_invalid', 'rejected: unsupported',
      ]);
      const progress = () => about('task.progress', 'own.1', { seq: 1, events: [] });
      expect(await device.say(host, claimed, progress())).toEqual(['accepted', 'accepted']);
      await host.runs.cancel(tenant, runId('own'), 'not needed', now());
      expect(await device.say(host, progress())).toEqual(['rejected: state_conflict']);
    });

    it('starts the work of a routine once for each planned time, with a row of the product', async () => {
      const device = await pair(tenantId('app-routine'));
      const { tenant } = device;
      const ROUTINES = 'test.routines';
      // A template names its routine and no attempt, so each start and each retry sends the same ciphertext.
      const offer = { ...sealedOffer(), routineRef: { routineId: 'daily', definitionVersion: 1, notAfter: '2030-01-01T00:00:00.000Z' } };
      const daily = Schedule.of({ hour: 9, minute: 0, tz: 'Asia/Shanghai' });
      const first = daily.next(now());
      await host.store.writeRows(tenant, { rows: [{ area: ROUTINES, key: 'daily', expected: null, body: JSON.stringify(daily), wake: first }] });
      const tick = async () => {
        for (const { tenantId: owner, key, at: planned } of await host.store.wakingRows(ROUTINES, now())) {
          const { revision, value } = (await host.store.loadRow(owner, ROUTINES, key))!;
          const next = Schedule.of(JSON.parse(value)).next(now());
          const planning = work(device, `${key}-${planned}`, { offer, retry: { delays: [1_000n], failures: true } });
          await host.runs.apply(owner, { kind: 'submit', work: planning }, now(), () => ({
            rows: [{ area: ROUTINES, key, expected: revision, body: value, wake: next }],
          }));
        }
      };

      await tick();
      expect((await device.poll(host)).body.events).toEqual([]);
      database.clock.set(new Date(Number(first)));
      let commits = 0;
      await restart({
        wrap: (store) => Object.assign(Object.create(store) as RunStore, {
          commit: async (...args: Parameters<RunStore['commit']>) => {
            commits += 1;
            if (commits === 1) throw new Error('The process stopped.');
            await store.commit(...args);
            throw new Error('The process stopped.');
          },
        }),
      });
      await expect(tick()).rejects.toThrow('The process stopped.');
      expect(await host.runs.get(tenant, runId(`daily-${first}`))).toBeNull();
      await expect(tick()).rejects.toThrow('The process stopped.');
      await restart();
      await tick();
      const task = `daily-${first}.1`;
      expect((await device.poll(host)).body.events).toMatchObject([{ type: 'task.offer', task_id: task, payload: offer }]);
      await device.say(host, claim(device, task), fail(task));
      database.clock.advance(1_000);
      expect(await host.runs.advance(now())).toEqual([]);
      expect((await device.poll(host, '?cursor=1')).body.events).toMatchObject([{ task_id: `daily-${first}.2`, payload: offer }]);

      // What the Host missed while it was away starts once.
      database.clock.advance(3 * DAY);
      const [due] = await host.store.wakingRows(ROUTINES, now());
      expect(due!.at).toBe(first + BigInt(DAY));
      await tick();
      await tick();
      expect(await host.store.wakingRows(ROUTINES, now())).toEqual([]);
      expect(await host.runs.get(tenant, runId(`daily-${due!.at}`))).not.toBeNull();
    });

    it('checks the position of a poll', async () => {
      const device = await pair(tenantId('app-position'));
      await submit(device, 'position');
      // The message is there, but no page gave it to the device.
      expect((await device.poll(host, '?cursor=1')).status).toBe(409);
      await restart();
      expect((await device.poll(host, '?cursor=0&afterSeq=1')).status).toBe(409);
      expect(offered(await device.poll(host))).toEqual(['task.offer position.1']);
      await restart();
      expect(await device.poll(host, '?cursor=1')).toMatchObject({ status: 200, body: { cursor: 1, events: [] } });
      const answers = [];
      for (const query of ['?cursor=x', '?cursor=-1', '?cursor=1&afterSeq=0', '?cursor=0&afterSeq=4097', '?cursor=2', '?cursor=1&afterSeq=2']) {
        const { status, body } = await device.poll(host, query);
        answers.push(`${status} ${body.error}`);
      }
      expect(answers).toEqual([
        '400 invalid cursor', '400 invalid cursor', '400 invalid read-ahead offset', '400 invalid read-ahead offset',
        '409 cursor exceeds delivered watermark', '409 read offset exceeds delivered watermark',
      ]);
      expect((await new Device(device.tenant, device.id, 'forged').poll(host)).status).toBe(401);
      await host.cloud.devices.revoke(device.tenant, device.id);
      expect((await device.poll(host)).status).toBe(401);
    });

    const stage: Stage = {
      get host() { return host; },
      get clock() { return database.clock; },
      now, at, restart, pair, submit, conclusion, offered, commitBlob, dump, privateRows,
    };
    messageCases(stage);
    actionCases(stage);

    it('holds a poll until there is a message', async () => {
      await restart({ longPollHoldMs: 5_000 });
      const device = await pair(tenantId('app-hold'));
      const held = device.poll(host);
      const from = performance.now();
      await submit(device, 'hold');
      expect(offered(await held)).toEqual(['task.offer hold.1']);
      expect(performance.now() - from).toBeLessThan(4_000);

      const gone = new AbortController();
      const waiting = device.poll(host, '?cursor=1', gone.signal);
      const abandoned = performance.now();
      setTimeout(() => gone.abort(), 200);
      expect((await waiting).body.events).toEqual([]);
      expect(performance.now() - abandoned).toBeLessThan(4_000);
    });

    it.runIf(options.sharesDatabase)('finds what another process wrote while it holds a poll', async () => {
      await restart({ longPollHoldMs: 5_000, rereadMs: 50 });
      const device = await pair(tenantId('app-processes'));
      const held = device.poll(host);
      const other = await open();
      await other.runs.submit(device.tenant, work(device, 'elsewhere'), now());
      expect(offered(await held)).toEqual(['task.offer elsewhere.1']);
      expect((await device.poll(other, '?cursor=1')).status).toBe(200);
      expect((await device.poll(other, '?cursor=2')).status).toBe(409);
      const revoked = device.poll(host, '?cursor=1');
      await other.cloud.devices.revoke(device.tenant, device.id);
      expect((await revoked).status).toBe(401);
      await other.close();
    });
  });
}
