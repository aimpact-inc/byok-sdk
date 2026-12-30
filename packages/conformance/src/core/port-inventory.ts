/** Every composition has exactly the methods of `CORE_PORT_METHODS`: one more would be there for that composition only. */
import { describe, expect, it } from 'vitest';
import { CORE_PORT_METHODS, CORE_STORE_NAMES } from '@byok-sdk/store/internal';
import { withComposition, type CoreCompositionFactory } from './harness';

function methodNames(store: object): string[] {
  const names = new Set<string>();
  let current: object | null = store;
  while (current !== null && current !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(current)) {
      if (name === 'constructor') continue;
      const value = (store as Record<string, unknown>)[name];
      if (typeof value === 'function') names.add(name);
    }
    current = Object.getPrototypeOf(current) as object | null;
  }
  return [...names].sort();
}

export function runPortInventoryConformance(factory: CoreCompositionFactory): void {
  describe('port inventory', () => {
    it('supplies every declared port', async () => {
      await withComposition(factory, async ({ stores }) => {
        expect(Object.keys(stores).sort()).toEqual([...CORE_STORE_NAMES].sort());
      });
    });

    for (const name of CORE_STORE_NAMES) {
      it(`implements exactly the declared ${name} methods`, async () => {
        await withComposition(factory, async ({ stores }) => {
          const store = stores[name] as unknown as object;
          expect(methodNames(store)).toEqual([...CORE_PORT_METHODS[name]].sort());
        });
      });
    }
  });
}
