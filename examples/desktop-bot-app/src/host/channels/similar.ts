/**
 * Similar-topic hint matching (#3049 item 3): character-bigram Jaccard over (title + first owner post)
 * vs draft text, lower-cased with whitespace removed so CJK and Latin text share one rule.
 */

/** Minimum normalized query length (Unicode code points) before suggesting similar topics. */
export const SIMILAR_MIN_CODE_POINTS = 6;
/** Minimum character-bigram Jaccard similarity score to include a topic. */
export const SIMILAR_THRESHOLD = 0.35;
/** Maximum number of similar topics returned. */
export const SIMILAR_LIMIT = 3;

export interface SimilarTopicCandidate {
  readonly topicId: string;
  readonly title: string;
  readonly firstPost: string;
  readonly archived: boolean;
  readonly at: number;
}

export interface SimilarTopic {
  readonly topicId: string;
  readonly title: string;
  readonly archived: boolean;
  readonly at: number;
}

function normalizedCodePoints(text: string): string[] {
  return [...text.toLowerCase().replace(/\s+/gu, '')];
}

/** Whether `text` meets the minimum non-whitespace code-point length for similarity matching. */
export function hasSimilarQuery(text: string): boolean {
  return normalizedCodePoints(text).length >= SIMILAR_MIN_CODE_POINTS;
}

function addBigrams(target: Set<string>, points: readonly string[]): void {
  for (let i = 0; i < points.length - 1; i++) {
    target.add(points[i]! + points[i + 1]!);
  }
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let intersection = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const gram of small) {
    if (large.has(gram)) intersection++;
  }
  return intersection / (a.size + b.size - intersection);
}

/**
 * Ranks up to {@link SIMILAR_LIMIT} topics similar to `text`, best score first (archived topics included).
 * Skips when `text` has fewer than {@link SIMILAR_MIN_CODE_POINTS} non-whitespace Unicode code points.
 */
export function similarTopics(candidates: readonly SimilarTopicCandidate[], text: string): SimilarTopic[] {
  const queryPoints = normalizedCodePoints(text);
  if (queryPoints.length < SIMILAR_MIN_CODE_POINTS) return [];
  const queryBigrams = new Set<string>();
  addBigrams(queryBigrams, queryPoints);

  const ranked: Array<{ readonly topic: SimilarTopic; readonly score: number }> = [];
  for (const candidate of candidates) {
    const docBigrams = new Set<string>();
    addBigrams(docBigrams, normalizedCodePoints(candidate.title));
    addBigrams(docBigrams, normalizedCodePoints(candidate.firstPost));
    const score = jaccard(queryBigrams, docBigrams);
    if (score >= SIMILAR_THRESHOLD) {
      ranked.push({
        topic: { topicId: candidate.topicId, title: candidate.title, archived: candidate.archived, at: candidate.at },
        score,
      });
    }
  }
  ranked.sort((a, b) => b.score - a.score || b.topic.at - a.topic.at || a.topic.topicId.localeCompare(b.topic.topicId));
  return ranked.slice(0, SIMILAR_LIMIT).map(entry => entry.topic);
}
