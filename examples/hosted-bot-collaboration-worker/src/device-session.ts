/** One device of the example: it pairs with the Host, keeps the homes of its Bots, and runs their work. */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { type DaemonConfig, type DaemonOverrides, createAgentHomeProjectionConsumer, createDaemonWithAdapters } from '@byok-sdk/device';
import type { RuntimeAdapter } from '@byok-sdk/runtime';
import { createRuntimeAdapters } from '@byok-sdk/worker';
import { BotStubAdapter } from '../../basic/goal-btw.test-support';
import { EGRESS, PRODUCT_ID } from './product';

/** What a device tells whoever drives it. A task is an attempt of a run, and nothing here holds its content. */
export type DeviceEvent =
  | { readonly type: 'ready'; readonly deviceId: string }
  | { readonly type: 'started'; readonly taskId: string; readonly agentId: string }
  | { readonly type: 'finished'; readonly taskId: string }
  | { readonly type: 'error'; readonly taskId?: string; readonly message: string };

/** `real` starts the runtimes that are installed on this computer. `stub` runs no model, and its driver ends each task. */
export type RuntimeMode = 'stub' | 'real';

/** How long the device has to connect after it has paired. */
const READY_MS = 30_000;

export function deviceConfig(serverUrl: string, root: string, macosKeychainPath?: string): DaemonConfig {
  return {
    productId: PRODUCT_ID,
    productName: 'Hosted collaboration Worker',
    deviceName: PRODUCT_ID,
    localAgentRelease: { version: '0.0.0-example' },
    serverUrl,
    storeDir: path.join(root, 'sdk'),
    agentHome: {
      hostStorageRoot: path.join(root, 'homes'),
      // The Host sends who the Bot is before its first turn. Every runtime reads this file at the start of a session.
      projection: createAgentHomeProjectionConsumer(async ({ projection, writeHomeFile }) => {
        const { persona } = projection as { readonly persona?: unknown };
        if (typeof persona !== 'string') throw new Error('The Host sent no introduction of the Bot');
        await writeHomeFile('AGENTS.md', persona);
      }),
    },
    agentEgress: { policy: EGRESS },
    ...(macosKeychainPath === undefined ? {} : { deviceCredentials: { macosKeychainPath } }),
  };
}

/** The adapter, which also tells when a session of it has started. */
function reportStarts(adapter: RuntimeAdapter, send: (event: DeviceEvent) => void): RuntimeAdapter {
  return {
    descriptor: adapter.descriptor,
    detect: signal => adapter.detect(signal),
    runtimeEnvironment: () => adapter.runtimeEnvironment(),
    ...(adapter.projectMcpEnvironment === undefined ? {} : { projectMcpEnvironment: adapter.projectMcpEnvironment.bind(adapter) }),
    async prepare(input) {
      const result = await adapter.prepare(input);
      if (result.kind === 'reject') return result;
      const { operation } = result;
      return {
        kind: 'prepared',
        operation: {
          ...(operation.acquireSessionLease === undefined ? {} : { acquireSessionLease: operation.acquireSessionLease.bind(operation) }),
          ...(operation.resolveRuntimeLaunch === undefined ? {} : { resolveRuntimeLaunch: operation.resolveRuntimeLaunch.bind(operation) }),
          async start(start) {
            const session = await operation.start(start);
            send({ type: 'started', taskId: start.manifest.taskId, agentId: start.manifest.agentRef?.agentId ?? '' });
            return session;
          },
        },
      };
    },
  };
}

/** `overrides` are for tests. Without them, the SDK keeps the key of the device in the store of the operating system. */
export function createDeviceSession(config: DaemonConfig, runtime: RuntimeMode, send: (event: DeviceEvent) => void, overrides: DaemonOverrides = {}) {
  const stub = runtime === 'stub' ? new BotStubAdapter() : undefined;
  const adapters = stub ? [stub] : createRuntimeAdapters({});
  const lifetime = new AbortController();
  const daemon = createDaemonWithAdapters(config, adapters.map(adapter => reportStarts(adapter, send)), overrides);
  const unsubscribe = daemon.subscribe(event => {
    // The stub tells of its end itself, see `finish`.
    if (stub) return;
    if (event.kind === 'completed') send({ type: 'finished', taskId: event.taskId });
    if (event.kind === 'failed' || event.kind === 'cancelled') send({ type: 'error', taskId: event.taskId, message: 'runtime task did not complete' });
  });

  async function connect(): Promise<void> {
    await daemon.start();
    for (const deadline = Date.now() + READY_MS; ;) {
      lifetime.signal.throwIfAborted();
      const { lifecycle } = daemon.status();
      if (lifecycle.phase === 'running' && lifecycle.connection === 'open') return;
      if (lifecycle.phase === 'halted' || lifecycle.phase === 'crashed' || Date.now() > deadline) throw new Error('daemon did not become ready');
      await delay(25, undefined, { signal: lifetime.signal });
    }
  }

  return {
    daemon,
    /** Pairs with the code and connects. */
    async pair(code: string): Promise<void> {
      const { deviceId } = await daemon.pair(code);
      await connect();
      send({ type: 'ready', deviceId });
    },
    /** Ends a session of the stub with this result, after it sent the artifact. */
    async finish(taskId: string, document: unknown, artifact?: { readonly name: string; readonly content: string }): Promise<void> {
      if (!stub) throw new Error('finish is only available with the stub runtime');
      const session = stub.sessions.get(taskId);
      if (!session) throw new Error(`no runtime session for ${taskId}`);
      if (artifact !== undefined) {
        await writeFile(path.join(session.workspaceDir, artifact.name), artifact.content);
        session.emit({ type: 'artifact', name: artifact.name, contentType: 'text/plain' });
      }
      await session.finish(document);
      send({ type: 'finished', taskId });
    },
    async stop(): Promise<void> {
      lifetime.abort();
      unsubscribe();
      await daemon.stop();
    },
  };
}
