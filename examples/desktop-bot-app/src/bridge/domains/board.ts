/** What the window shows at once: all Bots, their threads and one chat. The handlers are in `src/host/bots/domain.ts`. */
import type { BoardView } from '../../host/conversation/types.ts';
import type { BridgeDomain } from '../domain.ts';

export interface BoardMethods {
  /**
   * The rail, the brand's roles and model choices, All's thread groups, and with a Bot selected its thread groups and
   * one thread's conversation. `threadId` null opens the main thread of the Bot; it must be null without a Bot.
   */
  'board.view': { params: { botId: string | null; threadId: string | null }; result: BoardView };
}

export const BOARD_DOMAIN = {
  renderer: ['board.view'],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<BoardMethods>;
