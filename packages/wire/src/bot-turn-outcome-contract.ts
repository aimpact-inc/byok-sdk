/**
 * Rules of the bot-turn-outcome.v4 contract that the K7 schema subset cannot
 * express. `ResultContract.admit` runs them after the schema check when the
 * offer names this contract. Only type imports from result-schema, so
 * result-schema can dispatch here without an import cycle.
 */
import type { Mismatch } from './result-schema.js';
import { isReactionEmoji } from './reaction-emoji.js';
import { checkRoutineSchedule, type RoutineSchedule } from './routine-schedule.js';

export const CONTRACT = 'bot-turn-outcome.v4';
/** Every version of the SDK Bot Turn outcome contract shares this prefix. */
export const BOT_TURN_OUTCOME_CONTRACT_PREFIX = 'bot-turn-outcome.';

/** One reference token of an RFC 6901 JSON Pointer. */
export const token = (key: string | number): string => String(key).replace(/~/g, '~0').replace(/\//g, '~1');
export const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function blankText(value: unknown, pointer: string, found: Mismatch[]): void {
  if (typeof value === 'string') {
    if (value.trim() === '') found.push({ pointer, keyword: 'blank-text', problem: 'Blank text' });
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => blankText(item, `${pointer}/${index}`, found));
  } else if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      // The Host defines the draft schema; its strings are outside this rule.
      if (key === 'draft' && /^\/confirmable_action\/\d+$/.test(pointer)) continue;
      blankText(child, `${pointer}/${token(key)}`, found);
    }
  }
}

const items = (value: unknown): [Record<string, unknown>, number][] =>
  Array.isArray(value) ? value.flatMap((item: unknown, index) => isObject(item) ? [[item, index] as [Record<string, unknown>, number]] : []) : [];

/** Each later repeat of a string in `values` (at `pointer/<index><suffix>`) is `keyword`. */
function repeats(values: [unknown, string][], keyword: string, problem: string, found: Mismatch[]): void {
  const seen = new Set<string>();
  for (const [value, pointer] of values) {
    if (typeof value !== 'string') continue;
    if (seen.has(value)) found.push({ pointer, keyword, problem });
    seen.add(value);
  }
}
const repeatedField = (outcome: Record<string, unknown>, kind: string, field: string, keyword: string, problem: string, found: Mismatch[]) =>
  repeats(items(outcome[kind]).map(([item, index]) => [item[field], `/${kind}/${index}/${field}`]), keyword, problem, found);

/**
 * Any JSON value; a part of the wrong shape is skipped. Messages never echo
 * a model-written value. The caller caps the list. Each repeat is reported
 * at the later occurrence.
 * - `blank-text`: a string that is empty after trim(), outside
 *   confirmable_action[*].draft.
 * - `duplicate-option-id`: an option id repeated within ask_user.
 * - `recommended-not-option`: an ask_user single_choice recommended id outside options[].id.
 * - `default-not-option`: an ask_user single_choice expires.default id outside options[].id.
 * - `duplicate-local-id`: an open_thread localId repeated.
 * - `duplicate-thread-id`: a threadId repeated within message_thread, resolve_thread, retitle_thread, or retarget_thread.
 * - `duplicate-forward`: a forward_to_thread item that repeats the messageRef and threadId of an earlier one.
 * - `invalid-emoji`: a react emoji that is not one RGI emoji grapheme of at most REACTION_EMOJI_MAX_BYTES UTF-8 bytes.
 * - `duplicate-reaction`: a react item that repeats the messageRef and emoji of an earlier one.
 * - `duplicate-id`: a cancel_routine routineId repeated.
 * - `empty-update`: an update_routine with neither schedule nor prompt.
 * - `schedule-invalid`, `schedule-unreachable`, `schedule-beyond-horizon`,
 *   `tz-invalid`: a create_routine or update_routine schedule that
 *   checkRoutineSchedule refuses, with its code.
 */
export function botTurnOutcomeMismatches(outcome: unknown): Mismatch[] {
  const found: Mismatch[] = [];
  blankText(outcome, '', found);
  if (!isObject(outcome)) return found;
  if (isObject(outcome.ask_user)) {
    const options = outcome.ask_user.options;
    if (Array.isArray(options)) {
      repeats(options.map((option: unknown, index) => [isObject(option) ? option.id : undefined, `/ask_user/options/${index}/id`]),
        'duplicate-option-id', 'Duplicate option id', found);
      const optionIds = new Set(options.flatMap((option: unknown) => (isObject(option) && typeof option.id === 'string' ? [option.id] : [])));
      if (typeof outcome.ask_user.recommended === 'string' && !optionIds.has(outcome.ask_user.recommended)) {
        found.push({ pointer: '/ask_user/recommended', keyword: 'recommended-not-option', problem: 'Recommended must be an option id' });
      }
      if (isObject(outcome.ask_user.expires) && typeof outcome.ask_user.expires.default === 'string' && !optionIds.has(outcome.ask_user.expires.default)) {
        found.push({ pointer: '/ask_user/expires/default', keyword: 'default-not-option', problem: 'Expiry default must be an option id' });
      }
    }
  }
  repeatedField(outcome, 'open_thread', 'localId', 'duplicate-local-id', 'Duplicate localId', found);
  for (const kind of ['message_thread', 'resolve_thread', 'retitle_thread', 'retarget_thread'] as const) {
    repeatedField(outcome, kind, 'threadId', 'duplicate-thread-id', 'Duplicate threadId', found);
  }
  repeats(items(outcome.forward_to_thread).map(([item, index]) => [
    typeof item.messageRef === 'string' && typeof item.threadId === 'string' ? JSON.stringify([item.messageRef, item.threadId]) : undefined,
    `/forward_to_thread/${index}`]), 'duplicate-forward', 'Duplicate forward', found);
  for (const [item, index] of items(outcome.react)) {
    if (typeof item.emoji === 'string' && !isReactionEmoji(item.emoji)) {
      found.push({ pointer: `/react/${index}/emoji`, keyword: 'invalid-emoji', problem: 'Reaction must be one RGI emoji grapheme' });
    }
  }
  repeats(items(outcome.react).map(([item, index]) => [
    typeof item.messageRef === 'string' && typeof item.emoji === 'string' ? JSON.stringify([item.messageRef, item.emoji]) : undefined,
    `/react/${index}`]), 'duplicate-reaction', 'Duplicate reaction', found);
  repeatedField(outcome, 'cancel_routine', 'routineId', 'duplicate-id', 'Duplicate routineId', found);
  for (const [item, index] of items(outcome.update_routine)) {
    if (item.schedule === undefined && item.prompt === undefined) {
      found.push({ pointer: `/update_routine/${index}`, keyword: 'empty-update', problem: 'An update must change schedule or prompt' });
    }
  }
  for (const kind of ['create_routine', 'update_routine']) {
    for (const [item, index] of items(outcome[kind])) {
      if (!isObject(item.schedule)) continue;
      const check = checkRoutineSchedule(item.schedule as unknown as RoutineSchedule);
      if (!check.ok) found.push({ pointer: `/${kind}/${index}/schedule`, keyword: check.code.replace(/_/g, '-'), problem: check.message });
    }
  }
  return found;
}
