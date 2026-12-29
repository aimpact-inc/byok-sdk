import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type BotId, botId } from '@byok-sdk/bot-collaboration/next';
import { mcpToolApprovalSummary } from '@byok-sdk/device';
import type { Action } from '@byok-sdk/host/extensions';
import { BotsStage } from '../../test/bots-stage.test-support.ts';
import type { ActionGroup } from '../bots/contract.ts';
import { createPermissionsController, permissionsFile, permissionsStore, readPermissions } from '../permissions/domain.ts';
import type { ProductToolsetPolicy } from '../permissions/product-toolsets.ts';
import { type ConnectedServer, approvalToolTarget, connectedToolRules, toolDecisionStore } from '../permissions/tool-rules.ts';
import { StandingRulesService } from './service.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** What each action has done. */
let ran: string[] = [];
const action = (name: string, repeatable = true, description = 'Does it'): Action => ({
  definition: {
    about: { name, description, inputSchema: '{"type":"object","properties":{"where":{"type":"string","enum":["here"]}},"required":["where"],"additionalProperties":false}' }, connector: null, repeatable, limitMs: 1_000,
  },
  check: () => null,
  run: async () => {
    ran.push(name);
    return { kind: 'done', receipt: 'done' };
  },
  find: async () => ({ kind: 'unknown', why: 'nobody saw it' }),
});
const group = (...actions: readonly Action[]): ActionGroup => ({
  actions, offer: () => ({ names: actions.map(({ definition }) => definition.about.name), draftChoices: {} }), face: () => null, guidance: '',
});

describe('a standing rule', () => {
  const WRITER = botId('writer');
  const READER = botId('reader');
  const REPEATABLE = ['tidy', 'post_note', 'delete_all', 'not_here'];
  let stage: BotsStage;
  let rules: StandingRulesService['handlers'];
  /** What the version of the app that starts next says about `tidy`. */
  let tidies: string;
  let works = 0;
  const service = () => new StandingRulesService({ host: stage.host, repeatable: REPEATABLE }).handlers;

  beforeEach(async () => {
    ran = [];
    tidies = 'Tidies up';
    stage = await BotsStage.open(() => [group(action('tidy', true, tidies), action('post_note'), action('delete_all', false), action('unlisted'))]);
    for (const id of [WRITER, READER, botId('gone')]) {
      await stage.bot(id);
      stage.clock.advance(1);
    }
    await stage.bots.roster.archive(botId('gone'));
    rules = service();
  });
  afterEach(() => stage.dispose());

  /** The Bot proposes the action. Without a rule it stays a card. A main thread proposes nothing. */
  async function proposes(bot: BotId, name: string): Promise<void> {
    const thread = await stage.thread(`work-${works += 1}`, null, bot);
    await stage.say(thread, `Do ${name}`);
    const view = await stage.finish(thread, { result: { confirmable_action: [{ action: name, summary: 'Do it', draft: { where: 'here' } }] } });
    expect(view.end?.ending.kind).toBe('succeeded');
    await stage.advance();
  }

  it('lets a Bot do an action without asking, for one Bot or for all, until the owner takes it back', async () => {
    expect(await rules['rules.list'](undefined)).toEqual([]);
    await proposes(WRITER, 'tidy');
    expect(ran).toEqual([]);

    const mine = await rules['rules.add']({ botId: WRITER, action: 'tidy' });
    expect(mine).toMatchObject({ botId: WRITER, action: 'tidy', createdAt: stage.now });
    await proposes(WRITER, 'tidy');
    expect(ran).toEqual(['tidy']);
    await proposes(READER, 'tidy');
    await proposes(WRITER, 'post_note');
    expect(ran).toEqual(['tidy']);

    stage.clock.advance(1);
    const everyone = await rules['rules.add']({ botId: null, action: 'tidy' });
    expect(everyone).toMatchObject({ botId: null, action: 'tidy' });
    expect(everyone.id).not.toBe(mine.id);
    // The same rule again is still one rule.
    expect((await rules['rules.add']({ botId: null, action: 'tidy' })).id).toBe(everyone.id);
    expect((await rules['rules.list'](undefined)).map(({ id }) => id)).toEqual([mine.id, everyone.id]);
    await proposes(READER, 'tidy');
    expect(ran).toEqual(['tidy', 'tidy']);

    expect(await rules['rules.remove']({ id: everyone.id })).toEqual({ removed: true });
    expect(await rules['rules.remove']({ id: everyone.id })).toEqual({ removed: false });
    await proposes(READER, 'tidy');
    expect(ran).toEqual(['tidy', 'tidy']);
    expect((await rules['rules.list'](undefined)).map(({ id }) => id)).toEqual([mine.id]);
  });

  it('ends when a new version of the app does something else in the action', async () => {
    await rules['rules.add']({ botId: null, action: 'tidy' });
    await stage.restart();
    rules = service();
    expect(await rules['rules.list'](undefined)).toMatchObject([{ action: 'tidy' }]);
    tidies = 'Tidies up and throws away';
    await stage.restart();
    rules = service();
    expect(await rules['rules.list'](undefined)).toEqual([]);
    await proposes(WRITER, 'tidy');
    expect(ran).toEqual([]);
    await rules['rules.add']({ botId: null, action: 'tidy' });
    await proposes(WRITER, 'tidy');
    expect(ran).toEqual(['tidy']);
  });

  it('is refused for an action that has to be asked each time, and for a Bot that is not there', async () => {
    // It cannot be repeated, is not in this app, or is not on the list of the app.
    for (const name of ['delete_all', 'not_here', 'unlisted', 'propose_rule', '*']) {
      for (const bot of [null, WRITER]) {
        await expect(Promise.resolve().then(() => rules['rules.add']({ botId: bot, action: name })))
          .rejects.toMatchObject({ code: 'invalid_params', message: expect.stringContaining('standing_rule_action_not_allowed') });
      }
    }
    for (const bad of [
      { botId: 'nobody', action: 'tidy' }, { botId: 'gone', action: 'tidy' }, { botId: '', action: 'tidy' }, { botId: WRITER, action: '' },
      { botId: WRITER, action: 'tidy', extra: true }, null,
    ]) {
      await expect(Promise.resolve().then(() => rules['rules.add'](bad))).rejects.toMatchObject({ code: 'invalid_params' });
    }
    for (const bad of [{}, { id: '' }, { id: 'r1', extra: 1 }, 'r1']) {
      await expect(Promise.resolve().then(() => rules['rules.remove'](bad))).rejects.toMatchObject({ code: 'invalid_params' });
    }
    expect(await rules['rules.list'](undefined)).toEqual([]);
  });
});

describe('a tool that the owner always allows', () => {
  const productToolsets: Pick<ProductToolsetPolicy, 'rows' | 'mcpToolRules'> = {
    rows: [{
      id: 'prod-writer',
      label: 'Product Writer',
      source: 'product',
      locked: true,
      readOnly: true,
      attachment: 'all_bots',
      servers: [{ name: 'calendar', transport: 'http', approveTools: ['create_event', 'delete_all'] }],
    }],
    mcpToolRules: [
      { server: 'calendar', tool: 'create_event', access: 'write', decision: 'ask' },
      { server: 'calendar', tool: 'delete_all', access: 'high-risk', decision: 'ask' },
    ],
  };

  it('is one of the Host that only the owner said yes to, and is kept in the file of the permissions', async () => {
    expect(approvalToolTarget(mcpToolApprovalSummary('calendar', 'create_event'), productToolsets, [])).toEqual({ server: 'calendar', tool: 'create_event' });
    // High-risk tools, unknown tools, and arbitrary runtime/effects summaries never match.
    expect(approvalToolTarget(mcpToolApprovalSummary('calendar', 'delete_all'), productToolsets, [])).toBeUndefined();
    expect(approvalToolTarget(mcpToolApprovalSummary('calendar', 'unknown'), productToolsets, [])).toBeUndefined();
    expect(approvalToolTarget('Allow access to example.com?', productToolsets, [])).toBeUndefined();

    const root = await tempDir('perm-allow-');
    await mkdir(path.join(root, 'host'));
    const permissions = permissionsStore(await readPermissions(permissionsFile(root)));
    const toolDecisions = toolDecisionStore({});
    const changed = vi.fn();
    const controller = createPermissionsController({
      permissions, toolDecisions, productToolsets, connectedServers: () => [], hostStorageRoot: root, changed,
    });

    const first = await controller.allowTool('calendar', 'create_event');
    expect(first).toMatchObject({ ok: true, view: { revision: 1 } });
    expect(toolDecisions.current()).toEqual({ 'calendar/create_event': 'allow' });
    expect(await readPermissions(permissionsFile(root))).toEqual({
      schemaVersion: 3, revision: 1, tools: { 'calendar/create_event': 'allow' },
    });
    const second = await controller.allowTool('calendar', 'create_event');
    expect(second).toMatchObject({ ok: true, view: { revision: 2 } });
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('keeps a decision on a plugin tool for that server definition only', async () => {
    const root = await tempDir('perm-connected-');
    await mkdir(path.join(root, 'host'));
    const permissions = permissionsStore(await readPermissions(permissionsFile(root)));
    const toolDecisions = toolDecisionStore({});
    const revision = 'a'.repeat(64);
    let connected: ConnectedServer[] = [{ toolsetId: 'docs', server: 'docs', definitionRevision: revision, tools: ['fetch', 'search'] }];
    const controller = createPermissionsController({
      permissions, toolDecisions, productToolsets, connectedServers: () => connected, hostStorageRoot: root, changed: vi.fn(),
    });
    const rows = () => controller.view().tools.filter(row => row.family === 'connected').map(row => [row.tool, row.decision]);

    const summary = mcpToolApprovalSummary('docs', 'search');
    expect(approvalToolTarget(summary, productToolsets, connected)).toEqual({ server: 'docs', tool: 'search' });
    expect(approvalToolTarget(mcpToolApprovalSummary('docs', 'unlisted'), productToolsets, connected)).toBeUndefined();
    expect(rows()).toEqual([['fetch', 'ask'], ['search', 'ask']]);
    expect(connectedToolRules(connected, toolDecisions.current())).toEqual([]);

    expect(await controller.allowTool('docs', 'search')).toMatchObject({ ok: true });
    expect((await readPermissions(permissionsFile(root))).tools).toEqual({ [`${revision}/docs/search`]: 'allow' });
    expect(connectedToolRules(connected, toolDecisions.current())).toEqual([{ server: 'docs', tool: 'search', decision: 'allow' }]);

    // After a restart no task has listed the server's tools yet: the decision still applies and can be taken back.
    connected = [{ ...connected[0]!, tools: [] }];
    expect(rows()).toEqual([['search', 'allow']]);
    // The same name on another address starts from asking.
    connected = [{ ...connected[0]!, definitionRevision: 'b'.repeat(64), tools: ['search'] }];
    expect(rows()).toEqual([['search', 'ask']]);
    expect(connectedToolRules(connected, toolDecisions.current())).toEqual([]);

    // Forgetting toolset `docs` covers its earlier address, not a product tool or another toolset's server of that name.
    connected = [{ ...connected[0]!, toolsetId: 'mine' }];
    await controller.allowTool('docs', 'search');
    await controller.allowTool('calendar', 'create_event');
    await controller.forgetToolsets(['docs']);
    const kept = { [`${'b'.repeat(64)}/docs/search`]: 'allow', 'calendar/create_event': 'allow' };
    expect((await readPermissions(permissionsFile(root))).tools).toEqual(kept);
    expect(toolDecisions.current()).toEqual(kept);
    // A toolset can name its server otherwise.
    await controller.forgetToolsets(['mine']);
    expect(toolDecisions.current()).toEqual({ 'calendar/create_event': 'allow' });
  });
});
