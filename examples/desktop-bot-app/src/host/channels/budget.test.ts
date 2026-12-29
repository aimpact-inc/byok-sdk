import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BridgeError } from '../../bridge/protocol.ts';
import { HostStore, StoreConflictError } from '../store/store.ts';
import { TOPIC_BUDGET_UNIT, budgetParams, rootTokenLimit, topicBudgetExhausted, topicBudgetNeedsYou, topicBudgetView } from './budget.ts';
import { channelProfile } from './view.ts';

const WRITER = { id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Short answers.', model: 'default' };

describe('the budget of a topic', () => {
  it('validates topic.setBudget params and computes 80% / 100% thresholds and per-root caps', () => {
    expect(budgetParams({ topicId: 'topic-1', budget: 1000 })).toEqual({ topicId: 'topic-1', budget: 1000 });
    expect(budgetParams({ topicId: 'topic-1', budget: null })).toEqual({ topicId: 'topic-1', budget: null });
    for (const bad of [
      null,
      [],
      {},
      { topicId: ' ', budget: 100 },
      { topicId: 'topic-1', budget: 0 },
      { topicId: 'topic-1', budget: -10 },
      { topicId: 'topic-1', budget: 12.5 },
      { topicId: 'topic-1', budget: '100' },
      { topicId: 'topic-1' },
    ]) {
      expect(() => budgetParams(bad)).toThrow(BridgeError);
    }

    expect(topicBudgetNeedsYou(799, 1000)).toBe(false);
    expect(topicBudgetNeedsYou(800, 1000)).toBe(true);
    expect(topicBudgetNeedsYou(3, 5)).toBe(false);
    expect(topicBudgetNeedsYou(4, 5)).toBe(true);
    expect(topicBudgetNeedsYou(1000, 1000)).toBe(true);

    expect(topicBudgetExhausted(999, 1000)).toBe(false);
    expect(topicBudgetExhausted(1000, 1000)).toBe(true);
    expect(topicBudgetExhausted(1200, 1000)).toBe(true);

    expect(rootTokenLimit(null, 800, 500)).toBeNull();
    expect(rootTokenLimit(1000, 800, 500)).toBe(700);
    expect(rootTokenLimit(1000, 1050, 500)).toBe(450);
    expect(rootTokenLimit(1000, 1600, 500)).toBe(0);

    expect(topicBudgetView({ budget: null }, 500)).toBeNull();
    expect(topicBudgetView({ budget: 1000 }, 500)).toEqual({ limit: 1000, spent: 500, unit: TOPIC_BUDGET_UNIT });
  });

  it('is kept with the topic, and refused for an archived or unknown one', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'desktop-topic-budget-store-'));
    const file = path.join(dir, 'store.sqlite');
    try {
      const store = HostStore.open(file);
      store.saveBot(WRITER);
      store.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));
      const post = store.recordTopicPost({
        actionId: 'p1', author: 'user', channelId: 'desk', title: 'Budget topic', text: 'Budget topic',
        mentions: [], targets: [WRITER.id], tags: [],
      });
      expect(store.topic(post.topicId).budget).toBeNull();

      store.setTopicBudget(post.topicId, 5000);
      expect(store.topic(post.topicId).budget).toBe(5000);
      store.close();

      const reopened = HostStore.open(file);
      expect(reopened.topic(post.topicId).budget).toBe(5000);
      reopened.setTopicBudget(post.topicId, null);
      expect(reopened.topic(post.topicId).budget).toBeNull();
      expect(() => reopened.setTopicBudget(post.topicId, 0)).toThrow();
      expect(() => reopened.setTopicBudget('missing', 1000)).toThrow(StoreConflictError);
      reopened.archiveTopic(post.topicId);
      expect(() => reopened.setTopicBudget(post.topicId, 1000)).toThrow(StoreConflictError);
      reopened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
