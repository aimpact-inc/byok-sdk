import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CliConnectorId, CliSaveParams } from '../../bridge/domains/cli-connectors.ts';
import { HostStore } from '../store/store.ts';
import { managedCli } from './cli.ts';
import { createCliConnectors } from './domain.ts';
import { FAKE_ACCOUNTS, installFakeCli, type FakeLabel } from './fake-vendor-cli.test-support.ts';
import { dingtalkCli, feishuCli } from './vendors.ts';
import {
  AttemptLedger, RecoveryWriter, SimulatedCrash, type WriteAuthorization, type WriteOutcome,
} from './write-recovery.test-support.ts';

/**
 * #3326 isolation experiments for the external-write recovery contract. Everything runs against the offline
 * fake `lark-cli` / `dws` and real SQLite files; no vendor service is reached and HostStore keeps schema 19.
 * The first block reproduces today's gap through the production CliConnectorService; the rest drives the
 * test-only prototype in write-recovery.test-support.ts. Findings: docs/researches/2026-12-19-3326-external-write-recovery.md.
 */

const CONTAINER = 'fld-host-1';
const ARTIFACT = { artifactId: 'bot1/r1', format: 'markdown' } as const;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function doc(rev: number, content = `## Summary\n\nRevision ${rev}.`): CliSaveParams {
  return { ...ARTIFACT, title: 'Weekly Close', content, rev };
}

async function rig(id: CliConnectorId, options: { readonly timeoutMs?: number } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), `byok-3326-${id}-`));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cli = await installFakeCli(root, id, 'A');
  const runner = managedCli(root, id);
  const dbPath = path.join(root, 'host', 'store.sqlite');
  const ledgerPath = path.join(root, 'host', 'attempts.sqlite');
  let crashNextReceipt = false;

  const open = (restart = false) => {
    const store = HostStore.open(dbPath);
    const ledger = AttemptLedger.open(ledgerPath, { restart });
    const writer = new RecoveryWriter({
      connector: id, host: 'host-1', container: CONTAINER, run: runner.run, vendor: id === 'feishu' ? feishuCli : dingtalkCli,
      receipts: store, ledger, scratchRoot: path.join(root, 'host', 'connector-staging'),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      beforeReceipt: () => {
        if (!crashNextReceipt) return;
        crashNextReceipt = false;
        throw new SimulatedCrash('Host died after the vendor write and before the receipt commit');
      },
    });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      ledger.close();
      store.close();
    };
    cleanups.push(close);
    return { store, ledger, writer, close };
  };

  const flags = { bot: true, routine: true };
  const auth: Readonly<Record<'manual' | 'bot' | 'routine', WriteAuthorization>> = {
    manual: { trigger: 'manual', allowed: () => true },
    bot: { trigger: 'bot', allowed: () => flags.bot },
    routine: { trigger: 'routine', allowed: () => flags.bot && flags.routine },
  };

  return {
    root, cli, open, flags, auth, dbPath,
    accounts: FAKE_ACCOUNTS[id],
    crashNextReceipt: () => { crashNextReceipt = true; },
    docs: async (label: FakeLabel = 'A') => (await cli.remote()).accounts[label].docs,
    files: async (label: FakeLabel = 'A') => (await cli.remote()).accounts[label].files,
    writes: async () => (await cli.calls()).filter(call => ['+create', '+update', '+upload'].includes(call.verb)).length,
  };
}

/** Leaves one created document behind with no receipt: the vendor wrote it and the Host died before recording it. */
async function crashAfterCreate(setup: Awaited<ReturnType<typeof rig>>) {
  const first = setup.open();
  setup.crashNextReceipt();
  await expect(first.writer.save(doc(1), setup.auth.bot)).rejects.toBeInstanceOf(SimulatedCrash);
  const attempt = first.ledger.all().at(-1);
  expect(attempt).toMatchObject({ state: 'in_flight', kind: 'create', trigger: 'bot' });
  first.close();
  return attempt!;
}

const pending = (outcome: WriteOutcome) => {
  if (outcome.state !== 'pending_confirmation') throw new Error(`expected pending_confirmation, got ${JSON.stringify(outcome)}`);
  return outcome;
};

describe.skipIf(process.platform === 'win32').each(['feishu', 'dingtalk'] as const)('#3326 %s external-write recovery', id => {
  it('status quo: a remote write whose receipt is lost (late completion or write-then-error) is created again on the same account', async () => {
    const setup = await rig(id);
    const store = HostStore.open(setup.dbPath);
    cleanups.push(() => store.close());
    const account = setup.accounts.A.key;

    // Late completion: the vendor finished the write, the Host gave up waiting (shutdown deadline) and kept no receipt.
    await setup.cli.setHooks({ writeThenHang: true });
    const late = createCliConnectors(setup.root, store, undefined, AbortSignal.timeout(1_500));
    await expect(late[id].save(doc(1))).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(store.cliArtifactSave(id, account, ARTIFACT)).toBeUndefined();
    expect(await setup.docs()).toHaveLength(1);

    // Write-then-error: the vendor created the document but exited non-zero without returning its id.
    await setup.cli.setHooks({ writeThenFail: true });
    const connectors = createCliConnectors(setup.root, store, undefined);
    await expect(connectors[id].save(doc(1))).rejects.toThrow();
    expect(store.cliArtifactSave(id, account, ARTIFACT)).toBeUndefined();
    expect(await setup.docs()).toHaveLength(2);

    // The next save has nothing to match against and creates a third copy of the same report on the same account.
    await setup.cli.setHooks({});
    await connectors[id].save(doc(1));
    const docs = await setup.docs();
    expect(docs).toHaveLength(3);
    expect(store.cliArtifactSave(id, account, ARTIFACT)).toMatchObject({ id: docs[2]!.id, rev: 1 });
    await connectors[id].close();
    await late[id].close();
  });

  it('creates once in the Host folder with an attempt marker; manual and Bot reuse one receipt and a revoked Routine writes nothing', async () => {
    const setup = await rig(id);
    const host = setup.open();

    const created = await host.writer.save(doc(1), setup.auth.bot);
    expect(created).toMatchObject({ state: 'settled', rev: 1, reused: false });
    const [remote] = await setup.docs();
    const [attempt] = host.ledger.all();
    expect(remote).toMatchObject({ folder: CONTAINER, creates: 1, updates: 0 });
    expect(remote!.title).toBe(`Weekly Close · ${attempt!.marker}`);
    expect(host.store.cliArtifactSave(id, setup.accounts.A.key, ARTIFACT)).toMatchObject({ id: remote!.id, rev: 1 });

    expect(await host.writer.save(doc(1), setup.auth.manual)).toMatchObject({ state: 'settled', remoteId: remote!.id, reused: true });
    setup.flags.routine = false;
    expect(await host.writer.save(doc(2), setup.auth.routine)).toEqual({ state: 'skipped', reason: 'not_authorized' });
    expect(await setup.writes()).toBe(1);

    expect(await host.writer.save(doc(2), setup.auth.manual)).toMatchObject({ state: 'settled', remoteId: remote!.id, rev: 2 });
    expect((await setup.docs())[0]).toMatchObject({ id: remote!.id, creates: 1, updates: 1 });
    expect(host.ledger.all().map(row => [row.kind, row.trigger, row.state])).toEqual([['create', 'bot', 'settled'], ['update', 'manual', 'settled']]);
  });

  it('restart after a crash between the vendor write and the receipt reads the marker back and settles without a second create', async () => {
    const setup = await rig(id);
    const attempt = await crashAfterCreate(setup);
    expect(await setup.docs()).toHaveLength(1);

    const host = setup.open(true);
    expect(host.ledger.get(attempt.attemptId)).toMatchObject({ state: 'unknown' });
    const [recovered] = await host.writer.recover();
    const [remote] = await setup.docs();
    expect(recovered).toMatchObject({ state: 'settled', attemptId: attempt.attemptId, remoteId: remote!.id });
    expect(host.store.cliArtifactSave(id, setup.accounts.A.key, ARTIFACT)).toMatchObject({ id: remote!.id, rev: 1 });

    expect(await host.writer.save(doc(1), setup.auth.bot)).toMatchObject({ state: 'settled', reused: true });
    expect(await setup.docs()).toHaveLength(1);
    expect(await setup.writes()).toBe(1);
  });

  it('settles a late completion and a write-then-error by read-back in the same call, never by rewriting', async () => {
    const setup = await rig(id, { timeoutMs: 1_500 });
    const host = setup.open();

    await setup.cli.setHooks({ writeThenHang: true });
    const late = await host.writer.save(doc(1), setup.auth.bot);
    const [first] = await setup.docs();
    expect(late).toMatchObject({ state: 'settled', remoteId: first!.id, rev: 1 });

    await setup.cli.setHooks({ writeThenFail: true });
    const second = { ...doc(1), artifactId: 'bot1/r2' };
    const failed = await host.writer.save(second, setup.auth.manual);
    const docs = await setup.docs();
    expect(docs).toHaveLength(2);
    expect(failed).toMatchObject({ state: 'settled', remoteId: docs[1]!.id });
    expect(await setup.writes()).toBe(2);
  });

  it('stops at pending_confirmation when nothing is found, blocks later revisions, and lets only the owner resolve the current attempt', async () => {
    const setup = await rig(id);
    const host = setup.open();
    // A document with the same title already sits in the Host folder; it must never be claimed.
    await setup.cli.seedRemoteDoc('A', { id: 'doc-owner', title: 'Weekly Close', content: 'Owner notes', creates: 1, updates: 0, folder: CONTAINER });

    await setup.cli.setHooks({ failDoc: true });
    const first = pending(await host.writer.save(doc(1), setup.auth.bot));
    expect(first.reason).toBe('zero_hits');
    expect(host.store.cliArtifactSave(id, setup.accounts.A.key, ARTIFACT)).toBeUndefined();

    // Zero hits cannot prove that nothing was written, so neither a new revision nor a manual save writes again.
    await setup.cli.setHooks({});
    expect(await host.writer.save(doc(2), setup.auth.bot)).toMatchObject({ state: 'pending_confirmation', attemptId: first.attemptId });
    expect(await host.writer.save(doc(2), setup.auth.manual)).toMatchObject({ state: 'pending_confirmation', attemptId: first.attemptId });
    expect(await setup.writes()).toBe(1);

    // Confirmation needs the current attempt id and a live authorization.
    expect(await host.writer.confirm('attempt-from-an-old-receipt', { kind: 'discard' }, setup.auth.manual)).toEqual({ state: 'rejected', reason: 'stale_attempt' });
    setup.flags.bot = false;
    expect(await host.writer.confirm(first.attemptId, { kind: 'discard' }, setup.auth.bot)).toEqual({ state: 'rejected', reason: 'not_authorized' });
    expect(await host.writer.confirm(first.attemptId, { kind: 'adopt', remoteId: 'doc-missing' }, setup.auth.manual)).toEqual({ state: 'rejected', reason: 'not_found_in_container' });
    expect((await setup.docs()).map(entry => entry.id)).toEqual(['doc-owner']);
  });

  it('owner discard reopens the write with a new attempt; the discarded attempt can no longer be confirmed', async () => {
    const setup = await rig(id);
    const host = setup.open();
    await setup.cli.setHooks({ failDoc: true });
    const first = pending(await host.writer.save(doc(1), setup.auth.bot));
    await setup.cli.setHooks({});

    expect(await host.writer.confirm(first.attemptId, { kind: 'discard' }, setup.auth.manual)).toEqual({ state: 'abandoned' });
    const retried = await host.writer.save(doc(2), setup.auth.bot);
    const docs = await setup.docs();
    expect(docs).toHaveLength(1);
    expect(retried).toMatchObject({ state: 'settled', remoteId: docs[0]!.id, rev: 2 });
    expect(retried.state === 'settled' && retried.attemptId).not.toBe(first.attemptId);
    expect(await host.writer.confirm(first.attemptId, { kind: 'adopt', remoteId: docs[0]!.id }, setup.auth.manual)).toEqual({ state: 'rejected', reason: 'stale_attempt' });
  });

  it('a result that becomes visible after a zero-hit read-back settles the original attempt on the next trigger', async () => {
    const setup = await rig(id);
    const host = setup.open();
    await setup.cli.setHooks({ failDoc: true });
    const first = pending(await host.writer.save(doc(1), setup.auth.bot));
    await setup.cli.setHooks({});
    const marker = host.ledger.get(first.attemptId)!.marker;

    // Listing lag: the vendor's object shows up later under the attempt's marker.
    await setup.cli.seedRemoteDoc('A', { id: 'doc-late', title: `Weekly Close · ${marker}`, content: 'Revision 1.', creates: 1, updates: 0, folder: CONTAINER });
    expect(await host.writer.save(doc(1), setup.auth.bot)).toMatchObject({ state: 'settled', reused: true, remoteId: 'doc-late' });
    expect(host.ledger.get(first.attemptId)).toMatchObject({ state: 'settled', remoteId: 'doc-late' });
    expect(await setup.writes()).toBe(1);
  });

  it('does not infer anything when the marked object was moved out, renamed or copied; adopt checks the container', async () => {
    const setup = await rig(id);

    // Moved out of the Host folder.
    const moved = await crashAfterCreate(setup);
    const movedId = (await setup.docs())[0]!.id;
    await setup.cli.mutateRemote(state => { state.accounts.A.docs = state.accounts.A.docs.map(entry => ({ ...entry, folder: null })); });
    let host = setup.open(true);
    expect(await host.writer.recover()).toEqual([{ state: 'pending_confirmation', attemptId: moved.attemptId, reason: 'zero_hits' }]);
    expect(await host.writer.confirm(moved.attemptId, { kind: 'adopt', remoteId: movedId }, setup.auth.manual)).toEqual({ state: 'rejected', reason: 'not_found_in_container' });
    expect(await host.writer.confirm(moved.attemptId, { kind: 'discard' }, setup.auth.manual)).toEqual({ state: 'abandoned' });
    host.close();

    // Renamed so the marker is gone.
    const renamed = await crashAfterCreate(setup);
    await setup.cli.mutateRemote(state => {
      const last = state.accounts.A.docs.at(-1)!;
      state.accounts.A.docs[state.accounts.A.docs.length - 1] = { ...last, title: 'Weekly Close' };
    });
    host = setup.open(true);
    expect(await host.writer.recover()).toEqual([{ state: 'pending_confirmation', attemptId: renamed.attemptId, reason: 'zero_hits' }]);
    host.ledger.mark(renamed.attemptId, 'abandoned');
    host.close();

    // Copied: two objects carry the marker.
    const copied = await crashAfterCreate(setup);
    await setup.cli.mutateRemote(state => {
      const last = state.accounts.A.docs.at(-1)!;
      state.accounts.A.docs.push({ ...last, id: 'doc-copy' });
    });
    host = setup.open(true);
    expect(await host.writer.recover()).toEqual([{ state: 'pending_confirmation', attemptId: copied.attemptId, reason: 'multiple_hits' }]);
    expect(await host.writer.confirm(copied.attemptId, { kind: 'adopt', remoteId: 'doc-copy' }, setup.auth.manual)).toEqual({ state: 'settled' });
    expect(host.store.cliArtifactSave(id, setup.accounts.A.key, ARTIFACT)).toMatchObject({ id: 'doc-copy', rev: 1 });
    // Three crashed creates and no automatic rewrite: every remote object came from a dispatched attempt or the owner.
    expect(await setup.writes()).toBe(3);
  });

  it('reads back only under the attempt account: another account writes its own copy and the original settles after switching back', async () => {
    const setup = await rig(id);
    const attempt = await crashAfterCreate(setup);

    await setup.cli.setState({ activeAccount: 'B' });
    const host = setup.open(true);
    expect(await host.writer.recover()).toEqual([{ state: 'pending_confirmation', attemptId: attempt.attemptId, reason: 'account_changed' }]);
    expect(await host.writer.confirm(attempt.attemptId, { kind: 'discard' }, setup.auth.manual)).toEqual({ state: 'rejected', reason: 'account_changed' });

    // Account B is its own operation: it creates once on B and never touches A's object.
    expect(await host.writer.save(doc(1), setup.auth.bot)).toMatchObject({ state: 'settled', reused: false });
    expect(await setup.docs('B')).toHaveLength(1);
    expect(await setup.docs('A')).toHaveLength(1);

    await setup.cli.setState({ activeAccount: null });
    expect(await host.writer.save(doc(1), setup.auth.bot)).toEqual({ state: 'skipped', reason: 'not_connected' });

    await setup.cli.setState({ activeAccount: 'A' });
    expect(await host.writer.save(doc(1), setup.auth.bot)).toMatchObject({ state: 'settled', attemptId: attempt.attemptId, reused: true });
    expect(await setup.docs('A')).toHaveLength(1);
    expect(await setup.writes()).toBe(2);
  });

  it('revoking the Bot switch or Routine grant stops new writes but never turns an unknown attempt into a failure', async () => {
    const setup = await rig(id);
    const attempt = await crashAfterCreate(setup);
    const host = setup.open(true);

    setup.flags.routine = false;
    expect(await host.writer.save(doc(1), setup.auth.routine)).toEqual({ state: 'skipped', reason: 'not_authorized' });
    setup.flags.bot = false;
    expect(await host.writer.save(doc(1), setup.auth.bot)).toEqual({ state: 'skipped', reason: 'not_authorized' });
    expect(host.ledger.get(attempt.attemptId)).toMatchObject({ state: 'unknown' });

    // Read-back records a fact and writes nothing, so it does not need the revoked grant.
    expect(await host.writer.recover()).toEqual([expect.objectContaining({ state: 'settled', attemptId: attempt.attemptId })]);
    expect(await setup.writes()).toBe(1);
  });

  it('holds an asynchronously incomplete create until the vendor commit finishes, and a failed listing until it can list', async () => {
    const setup = await rig(id);
    const host = setup.open();

    await setup.cli.setHooks({ writeIncomplete: true });
    const incomplete = pending(await host.writer.save(doc(1), setup.auth.bot));
    expect(incomplete.reason).toBe('async_incomplete');
    await setup.cli.setHooks({ failList: true });
    expect(await host.writer.save(doc(1), setup.auth.bot)).toMatchObject({ state: 'pending_confirmation', reason: 'readback_failed' });

    await setup.cli.setHooks({});
    await setup.cli.mutateRemote(state => { state.accounts.A.docs = state.accounts.A.docs.map(entry => ({ ...entry, complete: true })); });
    expect(await host.writer.save(doc(1), setup.auth.bot)).toMatchObject({ state: 'settled', attemptId: incomplete.attemptId, reused: true });
    expect(await setup.docs()).toHaveLength(1);
    expect(await setup.writes()).toBe(1);
  });

  it('an unknown update stays pending with zero automatic rewrites until the owner adopts it', async () => {
    const setup = await rig(id, { timeoutMs: 1_500 });
    const host = setup.open();
    await host.writer.save(doc(1), setup.auth.bot);
    const remoteId = (await setup.docs())[0]!.id;

    await setup.cli.setHooks({ writeThenHang: true });
    const update = pending(await host.writer.save(doc(2), setup.auth.bot));
    expect(update.reason).toBe('update_unverifiable');
    await setup.cli.setHooks({});
    expect(await host.writer.save(doc(3), setup.auth.bot)).toMatchObject({ state: 'pending_confirmation', attemptId: update.attemptId });
    expect((await setup.docs())[0]).toMatchObject({ updates: 1, content: '## Summary\n\nRevision 2.' });
    expect(host.store.cliArtifactSave(id, setup.accounts.A.key, ARTIFACT)).toMatchObject({ rev: 1 });

    expect(await host.writer.confirm(update.attemptId, { kind: 'adopt', remoteId }, setup.auth.manual)).toEqual({ state: 'settled' });
    expect(await host.writer.save(doc(3), setup.auth.bot)).toMatchObject({ state: 'settled', remoteId, rev: 3 });
    expect((await setup.docs())[0]).toMatchObject({ creates: 1, updates: 2 });
  });

  it('uploads follow the same rules: a crashed upload settles by marker, a failed replace stays pending', async () => {
    const setup = await rig(id);
    const format = id === 'feishu' ? 'html' : 'pdf';
    const content = format === 'html' ? '<!doctype html><p>Q4</p>' : Buffer.from('%PDF-1.4\n%%EOF').toString('base64');
    const upload = (rev: number): CliSaveParams => ({ artifactId: 'bot1/r1', format, title: 'Weekly Close', content, rev });

    const first = setup.open();
    setup.crashNextReceipt();
    await expect(first.writer.save(upload(1), setup.auth.manual)).rejects.toBeInstanceOf(SimulatedCrash);
    first.close();
    const host = setup.open(true);
    const [recovered] = await host.writer.recover();
    const [file] = await setup.files();
    expect(file!.name).toMatch(/^Weekly Close · [0-9a-f]{8}\.(html|pdf)$/);
    expect(recovered).toMatchObject({ state: 'settled', remoteId: file!.id });

    await setup.cli.setHooks({ writeThenFail: true });
    expect(await host.writer.save(upload(2), setup.auth.manual)).toMatchObject({ state: 'pending_confirmation', reason: 'update_unverifiable' });
    await setup.cli.setHooks({});
    expect(await host.writer.save(upload(3), setup.auth.manual)).toMatchObject({ state: 'pending_confirmation' });
    expect(await setup.files()).toEqual([expect.objectContaining({ id: file!.id, uploads: 2 })]);
  });

  it('concurrent triggers create once: one writer serializes manual and Bot; a second Host on the same ledger sees the in-flight row', async () => {
    const setup = await rig(id);
    const host = setup.open();
    await setup.cli.setHooks({ delayMs: 150 });

    const [manual, bot] = await Promise.all([host.writer.save(doc(1), setup.auth.manual), host.writer.save(doc(1), setup.auth.bot)]);
    expect(manual).toMatchObject({ state: 'settled', reused: false });
    expect(bot).toMatchObject({ state: 'settled', reused: true });
    expect(await setup.docs()).toHaveLength(1);

    const other = setup.open();
    const second = { ...doc(1), artifactId: 'bot1/r2' };
    const running = host.writer.save(second, setup.auth.bot);
    await expect.poll(() => host.ledger.all().some(row => row.target.artifactId === 'bot1/r2' && row.state === 'in_flight'), { timeout: 5_000 }).toBe(true);
    expect(await other.writer.save(second, setup.auth.manual)).toEqual({ state: 'skipped', reason: 'attempt_in_flight' });
    expect(await running).toMatchObject({ state: 'settled' });
    expect(await setup.docs()).toHaveLength(2);
    expect(await setup.writes()).toBe(2);
  });
});
