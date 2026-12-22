import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  compilePluginProfile, CompositionGenerationPublisher, PluginSnapshotStoreError, pluginSnapshotStoreParticipant,
  verifyPluginSnapshotDirectory, type CompiledPluginProfile, type CompositionGenerationParticipant,
  type PluginBundleSnapshot, type PreparedGenerationChange,
} from '../plugin-profile/index.js';
import { copyBundle, grantFor, policyFor, snapshotOf, tempRoot, type TempRoot } from './plugin-profile-support.js';

const RENEWALS = 'local.creator.contract-renewals';

let tmp: TempRoot;
beforeEach(() => {
  tmp = tempRoot();
});
afterEach(() => {
  tmp.cleanup();
});

async function renewals(edit?: (manifest: Record<string, any>) => void): Promise<PluginBundleSnapshot> {
  return snapshotOf(copyBundle('contract-renewals', tmp.root, edit), 'local-creator');
}

function compile(snapshots: readonly PluginBundleSnapshot[], revision = 'revision-1'): CompiledPluginProfile {
  const result = compilePluginProfile(
    snapshots.map(snapshot => ({ snapshot, approvalGrant: grantFor(snapshot, { approvalRevision: revision }), priority: 0 })),
    policyFor(tmp.root),
  );
  if (!result.ok) throw new Error(`compile failed: ${JSON.stringify(result.issues)}`);
  return result.profile;
}

/** A participant that records what happens to it. */
function recorder(name: string, faults: { prepare?: boolean; commit?: boolean; rollback?: boolean } = {}) {
  const events: string[] = [];
  const participant: CompositionGenerationParticipant = {
    name,
    async prepare(next, previous) {
      events.push(`prepare ${next.sequence} after ${previous?.sequence ?? 'none'}`);
      if (faults.prepare) throw new Error(`${name} cannot prepare`);
      const change: PreparedGenerationChange = {
        async commit() {
          events.push(`commit ${next.sequence}`);
          if (faults.commit) throw new Error(`${name} cannot commit`);
        },
        async rollback() {
          events.push(`rollback ${next.sequence}`);
          if (faults.rollback) throw new Error(`${name} cannot roll back`);
        },
        async discard() {
          events.push(`discard ${next.sequence}`);
        },
      };
      return change;
    },
  };
  return { participant, events };
}

describe('CompositionGenerationPublisher', () => {
  it('writes each snapshot to the content-addressed store the compiled Skills point at', async () => {
    const snapshot = await renewals();
    const profile = compile([snapshot]);
    const publisher = new CompositionGenerationPublisher([pluginSnapshotStoreParticipant()]);
    expect(publisher.current).toBeUndefined();
    expect(() => publisher.acquire()).toThrow();

    const result = await publisher.publish(profile);
    expect(result).toMatchObject({ ok: true, generation: { sequence: 1 } });
    const directory = path.join(profile.snapshotStoreRoot, snapshot.contentDigest);
    expect(await verifyPluginSnapshotDirectory(directory, snapshot.contentDigest)).toBe(true);
    const skill = profile.daemonSkills[`${RENEWALS}.renewal-summary`];
    expect(skill !== undefined && 'path' in skill && existsSync(skill.path)).toBe(true);
    expect(readdirSync(profile.snapshotStoreRoot)).toEqual([snapshot.contentDigest]);

    // Publishing the same bytes again reuses the stored folder after checking it.
    expect(await publisher.publish(profile)).toMatchObject({ ok: true, generation: { sequence: 2 } });
  });

  it('refuses a profile whose snapshot bytes changed after compile, before preparing anything', async () => {
    const snapshot = await renewals();
    const profile = compile([snapshot]);
    const { participant, events } = recorder('registry');
    const publisher = new CompositionGenerationPublisher([participant]);
    const bytes = snapshot.files[0]!.bytes;
    bytes[10] = bytes[10]! ^ 1;
    expect(await publisher.publish(profile)).toEqual({ ok: false, reason: 'snapshot-mismatch', pluginId: RENEWALS });
    expect(events).toEqual([]);
    expect(publisher.current).toBeUndefined();
  });

  it('keeps the previous generation when a stored snapshot no longer matches its digest', async () => {
    const snapshot = await renewals();
    const profile = compile([snapshot]);
    const { participant, events } = recorder('registry');
    const publisher = new CompositionGenerationPublisher([pluginSnapshotStoreParticipant(), participant]);
    const first = await publisher.publish(profile);
    expect(first.ok).toBe(true);

    writeFileSync(path.join(profile.snapshotStoreRoot, snapshot.contentDigest, 'skills', 'renewal-summary', 'SKILL.md'), 'tampered');
    const second = await publisher.publish(compile([snapshot], 'revision-2'));
    expect(second).toMatchObject({ ok: false, reason: 'prepare-failed', participant: 'plugin-snapshots' });
    if (!second.ok && second.reason === 'prepare-failed') expect(second.error).toBeInstanceOf(PluginSnapshotStoreError);
    expect(publisher.current?.sequence).toBe(1);
    expect(events).toEqual(['prepare 1 after none', 'commit 1']);
  });

  it('undoes every committed change when a later commit fails and keeps the previous generation usable', async () => {
    const before = await renewals();
    const after = await renewals(manifest => {
      manifest.version = '0.2.0';
    });
    const registry = recorder('registry');
    const slots = recorder('slots');
    let failSlots = false;
    const flaky: CompositionGenerationParticipant = {
      name: 'slots',
      async prepare(next, previous) {
        const change = await slots.participant.prepare(next, previous);
        return { ...change, commit: async () => {
          await change.commit();
          if (failSlots) throw new Error('slot registry is busy');
        } };
      },
    };
    const publisher = new CompositionGenerationPublisher([pluginSnapshotStoreParticipant(), registry.participant, flaky]);
    const first = await publisher.publish(compile([before]));
    if (!first.ok) throw new Error('first publish failed');
    const lease = publisher.acquire();
    const oldConnection = first.generation.profile.connectedToolsets[0]!.connectionId;

    failSlots = true;
    const candidate = compile([after]);
    const result = await publisher.publish(candidate);
    expect(result).toMatchObject({ ok: false, reason: 'commit-failed', participant: 'slots' });
    expect(registry.events).toEqual(['prepare 1 after none', 'commit 1', 'prepare 2 after 1', 'commit 2', 'rollback 2']);
    expect(publisher.current).toBe(first.generation);
    expect(lease.generation.connectionSignal(oldConnection)?.aborted).toBe(false);
    // The new bytes were removed again; the old ones stay.
    expect(readdirSync(candidate.snapshotStoreRoot)).toEqual([before.contentDigest]);
    lease.release();
    expect(first.generation.connectionSignal(oldConnection)?.aborted).toBe(false);

    failSlots = false;
    expect(await publisher.publish(candidate)).toMatchObject({ ok: true, generation: { sequence: 2 } });
  });

  it('reports a rollback that failed', async () => {
    const snapshot = await renewals();
    const stuck = recorder('registry', { rollback: true });
    const broken = recorder('slots', { commit: true });
    const publisher = new CompositionGenerationPublisher([stuck.participant, broken.participant]);
    const result = await publisher.publish(compile([snapshot]));
    expect(result).toMatchObject({ ok: false, reason: 'rollback-failed', participant: 'registry' });
    expect(publisher.current).toBeUndefined();
  });

  it('discards prepared changes when a later participant cannot prepare', async () => {
    const snapshot = await renewals();
    const first = recorder('registry');
    const second = recorder('slots', { prepare: true });
    const publisher = new CompositionGenerationPublisher([pluginSnapshotStoreParticipant(), first.participant, second.participant]);
    const profile = compile([snapshot]);
    expect(await publisher.publish(profile)).toMatchObject({ ok: false, reason: 'prepare-failed', participant: 'slots' });
    expect(first.events).toEqual(['prepare 1 after none', 'discard 1']);
    expect(existsSync(path.join(profile.snapshotStoreRoot, snapshot.contentDigest))).toBe(false);
  });

  it('keeps a connection whose identity is unchanged, and retires a replaced one when its last task ends', async () => {
    const before = await renewals();
    const after = await renewals(manifest => {
      manifest.description = 'Lists contracts due for renewal, now with a clearer summary.';
    });
    const publisher = new CompositionGenerationPublisher([]);
    const first = await publisher.publish(compile([before]));
    if (!first.ok) throw new Error('first publish failed');
    const id = first.generation.profile.connectedToolsets[0]!.connectionId;
    const signal = first.generation.connectionSignal(id)!;

    const same = await publisher.publish(compile([before]));
    if (!same.ok) throw new Error('second publish failed');
    expect(same.generation.connectionSignal(id)).toBe(signal);
    expect(signal.aborted).toBe(false);

    const lease = publisher.acquire();
    const upgraded = await publisher.publish(compile([after]));
    if (!upgraded.ok) throw new Error('upgrade failed');
    const newId = upgraded.generation.profile.connectedToolsets[0]!.connectionId;
    expect(newId).not.toBe(id);
    expect(signal.aborted).toBe(false);
    lease.release();
    expect(signal.aborted).toBe(true);
    expect(upgraded.generation.connectionSignal(newId)?.aborted).toBe(false);
  });

  it('keeps a shared connection while any leased retiring generation still uses it', async () => {
    const snapshot = await renewals();
    const publisher = new CompositionGenerationPublisher([]);
    const first = await publisher.publish(compile([snapshot]));
    if (!first.ok) throw new Error('first publish failed');
    const id = first.generation.profile.connectedToolsets[0]!.connectionId;
    const firstLease = publisher.acquire();
    const second = await publisher.publish(compile([snapshot]));
    if (!second.ok) throw new Error('second publish failed');
    const signal = second.generation.connectionSignal(id)!;
    expect(first.generation.connectionSignal(id)).toBe(signal);
    const secondLease = publisher.acquire();

    expect(await publisher.publish(compile([]))).toMatchObject({ ok: true, generation: { sequence: 3 } });
    firstLease.release();
    expect(signal.aborted).toBe(false);
    secondLease.release();
    expect(signal.aborted).toBe(true);
  });

  it('aborts a revoked plugin at once, even while a task holds the old generation', async () => {
    const snapshot = await renewals();
    const publisher = new CompositionGenerationPublisher([]);
    const first = await publisher.publish(compile([snapshot]));
    if (!first.ok) throw new Error('first publish failed');
    const id = first.generation.profile.connectedToolsets[0]!.connectionId;
    const lease = publisher.acquire();

    expect(publisher.revoke(RENEWALS)).toEqual([id]);
    expect(lease.generation.connectionSignal(id)?.aborted).toBe(true);
    expect(publisher.revoke(RENEWALS)).toEqual([]);
    expect(await publisher.publish(compile([snapshot]))).toEqual({
      ok: false, reason: 'connection-revoked', pluginId: RENEWALS, connectionId: id,
    });

    expect(await publisher.publish(compile([]))).toMatchObject({ ok: true, generation: { sequence: 2 } });
    // A new approval opens a new connection; the revoked one never comes back.
    const reapproved = await publisher.publish(compile([snapshot], 'revision-2'));
    if (!reapproved.ok) throw new Error('re-approval publish failed');
    const newId = reapproved.generation.profile.connectedToolsets[0]!.connectionId;
    expect(newId).not.toBe(id);
    expect(reapproved.generation.connectionSignal(newId)?.aborted).toBe(false);
    lease.release();
    lease.release();
  });

  it.each(['commits', 'fails'] as const)(
    'aborts a revoked plugin before a publish that is still committing %s',
    async (outcome) => {
      const snapshot = await renewals();
      let entered!: () => void;
      const committing = new Promise<void>(resolve => {
        entered = resolve;
      });
      let finish!: () => void;
      const gate = new Promise<void>(resolve => {
        finish = resolve;
      });
      const slow: CompositionGenerationParticipant = {
        name: 'slots',
        async prepare(next) {
          return {
            commit: async () => {
              if (next.sequence === 1) return;
              entered();
              await gate;
              if (outcome === 'fails') throw new Error('slots cannot commit');
            },
            rollback: async () => {},
            discard: async () => {},
          };
        },
      };
      const publisher = new CompositionGenerationPublisher([slow]);
      const first = await publisher.publish(compile([snapshot]));
      if (!first.ok) throw new Error('first publish failed');
      const oldId = first.generation.profile.connectedToolsets[0]!.connectionId;
      const oldSignal = first.generation.connectionSignal(oldId)!;

      // An upgrade with a new approval is committing when the person revokes the plugin.
      const upgrade = publisher.publish(compile([snapshot], 'revision-2'));
      await committing;
      const closed = publisher.revoke(RENEWALS);
      expect(oldSignal.aborted).toBe(true);
      expect(closed).toHaveLength(2);
      expect(closed).toContain(oldId);
      const candidateId = closed.find(id => id !== oldId)!;

      finish();
      const result = await upgrade;
      if (outcome === 'commits') {
        if (!result.ok) throw new Error('upgrade failed');
        expect(result.generation.connectionSignal(candidateId)?.aborted).toBe(true);
      } else {
        expect(result).toMatchObject({ ok: false, reason: 'commit-failed', participant: 'slots' });
        expect(publisher.current).toBe(first.generation);
      }
      // Whichever generation is current, the connection a new task gets is closed.
      const lease = publisher.acquire();
      expect(lease.generation.connectionSignal(outcome === 'commits' ? candidateId : oldId)?.aborted).toBe(true);
      lease.release();
      for (const [revision, connectionId] of [['revision-1', oldId], ['revision-2', candidateId]] as const) {
        expect(await publisher.publish(compile([snapshot], revision))).toEqual({
          ok: false, reason: 'connection-revoked', pluginId: RENEWALS, connectionId,
        });
      }
    },
  );

  it('publishes one generation at a time', async () => {
    const snapshot = await renewals();
    const order: string[] = [];
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => {
      unblock = resolve;
    });
    const slow: CompositionGenerationParticipant = {
      name: 'slow',
      async prepare(next) {
        order.push(`prepare ${next.sequence}`);
        if (next.sequence === 1) await gate;
        return { commit: async () => {
          order.push(`commit ${next.sequence}`);
        }, rollback: async () => {}, discard: async () => {} };
      },
    };
    const publisher = new CompositionGenerationPublisher([slow]);
    const first = publisher.publish(compile([snapshot]));
    const second = publisher.publish(compile([snapshot], 'revision-2'));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(order).toEqual(['prepare 1']);
    unblock();
    expect(await first).toMatchObject({ ok: true, generation: { sequence: 1 } });
    expect(await second).toMatchObject({ ok: true, generation: { sequence: 2 } });
    expect(order).toEqual(['prepare 1', 'commit 1', 'prepare 2', 'commit 2']);
  });

  it('requires unique participant names', () => {
    const { participant } = recorder('registry');
    expect(() => new CompositionGenerationPublisher([participant, participant])).toThrow(TypeError);
  });
});
