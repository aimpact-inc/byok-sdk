import { once } from 'node:events';
import { MAX_READER_BYTES } from '../runtime/model-catalog.js';
import path from 'node:path';
import { npmChild } from './npm-child.js';
import type { ReaderRequest, ReaderResults } from './npm-reader.js';

async function read({ query, installation, env, cwd, timeoutMs }: ReaderRequest): Promise<ReaderResults[keyof ReaderResults]> {
  const options = { env, timeoutMs };
  switch (query) {
    case 'agy.models':
    case 'agy.usage':
    case 'agy.auth': {
      const { antigravityRuntime } = await import('@botiverse/oar/runtimes/antigravity');
      const child = npmChild('acp-relay', true);
      const relay = { ...installation, command: child.script ?? process.execPath };
      const isolated = { timeoutMs, env: { ...env, PATH: path.dirname(process.execPath), ...child.env } };
      if (query === 'agy.models') return antigravityRuntime.listModels(relay, isolated);
      if (query === 'agy.usage') return antigravityRuntime.accountUsage(relay, isolated);
      return (await antigravityRuntime.authStatus(relay, isolated)).kind;
    }
    case 'claude.models':
    case 'claude.usage': {
      const { claudeRuntime } = await import('@botiverse/oar/runtimes/claude');
      return query === 'claude.models' ? claudeRuntime.listModels(installation, options) : claudeRuntime.accountUsage(installation, options);
    }
    case 'codex.models':
    case 'codex.usage': {
      const { codexRuntime } = await import('@botiverse/oar/runtimes/codex');
      return query === 'codex.models' ? codexRuntime.listModels(installation, options) : codexRuntime.accountUsage(installation, options);
    }
    case 'dsh.models': {
      const { dshRuntime } = await import('@botiverse/oar/runtimes/dsh');
      const child = npmChild('acp-relay', true);
      const relay = { ...installation, command: child.script ?? process.execPath };
      // Keep OAR's private bridge overlay inside the parent's temp directory, including on Windows with an empty worker env.
      if (cwd !== undefined) process.env.TMPDIR = process.env.TEMP = process.env.TMP = cwd;
      const isolated = {
        ...(cwd === undefined ? {} : { cwd }),
        timeoutMs,
        env: {
          ...(cwd === undefined ? {} : { TMPDIR: null, TEMP: null, TMP: null }),
          ...env,
          PATH: path.dirname(process.execPath),
          ...child.env,
        },
      };
      const result = await dshRuntime.listModels(relay, isolated);
      // Omit untrusted native provider/method failure text from DSH model-listing refusals.
      if (result.kind === 'unsupported' && result.code !== 'version_unsupported') {
        return {
          kind: 'unsupported',
          reason: result.reason.startsWith("DSH could not list any provider's models")
            ? "DSH could not list any provider's models"
            : 'DSH does not expose its native model catalog',
        };
      }
      return result;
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

/** Answers the one read its parent sends over IPC, then exits. */
export async function runNpmReader(): Promise<never> {
  process.once('disconnect', () => process.exit(1));
  const [request] = await once(process, 'message') as [ReaderRequest];
  try {
    const result = await read(request);
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_READER_BYTES) process.exit(1);
    return await new Promise<never>(() => { process.send!(result, (error: Error | null) => process.exit(error ? 1 : 0)); });
  } catch {
    // Native error text, causes and stderr must stay in the isolated process.
    process.exit(1);
  }
}
