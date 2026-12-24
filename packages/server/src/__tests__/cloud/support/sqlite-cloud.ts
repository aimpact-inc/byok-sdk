import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Clock, CoreStores } from '@byok-sdk/core';
import {
  CLOUD_CAPABILITIES, capabilityDeclarationForPorts, createByokCloud, createHmacTokenSigner, createInProcessMailboxWake,
  createWebCrypto, declares, type BlobContentProxy, type ByokCloud, type ByokCloudOptions, type CloudCrypto, type CloudStores,
} from '@byok-sdk/cloud';
import { afterAll } from 'vitest';
import { createSqliteEmbeddedStores, type SqliteEmbeddedStores } from '../../../stores/sqlite/index';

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
}

// A composition holds its file exclusively and many suites share one across
// cases, so every file of a suite closes and goes when the suite ends.
let directory: string | undefined;
const open: (() => Promise<void>)[] = [];
afterAll(async () => {
  await Promise.all(open.splice(0).map((close) => close()));
  if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

/** The stores of a SQLite Host, in a database file of their own. */
export function createSqliteStores(clock: Clock, crypto: CloudCrypto = createWebCrypto()): SqliteEmbeddedStores {
  directory ??= mkdtempSync(join(tmpdir(), 'byok-cloud-'));
  const composition = createSqliteEmbeddedStores({ path: join(directory, `${open.length}.sqlite`) }, { clock, crypto });
  open.push(composition.close);
  return composition;
}

/** A `ByokCloud` over {@link createSqliteStores}. */
export function createSqliteByokCloud(options: SqliteByokCloudOptions = {}): SqliteByokCloud {
  const clock = options.clock ?? { now: () => new Date() };
  const crypto = options.crypto ?? createWebCrypto();
  const composition = createSqliteStores(clock, crypto);
  const { core, cloud: stores, blobContentProxy } = composition;
  const proofReceiptRetention = { authority: composition.proofReceiptAuthority };
  const mailboxWake = options.mailboxWake ?? createInProcessMailboxWake();
  const capabilities = options.capabilities ?? capabilityDeclarationForPorts({ ...options, blobContentProxy, cloud: stores });
  const cloud = createByokCloud({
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
  return { cloud, core, stores, blobContentProxy, proofReceiptRetention, clock, crypto, mailboxWake };
}
