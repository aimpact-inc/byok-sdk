/**
 * The Host's binding record of its watch Worker (ADR-059 D5, D6): one JSON file beside the Host stores, mode 0600, written
 * atomically. It holds the inbox key, the Host's only Worker credential: it can read, ack, dry-run and read status, and
 * nothing else (D6). Every Cloudflare credential stays in the custody role (ADR-058 D7).
 */
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { isWatchId } from '@byok-sdk/watch-worker/contract';
import { isRecord } from '../settings/mcp-store.ts';
import { writeJsonAtomically } from '../settings/atomic-json.ts';

export const watchBindingFile = (hostStorageRoot: string): string => path.join(hostStorageRoot, 'host', 'watch-binding.json');

/** A connect that was asked for and has no receipt yet: a crash leaves it, and only a disconnect clears it. */
export interface PendingBinding {
  readonly state: 'connecting';
  readonly accountId: string;
  readonly bindingId: string;
}

/** A deployed binding. */
export interface ConnectedBinding {
  readonly state: 'connected';
  readonly accountId: string;
  readonly bindingId: string;
  /** The Worker's `https:` origin from the connect receipt. */
  readonly url: string;
  readonly scriptName: string;
  /** The DO generation the inbox reader accepts (D5). */
  readonly generation: number;
  readonly inboxKey: string;
  /** Data-source secrets the role wrote into this Worker. A new binding starts with none. */
  readonly secretsInWorker: readonly string[];
  /**
   * Ledger watches still to write to this hub (ADR-059 D5 step 4). After a template switch, an empty list means
   * the Host still needs to confirm resume. The field is absent after restoration finishes.
   */
  readonly restoring?: readonly string[];
}

export type WatchBinding = PendingBinding | ConnectedBinding;

export class WatchBindingDamagedError extends Error {
  constructor(file: string, reason: string, options?: { cause?: unknown }) {
    super(`Watch binding ${file} is damaged (${reason}); disconnect Cloudflare in Settings to clear it`, options);
    this.name = 'WatchBindingDamagedError';
  }
}

const KEY = /^[A-Za-z0-9_-]{43}$/;
const BINDING_ID = /^[a-z0-9]{8,32}$/;
const ACCOUNT = /^[0-9a-f]{32}$/;
const SECRET = /^[A-Z][A-Z0-9_]{0,63}$/;

function shape(value: unknown): WatchBinding {
  if (!isRecord(value) || value.schemaVersion !== 1) throw new Error('expected { schemaVersion: 1 }');
  const { accountId, bindingId } = value;
  if (typeof accountId !== 'string' || !ACCOUNT.test(accountId)) throw new Error('accountId');
  if (typeof bindingId !== 'string' || !BINDING_ID.test(bindingId)) throw new Error('bindingId');
  if (value.state === 'connecting') return { state: 'connecting', accountId, bindingId };
  if (value.state !== 'connected') throw new Error('state');
  const { url, scriptName, generation, inboxKey, secretsInWorker, restoring } = value;
  if (typeof url !== 'string' || !url.startsWith('https://')) throw new Error('url');
  if (typeof scriptName !== 'string' || !scriptName) throw new Error('scriptName');
  if (!Number.isSafeInteger(generation) || (generation as number) < 1) throw new Error('generation');
  if (typeof inboxKey !== 'string' || !KEY.test(inboxKey)) throw new Error('inboxKey');
  if (!Array.isArray(secretsInWorker) || !secretsInWorker.every(name => typeof name === 'string' && SECRET.test(name))) throw new Error('secretsInWorker');
  if (restoring !== undefined && (!Array.isArray(restoring) || !restoring.every(id => typeof id === 'string' && isWatchId(id)))) throw new Error('restoring');
  return {
    state: 'connected', accountId, bindingId, url, scriptName, generation: generation as number, inboxKey,
    secretsInWorker: [...secretsInWorker as string[]],
    ...(restoring === undefined ? {} : { restoring: [...restoring as string[]] }),
  };
}

export interface WatchBindingStore {
  readonly file: string;
  /** The record, or null when the Host has no binding. A damaged file throws {@link WatchBindingDamagedError}. */
  read(): Promise<WatchBinding | null>;
  write(binding: WatchBinding): Promise<void>;
  clear(): Promise<void>;
}

export function watchBindingStore(file: string): WatchBindingStore {
  return {
    file,
    async read() {
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
      try {
        return shape(JSON.parse(text));
      } catch (error) {
        throw new WatchBindingDamagedError(file, (error as Error).message, { cause: error });
      }
    },
    write: binding => writeJsonAtomically(file, { schemaVersion: 1, ...binding }),
    clear: () => rm(file, { force: true }),
  };
}
