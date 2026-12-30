/** What the watches need of the Bots: see `WatchPort`. */
import { randomUUID } from 'node:crypto';
import { BotError, botId, turnId } from '@byok-sdk/bot-collaboration';
import { DIRECT_OWNER, queueOf } from '@byok-sdk/bot-collaboration/rules';
import { hash } from '@byok-sdk/kernel';
import type { FullPicture } from './board.ts';
import { type BotsHost, mainThread, type Roster, type TurnLog, type WatchPort } from './contract.ts';

export function watchPort({ host, roster, turnLog, picture }: {
  readonly host: Pick<BotsHost, 'tenant' | 'turns' | 'now'>;
  readonly roster: Pick<Roster, 'changed'>;
  readonly turnLog: TurnLog;
  /** The newest picture of the board. */
  readonly picture: () => FullPicture;
}): WatchPort {
  /** The turns of hits that have not ended. The newest picture can be older than such a turn. */
  const open = new Set<string>();
  turnLog.onEnded(async ({ view }) => { open.delete(view.turn.id); });
  return {
    async startBotTurn({ botId: bot, key, request }) {
      const thread = mainThread(botId(bot));
      const digest = hash([thread, request]);
      // No person asks for it, so it is no command of the owner.
      const reply = await host.turns.bots.execute(host.tenant, {
        request: { key: `watch/${key}`, digest },
        intent: { kind: 'trigger', thread, new: turnId(randomUUID()), request, authority: 'outside', audience: DIRECT_OWNER },
      }, host.now());
      if (reply.kind !== 'turn') throw new Error(`A hit of a watch was answered with ${reply.kind}`);
      open.add(reply.turn);
      // The same key gives the same turn, and that one can have ended long ago. Nobody hears of its end again.
      if (await host.turns.bots.turnEnd(host.tenant, reply.turn) !== null) open.delete(reply.turn);
      return reply.turn;
    },
    isBotActive: bot => picture().bots.get(bot)?.view.bot.standing === 'active',
    isTurnOpen: turn => open.has(turn) || [...picture().bots.keys()].some(bot => {
      const thread = picture().seen.get(mainThread(botId(bot)))?.view.thread;
      return thread !== undefined && (thread.running?.turn === turn || queueOf(thread).some(waiting => waiting.turn === turn));
    }),
    mainThreadId: bot => mainThread(botId(bot)),
    classifyPermanentRefusal: error => {
      if (!(error instanceof BotError)) return undefined;
      return error.code === 'not_found' || error.refusal === 'bot_archived' || error.refusal === 'bot_suspended' ? 'bot_inactive' : undefined;
    },
    offerChanged: () => roster.changed('all'),
  };
}
