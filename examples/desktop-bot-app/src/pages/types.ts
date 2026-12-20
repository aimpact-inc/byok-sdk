import type { PAGE_MIME_TYPE } from './limits.ts';

/** Transcript and Library key for a web page artifact (`p` is taken by `PromptItem`). */
export type PageItemId = `g${number}`;

export interface PageVersionSummary {
  readonly version: number;
  readonly bytes: number;
  readonly note?: string;
  readonly createdAt: number;
}

export interface PageWriteResult {
  readonly pageId: number;
  readonly version: number;
}

export interface PageListItem {
  readonly pageId: number;
  readonly title: string;
  readonly version: number;
}

export type PageReadResult =
  | {
    readonly pageId: number;
    readonly title: string;
    readonly version: number;
    readonly mimeType: typeof PAGE_MIME_TYPE;
    readonly html: string;
    /** The page's address on claude.ai, when Claude published it with its own Artifact tool. */
    readonly artifactUrl?: string;
  }
  | {
    readonly pages: readonly PageListItem[];
  };

export type PageErrorCode =
  | 'PAGE_INVALID'
  | 'PAGE_TOO_LARGE'
  | 'PAGE_VERSION_LIMIT'
  | 'PAGE_COUNT_LIMIT'
  | 'PAGE_STORAGE_LIMIT'
  | 'PAGE_TURN_LIMIT'
  | 'PAGE_NOT_FOUND'
  | 'PAGE_VERSION_CONFLICT'
  | 'PAGE_EDIT_NOT_FOUND'
  | 'PAGE_EDIT_AMBIGUOUS'
  | 'PAGE_TASK_INACTIVE';

export interface PageIssue {
  readonly pointer: string;
  readonly keyword: string;
  readonly message: string;
}

export interface PageFailure {
  readonly error: PageErrorCode;
  readonly reason: string;
  readonly issues: readonly PageIssue[];
  readonly currentVersion?: number;
}

export type PageOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: PageFailure };

export function refusePage(
  error: PageErrorCode,
  reason: string,
  pointer: string,
  message: string,
  extra?: { readonly currentVersion?: number },
): { readonly ok: false; readonly failure: PageFailure } {
  return {
    ok: false,
    failure: {
      error,
      reason,
      issues: [{ pointer, keyword: reason, message }],
      ...(extra?.currentVersion === undefined ? {} : { currentVersion: extra.currentVersion }),
    },
  };
}

export const pageTaskInactive = () =>
  refusePage('PAGE_TASK_INACTIVE', 'task-inactive', '', 'This task can no longer use the pages toolset');
