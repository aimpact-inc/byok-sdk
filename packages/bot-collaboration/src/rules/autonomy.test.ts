import { expect, it } from 'vitest';
import { addTurn, type TurnSource } from './turn';
import { applyTurnOutcome, type OutcomePorts, type OutcomeState } from './outcome';
import { outcomeSchema, type ContextState } from './schema';
import { autonomyOf, DEFAULT_AUTONOMY, recordWouldDo, wouldDoRows, type Autonomy, type AutonomyGate, type AutonomyState } from './autonomy';
import { addMainThread, addThread, mainThreadId, ownerThreadId } from './threads';
const noPublish = (): void => {};

/** A Turn of a Bot whose schema offers coordinator or executor actions. The rules build the gate from the Bot's autonomy. */
function setup(autonomy?: Autonomy, taskId = 'task', options: { thread?: 'main' | 'owner'; source?: TurnSource; authority?: 'owner' | 'bot' } = {}) {
  const main = { id: 'main', name: 'Main', role: 'Team owner', mainBot: true, archived: false, readyRevision: '1',
    execution: { deviceId: 'device', payload: { agentRef: { agentId: 'main', profileRevision: '1' } } }, ...(autonomy ? { autonomy } : {}) };
  const helper = { ...main, id: 'helper', name: 'Helper', mainBot: false };
  const state: OutcomeState & ContextState & AutonomyState = {
    team: { bots: { main, helper }, notes: [], homeOperations: [] },
    turns: {}, budgets: {}, replies: {}, rejected: [], audit: [], schemas: {}, cards: {}, questions: {}, threads: {}, threadViews: {}, reactions: {}, sequence: 0,
  };
  addMainThread(state, 'main', 0); addMainThread(state, 'helper', 0);
  const threadId = options.thread === 'owner'
    ? addThread(state, { id: ownerThreadId('main', 'work'), botId: 'main', title: 'Work', origin: 'owner', createdAt: 0 }).id
    : mainThreadId('main');
  const turn = addTurn(state, { id: 't1', root: 't1', source: options.source ?? 'user', request: 'Work', botId: 'main', threadId,
    authority: options.authority ?? 'owner' });
  state.schemas.t1 = outcomeSchema('main', state, turn, ['default'], [], undefined, undefined, undefined, undefined, ['default']);
  const calls = { createRoutine: 0, updateRoutine: 0 };
  const published: string[] = [];
  const ports: OutcomePorts = {
    now: () => 1000, publish: key => { published.push(key); }, manage: () => {},
    createRoutine: () => { calls.createRoutine++; return 'routine'; }, updateRoutine: () => { calls.updateRoutine++; }, cancelRoutine: () => {},
    resolveProvider: (_botId, key) => key === 'default' ? {} : undefined,
  };
  return { state, turn, ports, calls, published, taskId };
}
const routine = { localId: 'new_routine_1', schedule: { hour: 9, minute: 0, tz: 'UTC' }, prompt: 'Daily report' } as const;
const openAction = { localId: 'new_thread_1', title: 'Research', request: 'Investigate', provider: 'default', reason: 'fast default' } as const;

it('records a create_routine once for one outcome in observe and creates no routine', () => {
  const { state, ports, calls, published, taskId } = setup('observe');
  applyTurnOutcome(state, 't1', taskId, { create_routine: [routine] }, ports);
  applyTurnOutcome(state, 't1', taskId, { create_routine: [routine] }, ports);
  expect(calls.createRoutine).toBe(0);
  expect(wouldDoRows(state)).toEqual([expect.objectContaining({ botId: 'main', taskId, action: 'create_routine', index: 0, detail: routine })]);
  // The same outcome records one row and publishes it once, not once per application.
  expect(Object.keys(state.wouldDo ?? {})).toHaveLength(1);
  expect(published).toEqual([`would-do:${wouldDoRows(state)[0]!.id}`]);
});

it('still applies continue_thread on an executor thread in observe without recording would-do', () => {
  const exec = setup('observe', 'task-exec', { thread: 'owner' });
  applyTurnOutcome(exec.state, 't1', 'task-exec', { continue_thread: { request: 'Draft it' } }, exec.ports);
  expect(exec.state.budgets.t1).toEqual({
    continuation: 1, thread: 0, threadMessage: 0, spentDurationMs: 0, spentCost: 0, spentTokens: 0,
    threadContinuations: { [exec.turn.threadId!]: 1 },
  });
  expect(Object.values(exec.state.turns).filter(row => row.source === 'continuation')).toHaveLength(1);
  expect(wouldDoRows(exec.state)).toEqual([]);
});

it('ADR-057 D10: in observe, owner-input open_thread creates directly while autonomous open_thread goes to would-do', () => {
  const fromOwner = setup('observe', 'task-owner', { source: 'user', authority: 'owner' });
  applyTurnOutcome(fromOwner.state, 't1', 'task-owner', { open_thread: [openAction] }, fromOwner.ports);
  expect(wouldDoRows(fromOwner.state)).toEqual([]);
  expect(Object.values(fromOwner.state.threads).filter(t => t.origin === 'bot')).toHaveLength(1);

  const fromAnswer = setup('observe', 'task-answer', { source: 'answer', authority: 'owner' });
  applyTurnOutcome(fromAnswer.state, 't1', 'task-answer', { open_thread: [openAction] }, fromAnswer.ports);
  expect(wouldDoRows(fromAnswer.state)).toEqual([]);
  expect(Object.values(fromAnswer.state.threads).filter(t => t.origin === 'bot')).toHaveLength(1);

  // An expiry default continues the asking root, so it is not an owner input.
  const fromExpiry = setup('observe', 'task-expiry', { source: 'answer', authority: 'owner' });
  fromExpiry.turn.root = 'asking';
  applyTurnOutcome(fromExpiry.state, 't1', 'task-expiry', { open_thread: [openAction] }, fromExpiry.ports);
  expect(Object.values(fromExpiry.state.threads).filter(t => t.origin === 'bot')).toHaveLength(0);
  expect(wouldDoRows(fromExpiry.state)).toEqual([expect.objectContaining({ action: 'open_thread', index: 0, detail: openAction })]);

  const fromReport = setup('observe', 'task-report', { source: 'thread_report', authority: 'owner' });
  applyTurnOutcome(fromReport.state, 't1', 'task-report', { open_thread: [openAction] }, fromReport.ports);
  expect(Object.values(fromReport.state.threads).filter(t => t.origin === 'bot')).toHaveLength(0);
  expect(wouldDoRows(fromReport.state)).toEqual([expect.objectContaining({ action: 'open_thread', index: 0, detail: openAction })]);
});

it('applies autonomous actions by default (auto)', () => {
  const { state, ports, calls } = setup();
  applyTurnOutcome(state, 't1', 'task', { create_routine: [routine], open_thread: [openAction] }, ports);
  expect(calls.createRoutine).toBe(1);
  expect(Object.values(state.threads).filter(t => t.origin === 'bot')).toHaveLength(1);
  expect(state.wouldDo).toBeUndefined();
});

it('ADR-057 D10: defaults absent autonomy to auto', () => {
  expect(DEFAULT_AUTONOMY).toBe('auto');
  expect(autonomyOf({ autonomy: 'auto' })).toBe('auto');
  expect(autonomyOf({ autonomy: 'observe' })).toBe('observe');
  expect(autonomyOf({})).toBe('auto');
  expect(autonomyOf(undefined)).toBe('auto');
});