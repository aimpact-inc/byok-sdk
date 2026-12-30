import type { Readable } from 'node:stream';
import {
  type ControlClient,
  connectControlClient,
  serveAgentMemoryDescriptorOverStdio,
  serveGrantedAgentMemoryMcpOverStdio,
} from '@byok-sdk/device/internal/cli-control';
import { serveAgentMessageMcpOverStdio, type AgentMessageMcpDeps } from './agent-message-mcp-server.js';
import { serveAgentResultMcpOverStdio, type AgentResultMcpDeps } from './agent-result-mcp-server.js';
import { type AgentMemoryMcpDeps, serveAgentMemoryMcpOverStdio } from '@byok-sdk/device/agent-memory';
import { parsePreparedAgentMemoryMode } from '@byok-sdk/runtime/internal';
import type { SdkReservedHelperKind } from '@byok-sdk/platform';
import { readMcpContextFile, sdkReservedHelperArgumentCount } from '@byok-sdk/device/internal';
import { sqliteFileProbe } from '@byok-sdk/store/sqlite';


function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing required environment variable ${name}`);
  return value;
}

function waitForInputClose(input: Readable = process.stdin): Promise<void> {
  if (input.readableEnded || input.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      input.off('end', done);
      input.off('close', done);
      resolve();
    };
    input.once('end', done);
    input.once('close', done);
  });
}

async function runAgentMessageMcp(argv: readonly string[]): Promise<void> {
  const { storeDir, productId, contextToken } = await readMcpContextFile(argv[0]!);
  let clientPromise: Promise<ControlClient> | undefined;
  const client = async (): Promise<ControlClient> => {
    if (!clientPromise) clientPromise = connectControlClient({ storeDir, productId }).then((result) => {
      if (!result.ok) throw new Error(result.reason);
      return result.client;
    });
    return clientPromise;
  };
  const deps: AgentMessageMcpDeps = {
    publish: async (input) => (await client()).request('agent_messages.publish', { contextToken, ...input }),
  };
  serveAgentMessageMcpOverStdio({ deps });
  await waitForInputClose();
}

/** The context token arrives by file, as for the message helper; the frozen schema only over the control socket. */
async function runAgentResultMcp(argv: readonly string[]): Promise<void> {
  const { storeDir, productId, contextToken } = await readMcpContextFile(argv[0]!);
  let clientPromise: Promise<ControlClient> | undefined;
  const client = async (): Promise<ControlClient> => {
    if (!clientPromise) clientPromise = connectControlClient({ storeDir, productId }).then((result) => {
      if (!result.ok) throw new Error(result.reason);
      return result.client;
    });
    return clientPromise;
  };
  const deps: AgentResultMcpDeps = {
    describe: async () => (await client()).request('agent_results.describe', { contextToken }),
    submit: async (outcome) => (await client()).request('agent_results.submit', { contextToken, outcome }),
  };
  await serveAgentResultMcpOverStdio({ deps });
  await waitForInputClose();
  // describe opened the control connection at startup; an open socket would
  // keep the helper alive after its MCP client closed stdin.
  (await clientPromise?.catch(() => undefined))?.close();
}

async function runAgentMemoryMcp(argv: readonly string[]): Promise<void> {
  const context = await readMcpContextFile(argv[0]!);
  const { storeDir, productId, contextToken } = context;
  const mode = parsePreparedAgentMemoryMode(context.mode);
  if (mode === 'none') throw new Error('the Agent memory context must grant read or read-write');
  const { toolList } = context;
  if (toolList !== 'granted' && toolList !== 'complete') throw new Error('the Agent memory context must name granted or complete');
  let clientPromise: Promise<ControlClient> | undefined;
  const client = async (): Promise<ControlClient> => {
    if (!clientPromise) clientPromise = connectControlClient({ storeDir, productId }).then((result) => {
      if (!result.ok) throw new Error(result.reason);
      return result.client;
    });
    return clientPromise;
  };
  const deps: AgentMemoryMcpDeps = {
    recall: async (input) => (await client()).request('agent_memory.recall', { contextToken, ...input }),
    save: async (input) => (await client()).request('agent_memory.save', { contextToken, ...input }),
  };
  if (toolList === 'granted') serveGrantedAgentMemoryMcpOverStdio({ deps, mode });
  else serveAgentMemoryMcpOverStdio({ deps, mode });
  await waitForInputClose();
}

async function runAgentMemoryDescribe(): Promise<void> {
  serveAgentMemoryDescriptorOverStdio({});
  await waitForInputClose();
}

/**
 * The Pi kinds import the Pi runtime host here. The caller must load Node's
 * undici first (#700); `runSdkReservedHelperCommand` does.
 */
export async function runSdkReservedHelper(kind: SdkReservedHelperKind, argv: readonly string[] = []): Promise<void> {
  const argumentCount = sdkReservedHelperArgumentCount(kind);
  if (argumentCount !== undefined && argv.length !== argumentCount) {
    throw new Error(argumentCount === 0 ? 'SDK-reserved MCP helpers do not accept arguments' : 'SDK-reserved task helpers take exactly one context file path');
  }
  switch (kind) {
    // The reserved helper is the single-file re-entry, which bundles Pi.
    case 'pi-rpc':
      await (await import('@byok-sdk/worker/pi-runtime-host')).runPiRpcHost(argv, 'bundled');
      return;
    case 'pi-durable':
      await (await import('@byok-sdk/worker/pi-runtime-host')).runPiDurableHost(argv, sqliteFileProbe);
      return;
    case 'pi-prepared':
      await (await import('@byok-sdk/worker/pi-runtime-host')).runPiPreparedHost(argv);
      return;
    case 'agent-message-mcp':
      await runAgentMessageMcp(argv);
      return;
    case 'agent-result-mcp':
      await runAgentResultMcp(argv);
      return;
    case 'agent-memory-mcp':
      await runAgentMemoryMcp(argv);
      return;
    case 'agent-memory-describe':
      await runAgentMemoryDescribe();
      return;
  }
}
