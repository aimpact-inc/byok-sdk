import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import type { CreateByokServerOptions } from '@byok-sdk/host';
import { createByokServer } from '@byok-sdk/host/node';
import type { DueWake } from '@byok-sdk/store';
import { createDaemonWithAdapters } from '@byok-sdk/device';
import type { AgentEgressPolicy } from '@byok-sdk/wire';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { BotStubAdapter, TEST_LOOPBACK_LONG_POLL, waitForReady } from '../../basic/goal-btw.test-support';
export { sealRoutineTemplate, type SealRoutineTemplateInput } from '../../../packages/host/src/__tests__/execution-core/sealed-routine.test-support';
import type { AgentRoutineDefinition, ExecutionTemplate, IntentInput } from '@byok-sdk/host';
import {
  type ExecutionServer,
  HostExecutionCore,
  HostLedger,
  type HostLedgerOptions,
  type HostOptions,
} from '@byok-sdk/host/node';

/** The fixture's routines run plain executions; sealed tests build their own. */
type PlainAgentRoutineDefinition = AgentRoutineDefinition & { execution: ExecutionTemplate };
export const policy: AgentEgressPolicy = {
  policyRevision: 'k4-v1', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
  reliable: { maxPendingEventsPerAgent: 16, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 16384 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
};
export function template(deviceId: string, agentId = 'main'): ExecutionTemplate {
  return { deviceId, payload: { target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, session: { mode: 'fresh' }, instruction: 'Return the test result through submit_result.',
    agentRef: { agentId, profileRevision: '1' }, egressPolicy: policy,
    terminalProjection: { mode: 'result-document', contract: 'host-core-test-v1', schema: {
      type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string' } },
    } },
  } };
}
export async function openHost(options: HostOptions & {
  agentMessage?: CreateByokServerOptions['agentMessage'];
  consume?: (wake: DueWake, signal: AbortSignal, next: () => Promise<void>) => Promise<void>;
  wrapServer?: (server: ExecutionServer) => ExecutionServer;
  adapter?: BotStubAdapter;
  /**
   * The caller drives its own core on this ledger (K8). The fixture then creates none: a second
   * live core would take server.events hints and conclude intents without the caller's hooks.
   */
  externalCore?: true;
  /** Options of every ledger that the fixture opens, for example the K8 compact veto. */
  ledgerOptions?: HostLedgerOptions;
} = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'hc-'));
  const productId = 'host-core-test';
  const ledgerPath = path.join(root, 'host.sqlite');
  let ledger = new HostLedger(ledgerPath, `product:${productId}`, options.ledgerOptions);
  let core: HostExecutionCore | undefined;
  const fixtureCore = () => {
    if (!core) throw new Error('openHost({ externalCore }) creates no fixture core');
    return core;
  };
  const server = createByokServer({ productId, storage: { kind: 'sqlite', path: path.join(root, 'server.sqlite') },
    // Leave time for HTTP delivery and admission within the five-second fixture waits.
    longPollHoldMs: 100,
    agentMessage: options.agentMessage,
    wake: { consume: (wake, signal) => options.consume ? options.consume(wake, signal, () => fixtureCore().consume(wake, signal)) : fixtureCore().consume(wake, signal) },
  });
  if (!options.externalCore) core = new HostExecutionCore(options.wrapServer?.(server) ?? server, ledger, options);
  const http = serve({ fetch: server.hono.fetch, port: 0, hostname: '127.0.0.1' });
  if (!http.listening) await new Promise<void>(resolve => http.once('listening', resolve));
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP address');
  const adapter = options.adapter ?? new BotStubAdapter();
  const credentials = new InMemoryDeviceCredentialBackend();
  const config = { productId, productName: 'Host Core', deviceName: 'ci-smoke', localAgentRelease: { version: '0.0.0-test' },
    serverUrl: `http://127.0.0.1:${address.port}`, storeDir: path.join(root, 'sdk'),
    agentHome: { hostStorageRoot: path.join(root, 'homes') }, agentEgress: { policy },
  };
  const overrides = { deviceCredentials: credentials, longPoll: TEST_LOOPBACK_LONG_POLL };
  let daemon = createDaemonWithAdapters(config, [adapter], overrides);
  const pairing = await server.pairing.createPairingCode({ productId });
  const { deviceId } = await daemon.pair(pairing.code);
  await daemon.start(); await waitForReady(daemon);
  let closed = false;
  return {
    root, server, adapter, deviceId, get core() { return fixtureCore(); }, get ledger() { return ledger; }, get daemon() { return daemon; },
    intent(key: string, rest: Partial<IntentInput> = {}): IntentInput {
      return { key, source: 'bot', execution: template(deviceId), waitUntil: Date.now() + 60_000, ...rest };
    },
    routine(id: string, rest: Partial<PlainAgentRoutineDefinition> = {}): PlainAgentRoutineDefinition {
      return { id, version: 1, timeZone: 'UTC', rule: { anchorMs: Date.now() + 30, everyMs: 86_400_000 },
        execution: template(deviceId), waitMs: 60_000, lateAfterMs: 1000, ...rest };
    },
    async restartCore() {
      await fixtureCore().close(); ledger.close(); ledger = new HostLedger(ledgerPath, `product:${productId}`, options.ledgerOptions);
      core = new HostExecutionCore(options.wrapServer?.(server) ?? server, ledger, options); await core.recover();
    },
    async offline() { await daemon.stop(); },
    async online() { daemon = createDaemonWithAdapters(config, [adapter], overrides); await daemon.start(); await waitForReady(daemon); },
    async close() {
      if (closed) return;
      closed = true;
      await core?.close(); await daemon.stop(); await server.close(); ledger.close();
      await new Promise<void>((resolve, reject) => {
        http.close(error => error ? reject(error) : resolve()); if ('closeAllConnections' in http) http.closeAllConnections();
      });
      await rm(root, { recursive: true, force: true });
    },
  };
}
export type TestHost = Awaited<ReturnType<typeof openHost>>;
