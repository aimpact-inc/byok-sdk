import type { CollaborationState } from '@byok-sdk/bot-collaboration';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';

/** A fixture Bot added straight to the state gets the `main` thread that every Bot has from creation (ADR-057 D1). */
export function withMainThread(state: CollaborationState, botId: string, createdAt = 0): void {
  const id = mainThreadId(botId);
  state.threads[id] ??= { id, botId, title: 'Main', origin: 'main', state: 'open', createdAt, lastTurnOrdinal: 0 };
}
