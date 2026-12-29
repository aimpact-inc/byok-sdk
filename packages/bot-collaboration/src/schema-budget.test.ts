import { afterEach, expect, it, vi } from 'vitest';
import * as protocol from '@byok-sdk/wire';
import * as wireInternal from '@byok-sdk/wire/internal';
import { RESULT_DOCUMENT_MAX_BYTES } from '../../wire/src/messages-task-terminal.js';
import { RESULT_SCHEMA_MAX_BYTES, resultOutcomeMaxBytes } from '../../wire/src/result-schema.js';
import { stateOf } from './model';
import { outcomeSchema } from './schema';
import { addMainThread } from './rules/threads';
import { addTurn } from './model';

import { routineViews } from './routines.test-support';

afterEach(() => vi.restoreAllMocks());

it.each(['not-subset', 'schema-over-budget', 'over-budget'] as const)('propagates %s without a second composition', code => {
  const error = new protocol.BotTurnOutcomeSchemaError(code, 'injected Host defect');
  const compose = vi.spyOn(wireInternal, 'composeBotTurnOutcomeSchema').mockImplementationOnce(() => { throw error; });
  expect(() => outcomeSchema('main', stateOf({}))).toThrow(error);
  expect(compose).toHaveBeenCalledTimes(1);
});

it('keeps both schema and outcome bounds at the eight-routine limit on main and continue_thread on executor', () => {
  const routines = routineViews('main', 8, 'report');
  const state = stateOf({});
  addMainThread(state, 'main', 0);
  state.threads.work = { id: 'work', botId: 'main', title: 'Work', origin: 'owner', state: 'open', createdAt: 1, lastTurnOrdinal: 0 };
  const mainSchema = outcomeSchema('main', state, undefined, ['default'], routines);
  expect(Buffer.byteLength(JSON.stringify(mainSchema))).toBeLessThanOrEqual(RESULT_SCHEMA_MAX_BYTES);
  expect(resultOutcomeMaxBytes(mainSchema)).toBeLessThanOrEqual(RESULT_DOCUMENT_MAX_BYTES);
  expect(mainSchema.properties!.continue_thread).toBeUndefined();
  expect(mainSchema.properties!.update_routine!.items!.properties!.routineId!.enum).toEqual(routines.map(routine => routine.id));

  const exec = addTurn(state, { id: 'e1', root: 'e1', botId: 'main', threadId: 'work', source: 'user', request: 'Run', authority: 'owner' });
  const execSchema = outcomeSchema('main', state, exec, ['default'], routines);
  expect(Buffer.byteLength(JSON.stringify(execSchema))).toBeLessThanOrEqual(RESULT_SCHEMA_MAX_BYTES);
  expect(resultOutcomeMaxBytes(execSchema)).toBeLessThanOrEqual(RESULT_DOCUMENT_MAX_BYTES);
  expect(execSchema.properties!.continue_thread).toBeDefined();
});
