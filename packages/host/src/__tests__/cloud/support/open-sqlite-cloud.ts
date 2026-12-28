import type { Clock, CoreStores } from '@byok-sdk/store';
import {
  type BlobContentProxy,
  type CloudCrypto,
  type CloudStores,
  createInProcessMailboxWake,
} from '@byok-sdk/store';
import { createHmacTokenSigner } from '../../../auth/tokens.js';
import { createWebCrypto } from '../../../auth/web-crypto.js';
import {
  CLOUD_CAPABILITIES,
  capabilityDeclarationForPorts,
  declares,
} from '../../../capabilities.js';
import { type ByokCloud, type ByokCloudOptions, createByokCloud } from '../../../cloud.js';
import { parseCanonicalTerminalReceipt } from '../../../terminal-result.js';
import {
  type SqliteEmbeddedStores,
  createSqliteEmbeddedStores,
} from '../../../../../store/src/stores/sqlite/index.js';

/** What the composition owns; everything else of {@link ByokCloudOptions} is the test's. */
type Composed = 'core' | 'cloud' | 'proofReceiptRetention' | 'blobContentProxy';

export type SqliteByokCloudOptions = Partial<Omit<ByokCloudOptions, Composed>>;

export interface SqliteByokCloud {
  readonly cloud: ByokCloud;
  readonly core: CoreStores;
  readonly stores: CloudStores;
  readonly blobContentProxy: BlobContentProxy;
  readonly proofReceiptRetention: ByokCloudOptions['proofReceiptRetention'];
  readonly clock: Clock;
  readonly crypto: NonNullable<ByokCloudOptions['crypto']>;
  readonly mailboxWake: ByokCloudOptions['mailboxWake'];
  close(): Promise<void>;
}

/** The stores of a SQLite Host in the file at `path`, with a rate limiter that admits everything. */
export function openSqliteStores(
  path: string,
  dependencies: { readonly clock: Clock; readonly crypto: CloudCrypto },
): SqliteEmbeddedStores & { readonly cloud: CloudStores } {
  const stores = createSqliteEmbeddedStores(
    { path },
    { ...dependencies, parseTerminalReceipt: parseCanonicalTerminalReceipt },
  );
  return { ...stores, cloud: { ...stores.cloud, rateLimiter: { consume: async () => ({ allowed: true }) } } };
}

/**
 * A multi-tenant `ByokCloud` over the stores of a SQLite Host, in the file at
 * `path`. The release smokes bundle this module next to the installed packages,
 * so it imports only their public entries and no test runner.
 */
export function openSqliteByokCloud(path: string, options: SqliteByokCloudOptions = {}): SqliteByokCloud {
  const clock = options.clock ?? { now: () => new Date() };
  const crypto = options.crypto ?? createWebCrypto();
  const { core, cloud: stores, blobContentProxy, proofReceiptAuthority, close } = openSqliteStores(path, { clock, crypto });
  const proofReceiptRetention = { authority: proofReceiptAuthority };
  const mailboxWake = options.mailboxWake ?? createInProcessMailboxWake();
  const capabilities = options.capabilities ?? capabilityDeclarationForPorts({ ...options, blobContentProxy, cloud: stores });
  const compose = () => createByokCloud({
    ...options,
    core,
    cloud: stores,
    proofReceiptRetention,
    ...(declares(capabilities, CLOUD_CAPABILITIES.blobsContentProxy) ? { blobContentProxy } : {}),
    clock,
    crypto,
    mailboxWake,
    capabilities,
    tokenSigner: options.tokenSigner ?? createHmacTokenSigner(globalThis.crypto.getRandomValues(new Uint8Array(32)), clock),
  });
  let cloud: ByokCloud;
  try {
    cloud = compose();
  } catch (error) {
    void close();
    throw error;
  }
  return { cloud, core, stores, blobContentProxy, proofReceiptRetention, clock, crypto, mailboxWake, close };
}
