import { runId } from '@byok-sdk/kernel';
import { describe, expect, it } from 'vitest';
import { action, question, ruleProposal } from '../__tests__/support/asks.js';
import {
  COALESCE, DEVICES, NOW, OWNER, type Step, SUCCEEDED, type World, after, commandOf, effectsOf, endOf, ended, found, message, newWorld, onQuestion,
  only, played, rowsIn, sendTo, setup, startOf, succeededWith,
} from '../__tests__/support/world.js';
import { botId, cardId, claimId, questionId, threadId, turnId } from '../ids.js';
import {
  ASKS_MAX, AUTO_CLOSE_MS, type Command, type CommandOf, DEFAULT_ANSWER_MIN_MS, DIRECT_OWNER, type Effect, LATER_MS, type Limits, type Live, NOTHING_LIVE, type Plan, QUEUE_MAX,
  REVIEW_AFTER_MS, type Refusal, Refused, type Reset, type Routine, type Setup, type Turn, type Usage, WORKERS_PER_BOT, asksOf, closesAt, decide, decideOnce,
  isOpen, mayCloseAt, newRoutine, nextTurn, queueOf, reviewOf, threadStatus, toPrompt, toTitle,
} from './index.js';

const send: Step = { kind: 'send', joins: false };
const start: Step = { kind: 'start', opening: '1', device: 0 };
const succeed: Step = { kind: 'succeed', session: true };
const [t0, t1] = [turnId('t0'), turnId('t1')];
const NO_TOKENS: Limits = { ms: null, tokens: 0 };

function refusal(run: () => unknown): Refusal | null {
  try {
    run();
    return null;
  } catch (error) {
    if (error instanceof Refused) return error.refusal;
    throw error;
  }
}

function refused(command: Command, now = NOW): Refusal | null {
  return refusal(() => decide(command, now));
}

describe('the session of a thread', () => {
  const resume: Plan = { kind: 'resume', session: 's1' };
  const fresh = (reset: Reset | null): Plan => ({ kind: 'fresh', reset });

  it.each<[Partial<Setup>, 0 | 1, Reset | null]>([
    [{}, 0, null],
    [{ provider: 'other' }, 0, 'retarget'],
    [{ runtime: 'other' }, 0, 'runtime_changed'],
    [{ account: { kind: 'named', name: 'other' } }, 0, 'account_changed'],
    [{ opening: 'other' }, 0, 'opening_changed'],
    [{ canResume: false }, 0, 'runtime_changed'],
    [{}, 1, 'device_changed'],
    // What the owner chose says more than where it runs.
    [{ provider: 'other' }, 1, 'retarget'],
  ])('continues only with the same setup: %j on device %i', (change, device, reset) => {
    const world = played([send, start, succeed, send]);
    const effects = effectsOf(decide(startOf(world, { setup: { ...setup('1'), ...change } }, device), NOW));
    const run: Effect = { kind: 'start_run', run: runId('r1'), turn: t1, session: reset ? fresh(reset) : resume };
    expect(effects).toEqual(reset ? [{ kind: 'release', device: DEVICES[0], session: 's1' }, run] : [run]);
  });

  it.each<[string, readonly Step[], Plan]>([
    ['a turn that succeeded', [succeed], resume],
    ['a first turn that failed', [{ kind: 'fail' }], fresh(null)],
    ['a close', [succeed, { kind: 'close' }, { kind: 'reopen' }], fresh('reopen')],
    ['a later turn that failed', [succeed, send, start, { kind: 'fail' }], resume],
    ['a later turn that says nothing about a session', [succeed, send, start, { kind: 'succeed', session: false }], resume],
    ['a run that its device did not start', [succeed, send, start, { kind: 'declined', lost: false }], resume],
    ['a run whose device lost the session', [succeed, send, start, { kind: 'declined', lost: true }], fresh('resume_failed')],
    [
      'the same for a turn that the owner stopped', [succeed, send, start, { kind: 'cancel', turn: t1 }, { kind: 'declined', lost: true }, send],
      fresh('resume_failed'),
    ],
  ])('after %s', (_, between, plan) => {
    const world = played([send, start, ...between]);
    const { thread } = played(nextTurn(world.thread) ? [start] : [send, start], world);
    expect(thread.running?.session).toEqual(plan);
  });

  it('stays on its device when a run goes on with it and says so', () => {
    const world = played([send, start, succeed, send, start]);
    const decision = decide(endOf(world, ended(SUCCEEDED, { session: 's1' })), NOW);
    expect(effectsOf(decision)).toEqual([]);
    expect(played([send, start], after(world, decision)).thread.running?.session).toEqual(resume);
  });

  it('is a new one after the owner cleared the context', () => {
    const { thread } = played([send, start, succeed, { kind: 'clear' }, send, start], newWorld('main'));
    expect(thread.running?.session).toEqual(fresh('cleared'));
  });
});

describe('a start', () => {
  const full = (count: number): World['workers']['holders'] =>
    Array.from({ length: count }, (_, n) => ({ kind: 'thread', thread: threadId(`w${n}`) }) as const);

  it('waits for a slot first and then for the budget', () => {
    const world = played([send]);
    const { room } = startOf(world);
    const busy = { ...room, workers: { ...room.workers, holders: full(WORKERS_PER_BOT) } };
    expect(refused(startOf(world, { room: busy, limits: NO_TOKENS }))).toEqual({ kind: 'no_slot', full: 'bot' });

    const blocked = after(world, decide(startOf(world, { limits: NO_TOKENS }), NOW));
    expect(threadStatus(blocked.thread)).toEqual({ kind: 'needs_you', need: { kind: 'blocked', turn: t0, block: { kind: 'budget_exhausted' } } });
    // The owner raises the limit while all slots are taken. Then the thread waits for a slot like any other.
    const raised = after(blocked, decide(startOf(blocked, { room: busy }), NOW));
    expect(nextTurn(raised.thread)).toMatchObject({ turn: t0, block: null });
    expect(refused(startOf(raised, { room: busy }))).toEqual({ kind: 'no_slot', full: 'bot' });
  });

  it('looks again at work that a used up budget keeps back, after the owner sets the limits', () => {
    const root = found(played([send]).roots, t0);
    const limits: Limits = { ms: 1, tokens: null };
    expect(decide({ kind: 'set_limits', root, limits }, NOW)).toEqual({
      kind: 'commit', rows: [{ kind: 'root', row: { ...root, limits } }], effects: [{ kind: 'retry_blocked', root: t0 }], reply: { kind: 'done' },
    });
  });

  // Its budget can be raised while the other turn has the first place, and nobody tells it again.
  it.each<[string, readonly Step[]]>([
    ['ended', [start, { kind: 'succeed', session: false }]],
    ['was cancelled', [{ kind: 'cancel', turn: t1 }]],
  ])('tries a blocked turn again when the turn that went ahead of it %s', (_, steps) => {
    const { thread } = played([{ kind: 'trigger' }, { kind: 'block' }, send, ...steps]);
    expect(nextTurn(thread)).toMatchObject({ turn: t0, block: null });
  });

  it('gives a turn whose run did not start one more run, and then tells the owner', () => {
    const again = played([send, start, { kind: 'declined', lost: false }, start]);
    expect(again.thread.running).toMatchObject({ turn: t0, tries: 1 });
    const { ends } = played([{ kind: 'declined', lost: false }], again);
    expect(found(ends, t0).ending).toEqual({ kind: 'failed', failure: { kind: 'declined' } });
    // What the owner says goes before work that nobody waits for, also when that ran first.
    const { thread } = played([{ kind: 'trigger' }, start, send, { kind: 'declined', lost: false }]);
    expect(queueOf(thread).map(({ turn }) => turn)).toEqual([t1, t0]);
  });
});

it.each<[string, Usage | null, boolean]>([
  ['the time since a device took it', { ms: null, tokens: 3 }, false],
  ['more than that', { ms: 60, tokens: 3 }, false],
  ['less than that', { ms: 20, tokens: 3 }, true],
  ['nothing', null, true],
])('looks again at blocked work when a run ends that costs %s: %j', (_, used, retries) => {
  const world = played([send, start, { kind: 'claimed' }]);
  const decision = decide(endOf(world, ended({ kind: 'cancelled' }, { used })), NOW + 50);
  expect(effectsOf(decision)).toEqual(retries ? [{ kind: 'retry_blocked', root: t0 }] : []);
});

describe('the queue', () => {
  it('has a limit', () => {
    const world = played(Array.from({ length: QUEUE_MAX }, () => send));
    expect(refused(commandOf(world, { kind: 'trigger' }, NOW))).toBe('queue_full');
  });

  it('replaces the occurrence of a routine that waits, and not the work of another thread', () => {
    const root = turnId('of the main thread');
    const waits = played([{ kind: 'trigger' }], newWorld('routine'));
    // It was handed over, so another turn pays for it.
    const queue = queueOf(waits.thread).map(queued => ({ ...queued, root }));
    const { state } = waits.thread;
    if (state.kind === 'closed') throw new Error('the thread is closed');
    const { thread, ends } = played([{ kind: 'trigger' }, { kind: 'trigger' }], { ...waits, thread: { ...waits.thread, state: { ...state, queue } } });
    expect(queueOf(thread).map(({ turn }) => turn)).toEqual([t0, 't2']);
    expect(Object.keys(ends)).toEqual([t1]);
  });

  it('has a default answer behind everything in the main thread, until the owner writes', () => {
    const working = played([send, start], newWorld('main'));
    const options = ['a', 'b'].map(id => ({ id, label: id, consequence: null }));
    const answers = { kind: 'choice', options, recommended: 'a', undoable: true, default: { option: 'a', afterMs: DEFAULT_ANSWER_MIN_MS } } as const;
    const asked = decide(endOf(working, ended(succeededWith([{ kind: 'question', id: questionId('q'), text: 'a or b?', answers }]))), NOW);
    const question = only(rowsIn(asked, 'question'));
    const idle = { ...working, thread: only(rowsIn(asked, 'thread')) };
    const thread = only(rowsIn(decide(commandOf(idle, { kind: 'trigger' }, NOW), NOW), 'thread'));
    const due = NOW + DEFAULT_ANSWER_MIN_MS;
    const answered = decide({ kind: 'question', bot: working.bot, thread, question, new: turnId('answer'), step: { kind: 'expire' } }, due);
    const next = only(rowsIn(answered, 'thread'));
    expect(queueOf(next).map(({ turn }) => turn)).toEqual([t1, 'answer']);
    const written = only(rowsIn(decide(sendTo({ ...working, thread: next }), due), 'thread'));
    expect(queueOf(written).map(({ turn }) => turn)).toEqual(['answer', 'new', t1]);
  });

  it('gives a message that joins no turn the time in which others can join it, when it has to wait', () => {
    const waits = (world: World) => queueOf(only(rowsIn(decide(sendTo(world, { coalesce: COALESCE }), NOW), 'thread'))).at(-1)?.joinsUntil;
    expect(waits(played([send, start]))).toBe(NOW + COALESCE.windowMs);
    expect(waits(newWorld())).toBeNull();
  });

  it('takes a message only into the newest turn, and never into one from before a stop', () => {
    const joins: Step = { kind: 'send', joins: true };
    const waiting = played([send, start, joins]);
    const into = (world: World, now = NOW) => decide(sendTo(world, { coalesce: COALESCE }, now), now).reply;
    expect(into(waiting)).toEqual({ kind: 'turn', turn: t1 });
    expect(into(played([{ kind: 'trigger' }], waiting))).toEqual({ kind: 'turn', turn: 'new' });
    const paused = played([{ kind: 'standing', standing: 'suspended' }, { kind: 'standing', standing: 'active' }], waiting);
    expect(into(paused, NOW + 1)).toEqual({ kind: 'turn', turn: 'new' });
  });
});

describe('what a turn asks', () => {
  const working = played([{ kind: 'trigger' }, start]);

  it('can be a question, but no action, when it works on content from outside', () => {
    const world: World = { ...working, turns: { [t0]: { ...found(working.turns, t0), authority: 'outside' } } };
    const decision = decide(endOf(world, ended(succeededWith([question('q'), action('a'), ruleProposal('r')]))), NOW);
    expect(only(rowsIn(decision, 'turn_end')).refused).toEqual([
      { wanted: { kind: 'action', action: 'send', summary: 'Send' }, why: 'from_outside' },
      { wanted: { kind: 'rule', action: 'send', reason: 'You always say yes' }, why: 'from_outside' },
    ]);
    // The owner can see where the question comes from.
    expect(only(rowsIn(decision, 'question')).about.authority).toBe('outside');
  });

  it('keeps a place in the queue for its answer', () => {
    const many = Array.from({ length: ASKS_MAX + 1 }, (_, place) => question(`q${place}`));
    const decision = decide(endOf(working, ended(succeededWith(many))), NOW);
    expect(only(rowsIn(decision, 'turn_end')).refused).toEqual([{ wanted: { kind: 'question', text: 'Go?' }, why: 'too_many' }]);
    const full = played(Array.from({ length: QUEUE_MAX - ASKS_MAX }, () => ({ kind: 'trigger' })), after(working, decision));
    expect(refused(commandOf(full, { kind: 'trigger' }, NOW))).toBe('queue_full');
    const answered = Object.values(full.questions).reduce(
      (world, { id }) => after(world, decide(onQuestion(world, id, { kind: 'answer', by: OWNER, answer: 'go', end: null }), NOW)), full,
    );
    expect([asksOf(answered.thread).length, queueOf(answered.thread).length]).toEqual([0, QUEUE_MAX]);
  });
});

describe('a dream', () => {
  const asleep = played([{ kind: 'dream' }, start], newWorld('main'));

  it('yields to a message of the owner while no device has taken it', () => {
    const decision = decide(sendTo(asleep, { coalesce: COALESCE }), NOW);
    expect(effectsOf(decision)).toEqual([{ kind: 'cancel_run', run: runId('r0') }]);
    const written = after(asleep, decision);
    expect(written.thread.running).toMatchObject({ turn: t0, cancelling: true });
    // The Host knows already, and the second message joins the first.
    const again = decide(sendTo(written, { new: turnId('more'), message: message('more'), coalesce: COALESCE }), NOW);
    expect(again.reply).toEqual({ kind: 'turn', turn: 'new' });
    expect(effectsOf(again)).toEqual([]);
  });

  const stops: readonly Effect[] = [{ kind: 'cancel_run', run: runId('r0') }];
  const passedOn = (world: World): Command => {
    const turn: Turn = { ...found(world.turns, t0), source: { kind: 'owner', sender: OWNER, messages: [message('said')] } };
    const { bot, thread } = world;
    return { kind: 'forward', bot, thread, new: turnId('new'), audience: DIRECT_OWNER, what: { kind: 'message', turn, id: 'said' }, note: null };
  };
  /** The main thread asked something before it fell asleep. */
  const asking = (steps: readonly Step[]): World => {
    const working = played([send, start], newWorld('main'));
    const asked = after(working, decide(endOf(working, ended(succeededWith([question('q')]))), NOW));
    return played([{ kind: 'dream' }, start, ...steps], asked);
  };
  const answers = (world: World) => onQuestion(world, questionId('q'), { kind: 'answer', by: OWNER, answer: 'go', end: null });

  it('yields to what the owner passes on and to his answer in the same way', () => {
    expect(effectsOf(decide(passedOn(asleep), NOW))).toEqual(stops);
    expect(effectsOf(decide(passedOn(played([{ kind: 'claimed' }], asleep)), NOW))).toEqual([]);

    const decision = decide(answers(asking([])), NOW);
    expect(effectsOf(decision)).toEqual([{ kind: 'cancel_run', run: runId('r1') }]);
    expect(only(rowsIn(decision, 'thread'))).toMatchObject({ running: { cancelling: true }, state: { queue: [{ lane: 'foreground' }], asks: [] } });
    expect(effectsOf(decide(answers(asking([{ kind: 'claimed' }])), NOW))).toEqual([]);
    // Nobody waits for a default answer.
    const { expiresAt } = only(asksOf(asking([]).thread)) as { readonly expiresAt: number };
    expect(effectsOf(decide(onQuestion(asking([]), questionId('q'), { kind: 'expire' }), expiresAt))).toEqual([]);
  });

  it.each<[string, readonly Step[]]>([['no device has', []], ['a device has', [{ kind: 'claimed' }]]])(
    'ends when the owner clears the context, also when %s taken it', (_, steps) => {
      const world = played(steps, asleep);
      const decision = decide(commandOf(world, { kind: 'clear' }, NOW), NOW);
      expect(effectsOf(decision)).toEqual(stops);
      expect(after(world, decision).thread).toMatchObject({ running: { cancelling: true }, cleared: { after: 1 } });
      // Any other turn goes on.
      const working = played([send, start, ...steps], newWorld('main'));
      expect(effectsOf(decide(commandOf(working, { kind: 'clear' }, NOW), NOW))).toEqual([]);
    },
  );

  it('goes on once a device has taken it, and other work never stops it', () => {
    const awake = played([{ kind: 'claimed' }], asleep);
    expect(effectsOf(decide(sendTo(awake), NOW))).toEqual([]);
    expect(effectsOf(decide(commandOf(asleep, { kind: 'trigger' }, NOW), NOW))).toEqual([]);
    expect(effectsOf(decide(sendTo(played([send, start])), NOW))).toEqual([]);
  });

  it('belongs into the main thread', () => {
    expect(refused(commandOf(newWorld(), { kind: 'dream' }, NOW))).toBe('wrong_row');
  });
});

describe('what the main thread hears of a run', () => {
  /** The thread works for a root of the main thread. */
  const world = (steps: readonly Step[]): World => {
    const started = played([send, start]);
    return played(steps, { ...started, roots: { [t0]: { ...found(started.roots, t0), ofMain: true } } });
  };
  const told = (decision: ReturnType<typeof decide>) => rowsIn(decision, 'root')[0]?.reports?.turns ?? null;
  const stop: Step = { kind: 'cancel', turn: t0 };
  const memoryChanged = ['MEMORY.md'];

  it.each<[string, World, Parameters<typeof ended>, boolean]>([
    ['a result', world([]), [SUCCEEDED], true],
    ['a failure', world([]), [{ kind: 'failed', failure: { kind: 'expired' } }], true],
    ['a run that somebody stopped', world([]), [{ kind: 'cancelled' }], false],
    ['a result after the owner stopped the turn', world([stop]), [SUCCEEDED], false],
    ['a result after the owner closed the thread', world([{ kind: 'close' }]), [SUCCEEDED], false],
    ['memory that a stopped turn changed', world([stop]), [{ kind: 'cancelled' }, { memoryChanged }], true],
    ['the same after the owner stopped the Bot', world([{ kind: 'standing', standing: 'suspended' }]), [SUCCEEDED, { memoryChanged }], false],
  ])('%s', (_, before, report, hears) => {
    expect(told(decide(endOf(before, ended(...report)), NOW + 1))).toEqual(hears ? [t0] : null);
  });

  it('a run that no device starts, only after the second time', () => {
    const declined: Step = { kind: 'declined', lost: false };
    expect(told(decide(commandOf(world([]), declined, NOW), NOW))).toBeNull();
    expect(told(decide(commandOf(world([declined, start]), declined, NOW), NOW))).toEqual([t0]);
  });
});

describe('a request that arrives again', () => {
  const trigger = commandOf(newWorld(), { kind: 'trigger' }, NOW);
  const ask = (digest: string, receipt: Parameters<typeof decideOnce>[0]['receipt'], command: Command = trigger) =>
    decideOnce({ key: 'key', digest, receipt }, command, NOW);

  it('gets the first reply and changes nothing', () => {
    const first = ask('digest', null);
    const receipt = only(rowsIn(first, 'receipt'));
    expect(first.reply).toEqual({ kind: 'turn', turn: t0 });
    expect(ask('digest', receipt)).toEqual({ kind: 'unchanged', reply: first.reply });
    expect(refusal(() => ask('other', receipt))).toBe('request_reused');
    expect(refusal(() => ask('digest', { ...receipt, key: 'other' }))).toBe('wrong_row');
    expect(refusal(() => ask('digest', { ...receipt, answer: null }))).toBe('request_expired');
  });

  it('is remembered also when it had nothing to change', () => {
    const decision = ask('digest', null, commandOf(newWorld(), { kind: 'reopen' }, NOW));
    expect(decision).toMatchObject({ kind: 'commit', rows: [{ kind: 'receipt' }], reply: { kind: 'done' } });
  });

  it('never carries out an action a second time', () => {
    const working = played([send, start]);
    const action = { name: 'send', contract: '1', repeatable: true };
    const proposal = { kind: 'action', action, target: { kind: 'no_account' }, summary: 'Send it', draft: '{}' } as const;
    const asked = decide(endOf(working, ended(succeededWith([{ kind: 'card', id: cardId('card'), digest: 'digest', proposal }]))), NOW);
    const card = only(rowsIn(asked, 'card'));
    const on = (thread: World['thread'], step: CommandOf<'card'>['step']): Command =>
      ({ kind: 'card', bot: working.bot, thread, card, new: turnId('after'), step });
    const approve = { kind: 'decide', by: OWNER, shown: 'digest', verdict: 'approve', rule: null, end: null } as const;
    const approved = only(rowsIn(decide(on(only(rowsIn(asked, 'thread')), approve), NOW), 'thread'));
    const claim = on(approved, { kind: 'start', claim: claimId('claim'), offer: { action, runMs: 1_000 }, rule: null });
    const first = ask('digest', null, claim);
    expect(first.reply).toEqual({ kind: 'act', card: 'card', until: NOW + 1_000 });
    expect(ask('digest', only(rowsIn(first, 'receipt')), claim).reply).toEqual({ kind: 'done' });
    expect(asksOf(only(rowsIn(first, 'thread')))).toMatchObject([{ step: { kind: 'acting' } }]);
  });
});

it('refuses rows that do not belong together', () => {
  const [waits, works] = [played([send]), played([send, start])];
  const bot = { ...waits.bot, id: botId('other') };
  const root = { ...found(waits.roots, t0), id: turnId('other') };
  const room = startOf(waits).room;
  const end = endOf(works, ended({ kind: 'cancelled' }));
  const commands: readonly Command[] = [
    { ...sendTo(waits), bot },
    { ...endOf(works, end.report), bot },
    startOf(waits, { root }),
    startOf(waits, { room: { ...room, workers: room.device } }),
    startOf(waits, { room: { ...room, device: room.workers } }),
    { ...end, root },
    { ...end, turn: { ...end.turn, id: turnId('other') } },
    { ...end, workers: end.device },
    { ...end, device: works.devices[1] },
    { kind: 'claimed', thread: works.thread, root, run: end.run },
    { kind: 'cancel_turn', thread: waits.thread, roots: [], turn: turnId('other'), end: null },
  ];
  expect(commands.map(command => refused(command))).toEqual(commands.map(() => 'wrong_row'));
  // The queue changed since the Host prepared the offer.
  expect(refused(startOf(waits, { turn: t1 }))).toBe('nothing_to_start');
  expect(refused({ ...startOf(waits), thread: works.thread })).toBe('thread_busy');
});

describe('a Bot that stops', () => {
  const stopped = played([send, start, send, { kind: 'standing', standing: 'suspended' }]);
  const open = (world: World, change: Partial<CommandOf<'open_thread'>> = {}): Command => ({
    kind: 'open_thread', bot: world.bot, id: threadId('new'), forRoutine: false, title: toTitle('New'), provider: null, availability: 'available', ...change,
  });

  it('ends its work and takes no more', () => {
    const { thread, ends } = played([{ kind: 'withdraw' }], stopped);
    expect([queueOf(thread), Object.keys(ends), thread.running?.cancelling]).toEqual([[], [t1], true]);
    expect([open(stopped), sendTo(stopped), commandOf(stopped, { kind: 'trigger' }, NOW)].map(command => refused(command)))
      .toEqual(['bot_suspended', 'bot_suspended', 'bot_suspended']);
  });

  it('does not come back from the archive', () => {
    const archived = played([{ kind: 'standing', standing: 'archived' }]);
    expect(refused({ kind: 'set_standing', bot: archived.bot, standing: 'active' })).toBe('bot_archived');
    expect(refused({ kind: 'set_mode', bot: archived.bot, mode: 'observe' })).toBe('bot_archived');
  });

  it('keeps what came after the stop, also on a Host whose clock is behind', () => {
    let world = played([{ kind: 'standing', standing: 'suspended' }, { kind: 'standing', standing: 'active' }]);
    for (const step of [send, start, send]) world = after(world, decide(commandOf(world, step, NOW - 5), NOW - 5));
    for (const now of [NOW - 5, NOW + 5]) expect(decide(commandOf(world, { kind: 'withdraw' }, now), now).kind).toBe('unchanged');
  });

  it('says so before it looks at the model for a new thread', () => {
    const provider = 'fast';
    expect(refused(open(stopped, { provider, availability: 'unavailable' }))).toBe('bot_suspended');
    const world = newWorld();
    expect(refused(open(world, { provider, availability: 'unavailable' }))).toBe('provider_unavailable');
    expect(refused(open(world, { provider, availability: 'tool_authorization_unsupported' }))).toBe('tool_authorization_unsupported');
    // The start of a routine finds out, and without a name there is nothing to look at.
    expect(refused(open(world, { provider, forRoutine: true, availability: 'unavailable' }))).toBeNull();
    expect(refused(open(world, { availability: 'unavailable' }))).toBeNull();
  });
});

describe('the end of a thread', () => {
  const routine = newRoutine(
    { id: threadId('thread'), bot: botId('bot'), schedule: { minute: 0, hour: 12, tz: 'UTC' }, prompt: toPrompt('News'), authority: 'owner' },
    Date.parse('2026-01-01T00:00:00Z'),
  );

  it.each<[string, 'main' | 'owner' | 'routine', Routine | null, Refusal | null]>([
    ['the main thread', 'main', null, 'main_thread'],
    ['a thread of a routine that goes on', 'routine', routine, 'routine_active'],
    ['a thread of a paused routine', 'routine', { ...routine, lifecycle: 'paused' }, 'routine_active'],
    ['a thread of a routine that ended', 'routine', { ...routine, lifecycle: 'ended' }, null],
    ['a thread whose routine is not stored', 'routine', null, null],
    ['a thread with the routine of another', 'routine', { ...routine, id: threadId('other'), lifecycle: 'ended' }, 'wrong_row'],
    ['another thread', 'owner', null, null],
  ])('by the owner, for %s', (_, kind, stored, expected) => {
    expect(refused({ kind: 'close_thread', thread: newWorld(kind).thread, roots: [], routine: stored })).toBe(expected);
  });

  it('comes after the owner saw the result, or put it off, and seven quiet days', () => {
    let world = played([send, start, { kind: 'succeed', session: false }]);
    const play = (step: Step, now: number) => { world = after(world, decide(commandOf(world, step, now), now)); };
    const choose = (choice: 'park' | 'later' | 'resume'): Step => ({ kind: 'review', turn: t0, choice });
    const review = () => reviewOf(world.thread, NOTHING_LIVE);
    const closes = () => closesAt(world.thread, NOTHING_LIVE);
    const due = NOW + REVIEW_AFTER_MS;
    expect([review(), closes()]).toEqual([{ result: t0, due }, null]);
    expect(refused(commandOf(world, choose('later'), due - 1), due - 1)).toBe('not_for_review');
    play(choose('later'), due);
    expect(review()).toEqual({ result: t0, due: due + LATER_MS });
    play(choose('park'), due + LATER_MS);
    expect([review(), closes()]).toEqual([{ result: t0, due: null }, null]);
    play(choose('resume'), due + LATER_MS);
    expect(review()).toEqual({ result: t0, due });
    play({ kind: 'view', turn: t0 }, due + LATER_MS);
    const last = due + LATER_MS + AUTO_CLOSE_MS;
    expect([review(), closes()]).toEqual([null, last]);
    expect(refused(commandOf(world, { kind: 'close_idle' }, last - 1), last - 1)).toBe('not_due');
    play({ kind: 'close_idle' }, last);
    expect(isOpen(world.thread)).toBe(false);
  });

  it('does not come by itself for a thread that never had a result, also after it was opened again', () => {
    const { thread } = played([{ kind: 'close' }, { kind: 'reopen' }]);
    expect(closesAt(thread, NOTHING_LIVE)).toBeNull();
  });

  it('can come for a thread that failed for its quota, once that is back', () => {
    const quota = { resetsAt: null, scope: null };
    const world = played([send, start]);
    const { thread } = after(world, decide(endOf(world, ended({ kind: 'failed', failure: { kind: 'quota', quota } })), NOW));
    expect([closesAt(thread, NOTHING_LIVE), mayCloseAt(thread)]).toEqual([null, NOW + AUTO_CLOSE_MS]);
  });
});

it('shows what matters most', () => {
  const quota = { resetsAt: null, scope: null };
  const live = (change: Partial<Live>): Partial<Live> => ({ full: 'bot', nextRunAt: 9, ...change });
  const [approval, exhausted] = [live({ approval: 'tool', quota: { kind: 'exhausted', quota } }), live({ quota: { kind: 'exhausted', quota } })];
  // A turn that waits for the owner, and one of the owner that went ahead of it.
  const both = played([{ kind: 'trigger' }, { kind: 'block' }, send, start]).thread;
  const works = played([send, start]).thread;
  expect([
    threadStatus(both, approval), threadStatus(both, exhausted), threadStatus(works, exhausted), threadStatus(works, live({})),
    threadStatus(played([send]).thread, live({})), threadStatus(played([send, start, succeed]).thread, live({})), threadStatus(newWorld().thread, live({})),
  ]).toEqual([
    { kind: 'needs_you', need: { kind: 'approval', approval: 'tool' } },
    { kind: 'needs_you', need: { kind: 'blocked', turn: t0, block: { kind: 'no_offer', reason: 'no model' } } },
    { kind: 'needs_you', need: { kind: 'quota', quota } },
    { kind: 'working', turn: t0 },
    { kind: 'waiting', turn: t0, full: 'bot' },
    { kind: 'ready_for_review', turn: t0 },
    { kind: 'idle', idle: { kind: 'scheduled', nextRunAt: 9 } },
  ]);
});
