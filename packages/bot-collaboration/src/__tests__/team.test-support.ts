import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { serve } from '@hono/node-server';
import { createByokServer, type ByokServer } from '@byok-sdk/server';
import { createDaemonWithAdapters } from '@byok-sdk/client';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import { BotStubAdapter, TEST_LOOPBACK_LONG_POLL, waitForReady } from '../../../../examples/basic/goal-btw.test-support.js';
import { HostLedger } from '@byok-sdk/server/execution-core';
import { stateOf } from '../model.js';
import type { Autonomy } from '../rules/autonomy.js';
import { policy, template } from '../k4-fixtures.test-support.js';
import { testProviderOptions } from '../provider-options.test-support.js';
import { BotCollaboration, type AgentMessageInput, type BotOptions } from '../host.js';
import { createBotPersonaProjection } from '../persona.js';
import { enrollSecondDevice } from './second-device.test-support.js';
import { botLedgerOptions } from '../compaction.js';
import { settlingConnector } from '../card-connector.test-support.js';
import { updateBot, writeSnapshotBot, type BotProfileUpdate } from '../team.js';
import { archiveBot } from '../rules/team.js';

/**
 * Real embedded server, HTTP, daemon, persona writes, and submit_result helper.
 * `routeMessages` installs `host.consumeMessage` as the server consumer.
 * Otherwise the consumer accepts every message without a Host record.
 * `holdMessage` runs before and after the Host acceptance transaction.
 * `offline` closes the HTTP listener, so the daemon loses the server without a terminal.
 * The Host keeps its in-process server port. `online` listens again on the same port.
 * `bot` sets the external team and history options of the Host.
 * A new Bot starts in `auto` (ADR-057 D10). Pass `mainAutonomy: 'observe'` to switch the Main Bot to `observe`.
 */
export async function openTeam(options: { now?: () => number; holdProjection?: () => Promise<void>; routeMessages?: boolean; secondDevice?: boolean;
  wrapServer?: (server: ByokServer) => ConstructorParameters<typeof BotCollaboration>[0]; instructionMaxBytes?: number;
  holdMessage?: (input: AgentMessageInput, stage: 'before' | 'after') => Promise<void>;
  /** Initial autonomy of the Main Bot. Default: `'auto'` (product default). */
  mainAutonomy?: Autonomy;
  bot?: Pick<BotOptions, 'team' | 'history' | 'coalesce' | 'deviceConcurrency' | 'rootBudget'> & Partial<Pick<BotOptions, 'connector' | 'outcome' | 'matchStandingRule'>> } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'k8b-'));
  const productId = 'k8b-test';
  let ledger = new HostLedger(join(root, 'host.sqlite'), `product:${productId}`, botLedgerOptions);
  let host!: BotCollaboration;
  const received: AgentMessageInput[] = [];
  const server = createByokServer({ productId, storage: { kind: 'sqlite', path: join(root, 'server.sqlite') },
    // Keep empty polls below session waits even when every lossy wake hint is lost.
    longPollHoldMs: 100, ...(options.secondDevice ? { presenceTtlMs: 1000 } : {}),
    agentMessage: { consume: async input => {
      received.push(input);
      if (!options.routeMessages) return { outcome: 'accepted' };
      await options.holdMessage?.(input, 'before');
      const result = await host.consumeMessage(input);
      await options.holdMessage?.(input, 'after');
      return result;
    } },
    wake: { consume: (wake, signal) => host.consume(wake, signal) },
  });
  const listen = async (port: number) => {
    const http = serve({ fetch: server.hono.fetch, port, hostname: '127.0.0.1' });
    if (!http.listening) await new Promise<void>(resolve => http.once('listening', resolve));
    return http;
  };
  const stop = (http: Awaited<ReturnType<typeof listen>>) => new Promise<void>((resolve, reject) => {
    http.close(error => error ? reject(error) : resolve()); if ('closeAllConnections' in http) http.closeAllConnections();
  });
  let http: Awaited<ReturnType<typeof listen>> | undefined = await listen(0);
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP address');
  const adapter = new BotStubAdapter();
  const projection = createBotPersonaProjection();
  const daemon = createDaemonWithAdapters({ productId, productName: 'K8b', localAgentRelease: { version: '0.0.0-test' },
    serverUrl: `http://127.0.0.1:${address.port}`, storeDir: join(root, 'sdk'),
    agentHome: { hostStorageRoot: join(root, 'homes'), projection: {
      ...projection, apply: async input => { await options.holdProjection?.(); return projection.apply!(input); },
    } }, agentEgress: { policy }, resolveOfferOptions: input => host.resolveOfferOptions(input),
  }, [adapter], { deviceCredentials: new InMemoryDeviceCredentialBackend(), longPoll: TEST_LOOPBACK_LONG_POLL });
  const pairing = await server.pairing.createPairingCode({ productId });
  const { deviceId } = await daemon.pair(pairing.code);
  const secondDevice = options.secondDevice ? await enrollSecondDevice(`http://127.0.0.1:${address.port}`,
    (await server.pairing.createPairingCode({ productId })).code, join(root, 'second-device'), policy) : undefined;
  const base = template(deviceId);
  // The daily dream slot follows the wall clock, so tests opt in to dreaming explicitly.
  const providerOptions = options.secondDevice ? testProviderOptions('local', ['local', 'remote']) : testProviderOptions();
  const botOptions: BotOptions = { ...providerOptions,
    runtime: { ...providerOptions.runtime!, pinReaderSessions: (id, agent, refs) => {
      if (id === deviceId) daemon.pinReaderSessions(agent, refs);
    } },
    botId: 'main', execution: { ...base,
    agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'k8b' }, payload: { ...base.payload,
      messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65536 },
    } }, connector: settlingConnector(() => host), now: options.now, instructionMaxBytes: options.instructionMaxBytes, dreaming: false, ...options.bot };
  if (secondDevice) botOptions.models = { local: botOptions.execution, remote: { ...botOptions.execution, deviceId: secondDevice.deviceId } };
  const port = options.wrapServer?.(server) ?? server;
  host = new BotCollaboration(port, ledger, botOptions);
  const mainAutonomy = options.mainAutonomy;
  const setMain = (id: string, value: Autonomy) => {
    ledger.transaction(s => { const bot = stateOf(s.application).team.bots[id]; if (bot) bot.autonomy = value; });
  };
  if (mainAutonomy && stateOf(ledger.snapshot().application).team.bots.main) setMain('main', mainAutonomy);
  await daemon.start(); await waitForReady(daemon);
  return { root, server, received, get ledger() { return ledger; }, daemon, adapter, deviceId, botOptions, secondDevice,
    get host() { return host; },
    async offline() { await stop(http!); http = undefined; },
    async online() { http = await listen(address.port); await waitForReady(daemon); },
    async reopen() {
      await host.close(); ledger.close();
      ledger = new HostLedger(join(root, 'host.sqlite'), `product:${productId}`, botLedgerOptions);
      host = new BotCollaboration(port, ledger, botOptions);
      if (mainAutonomy && stateOf(ledger.snapshot().application).team.bots.main) setMain('main', mainAutonomy);
      await host.recover();
    },
    async close() {
      await host.close(); await daemon.stop(); await secondDevice?.close(); await server.close(); ledger.close();
      if (http) await stop(http);
      await rm(root, { recursive: true, force: true });
    },
  };
}
export type TestTeam = Awaited<ReturnType<typeof openTeam>>;
/** Test fixture: the owner already switched these Bots to auto, so their autonomous actions apply (#1229). */
/**
 * K4 cancels and settles `key` while K8 queues no pass for it. This models a crash after K4 committed the settlement and
 * before K8 ran its pass (#2244): the Turn stays unsynced until the test runs a K8 call.
 */
export async function settleOutsideK8(bot: BotCollaboration, key: string): Promise<void> {
  const host = bot as unknown as { schedulePass(): void };
  host.schedulePass = () => {};
  try { await bot.core.cancel(key); } finally { delete (host as { schedulePass?: unknown }).schedulePass; }
}
export function autoBots(ledger: HostLedger, botIds: readonly string[]): void {
  ledger.transaction(s => {
    const bots = stateOf(s.application).team.bots;
    for (const id of botIds) { const bot = Object.hasOwn(bots, id) ? bots[id] : undefined; if (bot) bot.autonomy = 'auto'; }
  });
}
/** Seeds Bots directly in the ledger and queues their persona projections through K8's real projection path. */
export function seedBots(
  fixture: TestTeam,
  specs: ReadonlyArray<{ id: string; name: string; role?: string; persona?: string; model?: string; mainBot?: boolean }>,
): string[] {
  const models = fixture.botOptions.models ?? { default: fixture.botOptions.execution };
  const now = fixture.botOptions.now?.() ?? Date.now();
  fixture.ledger.transaction(s => {
    const state = stateOf(s.application);
    for (const spec of specs) {
      writeSnapshotBot(state, {
        id: spec.id,
        name: spec.name,
        role: spec.role ?? 'Reviewer',
        persona: spec.persona ?? `Persona ${spec.name}`,
        model: spec.model ?? 'default',
        mainBot: spec.mainBot ?? false,
      }, models, now);
    }
  });
  return specs.map(spec => spec.id);
}
/** Applies a profile update directly in the ledger and queues its persona projection. */
export function updateBotInLedger(fixture: TestTeam, update: BotProfileUpdate): void {
  const models = fixture.botOptions.models ?? { default: fixture.botOptions.execution };
  fixture.ledger.transaction(s => { updateBot(stateOf(s.application), update, models); });
}
/** Archives a Bot directly in the ledger. */
export function archiveBotInLedger(fixture: TestTeam, botId: string): void {
  fixture.ledger.transaction(s => { archiveBot(stateOf(s.application).team, botId); });
}
/** Helpers over the real embedded server, daemon and submit_result helper. */
export function teamHelper(fixture: () => TestTeam) {
  const host = () => fixture().host;
  const taskOf = (id: string) => host().core.intent(id)!.taskId;
  async function running(id: string) {
    const taskId = await vi.waitFor(async () => {
      await host().drain();
      const intent = host().core.intent(id);
      expect(intent).toBeDefined();
      return intent!.taskId;
    }, { timeout: 5000 });
    return fixture().adapter.whenStarted(taskId);
  }
  async function finish(id: string, document: unknown = {}) {
    await (await running(id)).finish(document);
    await vi.waitFor(async () => { await host().drain(); expect(host().snapshot().turns[id]?.status).toBe('succeeded'); }, { timeout: 5000 });
  }
  async function createBots(count: number) {
    const bots = seedBots(fixture(), Array.from({ length: count }, (_, i) => ({
      id: `bot-${i + 1}`,
      name: `Bot ${i + 1}`,
      role: 'Reviewer',
      persona: `Persona ${i + 1}`,
      model: 'default',
    })));
    await vi.waitFor(async () => {
      await host().drain();
      for (const bot of bots) expect(host().snapshot().team.bots[bot]!.readyRevision).toBe(host().snapshot().team.bots[bot]!.revision);
    }, { timeout: 5000 });
    autoBots(fixture().ledger, bots);
    return bots;
  }
  const instruction = (id: string) => String(fixture().ledger.snapshot().executions[taskOf(id)]!.input.payload.instruction);
  const context = (id: string) => JSON.parse(instruction(id).split('\n\nContextPack:\n')[1]!);
  return { host, taskOf, running, finish, createBots, instruction, context };
}
