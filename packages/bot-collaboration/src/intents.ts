import type { LedgerState } from '@byok-sdk/server/execution-core';
import { intentFor } from './model.js';
import type { IntentRows } from './rules/turn.js';

/** K4 intent rows read by Turn id when pure K8 rules ask for them. */
export function intentRows(s: Pick<LedgerState, 'application' | 'intents'>): IntentRows {
  return {
    intent: key => {
      const row = intentFor(s, key);
      return row && { taskId: row.taskId, ...(row.conclusion ? { conclusion: row.conclusion } : {}), ...(row.cancelReason ? { cancelReason: row.cancelReason } : {}) };
    },
  };
}
