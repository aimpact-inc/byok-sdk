// Bot-collaboration half of Personal Host (home `bot-collaboration`): connects `HostLedger`, `BotCollaboration`,
// wake/message consumers, and outbox flushing to an opened Host + device — zero imports of `@byok-sdk/client`.
import type { CreateByokServerOptions } from '@byok-sdk/host';
import type { ByokServer } from '@byok-sdk/host/node';
import type { DueWake } from '@byok-sdk/store';
import type { Json } from '@byok-sdk/host';
import { HostLedger } from '@byok-sdk/host/node';
import { botLedgerOptions } from './compaction.js';
import { BotCollaboration, type AgentMessageInput, type BotOptions } from './host.js';
import { SwitchExportedError } from './migration.js';
import type { BotRuntimeAccess } from './providers.js';

export const personalHostLedgerTenant = (productId: string): string => `product:${productId}`;

/** What the product decides for its Bot once the device is paired: the execution template needs the device id. */
export interface PersonalHostBotContext {
  readonly deviceId: string;
  /** The daemon-backed runtime access the module passes to K8 (the product may wrap it). */
  readonly runtime: BotRuntimeAccess;
  /** The K8 Host once it exists; a card connector settles through it. Throws before construction. */
  readonly bot: () => BotCollaboration;
}

interface WakeConsumer {
  consume(wake: DueWake, signal: AbortSignal): Promise<void>;
  consumeMessage(input: AgentMessageInput): ReturnType<BotCollaboration['consumeMessage']>;
}

/**
 * The server's wake and Agent message consumers, bound once K8 exists. The server delivers a wake left due by the last
 * run at once, and Agent messages once the daemon runs, both before K8 binds: a delivery waits for the binding, and one
 * still waiting when the Host closes is refused, so the server retries it on the next run.
 */
export function lateServerConsumers(): {
  readonly wake: NonNullable<CreateByokServerOptions['wake']>;
  readonly agentMessage: NonNullable<CreateByokServerOptions['agentMessage']>;
  bind(consumer: WakeConsumer): void;
  refuse(reason: Error): void;
} {
  let bind!: (consumer: WakeConsumer) => void;
  let refuse!: (reason: Error) => void;
  const consumer = new Promise<WakeConsumer>((resolve, reject) => { bind = resolve; refuse = reject; });
  consumer.catch(() => {});
  let bound = false;
  return {
    wake: {
      consume: async (wake, signal) => {
        const ready = await consumer;
        signal.throwIfAborted();
        return ready.consume(wake, signal);
      },
    },
    agentMessage: { consume: async input => (await consumer).consumeMessage(input) },
    bind: next => {
      if (bound) throw new Error('Server consumers are already bound');
      bound = true;
      bind(next);
    },
    refuse,
  };
}

export interface ConnectPersonalHostBotInput {
  readonly productId: string;
  readonly k8Ledger: string;
  readonly server: ByokServer;
  readonly deviceId: string;
  readonly runtime: BotRuntimeAccess;
  readonly shutdownSignal: AbortSignal;
  readonly late: ReturnType<typeof lateServerConsumers>;
  readonly deliverProjection?: (id: string, value: Json) => Promise<void> | void;
  readonly bot: (context: PersonalHostBotContext) => BotOptions;
  readonly onOfferOptions: (resolver: BotCollaboration['resolveOfferOptions']) => void;
  readonly registerCloseBeforeDevice: (hook: () => Promise<void> | void) => void;
  readonly registerCloseAfterServer: (hook: () => Promise<void> | void) => void;
}

/** Opens the K8 ledger and `BotCollaboration`, wires outbox delivery and late server consumers, and recovers open work. */
export async function connectPersonalHostBot(input: ConnectPersonalHostBotInput): Promise<{
  readonly ledger: HostLedger;
  readonly bot: BotCollaboration;
}> {
  const ledger = new HostLedger(input.k8Ledger, personalHostLedgerTenant(input.productId), botLedgerOptions);
  input.registerCloseAfterServer(() => ledger.close());
  let bot: BotCollaboration | undefined;
  const botOptions = input.bot({
    deviceId: input.deviceId,
    runtime: input.runtime,
    bot: () => { if (bot === undefined) throw new Error('K8 is not open yet'); return bot; },
  });
  const deliverProjection = input.deliverProjection;
  const onOutbox: NonNullable<BotOptions['onOutbox']> | undefined = deliverProjection !== undefined && botOptions.onOutbox === undefined
    ? async signal => {
      const current = bot;
      if (!current || input.shutdownSignal.aborted || signal.aborted) return;
      try {
        await current.core.flushProjections(async (id, value) => {
          await deliverProjection(id, value);
        });
        if (input.shutdownSignal.aborted || signal.aborted) return;
        await current.retainSettled();
        if (input.shutdownSignal.aborted || signal.aborted) return;
        await current.compact();
      } catch (error) {
        if (
          input.shutdownSignal.aborted
          || signal.aborted
          || error instanceof SwitchExportedError
          || (error instanceof Error && error.message === 'Bot Host is closed')
        ) return;
        throw error;
      }
    }
    : undefined;
  bot = new BotCollaboration(input.server, ledger, {
    runtime: input.runtime,
    ...botOptions,
    ...(onOutbox === undefined ? {} : { onOutbox }),
  });
  const opened = bot;
  input.registerCloseBeforeDevice(() => opened.close());
  input.onOfferOptions(opened.resolveOfferOptions);
  input.late.bind(opened);
  // Work left open by the last run: running cards end as `restart`, intents and deliveries resume.
  await opened.recover();
  return { ledger, bot: opened };
}
