import type { Clock, CoreStores } from '@byok-sdk/core';
import {
  CLOUD_CAPABILITIES, capabilityDeclarationForPorts, createByokCloud, createHmacTokenSigner, createInProcessMailboxWake,
  createWebCrypto, declares, type BlobContentProxy, type ByokCloud, type ByokCloudOptions, type CloudStores,
} from '@byok-sdk/cloud';
import { createSqliteEmbeddedStores } from '../../../stores/sqlite/index';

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

/**
 * A multi-tenant `ByokCloud` over the stores of a SQLite Host, in the file at
 * `path`. The release smokes bundle this module next to the installed packages,
 * so it imports only their public entries and no test runner.
 */
export function openSqliteByokCloud(path: string, options: SqliteByokCloudOptions = {}): SqliteByokCloud {
  const clock = options.clock ?? { now: () => new Date() };
  const crypto = options.crypto ?? createWebCrypto();
  const { core, cloud: stores, blobContentProxy, proofReceiptAuthority, close } = createSqliteEmbeddedStores({ path }, { clock, crypto });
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
