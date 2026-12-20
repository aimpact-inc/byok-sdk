/**
 * The confirmation card that lets a Creator preview read live data for a while (#3410). The agent only proposes it:
 * `request_live_reads` computes the draft, the agent ends its Turn with that card, and only the owner's confirm on it
 * issues the permission. Type-only imports: the conversation's card projection reads this file.
 */
import type { ConfirmableSpec } from '@byok-sdk/bot-collaboration/host-kit';
import { PREVIEW_LIVE_MINUTES_MAX, PREVIEW_LIVE_OPERATIONS_MAX } from './protocol.ts';

export const CREATOR_PREVIEW_READ_ACTION = 'creator_preview_read' as const;

/** One operation the card names, with the words the card shows for it. */
export interface PreviewReadOperation {
  readonly id: string;
  /** The operation's label, or its tool's name when it has none. */
  readonly label: string;
}

/** The card's draft, exactly as `request_live_reads` computed it. A card whose draft differs is refused. */
export interface PreviewReadDraft {
  readonly pluginId: string;
  /** The draft's lineage: the permission ends if the draft is replaced. */
  readonly lineageId: string;
  /** The access the draft asks for: the permission ends when an edit changes it. */
  readonly capabilityDigest: string;
  /** The draft's name from its manifest. */
  readonly plugin: string;
  /** The toolset's id in the manifest; one card covers one toolset. */
  readonly toolset: string;
  /** The one host the toolset reads from. */
  readonly host: string;
  /** The saved key the reads send, when the toolset needs one. */
  readonly secret?: { readonly key: string; readonly title: string };
  readonly operations: readonly PreviewReadOperation[];
  readonly minutes: number;
}

// Each bound is the bound of the manifest field the value comes from, so every draft the Host computes fits;
// together they keep the draft under K8's draft bound.
const WORDS = { type: 'string', minLength: 1, maxLength: 128 } as const;
const LOGICAL_ID = { type: 'string', minLength: 1, maxLength: 32 } as const;

/** Connecting nothing but the Host's own state: the run is short. */
export const CREATOR_PREVIEW_READ_RUN_DEADLINE_MS = 15_000;

export const CREATOR_PREVIEW_READ_BRANCH: ConfirmableSpec = {
  action: CREATOR_PREVIEW_READ_ACTION,
  runDeadlineMs: CREATOR_PREVIEW_READ_RUN_DEADLINE_MS,
  draft: {
    type: 'object',
    additionalProperties: false,
    required: ['pluginId', 'lineageId', 'capabilityDigest', 'plugin', 'toolset', 'host', 'operations', 'minutes'],
    properties: {
      pluginId: { type: 'string', minLength: 3, maxLength: 48 },
      lineageId: { type: 'string', minLength: 36, maxLength: 36 },
      capabilityDigest: { type: 'string', minLength: 64, maxLength: 64 },
      plugin: WORDS,
      toolset: LOGICAL_ID,
      host: { type: 'string', minLength: 1, maxLength: 253 },
      secret: {
        type: 'object', additionalProperties: false, required: ['key', 'title'],
        properties: { key: { type: 'string', minLength: 1, maxLength: 64 }, title: WORDS },
      },
      operations: {
        type: 'array', minItems: 1, maxItems: PREVIEW_LIVE_OPERATIONS_MAX,
        items: { type: 'object', additionalProperties: false, required: ['id', 'label'], properties: { id: LOGICAL_ID, label: WORDS } },
      },
      minutes: { type: 'integer', minimum: 1, maximum: PREVIEW_LIVE_MINUTES_MAX },
    },
  },
};
