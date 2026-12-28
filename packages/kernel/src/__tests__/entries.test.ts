import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';

const dist = new URL('../../dist/', import.meta.url);

// Each entry with its own copy of the class would make `isCoreError` false for the errors of the other entries.
it.skipIf(!existsSync(new URL('internal.js', dist)))('the built entries share one ByokCoreError', async () => {
  const { isCoreError } = await import(new URL('index.js', dist).href) as typeof import('../index');
  const { assertCanonicalTimestamp, deserializeRun } = await import(new URL('internal.js', dist).href) as typeof import('../internal');
  const caught = (run: () => unknown): unknown => { try { run(); } catch (error) { return error; } return undefined; };
  expect(isCoreError(caught(() => assertCanonicalTimestamp('yesterday', 'at')), 'timestamp_not_canonical')).toBe(true);
  expect(isCoreError(caught(() => deserializeRun(JSON.stringify({ submission: { id: '', home: { access: 'writer' } } }))), 'id_invalid')).toBe(true);
});
