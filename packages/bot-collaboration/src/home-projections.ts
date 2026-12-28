import type { ByokServer } from '@byok-sdk/host/node';
import { type LedgerState, project } from '@byok-sdk/host';
import { HostLedger } from '@byok-sdk/host/node';
import { stateOf } from './model.js';
import { deviceRefusal, homeSent } from './topology.js';
import { applyHomeTerminal, checkHomeReadback, failHomeFlush, homeEnqueued, homeHead, homeRequests, planHomeRetry, type HomeReadback } from './team.js';

export type HomeServer = Partial<Pick<ByokServer, 'enqueueAgentHomeProjection' | 'readAgentHomeProjection'>>;

/** Called only from the Host serial consumer. All delivery ids are durable. Returns true if any ledger write ran. */
export async function flushHomes(
  server: HomeServer,
  ledger: HostLedger,
  now: () => number,
  currentLedger?: LedgerState,
): Promise<boolean> {
  // One snapshot of the team for the pass: each Bot flushes at most its oldest pending operation once.
  const initial = currentLedger ?? ledger.snapshot();
  const snapshot = stateOf(initial.application), team = snapshot.team;
  const pendingOps = team.homeOperations.filter(o => o.status === 'pending').sort((a, b) => a.sequence - b.sequence);
  if (pendingOps.length === 0) return false;
  const busy = (botId: string) => Object.values(initial.intents).some(intent => !intent.conclusion
    && intent.execution.payload.agentRef.agentId === botId);
  const operation = (s: Parameters<Parameters<HostLedger['transaction']>[0]>[0], sequence: number) =>
    stateOf(s.application).team.homeOperations.find(o => o.sequence === sequence)!;
  let touched = false;
  for (const pending of pendingOps) {
    const op = homeHead(team, pending.sequence, busy);
    if (!op) continue;
    // #957: a device frozen for a switch, or owned by H, gets no new home write. A write that was never sent has nothing to
    // read back, so it waits; a sent write is still read back.
    if (deviceRefusal(snapshot, op.request.deviceId) && !homeSent(op)) continue;
    try {
      if (!server.enqueueAgentHomeProjection || !server.readAgentHomeProjection) throw new Error('Home projection API required');
      // A device terminal can precede local writer cleanup. A control that
      // hits that lease stays pending until reconnect. Retry the same desired
      // revision with a new durable delivery id. Read every delivery first.
      let terminal: HomeReadback | undefined;
      for (const candidate of homeRequests(op)) {
        terminal = checkHomeReadback(candidate, await server.readAgentHomeProjection(candidate.deviceId, candidate.payload.agentRef, candidate.payload.requestId));
        if (terminal) break;
      }
      if (!terminal) {
        const request = ledger.transaction(s => {
          if (deviceRefusal(stateOf(s.application), op.request.deviceId)) return undefined;
          const row = operation(s, op.sequence);
          row.sent = true;
          return planHomeRetry(row, now());
        });
        if (!request) continue;
        touched = true;
        await server.enqueueAgentHomeProjection(request);
        ledger.transaction(s => homeEnqueued(operation(s, op.sequence), now()));
        continue;
      }
      const settled = terminal;
      touched = true;
      ledger.transaction(s => applyHomeTerminal(stateOf(s.application), operation(s, op.sequence), settled, (id, value) => project(s, id, value)));
    } catch (error) {
      touched = true;
      ledger.transaction(s => failHomeFlush(operation(s, op.sequence), error));
    }
  }
  return touched;
}
