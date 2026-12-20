import { MAX_READER_BYTES } from '../runtime/model-catalog.js';
import path from 'node:path';
import type { ReaderRequest, ReaderResults } from './npm-reader.js';

async function read({ query, installation, env, timeoutMs }: ReaderRequest): Promise<ReaderResults[keyof ReaderResults]> {
  const options = { env, timeoutMs };
  switch (query) {
    case 'agy.models':
    case 'agy.usage':
    case 'agy.auth': {
      const { antigravityRuntime } = await import('@botiverse/oar/runtimes/antigravity');
      const entry = process.platform === 'win32' ? 'relay-entry.cmd' : 'relay-entry.js';
      const relay = { ...installation, command: path.join(import.meta.dirname, 'npm-acp', entry) };
      const isolated = { timeoutMs, env: { ...env, PATH: path.dirname(process.execPath) } };
      if (query === 'agy.models') return antigravityRuntime.listModels(relay, isolated);
      if (query === 'agy.usage') return antigravityRuntime.accountUsage(relay, isolated);
      return (await antigravityRuntime.authStatus(relay, isolated)).kind;
    }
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
