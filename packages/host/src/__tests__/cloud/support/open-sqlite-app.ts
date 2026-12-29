import type { BlobContentProxy, Clock, CloudCrypto, CloudStores, CoreStores } from '@byok-sdk/store';
import { App, type AppOptions } from '../../../app/app.js';
import { createHmacTokenSigner } from '../../../auth/tokens.js';
import { createWebCrypto } from '../../../auth/web-crypto.js';
import { CLOUD_CAPABILITIES, declares } from '../../../capabilities.js';
import { type Follower, Runs } from '../../../runs/runs.js';
import type { AgentMessageConsumers } from '../../../agent-message-disposition.js';
import { parseCanonicalTerminalReceipt } from '../../../terminal-result.js';
import { type SqliteEmbeddedStores, createSqliteEmbeddedStores } from '../../../../../store/src/stores/sqlite/index.js';

/** What the composition owns; everything else of {@link AppOptions} is the test's. */
export type SqliteAppOptions = Partial<Omit<AppOptions, 'core' | 'stores' | 'runs' | 'blobContentProxy' | 'proofReceiptRetention'>> & {
  readonly follower?: Follower;
  readonly agentMessage?: AgentMessageConsumers;
};

export interface SqliteApp {
  readonly app: App;
  readonly runs: Runs;
  readonly core: CoreStores;
  readonly stores: CloudStores;
  readonly blobContentProxy: BlobContentProxy;
  readonly proofReceiptRetention: AppOptions['proofReceiptRetention'];
  readonly clock: Clock;
  readonly crypto: CloudCrypto;
  close(): Promise<void>;
}

/** The stores of a SQLite Host in the file at `path`, with a rate limiter that admits everything. */
export function openSqliteStores(
  path: string,
  dependencies: { readonly clock: Clock; readonly crypto: CloudCrypto },
): SqliteEmbeddedStores & { readonly cloud: CloudStores } {
  const stores = createSqliteEmbeddedStores({ path }, { ...dependencies, parseTerminalReceipt: parseCanonicalTerminalReceipt });
  return { ...stores, cloud: { ...stores.cloud, rateLimiter: { consume: async () => ({ allowed: true }) } } };
}

/**
 * An `App` for many tenants over the stores of a SQLite Host, in the file at `path`. The release smokes
 * bundle this module next to the installed packages, so it imports only their public entries and no test
 * runner.
 */
export function openSqliteApp(path: string, options: SqliteAppOptions = {}): SqliteApp {
  const clock = options.clock ?? { now: () => new Date() };
  const crypto = options.crypto ?? createWebCrypto();
  const { runs: store, core, cloud: stores, blobContentProxy, proofReceiptAuthority, close } = openSqliteStores(path, { clock, crypto });
  const proofReceiptRetention = { authority: proofReceiptAuthority };
  const { follower, agentMessage, ...rest } = options;
  const runs = new Runs(store, {
    devices: stores.devices,
    drafts: stores.agentMessageDraft,
    board: core.board,
    ...(follower === undefined ? {} : { follower }),
    ...(agentMessage === undefined ? {} : { agentMessage }),
  });
  const { capabilities } = rest;
  try {
    const app = new App({
      tokenSigner: createHmacTokenSigner(globalThis.crypto.getRandomValues(new Uint8Array(32)), clock),
      ...rest,
      runs,
      core,
      stores,
      proofReceiptRetention,
      clock,
      crypto,
      ...(capabilities === undefined || declares(capabilities, CLOUD_CAPABILITIES.blobsContentProxy) ? { blobContentProxy } : {}),
    });
    return { app, runs, core, stores, blobContentProxy, proofReceiptRetention, clock, crypto, close };
  } catch (error) {
    void close();
    throw error;
  }
}
