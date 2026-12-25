import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mcpToolApprovalSummary } from '@byok-sdk/client';
import { PROPOSE_RULE_ACTION } from '@byok-sdk/bot-collaboration/host-kit';
import { createPermissionsController, permissionsStore, readPermissions, permissionsFile } from '../permissions/domain.ts';
import { approvalToolTarget, type ConnectedServer, connectedToolRules, toolDecisionStore } from '../permissions/tool-rules.ts';
import type { ProductToolsetPolicy } from '../permissions/product-toolsets.ts';
import { HostStore } from '../store/store.ts';
import type { HostContext } from '../domains.ts';
import { DatabaseSync } from 'node:sqlite';
import { createRulesDomain } from './domain.ts';
import {
  isStandingRuleAllowedAction, STANDING_RULE_ALLOWED_ACTIONS, standingRuleConnector, StandingRulesService,
} from './service.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe('standing rules store, service and bridge domain (ADR-0084)', () => {
  it('adds, deduplicates, prioritizes Bot-specific over wildcard, validates and removes rules', async () => {
    const dir = await tempDir('standing-rules-');
    let now = 1_000;
    const store = HostStore.open(path.join(dir, 'store.sqlite'), () => ++now);
    try {
      store.saveBot({ id: 'bot-a', name: 'A', role: 'Worker', persona: '', model: 'default' }, () => {});
      store.saveBot({ id: 'bot-b', name: 'B', role: 'Worker', persona: '', model: 'default' }, () => {});
      store.saveBot({ id: 'bot-archived', name: 'Old', role: 'Worker', persona: '', model: 'default' }, () => {});
      store.archiveBot('bot-archived');

      const changed = vi.fn();
      const standingRules = new StandingRulesService(store, changed);
      const { handlers } = await createRulesDomain({ standingRules } as unknown as HostContext);

      expect(await handlers['rules.list'](undefined)).toEqual([]);

      // Wildcard rule matches any Bot; duplicate add is idempotent and returns the same row.
      const wildcard = await handlers['rules.add']({ botId: null, action: 'create_bot' });
      expect(wildcard).toMatchObject({ botId: null, action: 'create_bot' });
      expect(await handlers['rules.add']({ botId: null, action: 'create_bot' })).toEqual(wildcard);
      expect(standingRules.match('bot-a', 'create_bot')).toBe(wildcard.id);
      expect(standingRules.match('bot-b', 'create_bot')).toBe(wildcard.id);

      // Bot-specific rule takes precedence over wildcard for that Bot only.
      const specific = await handlers['rules.add']({ botId: 'bot-a', action: 'create_bot' });
      expect(specific.id).not.toBe(wildcard.id);
      expect(await handlers['rules.add']({ botId: 'bot-a', action: 'create_bot' })).toEqual(specific);
      expect(standingRules.match('bot-a', 'create_bot')).toBe(specific.id);
      expect(standingRules.match('bot-b', 'create_bot')).toBe(wildcard.id);
      expect(await handlers['rules.list'](undefined)).toEqual([wildcard, specific]);

      // Removing a rule is idempotent and restores fallback to the remaining matching rule.
      expect(await handlers['rules.remove']({ id: specific.id })).toEqual({ removed: true });
      expect(await handlers['rules.remove']({ id: specific.id })).toEqual({ removed: false });
      expect(standingRules.match('bot-a', 'create_bot')).toBe(wildcard.id);

      // Refuses propose_rule, remote_setup, wildcards, extension actions, unknown actions, unknown/archived Bots, and malformed params.
      for (const bad of [
        { botId: null, action: PROPOSE_RULE_ACTION },
        { botId: 'bot-a', action: PROPOSE_RULE_ACTION },
        { botId: null, action: 'remote_setup' },
        { botId: 'bot-a', action: 'remote_setup' },
        { botId: null, action: 'install_plugin' },
        { botId: 'bot-a', action: 'install_plugin' },
        { botId: null, action: '*' },
        { botId: null, action: 'watch_*' },
        { botId: null, action: 'example-renewals/save_local_report' },
        { botId: 'bot-a', action: 'example-renewals/save_local_report' },
        { botId: 'bot-a', action: 'unknown_custom_action' },
        { botId: 'unknown-bot', action: 'create_bot' },
        { botId: 'bot-archived', action: 'create_bot' },
        { botId: 'bot-a', action: '' },
        { botId: 'bot-a', action: 'has space' },
        { botId: '', action: 'create_bot' },
        { botId: 'bot-a', action: 'create_bot', extra: true },
        null,
      ]) {
        await expect(Promise.resolve().then(() => handlers['rules.add'](bad as never))).rejects.toMatchObject({ code: 'invalid_params' });
      }
      expect(() => standingRules.add({ botId: 'bot-a', action: 'example-renewals/save_local_report' }))
        .toThrow(/standing_rule_action_not_allowed/);
      expect(isStandingRuleAllowedAction('example-renewals/save_local_report')).toBe(false);
      expect(isStandingRuleAllowedAction('*')).toBe(false);
      expect(isStandingRuleAllowedAction('remote_setup')).toBe(false);
      expect(isStandingRuleAllowedAction('install_plugin')).toBe(false);
      // F4: StandingRulesService core has zero watch coupling; watch actions are allowed only when injected by the watch plugin.
      expect(STANDING_RULE_ALLOWED_ACTIONS.has('create_bot')).toBe(true);
      expect(STANDING_RULE_ALLOWED_ACTIONS.has('watch_create')).toBe(false);
      expect(() => standingRules.add({ botId: 'bot-a', action: 'watch_create' }))
        .toThrow(/standing_rule_action_not_allowed/);
      const withWatchRules = new StandingRulesService(store, changed, ['watch_create', 'watch_pause']);
      expect(withWatchRules.isAllowed('watch_create')).toBe(true);
      expect(withWatchRules.isAllowed('watch_pause')).toBe(true);
      expect(withWatchRules.isAllowed('example-renewals/save_local_report')).toBe(false);
      for (const badRemove of [{}, { id: '' }, { id: 'r1', extra: 1 }, 'r1']) {
        await expect(Promise.resolve().then(() => handlers['rules.remove'](badRemove as never))).rejects.toMatchObject({ code: 'invalid_params' });
      }
      expect(standingRules.match('bot-a', PROPOSE_RULE_ACTION)).toBeUndefined();
      expect(standingRules.match('bot-a', 'example-renewals/save_local_report')).toBeUndefined();

      // Even if a pre-existing or raw SQLite row names an extension action or wildcard, match() fails closed.
      const rawDb = new DatabaseSync(path.join(dir, 'store.sqlite'));
      try {
        rawDb.prepare(`INSERT INTO standing_rules (id, bot_id, action, created_at) VALUES (?, ?, ?, ?)`).run(
          'rule-ext-wildcard', null, 'example-renewals/save_local_report', 500,
        );
        rawDb.prepare(`INSERT INTO standing_rules (id, bot_id, action, created_at) VALUES (?, ?, ?, ?)`).run(
          'rule-ext-bot', 'bot-a', 'example-renewals/save_local_report', 501,
        );
        rawDb.prepare(`INSERT INTO standing_rules (id, bot_id, action, created_at) VALUES (?, ?, ?, ?)`).run(
          'rule-star', null, '*', 502,
        );
        rawDb.prepare(`INSERT INTO standing_rules (id, bot_id, action, created_at) VALUES (?, ?, ?, ?)`).run(
          'rule-install-plugin', null, 'install_plugin', 503,
        );
      } finally {
        rawDb.close();
      }
      expect(standingRules.match('bot-a', 'example-renewals/save_local_report')).toBeUndefined();
      expect(standingRules.match('bot-b', 'example-renewals/save_local_report')).toBeUndefined();
      expect(standingRules.match('bot-a', '*')).toBeUndefined();
      expect(standingRules.match('bot-a', 'install_plugin')).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('standingRuleConnector binds to K8 card owner (ignoring draft.botId) and refuses archived Bots', async () => {
    const dir = await tempDir('standing-rule-conn-');
    const store = HostStore.open(path.join(dir, 'store.sqlite'));
    try {
      store.saveBot({ id: 'bot-a', name: 'A', role: 'Worker', persona: '', model: 'default' }, () => {});
      const changed = vi.fn();
      const rules = new StandingRulesService(store, changed, ['watch_create', 'watch_pause']);

      let settled: unknown;
      const connector = standingRuleConnector({ rules, changed, closed: () => false }, {
        owner: id => (id === 'c-ok' ? { botId: 'bot-a', turnId: 't1' } : undefined),
        settle: async (_id, outcome) => { settled = outcome; },
      });
      // Ignores non-propose_rule cards.
      expect(connector({ id: 'c-other', action: 'create_bot', draft: {}, deadlineAt: Date.now() + 5_000 }, new AbortController().signal)).toBe(false);

      // Even if draft carried another botId, connector uses K8's authoritative owner botId.
      expect(connector({
        id: 'c-ok',
        action: PROPOSE_RULE_ACTION,
        draft: { botId: 'spoofed', action: 'watch_create', reason: 'Confirmed twice' },
        deadlineAt: Date.now() + 5_000,
      }, new AbortController().signal)).toBe(true);
      await vi.waitFor(() => expect(settled).toBeDefined());
      expect(settled).toMatchObject({ result: { rule: { botId: 'bot-a', action: 'watch_create' } } });
      expect(rules.list()).toHaveLength(1);
      expect(rules.list()[0]!.botId).toBe('bot-a');

      // Archived / unknown Bot owner settles as an error without writing a rule.
      settled = undefined;
      expect(connector({
        id: 'c-archived',
        action: PROPOSE_RULE_ACTION,
        draft: { botId: 'bot-a', action: 'watch_pause', reason: 'Confirmed twice' },
        deadlineAt: Date.now() + 5_000,
      }, new AbortController().signal)).toBe(true);
      await vi.waitFor(() => expect(settled).toBeDefined());
      expect(settled).toEqual({ error: expect.stringMatching(/^bot_archived:/) });
      expect(rules.list()).toHaveLength(1);

      // Extension action proposals are refused fail-closed without writing a standing rule.
      settled = undefined;
      expect(connector({
        id: 'c-ok',
        action: PROPOSE_RULE_ACTION,
        draft: { botId: 'bot-a', action: 'example-renewals/save_local_report', reason: 'Confirmed twice' },
        deadlineAt: Date.now() + 5_000,
      }, new AbortController().signal)).toBe(true);
      await vi.waitFor(() => expect(settled).toBeDefined());
      expect(settled).toEqual({ error: expect.stringMatching(/^standing_rule_action_not_allowed:/) });
      expect(rules.list()).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});

describe('tool approval standing rules reuse existing per-tool allow rules (#2856, ADR-0084)', () => {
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

  it('matches only normal-risk Host MCP tool summaries and writes permissions.json via PermissionsController', async () => {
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
