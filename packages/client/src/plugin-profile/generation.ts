import { randomUUID } from 'node:crypto';
import { promises as fsp, type Dirent } from 'node:fs';
import path from 'node:path';
import { pluginSnapshotDigest, pluginSnapshotIntact, type PluginBundleSnapshot, type PluginSnapshotFile } from './snapshot.js';
import type { CompiledPluginProfile } from './types.js';

/**
 * One published Profile. Tasks pin the generation they started on with
 * {@link CompositionGenerationPublisher.acquire}, so a switch never changes
 * the declarations, Skills or connections under a running task.
 */
export interface CompositionGeneration {
  readonly sequence: number;
  readonly profile: CompiledPluginProfile;
  /**
   * The signal behind one connection. It aborts when its plugin is revoked,
   * or when the last task on a generation that dropped it finishes.
   */
  connectionSignal(connectionId: string): AbortSignal | undefined;
}

/** One subsystem's staged change. `commit` must either apply the whole change or leave none of it. */
export interface PreparedGenerationChange {
  commit(): Promise<void>;
  /** Undo a committed change and restore the previous generation's state. */
  rollback(): Promise<void>;
  /** Release a change that was prepared but never committed. */
  discard(): Promise<void>;
}

/** A subsystem that switches with the generation: a registry, the daemon's Skills, slots, routines. */
export interface CompositionGenerationParticipant {
  readonly name: string;
  prepare(next: CompositionGeneration, previous: CompositionGeneration | undefined): Promise<PreparedGenerationChange>;
}

export interface CompositionGenerationLease {
  readonly generation: CompositionGeneration;
  release(): void;
}

export type PublishGenerationResult =
  | { readonly ok: true; readonly generation: CompositionGeneration }
  /** A snapshot's bytes changed after compile. Nothing was prepared. */
  | { readonly ok: false; readonly reason: 'snapshot-mismatch'; readonly pluginId: string }
  /** Every prepared or committed change was undone; the previous generation is still current. */
  | { readonly ok: false; readonly reason: 'prepare-failed' | 'commit-failed'; readonly participant: string; readonly error: unknown }
  /**
   * A commit failed and undoing an earlier one failed too. The previous
   * generation is still current, but `participant` may not match it.
   */
  | { readonly ok: false; readonly reason: 'rollback-failed'; readonly participant: string; readonly error: unknown };

class Generation implements CompositionGeneration {
  leases = 0;
  constructor(
    readonly sequence: number,
    readonly profile: CompiledPluginProfile,
    readonly controllers: ReadonlyMap<string, AbortController>,
  ) {}

  connectionSignal(connectionId: string): AbortSignal | undefined {
    return this.controllers.get(connectionId)?.signal;
  }
}

/** Raised by {@link pluginSnapshotStoreParticipant} when stored bytes no longer match their digest. */
export class PluginSnapshotStoreError extends Error {
  constructor(readonly code: 'manifest_snapshot_mismatch', message: string) {
    super(message);
    this.name = 'PluginSnapshotStoreError';
  }
}

/**
 * Publishes compiled Profiles as whole generations. A publish checks every
 * snapshot again, prepares every participant, then commits them in order. If
 * any step fails, the changes already made are undone and the previous
 * generation stays current. Publishes run one at a time.
 *
 * Connections: a toolset whose connection ID is unchanged keeps its signal. A
 * dropped connection aborts once the last task on the old generation
 * releases it, or at once when its plugin is in `revokedPluginIds`.
 */
export class CompositionGenerationPublisher {
  readonly #participants: readonly CompositionGenerationParticipant[];
  #current: Generation | undefined;
  #sequence = 0;
  #queue: Promise<unknown> = Promise.resolve();
  readonly #retiring = new Set<Generation>();

  constructor(participants: readonly CompositionGenerationParticipant[]) {
    const names = participants.map(participant => participant.name);
    if (new Set(names).size !== names.length) throw new TypeError('participant names must be unique');
    this.#participants = Object.freeze([...participants]);
  }

  get current(): CompositionGeneration | undefined {
    return this.#current;
  }

  /** Pin the current generation for one task. */
  acquire(): CompositionGenerationLease {
    const generation = this.#current;
    if (generation === undefined) throw new Error('no plugin generation has been published');
    generation.leases += 1;
    let released = false;
    return {
      generation,
      release: () => {
        if (released) return;
        released = true;
        generation.leases -= 1;
        this.#sweep();
      },
    };
  }

  publish(
    profile: CompiledPluginProfile,
    options: { readonly revokedPluginIds?: readonly string[] } = {},
  ): Promise<PublishGenerationResult> {
    const run = this.#queue.then(() => this.#publish(profile, new Set(options.revokedPluginIds ?? [])));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #publish(profile: CompiledPluginProfile, revoked: ReadonlySet<string>): Promise<PublishGenerationResult> {
    for (const toolset of profile.connectedToolsets) {
      if (revoked.has(toolset.pluginId)) throw new TypeError(`revoked plugin ${toolset.pluginId} is still in the profile`);
    }
    for (const snapshot of profile.snapshots) {
      if (!pluginSnapshotIntact(snapshot)) return { ok: false, reason: 'snapshot-mismatch', pluginId: snapshot.pluginId };
    }
    const previous = this.#current;
    const controllers = new Map<string, AbortController>();
    for (const toolset of profile.connectedToolsets) {
      controllers.set(toolset.connectionId, previous?.controllers.get(toolset.connectionId) ?? new AbortController());
    }
    const candidate = new Generation(this.#sequence + 1, Object.freeze(profile), controllers);
    const abortNew = () => {
      for (const [id, controller] of controllers) {
        if (previous?.controllers.get(id) !== controller) controller.abort(new Error('plugin generation was not published'));
      }
    };

    const prepared: { readonly name: string; readonly change: PreparedGenerationChange }[] = [];
    for (const participant of this.#participants) {
      try {
        prepared.push({ name: participant.name, change: await participant.prepare(candidate, previous) });
      } catch (error) {
        await discardAll(prepared);
        abortNew();
        return { ok: false, reason: 'prepare-failed', participant: participant.name, error };
      }
    }
    for (let index = 0; index < prepared.length; index++) {
      try {
        await prepared[index]!.change.commit();
      } catch (error) {
        await discardAll(prepared.slice(index));
        for (let back = index - 1; back >= 0; back--) {
          try {
            await prepared[back]!.change.rollback();
          } catch (rollbackError) {
            abortNew();
            return { ok: false, reason: 'rollback-failed', participant: prepared[back]!.name, error: rollbackError };
          }
        }
        abortNew();
        return { ok: false, reason: 'commit-failed', participant: prepared[index]!.name, error };
      }
    }

    this.#sequence = candidate.sequence;
    this.#current = candidate;
    if (previous !== undefined) this.#retiring.add(previous);
    // Revocation does not wait for running tasks: abort every older connection of a revoked plugin now.
    for (const generation of this.#retiring) {
      for (const toolset of generation.profile.connectedToolsets) {
        const controller = generation.controllers.get(toolset.connectionId)!;
        if (revoked.has(toolset.pluginId) && controllers.get(toolset.connectionId) !== controller) {
          controller.abort(new Error(`plugin ${toolset.pluginId} was revoked`));
        }
      }
    }
    this.#sweep();
    return { ok: true, generation: candidate };
  }

  /** Abort the dropped connections of every retired generation no task holds any more. */
  #sweep(): void {
    for (const generation of this.#retiring) {
      if (generation.leases > 0) continue;
      for (const [id, controller] of generation.controllers) {
        if (this.#current?.controllers.get(id) !== controller) controller.abort(new Error('plugin connection retired'));
      }
      this.#retiring.delete(generation);
    }
  }
}

async function discardAll(prepared: readonly { readonly change: PreparedGenerationChange }[]): Promise<void> {
  for (const { change } of prepared) {
    try {
      await change.discard();
    } catch {
      // A discard only releases staged state; the generation switch is already refused.
    }
  }
}

async function readSnapshotDirectory(directory: string): Promise<PluginSnapshotFile[] | undefined> {
  const files: PluginSnapshotFile[] = [];
  const walk = async (absolute: string, prefix: string): Promise<boolean> => {
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(absolute, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const child = path.join(absolute, entry.name);
      if (entry.isDirectory()) {
        if (!await walk(child, relative)) return false;
      } else if (entry.isFile()) {
        files.push({ path: relative, bytes: new Uint8Array(await fsp.readFile(child)) });
      } else {
        return false;
      }
    }
    return true;
  };
  return await walk(directory, '') ? files : undefined;
}

/** Whether a stored snapshot folder holds exactly the bytes of `contentDigest`. Run it again before launching from the folder. */
export async function verifyPluginSnapshotDirectory(directory: string, contentDigest: string): Promise<boolean> {
  const files = await readSnapshotDirectory(directory);
  return files !== undefined && pluginSnapshotDigest(files) === contentDigest;
}

async function writeSnapshot(directory: string, snapshot: PluginBundleSnapshot): Promise<void> {
  await fsp.mkdir(directory, { recursive: false });
  for (const file of snapshot.files) {
    const target = path.join(directory, ...file.path.split('/'));
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, file.bytes, { flag: 'wx' });
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await fsp.lstat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes each snapshot of the next generation to
 * `<snapshotStoreRoot>/<contentDigest>/`, the paths compiled Skills point at.
 * Folders are content-addressed and written once, through a temporary folder
 * and a rename. A folder that already exists is read back and must match its
 * digest, or the publish fails. Folders this publish created are removed if
 * the publish does not complete.
 */
export function pluginSnapshotStoreParticipant(): CompositionGenerationParticipant {
  return {
    name: 'plugin-snapshots',
    async prepare(next) {
      const root = next.profile.snapshotStoreRoot;
      const created: string[] = [];
      const removeCreated = async () => {
        for (const directory of created.splice(0)) await fsp.rm(directory, { recursive: true, force: true });
      };
      try {
        await fsp.mkdir(root, { recursive: true });
        for (const snapshot of next.profile.snapshots) {
          const directory = path.join(root, snapshot.contentDigest);
          if (!await exists(directory)) {
            const staging = path.join(root, `.staging-${snapshot.contentDigest}-${randomUUID()}`);
            try {
              await writeSnapshot(staging, snapshot);
              await fsp.rename(staging, directory);
              created.push(directory);
              continue;
            } catch (error) {
              await fsp.rm(staging, { recursive: true, force: true });
              if (!await exists(directory)) throw error;
            }
          }
          if (!await verifyPluginSnapshotDirectory(directory, snapshot.contentDigest)) {
            throw new PluginSnapshotStoreError('manifest_snapshot_mismatch', `stored snapshot of ${snapshot.pluginId} no longer matches its digest`);
          }
        }
      } catch (error) {
        await removeCreated();
        throw error;
      }
      return {
        commit: async () => {},
        rollback: removeCreated,
        discard: removeCreated,
      };
    },
  };
}
