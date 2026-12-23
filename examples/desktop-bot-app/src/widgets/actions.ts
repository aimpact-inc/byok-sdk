import { isPlainObject } from './spec.ts';
import type { WidgetActionTable } from './translate.ts';

/**
 * A widget action checked against the item record that the Host admitted (ADR-068 D2) and the app's action table. The
 * record's `Form` or `Confirm` names the action as its event; each event context member reads one `ChoicePicker`.
 */

export type ActionValues = { choice: string } | { choices: string[] } | Record<string, string>;
type ActionFailure = { ok: false; message: string };
export type ActionResult = { ok: true; values: ActionValues; text: string } | ActionFailure;

interface RecordLike {
  readonly components: readonly Readonly<Record<string, unknown>>[];
}

interface Picker {
  /** The `/ui` path it writes: `/ui/choice` or `/ui/choices` for a choice widget, `/ui/f<n>` for a form field. */
  readonly path: string;
  readonly label: string;
  readonly multiple: boolean;
  readonly options: readonly { readonly label: string; readonly value: string }[];
}

const refuse = (message: string): ActionFailure => ({ ok: false, message });

function ownValue(input: Record<string, unknown> | readonly unknown[], key: PropertyKey) {
  const descriptor: TypedPropertyDescriptor<unknown> | undefined = Object.getOwnPropertyDescriptor(input, key);
  return descriptor?.value;
}

/** The event context path of each value key and the picker that writes it. Only this module's translator wrote the record. */
function pickersOf(record: RecordLike, form: Readonly<Record<string, unknown>>): Map<string, Picker> {
  const byPath = new Map<string, Picker>();
  for (const component of record.components) {
    const value = component.value;
    if (component.component !== 'ChoicePicker' || !isPlainObject(value) || typeof value['@path'] !== 'string') continue;
    byPath.set(value['@path'], {
      path: value['@path'],
      label: component.label as string,
      multiple: component.selectionMode === 'multiple',
      options: component.options as Picker['options'],
    });
  }
  const context = (form.action as { event: { context?: Record<string, { '@path': string }> } }).event.context ?? {};
  return new Map(Object.entries(context).map(([key, read]) => [key, byPath.get(read['@path'])!]));
}

const quote = JSON.stringify;
const labelAndId = (label: string, id: string) => `${quote(label)} (${quote(id)})`;

/**
 * Checks a first submission of `action` against the widget's current record and the app's facts of it (ADR-053 D7.5,
 * step 3), and projects it as the input text the Bot reads. `{}` answers a `Confirm`; `{ choice }` or `{ choices }` a
 * choice widget; a form gives each field its option value, or `''` when an optional field is unanswered.
 */
export function checkWidgetAction(record: RecordLike, actions: WidgetActionTable, action: string, values: unknown): ActionResult {
  const facts = Object.hasOwn(actions, action) ? actions[action]! : undefined;
  const owner = record.components.find(component =>
    (component.component === 'Form' || component.component === 'Confirm')
    && (component.action as { event?: { name?: unknown } } | undefined)?.event?.name === action);
  if (facts === undefined || owner === undefined) return refuse('Action does not match an action declared by this widget');
  if (!isPlainObject(values)) return refuse('Widget action values must be an object');
  const lines = [`Widget action ${labelAndId(facts.label, action)}`];
  if (owner.component === 'Confirm') {
    if (Reflect.ownKeys(values).length !== 0) return refuse('Confirmation action values must be an empty object');
    lines.push(`Confirmed: ${quote(owner.message)}`);
    return { ok: true, values: {}, text: lines.join('\n') };
  }

  const pickers = pickersOf(record, owner);
  if (Reflect.ownKeys(values).length !== pickers.size || !Object.keys(values).every(key => pickers.has(key))) {
    return refuse(`Widget action values must contain exactly ${[...pickers.keys()].map(key => quote(key)).join(', ')}`);
  }
  const required = new Set(facts.required ?? []);
  const entries: [string, string | string[]][] = [];
  for (const [key, picker] of pickers) {
    const value = ownValue(values, key);
    if (picker.multiple) {
      if (!Array.isArray(value) || Reflect.ownKeys(value).length !== value.length + 1) return refuse(`${key} must be an array of option values`);
      const chosen = new Set<string>();
      for (let index = 0; index < value.length; index++) {
        const id = ownValue(value, index);
        if (typeof id !== 'string' || !picker.options.some(option => option.value === id) || chosen.has(id)) {
          return refuse(`Each of ${key} must be a different declared option value`);
        }
        chosen.add(id);
      }
      if (chosen.size === 0) return refuse(`${key} must name at least one option`);
      const ordered = picker.options.filter(option => chosen.has(option.value));
      entries.push([key, ordered.map(option => option.value)]);
      lines.push(`Prompt: ${quote(picker.label)}`, ...ordered.map(option => `Selected ${labelAndId(option.label, option.value)}`));
      continue;
    }
    // A field starts at '' and holds null once its picked option is pressed again.
    if (value === '' || value === null) {
      // Only a form field can be left unanswered, and only when the action does not require it.
      if (picker.path === '/ui/choice' || required.has(key)) return refuse(`${quote(key)} is required`);
      entries.push([key, '']);
      continue;
    }
    if (typeof value !== 'string') return refuse(`${key} must be a declared option value`);
    const option = picker.options.find(candidate => candidate.value === value);
    if (option === undefined) return refuse(`${key} must be a declared option value`);
    entries.push([key, value]);
    lines.push(picker.path === '/ui/choice'
      ? `Prompt: ${quote(picker.label)}\nSelected ${labelAndId(option.label, option.value)}`
      : `${labelAndId(picker.label, key)}: ${labelAndId(option.label, option.value)}`);
  }
  // fromEntries creates own data properties for field ids such as __proto__.
  return { ok: true, values: Object.fromEntries(entries) as ActionValues, text: lines.join('\n') };
}
