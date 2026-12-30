/**
 * The order of the widgets (`w<n>`), reports (`r<n>`) and web pages (`g<n>`) of a thread, for its carousel and for the
 * Library.
 */
import type { PageItemId } from '../../pages/types.ts';
import type { WidgetItemId } from '../../widgets/spec.ts';
import type { ReportItemId } from '../store/types.ts';

/** The key of an artifact in its thread's transcript, which `thread.items` holds and the detail panel or browser opens. */
export type ArtifactKey = WidgetItemId | ReportItemId | PageItemId;

/** What the order reads of one artifact. `at`: when it was made, epoch ms. */
export interface ArtifactPlace {
  readonly at: number;
  readonly key: ArtifactKey;
}

/** The later one first. Of the same moment pages come before reports before widgets, and then the higher id. */
export const compareNewestFirst = (a: ArtifactPlace, b: ArtifactPlace): number =>
  b.at - a.at || rankOf(b.key) - rankOf(a.key) || Number(b.key.slice(1)) - Number(a.key.slice(1));

export const newestFirst = <T extends ArtifactPlace>(artifacts: readonly T[]): T[] => [...artifacts].sort(compareNewestFirst);

function rankOf(key: ArtifactKey): number {
  if (key.startsWith('w')) return 0;
  return key.startsWith('r') ? 1 : 2;
}
