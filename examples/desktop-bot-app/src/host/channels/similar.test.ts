import { describe, expect, it } from 'vitest';
import { SIMILAR_LIMIT, SIMILAR_MIN_CODE_POINTS, SIMILAR_THRESHOLD, similarTopics, type SimilarTopicCandidate } from './similar.ts';
import { similarParams } from './view.ts';
import { BridgeError } from '../../bridge/protocol.ts';

describe('similarTopics (#3049)', () => {
  it('ranks Chinese topics by character-bigram Jaccard, ignores whitespace, and includes archived topics', () => {
    const candidates: SimilarTopicCandidate[] = [
      { topicId: 't-exact', title: '港股财报季复盘清单', firstPost: '港股财报季复盘清单', archived: true, at: 100 },
      { topicId: 't-close', title: '港股财报季复盘', firstPost: '港股财报季复盘要点整理', archived: false, at: 200 },
      { topicId: 't-far', title: '周末郊游路线', firstPost: '周末郊游路线推荐和装备清单', archived: false, at: 300 },
    ];
    expect(similarTopics(candidates, '港股 财报季 复盘清单')).toEqual([
      { topicId: 't-exact', title: '港股财报季复盘清单', archived: true, at: 100 },
      { topicId: 't-close', title: '港股财报季复盘', archived: false, at: 200 },
    ]);
  });

  it('ranks English topics case-insensitively without whitespace sensitivity and caps results at 3 best-first', () => {
    const candidates: SimilarTopicCandidate[] = [
      { topicId: 't-4', title: 'Release checklist v1', firstPost: 'Release checklist v1 notes extra words', archived: false, at: 400 },
      { topicId: 't-2', title: 'Release checklist', firstPost: 'Release checklist for desktop', archived: false, at: 200 },
      { topicId: 't-1', title: 'Release checklist', firstPost: 'Release checklist', archived: true, at: 100 },
      { topicId: 't-3', title: 'Release checklist v2', firstPost: 'Release checklist v2', archived: false, at: 300 },
      { topicId: 't-unrelated', title: 'Quarterly budget review', firstPost: 'Compare revenue against forecast', archived: false, at: 500 },
    ];
    const results = similarTopics(candidates, '  RELEASE   Checklist  ');
    expect(results).toHaveLength(SIMILAR_LIMIT);
    expect(results.map(item => item.topicId)).toEqual(['t-1', 't-3', 't-2']);
    expect(results[0]).toEqual({ topicId: 't-1', title: 'Release checklist', archived: true, at: 100 });
  });

  it('breaks equal-score ties by newest activity first', () => {
    const candidates: SimilarTopicCandidate[] = [
      { topicId: 't-older', title: 'Deployment runbook', firstPost: 'Deployment runbook', archived: false, at: 100 },
      { topicId: 't-newer', title: 'Deployment runbook', firstPost: 'Deployment runbook', archived: false, at: 200 },
    ];
    expect(similarTopics(candidates, 'deployment runbook').map(item => item.topicId)).toEqual(['t-newer', 't-older']);
  });

  it('skips queries shorter than 6 non-whitespace code points (including emoji and CJK)', () => {
    const candidates: SimilarTopicCandidate[] = [
      { topicId: 't-zh', title: '如何配置环', firstPost: '如何配置环', archived: false, at: 100 },
      { topicId: 't-en', title: 'hello', firstPost: 'hello', archived: false, at: 100 },
      { topicId: 't-emoji', title: '🚀🔥✨🎉💡', firstPost: '🚀🔥✨🎉💡', archived: false, at: 100 },
    ];
    expect(SIMILAR_MIN_CODE_POINTS).toBe(6);
    expect(SIMILAR_THRESHOLD).toBe(0.35);
    expect(similarTopics(candidates, '如何配置环')).toEqual([]);
    expect(similarTopics(candidates, 'h e l l o')).toEqual([]);
    expect(similarTopics(candidates, '🚀🔥✨🎉💡')).toEqual([]);
    expect(similarTopics(candidates, '')).toEqual([]);
  });

  it('enforces the 0.35 threshold boundary', () => {
    // Query "abcdef" -> 5 bigrams: ab, bc, cd, de, ef.
    // Candidate "abcxyz" -> 5 bigrams: ab, bc, cx, xy, yz -> intersection=2, union=8 -> 0.25 (< 0.35).
    // Candidate "abcdxy" -> 5 bigrams: ab, bc, cd, dx, xy -> intersection=3, union=7 -> 0.428 (>= 0.35).
    const candidates: SimilarTopicCandidate[] = [
      { topicId: 'below', title: 'abcxyz', firstPost: 'abcxyz', archived: false, at: 100 },
      { topicId: 'above', title: 'abcdxy', firstPost: 'abcdxy', archived: false, at: 100 },
    ];
    expect(similarTopics(candidates, 'abcdef').map(item => item.topicId)).toEqual(['above']);
  });

  it('validates channel.similar params at the bridge boundary', () => {
    expect(similarParams({ channelId: 'desk', text: '' })).toEqual({ channelId: 'desk', text: '' });
    expect(similarParams({ channelId: 'desk', text: 'Deploy checklist' })).toEqual({ channelId: 'desk', text: 'Deploy checklist' });
    expect(() => similarParams(null)).toThrow(BridgeError);
    expect(() => similarParams({ channelId: '', text: 'abcdef' })).toThrow(BridgeError);
    expect(() => similarParams({ channelId: 'desk', text: 123 })).toThrow(BridgeError);
  });
});
