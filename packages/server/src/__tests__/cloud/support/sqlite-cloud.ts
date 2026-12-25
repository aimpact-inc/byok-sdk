import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Clock } from '@byok-sdk/core';
import { createWebCrypto, type CloudCrypto } from '@byok-sdk/cloud';
import { afterAll } from 'vitest';
import { createSqliteEmbeddedStores, type SqliteEmbeddedStores } from '../../../stores/sqlite/index';
import { openSqliteByokCloud, type SqliteByokCloud, type SqliteByokCloudOptions } from './open-sqlite-cloud';

export type { SqliteByokCloud, SqliteByokCloudOptions } from './open-sqlite-cloud';

// A composition holds its file exclusively and many suites share one across
// cases, so every file of a suite closes and goes when the suite ends.
let directory: string | undefined;
let files = 0;
const open: (() => Promise<void>)[] = [];
afterAll(async () => {
  await Promise.all(open.splice(0).map((close) => close()));
  if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

function tracked<T extends { close(): Promise<void> }>(create: (path: string) => T): T {
  directory ??= mkdtempSync(join(tmpdir(), 'byok-cloud-'));
  const opened = create(join(directory, `${files++}.sqlite`));
  open.push(() => opened.close());
  return opened;
}

/** The stores of a SQLite Host, in a database file of their own. */
export function createSqliteStores(clock: Clock, crypto: CloudCrypto = createWebCrypto()): SqliteEmbeddedStores {
  return tracked((path) => createSqliteEmbeddedStores({ path }, { clock, crypto }));
}

/** {@link openSqliteByokCloud} in a database file of its own. */
export function createSqliteByokCloud(options: SqliteByokCloudOptions = {}): SqliteByokCloud {
  return tracked((path) => openSqliteByokCloud(path, options));
}
