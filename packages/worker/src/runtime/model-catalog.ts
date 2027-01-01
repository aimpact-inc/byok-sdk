import type { BrainModelCatalog } from '@byok-sdk/brain';
export { BRAIN_READ_TIMEOUT_MS } from '@byok-sdk/brain/internal';

export const MAX_READER_BYTES = 4 * 1024 * 1024;

/** A cache belongs to one adapter and a single executable/version pair. */
export function modelCatalogCache() {
  let cache: { key: string; catalog: BrainModelCatalog } | undefined;
  return async (key: string | undefined, refresh: boolean | undefined, load: () => Promise<BrainModelCatalog>) => {
    if (!refresh && key !== undefined && cache?.key === key) return structuredClone(cache.catalog);
    cache = undefined;
    const result = await load();
    // Native unauthenticated details can contain private credential-store diagnostics.
    if (result.kind === 'unauthenticated') return { kind: 'unauthenticated' } as const;
    if (result.kind === 'ok' && key !== undefined) cache = { key, catalog: structuredClone(result) };
    return result;
  };
}
