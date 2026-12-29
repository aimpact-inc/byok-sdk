/** Which turn is behind a task of the device: see `TaskCallers`. */
import { BotError } from '@byok-sdk/bot-collaboration/next';
import type { App } from '@byok-sdk/host';
import { attemptId } from '@byok-sdk/kernel';
import type { AgentRef } from '@byok-sdk/wire';
import { type BotsHost, type Caller, OWNER, type TaskCallers } from './contract.ts';

export function taskCallers(options: {
  readonly host: Pick<BotsHost, 'tenant' | 'views' | 'turns'>;
  readonly app: Pick<App, 'verifyTaskAssertion'>;
  /** The address of the Host, as the devices know it. */
  readonly serverUrl: () => string;
}): TaskCallers {
  const { host: { tenant, views, turns }, app, serverUrl } = options;

  const running = async (taskId: string, agent: Pick<AgentRef, 'agentId'>): Promise<Caller | null> => {
    const attempt = attemptId(taskId);
    const located = await views.locate(tenant, OWNER, { attempt }).catch((error: unknown) => {
      if (error instanceof BotError && error.code === 'not_found') return null;
      throw error;
    });
    if (located === null || located.bot !== agent.agentId) return null;
    const { bot, thread: id, turn } = located;
    const { thread } = await views.thread(tenant, OWNER, id);
    if (thread.running?.turn !== turn || thread.running.cancelling || thread.running.isDream) return null;
    // An older attempt of the same turn has ended, and its agent can still be there for a moment.
    if (await views.attempt(tenant, OWNER, id) !== attempt) return null;
    // The runs of a Bot that was archived are stopped a moment later.
    if ((await turns.bots.bot(tenant, bot))?.standing !== 'active') return null;
    const asked = await turns.bots.turn(tenant, turn);
    if (asked === null) return null;
    return { bot, thread: id, turn, ordinal: asked.ordinal, source: asked.source.kind, authority: asked.authority, clearedAt: thread.cleared?.at ?? null };
  };

  return {
    running,
    async verify(input) {
      const { taskId, agentRef: agent } = await app.verifyTaskAssertion({ ...input, issuer: new URL(serverUrl()).origin });
      return { taskId, agent, caller: await running(taskId, agent) };
    },
  };
}
