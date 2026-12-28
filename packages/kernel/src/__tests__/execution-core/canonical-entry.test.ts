import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { canonical, hash, sha256Hex } from '../../execution-core/canonical.js';

/**
 * #884 / Stage E: `@byok-sdk/server/execution-core/canonical` must load in any
 * portable JS runtime (Workers without `nodejs_compat`, QuickJS, browsers) with
 * zero module imports: no Node builtins, no packages, no sibling modules.
 */
const ENTRY = new URL('../../execution-core/canonical.ts', import.meta.url);

function specifiers(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
  return [...code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)].map(match => match[1]!);
}

it('has zero module imports', () => {
  expect(specifiers(readFileSync(ENTRY, 'utf8'))).toEqual([]);
});

it('matches node:crypto SHA-256 across UTF-8 and block padding boundaries', () => {
  const vectors = [
    '',
    'abc',
    'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
    '中文测试 🚀 surrogate',
    ...[0, 1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000].map(n => 'a'.repeat(n)),
  ];
  for (const text of vectors) {
    const expected = createHash('sha256').update(text, 'utf8').digest('hex');
    expect(sha256Hex(text)).toBe(expected);
  }
  const obj = { b: [1, { z: '中文', a: true }], a: null, drop: undefined };
  expect(hash(obj)).toBe(createHash('sha256').update(canonical(obj), 'utf8').digest('hex'));
});

it('detects each import form it guards against', () => {
  expect(specifiers("import { a } from './ledger';\nimport 'node:sqlite';\nconst m = await import('node:async_hooks');\nexport * from '@byok-sdk/protocol';"))
    .toEqual(['./ledger', 'node:sqlite', 'node:async_hooks', '@byok-sdk/protocol']);
});
