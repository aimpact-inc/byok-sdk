import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { RUN_WITHOUT_ASKING_FILE } from '../../recovery/stores.ts';
import { writeJsonAtomically } from '../settings/atomic-json.ts';
import type { RunWithoutAsking } from './types.ts';

const SCHEMA_VERSION = 1;
const disk = z.strictObject({ schemaVersion: z.literal(SCHEMA_VERSION), enabled: z.boolean() });

export interface RunWithoutAskingStore {
  current(): RunWithoutAsking;
  /** Saves the owner's answer. It holds for the next task once it is saved. */
  set(enabled: boolean): Promise<void>;
  /** Calls `listener` after each saved answer. */
  subscribe(listener: () => void): () => void;
}

/**
 * The owner's answer to agents that run without asking, in a file of its own: `permissions.json` is read strictly by
 * released versions, which would stop at start on a new key. No file: not asked yet. A damaged file is a no.
 */
export async function openRunWithoutAsking(hostStorageRoot: string): Promise<RunWithoutAskingStore> {
  const file = path.join(hostStorageRoot, 'host', RUN_WITHOUT_ASKING_FILE);
  let current: RunWithoutAsking;
  try {
    current = disk.parse(JSON.parse(await readFile(file, 'utf8'))).enabled ? 'on' : 'off';
  } catch (error) {
    current = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unasked' : 'off';
  }
  const listeners = new Set<() => void>();
  let pending = Promise.resolve();
  return {
    current: () => current,
    set: enabled => {
      const work = pending.then(async () => {
        await writeJsonAtomically(file, { schemaVersion: SCHEMA_VERSION, enabled });
        current = enabled ? 'on' : 'off';
        for (const listener of listeners) listener();
      });
      pending = work.catch(() => {});
      return work;
    },
    subscribe: listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
