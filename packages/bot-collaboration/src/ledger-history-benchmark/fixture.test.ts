import { describe, expect, it } from 'vitest';
import { expandHistory, openBench, recordHistory, unitOf } from './fixture';

// Keeps the #3324 benchmark fixture working: a tiny recording, two copies, and a restart that reads them back.
describe('ledger history fixture (#3324)', () => {
  it('records a short real history and copies a settled Turn under new ids', { timeout: 120_000 }, async () => {
    const bench = await openBench();
    try {
      const history = await recordHistory(bench, { mainTurns: 2, sideThreads: 1, cardTurns: 1, cardsPerTurn: 1, requestBytes: 200, replyBytes: 400 });
      expect(history.pendingCardIds).toHaveLength(1);
      const before = bench.ledger.snapshot();
      const unit = unitOf(history.ledgerPath, before, history.templateRoot);
      expect(Object.keys(unit.intents)).toHaveLength(1);
      expect(Object.keys(unit.executions)).toHaveLength(unit.generations.length);
      expandHistory(bench.ledger, unit, 0, 2);
      await bench.reopen();
      const after = bench.ledger.snapshot();
      expect(Object.keys(after.intents)).toHaveLength(Object.keys(before.intents).length + 2);
      expect(Object.keys(after.executions)).toHaveLength(Object.keys(before.executions).length + 2 * unit.generations.length);
      expect(bench.bot.snapshot().cards[history.pendingCardIds[0]!]).toBeDefined();
    } finally { await bench.close(); }
  });
});
