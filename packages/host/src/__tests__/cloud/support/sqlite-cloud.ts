import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Clock } from '@byok-sdk/store';
import type { CloudCrypto } from '@byok-sdk/store';
import { createWebCrypto } from '../../../auth/web-crypto.js';
import { afterAll } from 'vitest';
import { openSqliteApp, type SqliteApp, type SqliteAppOptions } from './open-sqlite-app';
import { openSqliteByokCloud, openSqliteStores, type SqliteByokCloud, type SqliteByokCloudOptions } from './open-sqlite-cloud';

export type { SqliteApp, SqliteAppOptions } from './open-sqlite-app';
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
export function createSqliteStores(clock: Clock, crypto: CloudCrypto = createWebCrypto()): ReturnType<typeof openSqliteStores> {
  return tracked((path) => openSqliteStores(path, { clock, crypto }));
}

/** {@link openSqliteByokCloud} in a database file of its own. */
export function createSqliteByokCloud(options: SqliteByokCloudOptions = {}): SqliteByokCloud {
  return tracked((path) => openSqliteByokCloud(path, options));
}

/** {@link openSqliteApp} in a database file of its own. */
export function createSqliteApp(options: SqliteAppOptions = {}): SqliteApp {
  return tracked((path) => openSqliteApp(path, options));
}
