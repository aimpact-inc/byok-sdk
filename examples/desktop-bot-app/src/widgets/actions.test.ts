import { describe, expect, it } from 'vitest';
import { admitWidget } from '../host/widgets/service.ts';
import { checkWidgetAction } from './actions.ts';
import type { ActionSpec, BaseModelArgs, BasePropsMap } from './spec.ts';

const submit: ActionSpec = { actionId: 'submit', label: 'Submit' };
const single: BasePropsMap['choice'] = {
  prompt: 'Pick an option', mode: 'single', submit,
  options: [{ id: 'b', label: 'B' }, { id: 'a', label: 'A' }, { id: 'c', label: 'C' }],
};
const multi: BasePropsMap['choice'] = { ...single, mode: 'multi' };
const form: BasePropsMap['form'] = {
  submit,
  fields: [
    { id: 'enabled', type: 'select', label: 'Enabled', options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }], default: 'yes' },
    { id: 'region', type: 'select', label: 'Region', options: [{ value: 'a', label: 'A' }], required: true, default: 'a' },
    { id: '__proto__', type: 'select', label: 'Mode', options: [{ value: 'b', label: 'B' }], default: 'b' },
    { id: 'constructor', type: 'select', label: 'Category', options: [{ value: 'c', label: 'C' }] },
  ],
};
const confirm: BasePropsMap['confirm_action'] = { description: 'Confirm the change', action: submit };

/** A first submission checked against the record and action table that gen-ui admitted for the call. */
function check(args: BaseModelArgs, action: string, values: unknown) {
  const admitted = admitWidget(args, undefined)('w1', undefined);
  if (!admitted.ok) throw new Error(`The widget was refused: ${JSON.stringify(admitted.failure)}`);
  return checkWidgetAction(admitted.value.record, admitted.value.actions, action, values);
}

function expectRefused(result: ReturnType<typeof checkWidgetAction>): void {
  expect(result).toEqual({ ok: false, message: expect.any(String) });
}

const accepted = (values: unknown) => ({ ok: true, values, text: expect.any(String) });

describe('widget action text', () => {
  const project = (args: BaseModelArgs, values: unknown): string => {
    const checked = check(args, submit.actionId, values);
    if (!checked.ok) throw new Error(checked.message);
    return checked.text;
  };

  it('names the selected single option and quotes embedded line breaks', () => {
    const props = { ...single, prompt: 'Pick\none', options: [{ id: 'a', label: 'An "option"' }] };
    expect(project({ component: 'choice', props }, { choice: 'a' })).toBe([
      'Widget action "Submit" ("submit")', 'Prompt: "Pick\\none"', 'Selected "An \\"option\\"" ("a")',
    ].join('\n'));
  });

  it('names all selected options in widget order', () => {
    expect(project({ component: 'choice', props: multi }, { choices: ['a', 'b'] })).toBe([
      'Widget action "Submit" ("submit")', 'Prompt: "Pick an option"', 'Selected "B" ("b")', 'Selected "A" ("a")',
    ].join('\n'));
  });

  it('names only answered form fields in spec order', () => {
    const args = { component: 'form', props: form } as const;
    const expected = [
      'Widget action "Submit" ("submit")', '"Enabled" ("enabled"): "No" ("no")', '"Region" ("region"): "A" ("a")',
      '"Category" ("constructor"): "C" ("c")',
    ].join('\n');
    expect(project(args, JSON.parse('{"constructor":"c","region":"a","enabled":"no","__proto__":""}'))).toBe(expected);
    expect(project(args, JSON.parse('{"enabled":"no","__proto__":"","region":"a","constructor":"c"}'))).toBe(expected);
  });

  it('states that the action description was confirmed', () => {
    expect(project({ component: 'confirm_action', props: confirm }, {}))
      .toBe('Widget action "Submit" ("submit")\nConfirmed: "Confirm the change"');
  });
});

describe('widget actions', () => {
  it('refuses an action on a component with no action', () => {
    expectRefused(check({ component: 'text', props: { markdown: 'Read this' } }, 'submit', {}));
  });

  it.each([
    { component: 'choice', props: single },
    { component: 'form', props: form },
    { component: 'confirm_action', props: confirm },
  ] as const)('refuses an undeclared action on $component', args => {
    expectRefused(check(args, 'Submit', {}));
  });

  it('refuses values outside the object shape', () => {
    expectRefused(check({ component: 'confirm_action', props: confirm }, 'submit', []));
  });

  it('accepts an empty confirmation, whose action the app always confirms first', () => {
    const admitted = admitWidget({ component: 'confirm_action', props: confirm }, undefined)('w1', undefined);
    expect(admitted.ok).toBe(true);
    expect(admitted.ok && admitted.value.actions[submit.actionId]).toEqual({ label: 'Submit', confirm: { title: '', body: '', confirmLabel: '' } });
    expect(check({ component: 'confirm_action', props: confirm }, 'submit', {})).toEqual(accepted({}));
  });

  it('refuses a confirmation with a member', () => {
    expectRefused(check({ component: 'confirm_action', props: confirm }, 'submit', { confirmed: true }));
  });

  it('keeps a prototype-named action id as an own action', () => {
    const action = { actionId: '__proto__', label: 'Go' };
    expect(check({ component: 'confirm_action', props: { ...confirm, action } }, '__proto__', {})).toEqual(accepted({}));
  });
});

describe('choice actions', () => {
  it('accepts a declared single option ID', () => {
    expect(check({ component: 'choice', props: single }, 'submit', { choice: 'a' })).toEqual(accepted({ choice: 'a' }));
  });

  it.each([
    { name: 'a missing choice key', values: {} },
    { name: 'an extra key', values: { choice: 'a', other: 'b' } },
    { name: 'an undeclared option ID', values: { choice: 'other' } },
    { name: 'no answer', values: { choice: '' } },
  ])('refuses $name for a single choice', ({ values }) => {
    expectRefused(check({ component: 'choice', props: single }, 'submit', values));
  });

  it('accepts declared options in any order and keeps them in widget option order', () => {
    expect(check({ component: 'choice', props: multi }, 'submit', { choices: ['c', 'b'] })).toEqual(accepted({ choices: ['b', 'c'] }));
  });

  it.each([
    { name: 'single-choice shape', values: { choice: 'b' } },
    { name: 'a scalar', values: { choices: 'b' } },
    { name: 'no option', values: { choices: [] } },
    { name: 'an undeclared option ID', values: { choices: ['other'] } },
    { name: 'a duplicate option', values: { choices: ['b', 'b'] } },
    { name: 'an empty array slot', values: { choices: Array<string>(1) } },
    { name: 'an extra array property', values: { choices: Object.assign(['b'], { other: 'a' }) } },
  ])('refuses $name for a multi choice', ({ values }) => {
    expectRefused(check({ component: 'choice', props: multi }, 'submit', values));
  });
});

describe('form actions', () => {
  it('keeps submitted prototype-named fields as own values', () => {
    const values = JSON.parse('{"enabled":"no","region":"a","__proto__":"b","constructor":"c"}') as Record<string, string>;
    const result = check({ component: 'form', props: form }, 'submit', values);
    expect(result).toEqual(accepted(values));
    if (result.ok) {
      expect(Object.hasOwn(result.values, '__proto__')).toBe(true);
      expect(Object.hasOwn(result.values, 'constructor')).toBe(true);
    }
  });

  it('accepts an unanswered optional select as the empty value', () => {
    const values = JSON.parse('{"enabled":"","region":"a","__proto__":"","constructor":""}') as Record<string, string>;
    expect(check({ component: 'form', props: form }, 'submit', values)).toEqual(accepted(values));
  });

  it('takes a cleared optional select as unanswered', () => {
    const values = JSON.parse('{"enabled":null,"region":"a","__proto__":"","constructor":null}') as Record<string, unknown>;
    const unanswered = JSON.parse('{"enabled":"","region":"a","__proto__":"","constructor":""}') as Record<string, string>;
    expect(check({ component: 'form', props: form }, 'submit', values)).toEqual(accepted(unanswered));
  });

  const invalidForms: { name: string; values: Record<string, unknown> }[] = [
    { name: 'an omitted field', values: JSON.parse('{"enabled":"no","region":"a","__proto__":"b"}') },
    { name: 'an unanswered required select', values: JSON.parse('{"enabled":"no","region":"","__proto__":"b","constructor":"c"}') },
    { name: 'a cleared required select', values: JSON.parse('{"enabled":"no","region":null,"__proto__":"b","constructor":"c"}') },
    { name: 'an unlisted select value', values: JSON.parse('{"enabled":"no","region":"other","__proto__":"b","constructor":"c"}') },
    { name: 'a value that is not text', values: JSON.parse('{"enabled":true,"region":"a","__proto__":"b","constructor":"c"}') },
    { name: 'an extra key', values: JSON.parse('{"enabled":"no","region":"a","__proto__":"b","constructor":"c","toString":"x"}') },
  ];
  it.each(invalidForms)('refuses $name in a form', ({ values }) => {
    expectRefused(check({ component: 'form', props: form }, 'submit', values));
  });
});
