/**
 * The message that a sealed `task.offer` or `task.steer` becomes when its
 * content is open. The caller opens the content and keeps its own rules: the
 * scope policy, the routine's expiry and the sealing key.
 */
import { InputImagesSchema, type InputImageBlobRef } from './messages-common.js';
import { type TaskOfferPlainPayload, TaskOfferPlainPayloadSchema, type TaskOfferSealedPayload } from './messages-task-offer.js';
import { SEALED_SPLIT_TABLE } from './sealed-split-table.js';

/** The object that a sealed content holds, from `UnopenedContent.open`. */
type Opened = { readonly [field: string]: unknown };

export type PlainOfferResult =
  | { readonly ok: true; readonly offer: TaskOfferPlainPayload }
  | { readonly ok: false; readonly code: 'sealed_open_failed' | 'sealing_policy_mismatch' };

/** The text and the images of an opened steer. The text has no limit of its own. */
export interface OpenedSteer {
  readonly text: string;
  readonly images?: readonly InputImageBlobRef[];
}

export type PlainSteerResult =
  | { readonly ok: true; readonly steer: OpenedSteer }
  | { readonly ok: false; readonly code: 'sealed_open_failed' };

const OPEN_FAILED = Object.freeze({ ok: false, code: 'sealed_open_failed' } as const);

/** The offer that the client wrote. `opened` is there exactly when the task seals its input. */
export function plainOffer(sealedOffer: TaskOfferSealedPayload, opened?: Opened): PlainOfferResult {
  const { sealing, sealed: _sealed, routineRef: _routineRef, ...plain } = sealedOffer;
  if (sealing.categories.includes('task-input') !== (opened !== undefined)) return OPEN_FAILED;
  const moved: readonly string[] = SEALED_SPLIT_TABLE['task.offer'].moved;
  if (opened !== undefined && Object.keys(opened).some((field) => !moved.includes(field))) return OPEN_FAILED;
  // Nothing seals the bytes of a blob, so a sealed instruction is a text.
  if (typeof opened?.instruction === 'object' && opened.instruction !== null) return { ok: false, code: 'sealing_policy_mismatch' };
  const parsed = TaskOfferPlainPayloadSchema.safeParse({ ...plain, ...opened });
  return parsed.success ? { ok: true, offer: parsed.data } : OPEN_FAILED;
}

/** The text and the images of an opened steer. */
export function plainSteer(opened: Opened): PlainSteerResult {
  const { text, images, ...rest } = opened;
  const parsed = InputImagesSchema.optional().safeParse(images);
  if (typeof text !== 'string' || !parsed.success || Object.keys(rest).length > 0) return OPEN_FAILED;
  return { ok: true, steer: { text, ...(parsed.data === undefined ? {} : { images: parsed.data }) } };
}
