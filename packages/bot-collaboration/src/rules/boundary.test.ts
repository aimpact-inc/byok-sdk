import { readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';

const here = new URL('./', import.meta.url);
/** `../ids.js` has the names of the rows. A test can also import vitest. */
const allowed = /^(@byok-sdk\/(wire(\/internal)?|kernel)|\.\.\/ids\.js|\.\/[a-z-]+\.js)$/;

it('the rules import only wire, kernel, the ids and themselves', () => {
  const files = readdirSync(here).filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'));
  const imports = files.flatMap(file => {
    const source = readFileSync(new URL(file, here), 'utf8');
    return [...source.matchAll(/\bfrom\s*'([^']+)'|\bimport\s*\(?\s*'([^']+)'/g)].map(match => ({ file, name: match[1] ?? match[2] ?? '' }));
  });
  expect(imports.map(({ name }) => name)).toEqual(expect.arrayContaining(['@byok-sdk/wire', '@byok-sdk/kernel']));
  expect(imports.filter(({ name }) => !allowed.test(name))).toEqual([]);
});
