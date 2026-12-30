/**
 * Executes 100% of `byok-rust`'s pinned `run.json` conformance table against a
 * real durable {@link RunStore} (SQLite or Postgres), plus unified single-commit
 * atomicity (`runs` + `checks` + `rows` + `mail`), `extension_places` index
 * ordering, `wakingRows`, and conflict rollback checks.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import {
  type AttemptId,
  DEFAULT_KEEP,
  type InstallationId,
  type Queue,
  type QueueKey,
  type Run,
  type State,
  type TenantId,
  attemptId,
  contentHash,
  digest,
  installationId,
  keep,
  runId,
  runQueueKey,
  tenantId,
} from '@byok-sdk/kernel';
import { reportRun, runAttemptId } from '@byok-sdk/kernel/internal';
import { forgetRunStep } from '@byok-sdk/store/internal';
import {
  type CoreStores,
  type Delivery,
  type DeviceDirectory,
  type HeldObject,
  JoinRefusedError,
  ObjectNotHereError,
  RevocationUnfinishedError,
  type RowChange,
  RunNotFoundError,
  RunRefusedError,
  type RunStore,
  StoreConflictError,
  StoreNotRegisteredError,
  StoreNulByteError,
  executeRunStep,
  reportRunStep,
  submitRunStep,
  tellExtensionRow,
  writeExtensionRows,
} from '@byok-sdk/store';
import { pairDeviceDigest } from '@byok-sdk/wire';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Message } from './attempt-table';
import { readRunTable, type RunRecord, type RunTableDecision, type RunWritten } from './run-table';

export interface RunStoreConformanceHandle {
  readonly store: RunStore;
  /** The device directory of the same database. */
  readonly devices: DeviceDirectory;
  /** The object manifest of the same database. */
  readonly objects: CoreStores['objects'];
  /** Seeds one `run.json` state row (`queue`, `run`, optional `next`, optional `attempt`, request body) into `tenant`. */
  seedState(tenant: TenantId, state: State, requestBody?: string): Promise<void>;
  /** Seeds a non-empty `queue` for a `run.json` submission case in `tenant`. */
  seedQueue(tenant: TenantId, key: QueueKey, queue: Queue): Promise<void>;
  dispose(): Promise<void>;
}

export type RunStoreConformanceFactory = () => Promise<RunStoreConformanceHandle>;

function stringify(value: unknown): string {
  return JSON.stringify(value, (_k, item: unknown) => (typeof item === 'bigint' ? `${item}n` : item));
}

function sameRun(a: RunRecord | null, b: RunRecord | null): boolean {
  return same(a, b);
}

/** The messages that a store holds for an installation, without their numbers. */
function toldAttempts(deliveries: readonly Delivery[]): readonly Message[] {
  return deliveries.map(({ mail }) => {
    if (mail.kind !== 'attempt') throw new Error(`Expected a message about an attempt, got ${mail.area}/${mail.key}`);
    return mail.message;
  });
}

/**
 * Runs 100% of `run.json` (every `(state, now, command)` cell, every `wake` index,
 * every `submit` case, every `forget` case) plus unified commit atomicity tests
 * against a durable {@link RunStore}.
 */
export function runRunStoreConformance(
  name: string,
  open: RunStoreConformanceFactory,
  print?: (summary: string) => void,
): void {
  describe(`run.json durable store conformance [${name}]`, () => {
    const table = readRunTable();
    let handle: RunStoreConformanceHandle;

    beforeAll(async () => {
      handle = await open();
    }, 30_000);

    afterAll(async () => {
      await handle?.dispose();
    }, 30_000);

    const register = (
      tenant: TenantId,
      installation: InstallationId,
      machine: { readonly machineId?: string; readonly expectedDeviceDigest: string | null } = { expectedDeviceDigest: null },
    ) =>
      handle.devices.register(tenant, {
        productId: 'conformance',
        deviceId: installation,
        deviceName: 'Conformance device',
        devicePublicKey: 'public-key',
        proofKeyId: 'proof-1',
        proofKeyEpoch: 1,
        ...machine,
      });

    const unfinished = async (tenant: TenantId) =>
      (await handle.devices.revocations()).filter((revocation) => revocation.tenant === tenant);

    /** A device id belongs to one tenant at a time, so each case gives back the installation of the table. */
    async function withDevice(tenant: TenantId, installation: InstallationId, use: () => Promise<void>): Promise<void> {
      await register(tenant, installation);
      try {
        await use();
      } finally {
        await handle.devices.revoke(tenant, installation);
        for (const revocation of await unfinished(tenant)) await handle.devices.forget(revocation);
      }
    }

    const told = async (tenant: TenantId, installation: InstallationId) =>
      toldAttempts(await handle.store.deliveries(tenant, installation, 0, 100));

    it('commits every (state, now, command) cell in run.json identically through durable storage with 0 differences', async () => {
      const problems: string[] = [];
      let cases = 0;

      for (const [s, row] of table.states.entries()) {
        const key = runQueueKey(row.run.submission);
        for (const now of row.times) {
          const byCommand = row.decisions.get(now)!;
          for (const c of row.asked) {
            cases += 1;
            const tenant = tenantId(`run-cell-${s}-${now.toString()}-${c}`);
            await handle.seedState(tenant, {
              queue: row.queue,
              run: row.run,
              attempt: row.attempt,
              next: row.next,
            }, 'req-content');

            const command = table.commands[c]!;
            const expected = byCommand.get(c)!;

            if (command.type === 'report' && row.attempt === null) {
              // Store lookup for a non-existent attempt throws RunNotFoundError while kernel refuses AttemptMissing.
              await expect(
                reportRunStep(handle.store, tenant, attemptId(`${row.run.submission.id}.1`), command.command, now),
              ).rejects.toBeInstanceOf(RunNotFoundError);
              const scope = await handle.store.scope(tenant, row.run.submission.id);
              const observed = reportRun(
                { queue: scope!.queue.value, run: scope!.run, attempt: null, next: scope!.next },
                command.command,
                now,
              );
              if (expected.decision !== 'refuse' || observed.decision !== 'refuse' || observed.refusal !== expected.refusal) {
                problems.push(`state ${s}, command ${c} at ${now}: expected ${stringify(expected)}, got ${stringify(observed)}`);
              }
              continue;
            }

            let decision:
              | { readonly kind: 'committed' }
              | { readonly kind: 'replayed' }
              | { readonly kind: 'refused'; readonly refusal: string };
            try {
              const applied = command.type === 'report'
                ? await reportRunStep(handle.store, tenant, row.attempt!.id, command.command, now)
                : await executeRunStep(handle.store, tenant, row.run.submission.id, command, now);
              decision = { kind: applied };
            } catch (error) {
              if (error instanceof RunRefusedError) {
                decision = { kind: 'refused', refusal: error.refusal };
              } else {
                throw error;
              }
            }

            const afterQueue = await handle.store.loadQueue(tenant, key);
            const afterRun = await handle.store.loadRun(tenant, row.run.submission.id);
            const distinctNext = row.next !== null && row.next.submission.id !== row.run.submission.id ? row.next : null;
            const afterNext = distinctNext === null ? null : await handle.store.loadRun(tenant, distinctNext.submission.id);
            const afterAttempt = row.attempt === null ? null : await handle.store.loadAttempt(tenant, row.attempt.id);
            const messages = await told(tenant, row.run.submission.installation);

            if (expected.decision === 'replay') {
              if (decision.kind !== 'replayed') {
                problems.push(`state ${s}, command ${c} at ${now}: expected replay, got ${stringify(decision)}`);
              } else if (
                !same(afterQueue?.value, row.queue)
                || !sameRun(afterRun, row.run)
                || !sameRun(afterNext, distinctNext)
                || !same(afterAttempt?.value ?? null, row.attempt)
                || messages.length !== 0
              ) {
                problems.push(`state ${s}, command ${c} at ${now}: replay mutated durable state or emitted messages`);
              }
              continue;
            }

            if (expected.decision === 'refuse') {
              if (decision.kind !== 'refused' || decision.refusal !== expected.refusal) {
                problems.push(`state ${s}, command ${c} at ${now}: expected refuse(${expected.refusal}), got ${stringify(decision)}`);
              } else if (
                !same(afterQueue?.value, row.queue)
                || !sameRun(afterRun, row.run)
                || !sameRun(afterNext, distinctNext)
                || !same(afterAttempt?.value ?? null, row.attempt)
                || messages.length !== 0
              ) {
                problems.push(`state ${s}, command ${c} at ${now}: refusal mutated durable state or emitted messages`);
              }
              continue;
            }

            if (decision.kind !== 'committed') {
              problems.push(`state ${s}, command ${c} at ${now}: expected commit, got ${stringify(decision)}`);
              continue;
            }

            const writtenRuns: RunWritten[] = [];
            if (afterRun !== null && !sameRun(afterRun, row.run)) {
              writtenRuns.push({
                id: afterRun.submission.id,
                attempts: afterRun.attempts,
                phase: afterRun.phase,
                ended: afterRun.ended === null ? null : (afterRun.ended === now ? 'now' : null),
              });
            }
            if (distinctNext !== null && afterNext !== null && !sameRun(afterNext, distinctNext)) {
              writtenRuns.push({
                id: afterNext.submission.id,
                attempts: afterNext.attempts,
                phase: afterNext.phase,
                ended: afterNext.ended === null ? null : (afterNext.ended === now ? 'now' : null),
              });
            }

            // Detect newly started attempt (either a retry attempt of `run` or first attempt of `next`).
            let started = null;
            const candidateIds = new Set<AttemptId>();
            if (afterRun !== null) {
              const id = runAttemptId(afterRun);
              if (id !== null && id !== row.attempt?.id) candidateIds.add(id);
            }
            if (afterNext !== null) {
              const id = runAttemptId(afterNext);
              if (id !== null && id !== row.attempt?.id) candidateIds.add(id);
            }
            for (const candidateId of candidateIds) {
              const loaded = await handle.store.loadAttempt(tenant, candidateId);
              if (loaded !== null) started = loaded.value;
            }

            const observedQueue = expected.queue === null
              ? (afterQueue?.revision === 1 ? null : afterQueue?.value ?? null)
              : (afterQueue?.value ?? null);
            const observedAttemptPhase = afterAttempt !== null && !same(afterAttempt.value, row.attempt)
              ? afterAttempt.value.phase
              : null;

            const projected: RunTableDecision = {
              decision: 'commit',
              queue: observedQueue,
              runs: writtenRuns,
              attempt: observedAttemptPhase,
              started,
              messages,
            };
            if (!same(projected, expected)) {
              problems.push(`state ${s}, command ${c} at ${now}: mismatch observed=${stringify(projected)} expected=${stringify(expected)}`);
            }
          }
        }
      }

      print?.(`run.json durable store [${name}]: ${cases} (state,time,command) cells — ${problems.length} differences`);
      expect(cases).toBeGreaterThan(0);
      expect(problems).toEqual([]);
    }, 120_000);

    it('indexes every state wake time identically to run.json via due()', async () => {
      const problems: string[] = [];
      for (const [s, row] of table.states.entries()) {
        const tenant = tenantId(`run-wake-${s}`);
        await handle.seedState(tenant, {
          queue: row.queue,
          run: row.run,
          attempt: row.attempt,
          next: null,
        }, 'req-wake');
        const queryAt = row.wake === null ? 9_223_372_036_854_775_807n : row.wake;
        const found = (await handle.store.due(queryAt, { limit: 5000 })).filter((item) => item.tenantId === tenant);
        if (row.wake === null) {
          if (found.length !== 0) {
            problems.push(`state ${s}: expected no wake, found ${stringify(found)}`);
          }
        } else if (found.length !== 1 || found[0]!.at !== row.wake || found[0]!.runId !== row.run.submission.id) {
          problems.push(`state ${s}: expected wake=${row.wake}, found ${stringify(found)}`);
        }
      }
      expect(problems).toEqual([]);
    }, 60_000);

    it('commits every run.json submission case (including BigInt maxTime bounds) identically', async () => {
      const problems: string[] = [];
      for (const [index, entry] of table.submissions.entries()) {
        const tenant = tenantId(`run-submit-${index}`);
        const submission = { ...table.submission, wait: entry.wait };
        await withDevice(tenant, submission.installation, async () => {
          const key = runQueueKey(submission);
          if (entry.before.holder !== null || entry.before.last > 0n) {
            await handle.seedQueue(tenant, key, entry.before);
          }
          if (entry.expected.decision === 'refuse') {
            let refused: string | null = null;
            try {
              await submitRunStep(handle.store, tenant, submission, 'submit-req', entry.now);
            } catch (error) {
              if (error instanceof RunRefusedError) refused = error.refusal;
              else throw error;
            }
            if (refused !== entry.expected.refusal) {
              problems.push(`submission ${index}: expected refuse(${entry.expected.refusal}), got ${String(refused)}`);
            }
            expect(await handle.store.loadRun(tenant, submission.id)).toBeNull();
            return;
          }

          const applied = await submitRunStep(handle.store, tenant, submission, 'submit-req', entry.now);
          expect(applied).toBe('committed');
          const queue = await handle.store.loadQueue(tenant, key);
          const run = await handle.store.loadRun(tenant, submission.id);
          const req = await handle.store.loadRequest(tenant, submission.id);
          const startedId = run === null ? null : runAttemptId(run);
          const started = startedId === null ? null : (await handle.store.loadAttempt(tenant, startedId))?.value ?? null;
          const messages = await told(tenant, submission.installation);
          expect(req).toBe('submit-req');

          const projected: RunTableDecision = {
            decision: 'commit',
            queue: queue?.value ?? null,
            runs: run === null ? [] : [{
              id: run.submission.id,
              attempts: run.attempts,
              phase: run.phase,
              ended: run.ended === null ? null : (run.ended === entry.now ? 'now' : null),
            }],
            attempt: null,
            started,
            messages,
          };
          if (!same(projected, entry.expected)) {
            problems.push(`submission ${index}: mismatch observed=${stringify(projected)} expected=${stringify(entry.expected)}`);
          }
        });
      }
      expect(problems).toEqual([]);
    }, 60_000);

    it('forgets every run.json retention case identically through forgetRunStep()', async () => {
      const requested = `sha256:${createHash('sha256').update('forget-req-body').digest('hex')}`;
      const problems: string[] = [];
      for (const [index, entry] of table.forgets.entries()) {
        const tenant = tenantId(`run-forget-${index}`);
        const run: RunRecord = {
          submission: table.submission,
          submitted: 10n,
          position: 1n,
          attempts: 1,
          phase: entry.ended === null
            ? { phase: 'offered' }
            : { phase: 'ended', conclusion: { kind: 'completed', result: digest('digest-a') } },
          ended: entry.ended,
          forgotten: entry.forgotten,
        };
        await handle.seedState(
          tenant,
          { queue: { holder: entry.ended === null ? run.submission.id : null, last: 1n }, run, attempt: null, next: null },
          entry.forgotten === null ? 'forget-req-body' : undefined,
        );
        const forgot = await forgetRunStep(
          handle.store,
          tenant,
          run.submission.id,
          keep(entry.keep),
          entry.now,
        );
        const after = await handle.store.loadRun(tenant, run.submission.id);
        const req = await handle.store.loadRequest(tenant, run.submission.id);
        if (entry.writes === null) {
          if (forgot || after?.forgotten !== entry.forgotten) {
            problems.push(`forget ${index}: expected no-op, got forgot=${forgot} forgotten=${String(after?.forgotten)}`);
          }
        } else if (!forgot || after?.forgotten !== requested || req !== null) {
          problems.push(`forget ${index}: expected forgotten=${requested} + request deleted, got forgot=${forgot} forgotten=${String(after?.forgotten)} req=${String(req)}`);
        }
      }
      expect(problems).toEqual([]);
    }, 60_000);

    it('commits runs + RowCheck + RowChange + extension_places + mail atomically and rolls back completely on conflict', async () => {
      const tenant = tenantId('run-atomic-commit');
      const installation = installationId('installation-atomic');
      await register(tenant, installation);
      // 1. Seed a checked row (`bot/b1`) at revision 1 and verify absence check (`bot.rule/r1` = null).
      await writeExtensionRows(handle.store, tenant, [], [
        {
          area: 'bot',
          key: 'b1',
          expected: null,
          body: JSON.stringify({ standing: 'active' }),
          places: [{ index: 'all', group: 'g', at: 100n }],
          wake: 500n,
        },
      ]);

      // 2. Submit a run joined with a RowCheck (rev 1 + absent rule), and RowChange (places + wake) in ONE commit.
      const submission = { ...table.submission, installation, id: runId('atomic-run-1') };
      const applied = await submitRunStep(handle.store, tenant, submission, 'payload-1', 100n, {
        join: () => ({
          checks: [
            { area: 'bot', key: 'b1', revision: 1 },
            { area: 'bot.rule', key: 'r1', revision: null },
          ],
          rows: [
            {
              area: 'bot.thread',
              key: 't1',
              expected: null,
              body: JSON.stringify({ turn: 1 }),
              places: [
                { index: 'ready.main', group: 'b1', at: 100n },
                { index: 'open', group: 'b1', at: 50n },
              ],
              wake: 900n,
            },
          ],
        }),
      });
      expect(applied).toBe('committed');
      expect((await handle.store.loadRow(tenant, 'bot.thread', 't1'))?.revision).toBe(1);
      expect(await handle.store.places(tenant, 'bot.thread', 'ready.main', 'b1')).toEqual([{ at: 100n, key: 't1' }]);
      expect(await handle.store.countPlaces(tenant, 'bot.thread', 'ready.main', 'b1')).toBe(1);
      expect(await handle.store.openRun(tenant, submission.installation)).toBe('atomic-run-1');

      // 3. Mutate `bot/b1` to revision 2 so a commit checking `bot/b1 @ rev 1` MUST roll back EVERYTHING (run, queue, row, mail).
      await writeExtensionRows(handle.store, tenant, [], [
        { area: 'bot', key: 'b1', expected: 1, body: JSON.stringify({ standing: 'paused' }), places: [], wake: null },
      ]);
      const conflictSub = { ...table.submission, installation, id: runId('atomic-run-conflict') };
      await expect(handle.store.commit(tenant, {
        runs: [{
          key: runQueueKey(conflictSub),
          change: {
            queue: { holder: submission.id, last: 2n },
            runs: [{
              submission: conflictSub,
              submitted: 200n,
              position: 2n,
              attempts: 0,
              phase: { phase: 'queued' },
              ended: null,
              forgotten: null,
            }],
            attempt: null,
            started: null,
            messages: [],
          },
          expectedQueue: 1,
          expectedAttempt: null,
          request: 'conflict-payload',
        }],
        checks: [{ area: 'bot', key: 'b1', revision: 1 }],
        rows: [{ area: 'bot.thread', key: 't-should-rollback', expected: null, body: '{}' }],
        mail: {
          installation,
          mail: { area: 'bot.thread', key: 't-should-rollback', version: 'v1' },
        },
      })).rejects.toBeInstanceOf(StoreConflictError);

      // Zero half-done state persisted on rollback:
      expect(await handle.store.loadRun(tenant, conflictSub.id)).toBeNull();
      expect(await handle.store.loadRequest(tenant, conflictSub.id)).toBeNull();
      expect((await handle.store.loadQueue(tenant, runQueueKey(conflictSub)))?.revision).toBe(1);
      expect(await handle.store.loadRow(tenant, 'bot.thread', 't-should-rollback')).toBeNull();
      expect(await told(tenant, installation)).toEqual([
        { type: 'offer', attempt: 'atomic-run-1.1', agent: submission.agent },
      ]);
      // It used up no number either.
      await tellExtensionRow(handle.store, tenant, installation, { area: 'homes', key: 'next', expected: null, body: '{}' }, { version: 'v1' });
      expect((await handle.store.deliveries(tenant, installation, 0, 100)).map(({ seq }) => seq)).toEqual([1, 2]);

      // 4. Absence RowCheck (`revision: null`) fails closed once a row exists.
      await writeExtensionRows(handle.store, tenant, [], [
        { area: 'bot.rule', key: 'r1', expected: null, body: '{"allowed":true}' },
      ]);
      await expect(
        writeExtensionRows(
          handle.store,
          tenant,
          [{ area: 'bot.rule', key: 'r1', revision: null }],
          [{ area: 'bot.thread', key: 't-absence-conflict', expected: null, body: '{}' }],
        ),
      ).rejects.toBeInstanceOf(StoreConflictError);
      expect(await handle.store.loadRow(tenant, 'bot.thread', 't-absence-conflict')).toBeNull();

      // 5. Updating a row replaces its `extension_places` completely & indexes `wakingRows`.
      await writeExtensionRows(handle.store, tenant, [], [
        {
          area: 'bot.thread',
          key: 't1',
          expected: 1,
          body: JSON.stringify({ turn: 2 }),
          places: [{ index: 'open', group: 'b1', at: 40n }],
          wake: 750n,
        },
      ]);
      expect(await handle.store.places(tenant, 'bot.thread', 'ready.main', 'b1')).toEqual([]);
      expect(await handle.store.places(tenant, 'bot.thread', 'open', 'b1')).toEqual([{ at: 40n, key: 't1' }]);
      const waking = await handle.store.wakingRows('bot.thread', 800n);
      expect(waking.some((row) => row.tenantId === tenant && row.key === 't1' && row.at === 750n)).toBe(true);

      // 6. NUL bytes fail closed before writing anything.
      await expect(
        writeExtensionRows(handle.store, tenant, [], [
          { area: 'bot', key: 'bad\0key', expected: null, body: '{}' },
        ]),
      ).rejects.toBeInstanceOf(StoreNulByteError);
    });

    it('numbers the messages of an installation and keeps the numbers when messages go', async () => {
      const tenant = tenantId('run-mail');
      const installation = installationId('installation-mail');
      await register(tenant, installation);
      const submission = { ...table.submission, installation, id: runId('mail-run') };
      const attempt = attemptId('mail-run.1');
      const row = (key: string) => ({ area: 'homes', key, expected: null, body: '{}' });
      const all = async () => (await handle.store.deliveries(tenant, installation, 0, 100));

      await tellExtensionRow(handle.store, tenant, installation, row('first'), { version: 'v1' });
      await submitRunStep(handle.store, tenant, submission, 'request', 100n);
      await tellExtensionRow(handle.store, tenant, installation, row('of-run'), { version: 'v2', attempt });
      await tellExtensionRow(handle.store, tenant, installation, row('last'), { version: 'v3' });
      const messages: readonly Delivery[] = [
        { seq: 1, mail: { kind: 'row', area: 'homes', key: 'first', version: 'v1' } },
        { seq: 2, mail: { kind: 'attempt', message: { type: 'offer', attempt, agent: submission.agent } } },
        { seq: 3, mail: { kind: 'row', area: 'homes', key: 'of-run', version: 'v2', attempt } },
        { seq: 4, mail: { kind: 'row', area: 'homes', key: 'last', version: 'v3' } },
      ];
      expect(await all()).toEqual(messages);
      expect(await handle.store.deliveries(tenant, installation, 1, 2)).toEqual(messages.slice(1, 3));
      expect(await handle.store.deliveries(tenant, installationId('installation-other'), 0, 100)).toEqual([]);

      // What is about an attempt stays after the acknowledgement, because the device may ask for it again.
      await handle.store.dropAcknowledged(tenant, installation, 3);
      expect(await all()).toEqual(messages.slice(1));

      expect(await executeRunStep(handle.store, tenant, submission.id, { type: 'cancel', reason: 'owner' }, 200n)).toBe('committed');
      await reportRunStep(handle.store, tenant, attempt, { type: 'settle', by: installation, executor: null, report: { kind: 'cancelled' } }, 300n);
      expect(await forgetRunStep(handle.store, tenant, submission.id, DEFAULT_KEEP, 604_800_300n)).toBe(true);
      expect(await all()).toEqual(messages.slice(3));
      await handle.store.dropAcknowledged(tenant, installation, 5);
      expect(await all()).toEqual([]);
      await tellExtensionRow(handle.store, tenant, installation, row('new'), { version: 'v4' });
      expect(await all()).toEqual([{ seq: 6, mail: { kind: 'row', area: 'homes', key: 'new', version: 'v4' } }]);
    });

    it('knows up to which message an installation was given its messages, and never goes back', async () => {
      const tenant = tenantId('run-delivered');
      const installation = installationId('installation-delivered');
      const delivered = (store = handle.store) => store.delivered(tenant, installation);
      await register(tenant, installation);
      expect(await delivered()).toBe(0);
      for (const key of ['one', 'two', 'three']) {
        await tellExtensionRow(handle.store, tenant, installation, { area: 'homes', key, expected: null, body: '{}' }, { version: 'v1' });
      }
      // That there is a message says nothing about who got it.
      expect(await delivered()).toBe(0);
      await Promise.all([2, 1].map((upTo) => handle.store.markDelivered(tenant, installation, upTo)));
      expect(await delivered()).toBe(2);
      await handle.store.markDelivered(tenant, installation, 1);
      expect(await delivered()).toBe(2);
      expect(await handle.store.delivered(tenant, installationId('installation-other'))).toBe(0);
      await tellExtensionRow(handle.store, tenant, installation, { area: 'homes', key: 'four', expected: null, body: '{}' }, { version: 'v1' });
      expect(await delivered()).toBe(2);
    });

    it('refuses new work for an installation that is not registered', async () => {
      const tenant = tenantId('run-unregistered');
      const installation = installationId('installation-unregistered');
      const submission = { ...table.submission, installation, id: runId('unregistered-run') };
      await expect(submitRunStep(handle.store, tenant, submission, 'request', 100n)).rejects.toBeInstanceOf(StoreNotRegisteredError);
      expect(await handle.store.loadRun(tenant, submission.id)).toBeNull();
      expect(await handle.store.loadQueue(tenant, runQueueKey(submission))).toBeNull();
      await expect(
        tellExtensionRow(handle.store, tenant, installation, { area: 'homes', key: 'h', expected: null, body: '{}' }, { version: 'v1' }),
      ).rejects.toBeInstanceOf(StoreNotRegisteredError);
      expect(await handle.store.loadRow(tenant, 'homes', 'h')).toBeNull();
      expect(await handle.store.deliveries(tenant, installation, 0, 100)).toEqual([]);
    });

    it('holds an object from the commit that names it until the run is forgotten', async () => {
      const tenant = tenantId('run-holds');
      const installation = installationId('installation-holds');
      await register(tenant, installation);
      const hash = contentHash(`sha256:${'a'.repeat(64)}`);
      const submit = (id: string, byteSize = 3n) => {
        const submission = { ...table.submission, installation, id: runId(id) };
        return submitRunStep(handle.store, tenant, submission, 'request', 100n, {
          join: () => ({ holds: [{ run: submission.id, hash, byteSize, contentType: 'text/plain' }] }),
        });
      };
      const references = async () => (await handle.objects.get(tenant, hash))?.refCount;

      await expect(submit('held-early')).rejects.toBeInstanceOf(ObjectNotHereError);
      await handle.objects.putManifest(tenant, { hash, byteSize: 3n });
      await expect(submit('held-early')).rejects.toBeInstanceOf(ObjectNotHereError);
      await handle.objects.commit(tenant, { hash, observedByteSize: 3n });
      await expect(submit('held-early', 4n)).rejects.toBeInstanceOf(ObjectNotHereError);
      expect(await handle.store.loadRun(tenant, runId('held-early'))).toBeNull();
      expect(await handle.store.deliveries(tenant, installation, 0, 100)).toEqual([]);

      expect(await submit('held-1')).toBe('committed');
      expect(await submit('held-2')).toBe('committed');
      expect(await references()).toBe(2);
      for (const id of ['held-2', 'held-1']) {
        await executeRunStep(handle.store, tenant, runId(id), { type: 'retire', cause: 'device_revoked' }, 200n);
      }
      expect(await references()).toBe(2);
      expect(await forgetRunStep(handle.store, tenant, runId('held-1'), DEFAULT_KEEP, 604_800_200n)).toBe(true);
      expect(await references()).toBe(1);
      expect(await forgetRunStep(handle.store, tenant, runId('held-2'), DEFAULT_KEEP, 604_800_200n)).toBe(true);
      expect(await references()).toBe(0);
    });

    it('holds an object for a row whose run does not exist yet, until the row lets go of it', async () => {
      const tenant = tenantId('row-holds');
      const installation = installationId('installation-row-holds');
      await register(tenant, installation);
      const [first, second] = ['b', 'c'].map((digit) => ({ hash: contentHash(`sha256:${digit.repeat(64)}`), byteSize: 3n, contentType: 'image/png' })) as [HeldObject, HeldObject];
      const upload = async ({ hash, byteSize }: HeldObject) => {
        await handle.objects.putManifest(tenant, { hash, byteSize });
        await handle.objects.commit(tenant, { hash, observedByteSize: byteSize });
      };
      const references = () => Promise.all([first, second].map(async ({ hash }) => (await handle.objects.get(tenant, hash))?.refCount));
      const turn = (expected: number | null, holds?: readonly HeldObject[]): RowChange =>
        ({ area: 'turns', key: 'turn', expected, body: '{}', ...(holds === undefined ? {} : { holds }) });

      await expect(handle.store.writeRows(tenant, { rows: [turn(null, [first])] })).rejects.toBeInstanceOf(ObjectNotHereError);
      expect(await handle.store.loadRow(tenant, 'turns', 'turn')).toBeNull();
      await upload(first);
      await upload(second);
      await handle.store.writeRows(tenant, { rows: [turn(null, [first])] });
      await expect(handle.store.writeRows(tenant, { rows: [turn(null, [second])] })).rejects.toBeInstanceOf(StoreConflictError);
      expect(await references()).toEqual([1, 0]);
      await expect(handle.objects.markDeletePending(tenant, first.hash)).rejects.toMatchObject({ code: 'object_state_invalid' });
      await handle.store.writeRows(tenant, { rows: [turn(1)] });
      expect(await references()).toEqual([1, 0]);

      // One more message joins the row in the commit that starts its run.
      const submission = { ...table.submission, installation, id: runId('row-holds-run') };
      await submitRunStep(handle.store, tenant, submission, 'request', 100n, {
        join: () => ({ rows: [turn(2, [first, second])], holds: [first, second].map((object) => ({ run: submission.id, ...object })) }),
      });
      expect(await references()).toEqual([2, 2]);
      await executeRunStep(handle.store, tenant, submission.id, { type: 'retire', cause: 'device_revoked' }, 200n);
      expect(await forgetRunStep(handle.store, tenant, submission.id, DEFAULT_KEEP, 604_800_200n)).toBe(true);
      expect(await references()).toEqual([1, 1]);

      await handle.store.writeRows(tenant, { rows: [turn(3, [second])] });
      expect(await references()).toEqual([0, 1]);
      expect((await handle.objects.markDeletePending(tenant, first.hash)).state).toBe('delete_pending');
      await handle.store.writeRows(tenant, { rows: [turn(4, [])] });
      expect(await references()).toEqual([0, 0]);
    });

    it('writes nothing when a join refuses the step', async () => {
      const tenant = tenantId('run-join-refused');
      const installation = installationId('installation-join-refused');
      await register(tenant, installation);
      const submission = { ...table.submission, installation, id: runId('refused-run') };
      const refused = await submitRunStep(handle.store, tenant, submission, 'request', 100n, {
        join: () => { throw new JoinRefusedError('not_ready'); },
      }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(JoinRefusedError);
      expect((refused as JoinRefusedError).refusal).toBe('not_ready');
      expect(await handle.store.loadRun(tenant, submission.id)).toBeNull();
      expect(await handle.store.deliveries(tenant, installation, 0, 100)).toEqual([]);
    });

    it('keeps a revoked device until its runs are closed', async () => {
      const tenant = tenantId('run-revocation');
      const installation = installationId('installation-revoked');
      await register(tenant, installation);
      const holder = { ...table.submission, installation, id: runId('holder-run') };
      const queued = { ...table.submission, installation, id: runId('queued-run') };
      await submitRunStep(handle.store, tenant, holder, 'request', 100n);
      await submitRunStep(handle.store, tenant, queued, 'request', 101n);
      await tellExtensionRow(handle.store, tenant, installation, { area: 'homes', key: 'h', expected: null, body: '{}' }, { version: 'v1' });
      await handle.devices.revoke(tenant, installation);

      expect(await unfinished(tenant)).toEqual([{ tenant, installation, cause: 'device_revoked' }]);
      expect(await handle.devices.get(tenant, installation)).toBeUndefined();
      expect(await handle.devices.resolveByDeviceId(installation)).toBeUndefined();
      expect(await handle.devices.list(tenant)).toEqual([]);
      await expect(register(tenant, installation)).rejects.toBeInstanceOf(RevocationUnfinishedError);
      await expect(
        submitRunStep(handle.store, tenant, { ...table.submission, installation, id: runId('late-run') }, 'request', 102n),
      ).rejects.toBeInstanceOf(StoreNotRegisteredError);

      // The run that holds the queue comes last, so that ending the others starts nothing.
      const closed: (string | null)[] = [];
      for (let id = await handle.store.openRun(tenant, installation); id !== null; id = await handle.store.openRun(tenant, installation)) {
        closed.push(id);
        await executeRunStep(handle.store, tenant, id, { type: 'retire', cause: 'device_revoked' }, 103n);
      }
      expect(closed).toEqual([queued.id, holder.id]);

      const [revocation] = await unfinished(tenant);
      await handle.devices.forget(revocation!);
      expect(await unfinished(tenant)).toEqual([]);
      expect((await handle.store.deliveries(tenant, installation, 0, 100)).filter(({ mail }) => mail.kind === 'row')).toEqual([]);
      expect(await register(tenant, installation)).toMatchObject({ outcome: 'registered' });

      // Without an open run there is nothing to finish.
      await handle.devices.revoke(tenant, installation);
      expect(await unfinished(tenant)).toEqual([]);
    });

    it('keeps a device that its own machine replaced until its runs are closed', async () => {
      const tenant = tenantId('run-supersede');
      const [old, next] = [installationId('installation-old'), installationId('installation-next')];
      const machineId = 'a'.repeat(64);
      await register(tenant, old, { machineId, expectedDeviceDigest: null });
      const run = { ...table.submission, installation: old, id: runId('old-run') };
      await submitRunStep(handle.store, tenant, run, 'request', 100n);
      const expectedDeviceDigest = await pairDeviceDigest({ tenantId: tenant, productId: 'conformance', deviceId: old });
      expect(await register(tenant, next, { machineId, expectedDeviceDigest })).toMatchObject({ outcome: 'registered' });

      const revocation = { tenant, installation: old, cause: 'device_superseded' };
      expect(await unfinished(tenant)).toEqual([revocation]);
      expect((await handle.devices.list(tenant)).map(({ deviceId }) => deviceId)).toEqual([next]);
      await executeRunStep(handle.store, tenant, run.id, { type: 'retire', cause: revocation.cause }, 101n);
      await handle.devices.forget(revocation);
      expect(await unfinished(tenant)).toEqual([]);
      expect(await handle.devices.get(tenant, next)).toBeDefined();
    });

    it('tells the listeners of an installation and of a tenant about a commit', async () => {
      const tenant = tenantId('run-news');
      const installation = installationId('installation-news');
      await register(tenant, installation);
      const heard: string[] = [];
      const listen = async (name: string, news: Promise<{ readonly arrived: Promise<void>; close(): void }>) => {
        const opened = await news;
        void opened.arrived.then(() => heard.push(name));
        return opened;
      };
      const settled = () => new Promise((resolve) => { setTimeout(resolve, 0); });
      await listen('installation', handle.store.listen(tenant, installation));
      await listen('tenant', handle.store.listenTenant(tenant));
      const other = await listen('other tenant', handle.store.listenTenant(tenantId('run-news-other')));

      await writeExtensionRows(handle.store, tenant, [], [{ area: 'bot', key: 'b', expected: null, body: '{}' }]);
      await settled();
      expect(heard).toEqual(['tenant']);
      await submitRunStep(handle.store, tenant, { ...table.submission, installation, id: runId('news-run') }, 'request', 100n);
      await settled();
      expect(heard).toEqual(['tenant', 'installation']);
      other.close();
    });
  });
}
