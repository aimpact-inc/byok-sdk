import { MAX_READER_BYTES } from '../runtime/model-catalog.js';
import type { ReaderRequest } from './npm-reader.js';
import type { RuntimeAccountUsage, RuntimeModelCatalog } from '../runtime/runtime-reader-types.js';

async function read({ query, installation, env, timeoutMs }: ReaderRequest): Promise<RuntimeModelCatalog | RuntimeAccountUsage> {
  const options = { env, timeoutMs };
  switch (query) {
    case 'claude.models': {
      const { claudeRuntime } = await import('@botiverse/oar/runtimes/claude');
      return claudeRuntime.listModels(installation, options);
    }
    case 'opencode.models': {
      const { opencodeRuntime } = await import('@botiverse/oar/runtimes/opencode');
      return opencodeRuntime.listModels(installation, options);
    }
    case 'grok.models':
    case 'grok.usage': {
      const { grokRuntime } = await import('@botiverse/oar/runtimes/grok');
      return query === 'grok.models' ? grokRuntime.listModels(installation, options) : grokRuntime.accountUsage(installation, options);
    }
  }
}

process.once('disconnect', () => process.exit(1));
process.once('message', async (request: ReaderRequest) => {
  try {
    const result = await read(request);
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_READER_BYTES) process.exit(1);
    process.send!(result, (error: Error | null) => process.exit(error ? 1 : 0));
  } catch {
    // Native error text, causes and stderr must stay in the isolated process.
    process.exit(1);
  }
});
