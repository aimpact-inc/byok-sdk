/** Permissions of routines over the real Bots and files. The test plays the device and asks for each tool call. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ThreadId, type TurnView, botId, threadId, turnId } from '@byok-sdk/bot-collaboration/next';
import { asksOf } from '@byok-sdk/bot-collaboration/next/rules';
import { Schedule } from '@byok-sdk/host';
import type { AgentRef } from '@byok-sdk/wire';
import starterExtension from '../../../extensions/starter.ts';
import { type Answer, BotsStage } from '../../test/bots-stage.test-support.ts';
import { OWNER, mainThread } from '../bots/contract.ts';
import { productToolsetPolicy } from '../permissions/product-toolsets.ts';
import { type ToolDecisionOverrides, toolDecisionStore } from '../permissions/tool-rules.ts';
import { WIDGET_TOOLSET_ID } from '../widgets/protocol.ts';
import { RoutineGrants, type RoutineGrantsOptions, routineHandlers } from './grants.ts';
import { headlessRoutineHost } from './headless-registry.ts';
import type { ReadOperationRuntimeEvidence, RoutineGrantView, SetRoutineGrantParams } from './types.ts';

const MONDAY = Schedule.of({ minute: 0, hour: 9, daysOfWeek: ['mon'], tz: 'UTC' });
const TUESDAY = Schedule.of({ minute: 0, hour: 9, daysOfWeek: ['tue'], tz: 'UTC' });
const CRM = botId('crm');
const OTHER = botId('other');
const [ROUTINE, SECOND, FOREIGN] = [threadId('monday-check'), threadId('tuesday-check'), threadId('other-check')];
const READ = { extensionId: 'example-renewals', operationId: 'renewals_due' };
const WRITE = { extensionId: 'example-renewals', operationId: 'save_report_local' };
const EVIDENCE: ReadOperationRuntimeEvidence = {
  available: true, accountId: 'acct-alpha', source: 'crm-us', target: 'renewals-table', queryBounds: 'days<=90', toolVersion: '1.0.0',
  scopeSummary: 'CRM US renewals',
};
const { productToolsets } = starterExtension.createExtensions({ helperHost: { executable: 'never-started', entry: 'never-started' } });

let stage: BotsStage;
let handlers: ReturnType<typeof routineHandlers>;
let grants: RoutineGrants;
let evidence: () => ReadOperationRuntimeEvidence;
let decisions: ReturnType<typeof toolDecisionStore>;
/** What every Bot may use. The device of the stage takes no work with such tools, so only the grants hear of it. */
let toolsets: readonly string[];

beforeEach(async () => {
  stage = await BotsStage.open();
  await stage.bot('crm', { name: 'CRM' });
  await stage.bot('other', { name: 'Other' });
  const { host: { routines, tenant } } = stage;
  await routines.create(tenant, OWNER, { id: ROUTINE, bot: CRM, schedule: MONDAY, prompt: 'Check the renewals' }, BigInt(stage.now));
  stage.clock.advance(1);
  await routines.create(tenant, OWNER, { id: SECOND, bot: CRM, schedule: TUESDAY, prompt: 'Check them again' }, BigInt(stage.now));
  await routines.create(tenant, OWNER, { id: FOREIGN, bot: OTHER, schedule: MONDAY, prompt: 'Look around' }, BigInt(stage.now));
  toolsets = ['example-renewals'];
  evidence = () => EVIDENCE;
  decisions = toolDecisionStore({});
  open();
});
afterEach(() => stage.dispose());

function open(more: Partial<RoutineGrantsOptions> = {}): void {
  const { store, host, callers } = stage;
  grants = new RoutineGrants({
    store: {
      bots: () => store.bots().map(bot => ({ ...bot, toolsets: [...toolsets] })),
      routineGrant: (...of) => store.routineGrant(...of), routineGrants: (...of) => store.routineGrants(...of), setRoutineGrant: wanted => store.setRoutineGrant(wanted),
    },
    host, callers, productToolsetSpecs: productToolsets, productToolsets: productToolsetPolicy(productToolsets, []), toolDecisions: decisions,
    confirmableActions: [{
      ...{ extensionId: WRITE.extensionId, id: WRITE.operationId, action: 'example-renewals/save_report_local' },
      title: 'Save the report', risk: 'medium', effect: 'write', recovery: 'read-back',
    }],
    resolveReadOperationEvidence: () => evidence(),
    ...more,
  });
  handlers = routineHandlers({ host, store, grants, board: { nudge: () => {} } });
}

const decide = (decision: ToolDecisionOverrides[string]) => decisions.replace({ 'example-renewals/renewals_due': decision });
const dryRun = async (routineId: string = ROUTINE, bot: string = CRM, operation = READ) =>
  handlers['routine.dryRun']({ botId: bot, routineId, ...operation });

/** What the window sends after the owner has looked at the routine as it is now. */
async function seen(routineId: string = ROUTINE): Promise<SetRoutineGrantParams> {
  const { definitionDigest, bindingDigest, grantRevision } = await dryRun(routineId);
  return {
    botId: CRM, routineId, ...READ, status: 'granted',
    expectedDefinitionDigest: definitionDigest, expectedBindingDigest: bindingDigest, expectedGrantRevision: grantRevision,
  };
}
const setGrant = async (params: SetRoutineGrantParams): Promise<RoutineGrantView> => handlers['routine.setGrant'](params);
const grant = async (routineId: string = ROUTINE) => setGrant(await seen(routineId));
const lifecycle = async (value: 'active' | 'paused' | 'completed', routineId: string = ROUTINE, bot: string = CRM) =>
  handlers['routine.setLifecycle']({ botId: bot, routineId, lifecycle: value });
const refused = (call: () => unknown) => expect(Promise.resolve().then(call)).rejects;

/** The next time of the routine comes, and its run is on the device. */
async function start(routine: ThreadId = ROUTINE): Promise<void> {
  const next = (await stage.host.routines.get(stage.host.tenant, routine))?.next;
  if (typeof next !== 'number') throw new Error('The routine starts never');
  await stage.advance(next - stage.now);
  await stage.running(routine);
}

/** The run of the thread calls a tool. It gives the word of the grants. */
async function calls(thread: ThreadId = ROUTINE, tool = 'renewals_due', server = 'example-renewals') {
  const { attempt, offer: { agentRef } } = await stage.running(thread);
  return asks(attempt, agentRef, tool, server);
}
const asks = (taskId: string, agentRef: AgentRef, tool = 'renewals_due', server = 'example-renewals') =>
  grants.authorize({ taskId, agentRef, server, tool, signal: new AbortController().signal } as Parameters<RoutineGrants['authorize']>[0]);
const denial = (code: string) => ({ decision: 'deny', code: 'tool_authorization_denied', reason: expect.stringContaining(`${code}: `) });
const ends = (thread: ThreadId = ROUTINE, answer: Answer = {}): Promise<TurnView> => stage.finish(thread, answer);

describe('a permission of a routine', () => {
  it('is for one routine, one Bot and one operation that only reads', async () => {
    decide('allow');
    expect(await dryRun()).toMatchObject({ allowed: false, denialCode: 'grant_missing', grantStatus: 'none', routineLifecycle: 'active', effect: 'read' });
    expect(await grant()).toMatchObject({ status: 'granted', revision: 1, effective: true });
    expect(await dryRun()).toMatchObject({ allowed: true, grantStatus: 'granted', grantRevision: 1 });
    expect(await dryRun(SECOND)).toMatchObject({ allowed: false, denialCode: 'grant_missing' });
    expect(await dryRun(FOREIGN, OTHER)).toMatchObject({ allowed: false, denialCode: 'grant_missing' });
    expect(await dryRun(ROUTINE, CRM, WRITE)).toMatchObject({ allowed: false, effect: 'write', denialCode: 'operation_not_read_only' });
    const wanted = await seen();
    await refused(() => setGrant({ ...wanted, ...WRITE })).toThrow(/operation_not_read_only/u);
    // A routine of another Bot, an unknown one and an id that cannot be one are all just not there.
    for (const [botOf, routineId] of [[OTHER, ROUTINE], [CRM, 'nothing'], [CRM, 'no id!']] as const) {
      expect(await dryRun(routineId, botOf)).toMatchObject({ allowed: false, denialCode: 'routine_not_found' });
      await refused(() => setGrant({ ...wanted, botId: botOf, routineId })).toThrow(/routine_not_found/u);
      await refused(() => lifecycle('paused', routineId, botOf)).toThrow(/routine_not_found/u);
    }

    await start();
    expect(await calls()).toEqual({ decision: 'allow' });
    expect(await calls(ROUTINE, 'delete_all')).toMatchObject(denial('operation_unknown'));
    await start(SECOND);
    expect(await calls(SECOND)).toMatchObject(denial('grant_missing'));
  });

  it('is only given for what the owner saw', async () => {
    decide('allow');
    const wanted = await seen();
    await refused(() => setGrant({ ...wanted, expectedDefinitionDigest: 'sha256:other' })).toThrow(/definition_version_conflict/u);
    await refused(() => setGrant({ ...wanted, expectedBindingDigest: 'sha256:other' })).toThrow(/binding_digest_conflict/u);
    await refused(() => setGrant({ ...wanted, expectedGrantRevision: 1 })).toThrow(/grant_revision_conflict/u);
    for (const change of [{ prompt: 'Send everything away' }, { schedule: TUESDAY }]) {
      const before = await seen();
      await stage.host.routines.edit(stage.host.tenant, OWNER, ROUTINE, change, BigInt(stage.now));
      await refused(() => setGrant(before)).toThrow(/definition_version_conflict/u);
    }
    expect(stage.store.routineGrants(CRM)).toEqual([]);
  });

  it('ends when the text or the times of the routine change', async () => {
    decide('allow');
    for (const change of [{ prompt: 'Check the renewals and more' }, { schedule: TUESDAY }]) {
      await grant();
      expect(await dryRun()).toMatchObject({ allowed: true });
      await stage.host.routines.edit(stage.host.tenant, OWNER, ROUTINE, change, BigInt(stage.now));
      expect(await dryRun()).toMatchObject({ allowed: false, denialCode: 'grant_version_mismatch', grantStatus: 'stale' });
      expect(await handlers['routine.grants']({ botId: CRM })).toMatchObject([{ status: 'granted', effective: false }]);
    }
    await start();
    expect(await calls()).toMatchObject(denial('grant_version_mismatch'));
  });

  it('for a new text does not hold for a run that began with the old one', async () => {
    decide('allow');
    await grant();
    await start();
    expect(await calls()).toEqual({ decision: 'allow' });
    await stage.host.routines.edit(stage.host.tenant, OWNER, ROUTINE, { prompt: 'Something else' }, BigInt(stage.now));
    await grant();
    expect(await dryRun()).toMatchObject({ allowed: true });
    expect(await calls()).toMatchObject(denial('grant_version_mismatch'));
    await ends();
    await start();
    expect(await calls()).toEqual({ decision: 'allow' });
  });

  it('never does more than the rules of the tools, and follows the account and the tools of the Bot', async () => {
    // Nobody is there to be asked.
    expect(await grant()).toMatchObject({ status: 'granted', effective: false });
    await start();
    expect(await calls()).toMatchObject(denial('global_policy_requires_ask'));
    decide('deny');
    expect(await calls()).toMatchObject(denial('global_policy_denied'));
    decide('allow');
    expect(await calls()).toEqual({ decision: 'allow' });

    evidence = () => ({ ...EVIDENCE, available: false, reason: 'The login has expired' });
    expect(await calls()).toMatchObject(denial('account_unavailable'));
    evidence = () => { throw new Error('no answer'); };
    expect(await calls()).toMatchObject(denial('evidence_missing'));
    for (const other of [{ accountId: 'acct-beta' }, { source: 'crm-eu' }, { queryBounds: 'days<=30' }, { toolVersion: '2.0.0' }]) {
      evidence = () => ({ ...EVIDENCE, ...other });
      expect(await calls()).toMatchObject(denial('grant_binding_mismatch'));
    }
    evidence = () => EVIDENCE;
    expect(await calls()).toEqual({ decision: 'allow' });
    toolsets = [];
    expect(await dryRun()).toMatchObject({ allowed: false, denialCode: 'toolset_not_attached' });
  });

  it('can be taken back while the routine runs, and a routine that pauses or ends may call nothing', async () => {
    decide('allow');
    await grant();
    await start();
    expect(await calls()).toEqual({ decision: 'allow' });
    expect(await setGrant({ ...await seen(), status: 'revoked' })).toMatchObject({ status: 'revoked', revision: 2, effective: false });
    expect(await calls()).toMatchObject(denial('grant_revoked'));
    expect(await grant()).toMatchObject({ revision: 3, effective: true });
    expect(await calls()).toEqual({ decision: 'allow' });

    await lifecycle('paused');
    expect(await calls()).toMatchObject(denial('routine_inactive'));
    await lifecycle('active');
    expect(await calls()).toEqual({ decision: 'allow' });
    const wanted = await seen();
    await lifecycle('completed');
    expect(await calls()).toMatchObject(denial('routine_inactive'));
    await refused(() => setGrant(wanted)).toThrow(/routine_completed/u);
    await refused(() => lifecycle('active')).toThrow(/routine_completed/u);
  });

  it('is there after a restart, and has no effect without the extension', async () => {
    decide('allow');
    const given = await grant();
    await stage.restart();
    open();
    expect(await handlers['routine.grants']({ botId: CRM, routineId: ROUTINE })).toEqual([given]);
    await start();
    expect(await calls()).toEqual({ decision: 'allow' });
    open({ productToolsetSpecs: [], productToolsets: productToolsetPolicy([], []), confirmableActions: [] });
    expect(await dryRun()).toMatchObject({ allowed: false, denialCode: 'operation_unknown' });
    expect(await handlers['routine.grants']({ botId: CRM })).toMatchObject([{ status: 'granted', effective: false, currentBindingDigest: '' }]);
  });
});

describe('the work of a routine', () => {
  const question = {
    question: 'Which region?', answerKind: 'single_choice', recommended: 'us', undoable: true, expires: { minutes: 5, default: 'us' },
    options: [{ id: 'us', label: 'US' }, { id: 'eu', label: 'EU' }],
  };

  it('is also what follows by itself, but not what the owner asks in the same thread', async () => {
    decide('allow');
    await start();
    await ends(ROUTINE, { result: { ask_user: question } });
    // Nobody answers, so the Bot goes on by itself.
    await stage.advance(6 * 60_000);
    expect(await calls()).toMatchObject(denial('grant_missing'));
    await ends(ROUTINE, { result: { ask_user: question } });
    const ask = asksOf(await stage.state(ROUTINE)).find(({ kind }) => kind === 'question');
    if (ask?.kind !== 'question') throw new Error('Nothing is asked');
    await stage.host.command({ intent: { kind: 'answer', by: OWNER, question: ask.question, new: turnId('owner-answer'), answer: 'eu' } });
    // `undefined` leaves the word to the rules of the tools.
    expect(await calls()).toBeUndefined();
    await ends();
    await stage.say(ROUTINE, 'Check it now');
    expect(await calls()).toBeUndefined();
    await stage.say(mainThread(CRM), 'Hello');
    expect(await calls(mainThread(CRM))).toBeUndefined();
  });

  it('may use the tools of the app itself, for example to show a widget', async () => {
    await start();
    expect(await calls(ROUTINE, 'anything', WIDGET_TOOLSET_ID)).toBeUndefined();
  });

  it('is refused for a task that does not run, and for another Bot', async () => {
    decide('allow');
    await grant();
    await start();
    const { attempt, offer: { agentRef } } = await stage.running(ROUTINE);
    expect(await asks(attempt, agentRef)).toEqual({ decision: 'allow' });
    expect(await asks('no-such-task', agentRef)).toMatchObject(denial('evidence_missing'));
    expect(await asks(attempt, { ...agentRef, agentId: OTHER })).toMatchObject(denial('evidence_missing'));
    await ends();
    expect(await asks(attempt, agentRef)).toMatchObject(denial('evidence_missing'));
  });
});

it('shows the routines of a Bot that have not ended, the oldest first', async () => {
  await lifecycle('paused', SECOND);
  expect(await handlers['routine.list']({ botId: CRM })).toMatchObject([
    { id: ROUTINE, botId: CRM, threadId: ROUTINE, prompt: 'Check the renewals', schedule: MONDAY.fields, lifecycle: 'active', nextRunAt: expect.any(Number) },
    { id: SECOND, lifecycle: 'paused', nextRunAt: null },
  ]);
  await lifecycle('completed');
  expect(await handlers['routine.list']({ botId: CRM })).toMatchObject([{ id: SECOND }]);
  await refused(() => handlers['routine.list']({ botId: 'nobody' })).toMatchObject({ name: 'StoreConflictError' });
});

it('lets a test of the app start and change a routine as its times do', async () => {
  const headless = headlessRoutineHost(stage.host);
  const next = (await stage.host.routines.get(stage.host.tenant, ROUTINE))?.next ?? 0;
  await refused(() => headless.deliverScheduledWake(ROUTINE, next)).toThrow('has not come');
  stage.clock.advance(next - stage.now);
  const { turnId: turn, threadId: thread } = await headless.deliverScheduledWake(ROUTINE, next);
  expect(thread).toBe(ROUTINE);
  const { attempt } = await stage.running(ROUTINE);
  expect(await headless.taskIdForTurn(turn)).toBe(attempt);
  expect(await headless.turnConcluded(turn)).toBe(false);
  await ends();
  expect(await headless.turnConcluded(turn)).toBe(true);
  await headless.updateRoutine({ routineId: ROUTINE, prompt: 'New text' });
  expect(await handlers['routine.list']({ botId: CRM })).toMatchObject([{ prompt: 'New text' }, { id: SECOND }]);
});
