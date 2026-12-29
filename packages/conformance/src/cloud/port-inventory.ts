/** Every composition has exactly the methods of `CLOUD_PORT_METHODS`: one more would be there for that composition only. */
import { describe, expect, it } from 'vitest';
import { CLOUD_PORT_METHODS } from '@byok-sdk/store/internal';
import {
  CLOUD_CONFORMANCE_PORTS,
  withCloudComposition,
  type CloudCompositionFactory,
} from './harness';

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

export function runCloudPortInventoryConformance(factory: CloudCompositionFactory): void {
  describe('port inventory', () => {
    it('supplies every certified port', async () => {
      await withCloudComposition(factory, async ({ stores }) => {
        expect(Object.keys(stores).sort()).toEqual([...CLOUD_CONFORMANCE_PORTS].sort());
      });
    });

    for (const name of CLOUD_CONFORMANCE_PORTS) {
      it(`implements exactly the declared ${name} methods`, async () => {
        await withCloudComposition(factory, async ({ stores }) => {
          const store = stores[name] as unknown as object;
          expect(methodNames(store)).toEqual([...CLOUD_PORT_METHODS[name]].sort());
        });
      });
    }
  });
}
