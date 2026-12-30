import { describe, expect, it, vi } from 'vitest';
import type { CliSaveParams } from '../../bridge/domains/cli-connectors.ts';
import type { GoogleView } from '../../bridge/domains/google.ts';
import type { NotionArtifactRef, NotionView } from '../../bridge/domains/notion.ts';
import { seedReport, testCaller } from '../../test/report-store.test-support.ts';
import { CliAutoSaveSkipped } from '../cli-connectors/service.ts';
import { HostStore } from '../store/store.ts';
import type { WatchConnectionView } from '../watch/types.ts';
import { createReportAutoSave } from './auto-save.ts';
import { checkConnectorSwitch, connectorsParams, connectorsView, driveConnection, notionConnection, setConnectorParams } from './view.ts';

function store() {
  const s = HostStore.open(':memory:');
  s.saveBot({ id: 'a', name: 'A', role: 'Reads', persona: 'Short.', model: 'pi' });
  s.saveBot({ id: 'b', name: 'B', role: 'Codes', persona: 'Short.', model: 'pi' });
  return s;
}
const cloudflare = (connection: WatchConnectionView['state'], watches = 0) => ({ id: 'cloudflare', connection, watches } as const);

describe('Bot connector switches (ADR-059 D14)', () => {
  it('keeps one switch per Bot and lists only unarchived Bots that are on', () => {
    const s = store();
    expect(s.botConnectors('a')).toEqual([]);
    expect(s.setBotConnector('a', 'cloudflare', true)).toEqual(['cloudflare']);
    expect(s.setBotConnector('a', 'cloudflare', true)).toEqual(['cloudflare']);
    s.setBotConnector('b', 'cloudflare', true);
    expect(s.connectorBots('cloudflare')).toEqual(['a', 'b']);
    expect(s.setBotConnector('a', 'cloudflare', false)).toEqual([]);
    expect(s.connectorBots('cloudflare')).toEqual(['b']);
    s.archiveBot('b');
    expect(s.connectorBots('cloudflare')).toEqual([]);
    expect(() => s.setBotConnector('b', 'cloudflare', true)).toThrow('Bot b is archived');
    expect(s.botConnectors('not-created-yet')).toEqual([]);
    expect(() => s.botConnectors('b')).toThrow('Bot b is archived');
    expect(() => s.setBotConnector('nobody', 'cloudflare', true)).toThrow('Unknown Bot nobody');
    s.close();
  });

  it('includes Notion even without a watch template and projects the Bot switch and expired grant', () => {
    const s = store();
    s.setBotConnector('a', 'cloudflare', true);
    expect(connectorsView(s, 'a', [cloudflare('connected', 2)])).toEqual({ connectors: [{ id: 'cloudflare', connection: 'connected', enabled: true, watches: 2 }] });
    expect(connectorsView(s, 'b', [cloudflare('none')])).toEqual({ connectors: [{ id: 'cloudflare', connection: 'none', enabled: false, watches: 0 }] });
    expect(connectorsView(s, 'a', [])).toEqual({ connectors: [] });
    s.close();
  });

  it('turns a switch on only while the device is connected; off is always allowed', () => {
    expect(() => checkConnectorSwitch('cloudflare', 'none', true)).toThrow(/^connector_not_connected/);
    expect(() => checkConnectorSwitch('cloudflare', 'interrupted', true)).toThrow(/^connector_not_connected/);
    expect(() => checkConnectorSwitch('cloudflare', undefined, true)).toThrow(/^connector_not_connected/);
    expect(() => checkConnectorSwitch('cloudflare', 'connected', true)).not.toThrow();
    expect(() => checkConnectorSwitch('cloudflare', 'upgrade_needed', true)).not.toThrow();
    expect(() => checkConnectorSwitch('cloudflare', 'none', false)).not.toThrow();
    expect(() => checkConnectorSwitch('notion', notionConnection({ state: 'none' }), true)).toThrow(/connect Notion/);
    expect(() => checkConnectorSwitch('notion', notionConnection({ state: 'expired' }), true)).toThrow(/^connector_not_connected/);
    expect(() => checkConnectorSwitch('notion', notionConnection({ state: 'connected' }), true)).not.toThrow();
  });

  it('admits the Drive switch only for a Google connection with the Drive grant', () => {
    const s = store();
    const none = { state: 'none' } as const;
    const google: GoogleView = { state: 'connected', services: { drive: false }, email: 'me@example.com', login: null };
    expect(() => checkConnectorSwitch('google_drive', driveConnection(google), true)).toThrow(/connect Google Drive/);
    const granted = { ...google, services: { drive: true } };
    expect(() => checkConnectorSwitch('google_drive', driveConnection(granted), true)).not.toThrow();
    s.setBotConnector('a', 'google_drive', true);
    expect(connectorsView(s, 'a', [{ id: 'google_drive', connection: driveConnection({ ...granted, state: 'expired' }), watches: 0 }])).toEqual({
      connectors: [{ id: 'google_drive', connection: 'interrupted', enabled: true, watches: 0 }],
    });
    s.close();
  });

  it('stores CLI switches and account-scoped artifact mappings', () => {
    const s = store();
    s.setBotConnector('a', 'feishu', true);
    s.setBotConnector('a', 'dingtalk', true);
    expect(connectorsView(s, 'a', [
      { id: 'feishu', connection: 'expired', watches: 0 },
      { id: 'dingtalk', connection: 'needs_admin', watches: 0 },
    ])).toEqual({ connectors: [
      { id: 'feishu', connection: 'expired', enabled: true, watches: 0 },
      { id: 'dingtalk', connection: 'needs_admin', enabled: true, watches: 0 },
    ] });
    const artifact = { artifactId: 'r1', format: 'markdown' } as const;
    const remote = { id: 'document', url: 'https://example.com/doc', rev: 1 };
    s.putCliArtifactSave('feishu', 'account-1', artifact, remote);
    expect(s.cliArtifactSave('feishu', 'account-1', artifact)).toEqual(remote);
    expect(s.cliArtifactSave('feishu', 'account-2', artifact)).toBeUndefined();
    expect(s.cliArtifactSave('dingtalk', 'account-1', artifact)).toBeUndefined();
    s.close();
  });

  it('checks the params exactly', () => {
    expect(connectorsParams({ botId: 'a' })).toEqual({ botId: 'a' });
    expect(() => connectorsParams({ botId: '' })).toThrow('bot.connectors needs { botId }');
    expect(setConnectorParams({ botId: 'a', connector: 'cloudflare', enabled: false })).toEqual({ botId: 'a', connector: 'cloudflare', enabled: false });
    expect(() => setConnectorParams({ botId: 'a', connector: 'github', enabled: true })).toThrow(/bot.setConnector needs/);
    expect(() => setConnectorParams({ botId: 'a', connector: 'cloudflare', enabled: 'yes' })).toThrow(/bot.setConnector needs/);
  });
});

function writeSimpleReport(s: HostStore, botId: string, turnId: string, title = 'Weekly Summary') {
  const caller = testCaller(botId, turnId);
  const { reportId } = seedReport(s, caller, { title, heading: 'Highlights', markdown: 'Revenue grew.' });
  return { id: reportId, rev: s.report(botId, reportId)!.record.rev };
}

const bumpReport = (s: HostStore, botId: string, key: string) =>
  s.updateReport(botId, key, r => ({ ok: true, value: { spec: r.spec, requests: r.requests, record: { ...r.record, rev: r.record.rev + 1 } } }));

describe('Notion and CLI report auto-save (ADR-0087)', () => {
  it('saves nothing more to Notion after the owner turned it off for the Bot', async () => {
    const s = store();
    for (const turn of ['t1', 't2']) seedReport(s, testCaller('a', turn));
    s.setBotConnector('a', 'notion', true);
    const saved: string[] = [];
    const nothing = { connectedAccount: async () => undefined, save: async () => {} };
    const runner = createReportAutoSave({
      store: s, changed: () => {}, cliConnectors: { feishu: nothing, dingtalk: nothing },
      notion: {
        view: async () => ({ state: 'connected' }),
        save: async ({ artifactKey }) => {
          saved.push(artifactKey);
          s.setBotConnector('a', 'notion', false);
        },
      },
    });
    runner.triggerAll();
    await runner.idle();
    expect(saved).toEqual(['r1']);
    await runner.close();
    s.close();
  });

  it('saves nothing while switches are off, saves once per rev when on, ignores pages, and shares manual CLI copy identity', async () => {
    const s = store();
    const written = writeSimpleReport(s, 'a', 't1', 'Q4 Review');
    expect(written).toEqual({ id: 'r1', rev: 1 });
    // Pages (ADR-0070 g<n>) stay manual and must never be auto-saved.
    s.createPage(testCaller('a', 't1'), { title: 'Interactive Page', bytes: 42 }, () => () => {});

    let notionState: NotionView['state'] = 'connected';
    let feishuAccount: string | undefined = 'feishu-acct';
    let dingtalkAccount: string | undefined;
    const notionSaves: NotionArtifactRef[] = [];
    const cliSaves: Record<'feishu' | 'dingtalk', CliSaveParams[]> = { feishu: [], dingtalk: [] };
    const changed = vi.fn();

    const runner = createReportAutoSave({
      store: s,
      notion: {
        view: async () => ({ state: notionState }),
        save: async ref => {
          notionSaves.push(ref);
          const report = s.report(ref.botId, ref.artifactKey)!;
          return s.setNotionSaved(ref, { pageId: `page-${ref.artifactKey}`, url: 'https://www.notion.so/p1', rev: report.record.rev });
        },
      },
      cliConnectors: {
        feishu: {
          connectedAccount: async () => feishuAccount,
          save: async input => {
            cliSaves.feishu.push(input);
            s.putCliArtifactSave('feishu', feishuAccount!, input, { id: 'doc-1', url: 'https://acme.feishu.cn/docx/1', rev: input.rev ?? 1 });
          },
        },
        dingtalk: {
          connectedAccount: async () => dingtalkAccount,
          save: async input => {
            cliSaves.dingtalk.push(input);
            s.putCliArtifactSave('dingtalk', dingtalkAccount!, input, { id: 'node-1', url: 'https://alidocs.dingtalk.com/i/nodes/1', rev: input.rev ?? 1 });
          },
        },
      },
      changed,
    });

    // Switches off -> nothing saved.
    runner.triggerAll();
    await runner.idle();
    expect(notionSaves).toEqual([]);
    expect(cliSaves).toEqual({ feishu: [], dingtalk: [] });

    // Switch on Notion, Feishu (connected), and DingTalk (disconnected).
    s.setBotConnector('a', 'notion', true);
    s.setBotConnector('a', 'feishu', true);
    s.setBotConnector('a', 'dingtalk', true);
    runner.triggerAll();
    await runner.idle();
    expect(notionSaves).toEqual([{ botId: 'a', artifactKey: 'r1', kind: 'report' }]);
    expect(s.notionSaved('a')).toMatchObject([{ artifactKey: 'r1', kind: 'report', rev: 1 }]);
    expect(cliSaves.feishu).toEqual([{
      artifactId: 'a/r1',
      format: 'markdown',
      title: 'Q4 Review',
      content: '## Highlights\n\nRevenue grew.',
      rev: 1,
    }]);
    expect(s.cliArtifactSave('feishu', 'feishu-acct', { artifactId: 'a/r1', format: 'markdown' })).toMatchObject({ id: 'doc-1', rev: 1 });
    expect(cliSaves.dingtalk).toEqual([]);

    // Re-triggering at the same rev saves nothing again.
    runner.triggerAll();
    await runner.idle();
    expect(notionSaves).toHaveLength(1);
    expect(cliSaves.feishu).toHaveLength(1);

    // Connecting DingTalk saves pending report once.
    dingtalkAccount = 'ding-acct';
    runner.trigger('dingtalk');
    await runner.idle();
    expect(cliSaves.dingtalk).toHaveLength(1);
    expect(cliSaves.dingtalk[0]).toMatchObject({ artifactId: 'a/r1', format: 'markdown', title: 'Q4 Review', rev: 1 });

    // Patching/updating the report to rev 2 triggers one save per enabled service.
    expect(bumpReport(s, 'a', 'r1')).toEqual({ ok: true, rev: 2 });
    runner.triggerAll();
    await runner.idle();
    expect(notionSaves).toHaveLength(2);
    expect(s.notionSaved('a')).toMatchObject([{ artifactKey: 'r1', rev: 2 }]);
    expect(cliSaves.feishu).toHaveLength(2);
    expect(cliSaves.feishu[1]).toMatchObject({ artifactId: 'a/r1', rev: 2 });
    expect(cliSaves.dingtalk).toHaveLength(2);
    expect(cliSaves.dingtalk[1]).toMatchObject({ artifactId: 'a/r1', rev: 2 });

    // Disconnecting Notion prevents saves for new reports until reconnected.
    notionState = 'none';
    writeSimpleReport(s, 'a', 't2', 'Second');
    runner.trigger('notion');
    await runner.idle();
    expect(notionSaves).toHaveLength(2);

    await runner.close();
    s.close();
  });

  it('logs failures without paths or tokens, skips until rev changes or restart, and aborts on shutdown', async () => {
    const s = store();
    writeSimpleReport(s, 'a', 't1', 'First');
    writeSimpleReport(s, 'a', 't2', 'Second');
    s.setBotConnector('a', 'notion', true);
    s.setBotConnector('a', 'feishu', true);

    const logs: string[] = [];
    let failFirstNotion = true;
    let notionAttempts = 0;
    const feishuSaved: string[] = [];
    const shutdown = new AbortController();
    let releaseFirstFeishu: (() => void) | undefined;
    const firstFeishuStarted = new Promise<void>(resolve => {
      releaseFirstFeishu = resolve;
    });
    let continueFirstFeishu: (() => void) | undefined;

    const makeRunner = (signal: AbortSignal) => createReportAutoSave({
      store: s,
      shutdownSignal: signal,
      logError: message => logs.push(message),
      notion: {
        view: async () => ({ state: 'connected' }),
        save: async ref => {
          notionAttempts += 1;
          if (ref.artifactKey === 'r1' && failFirstNotion) {
            throw new Error('Failed at /Users/secret/path with Bearer tok_secret_123');
          }
          const report = s.report(ref.botId, ref.artifactKey)!;
          return s.setNotionSaved(ref, { pageId: `p-${ref.artifactKey}`, url: 'https://www.notion.so/p', rev: report.record.rev });
        },
      },
      cliConnectors: {
        feishu: {
          connectedAccount: async () => 'acct-1',
          save: async input => {
            feishuSaved.push(input.artifactId);
            if (input.artifactId === 'a/r1') {
              releaseFirstFeishu?.();
              await new Promise<void>(resolve => { continueFirstFeishu = resolve; });
            }
            s.putCliArtifactSave('feishu', 'acct-1', input, { id: input.artifactId, url: 'https://acme.feishu.cn/d', rev: input.rev ?? 1 });
          },
        },
        dingtalk: {
          connectedAccount: async () => undefined,
          save: async () => {},
        },
      },
      changed: () => {},
    });

    const runner = makeRunner(shutdown.signal);
    runner.trigger('notion');
    await runner.idle();
    // r1 failed (logged safely without path or token), r2 still succeeded.
    expect(notionAttempts).toBe(2);
    expect(s.notionSaved('a').map(row => row.artifactKey)).toEqual(['r2']);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('notion');
    expect(logs[0]).toContain('r1');
    expect(logs[0]).not.toContain('/Users/secret/path');
    expect(logs[0]).not.toContain('tok_secret_123');

    // Re-triggering skips failed r1 at rev 1.
    runner.trigger('notion');
    await runner.idle();
    expect(notionAttempts).toBe(2);

    // Updating r1 to rev 2 clears the skip and saves it.
    failFirstNotion = false;
    bumpReport(s, 'a', 'r1');
    runner.trigger('notion');
    await runner.idle();
    expect(notionAttempts).toBe(3);
    expect(s.notionSaved('a').find(row => row.artifactKey === 'r1')?.rev).toBe(2);

    // Shutdown aborts the Feishu queue before it starts r2.
    runner.trigger('feishu');
    await firstFeishuStarted;
    shutdown.abort();
    continueFirstFeishu?.();
    await runner.close();
    expect(feishuSaved).toEqual(['a/r1']);

    // A fresh runner (simulating Host restart) picks up remaining pending r2 on Feishu.
    const restarted = makeRunner(new AbortController().signal);
    restarted.trigger('feishu');
    await restarted.idle();
    expect(feishuSaved).toEqual(['a/r1', 'a/r2']);
    await restarted.close();
    s.close();
  });

  it('aborts stale A saves on A -> B switch without poisoning B, scopes #failed by account, and honors mid-queue Bot switch off', async () => {
    const s = store();
    writeSimpleReport(s, 'a', 't1', 'Quarterly Review');
    s.setBotConnector('a', 'feishu', true);
    s.setBotConnector('a', 'dingtalk', true);

    let activeFeishuAccount: string | undefined = 'acct-A';
    let switchDuringPending = true;
    let failDingtalkForA = true;
    let activeDingtalkAccount: string | undefined = 'ding-A';
    const feishuWrites: Array<{ account: string; artifactId: string }> = [];
    const dingtalkWrites: Array<{ account: string; artifactId: string }> = [];
    const logs: string[] = [];
    const changed = vi.fn();

    const runner = createReportAutoSave({
      store: s,
      logError: message => logs.push(message),
      changed,
      notion: {
        view: async () => ({ state: 'none' }),
        save: async () => {},
      },
      cliConnectors: {
        feishu: {
          connectedAccount: async () => {
            const current = activeFeishuAccount;
            if (switchDuringPending && current === 'acct-A') {
              switchDuringPending = false;
              activeFeishuAccount = 'acct-B';
            }
            return current;
          },
          save: async (input, options) => {
            if (options?.expectedAccount !== undefined && activeFeishuAccount !== options.expectedAccount) {
              throw new CliAutoSaveSkipped('Connector account changed before saving');
            }
            if (options?.enabled && !options.enabled()) {
              throw new CliAutoSaveSkipped('The Bot connector is off');
            }
            feishuWrites.push({ account: activeFeishuAccount!, artifactId: input.artifactId });
            s.putCliArtifactSave('feishu', activeFeishuAccount!, input, { id: `doc-${activeFeishuAccount}`, url: 'https://acme.feishu.cn/d', rev: input.rev });
          },
        },
        dingtalk: {
          connectedAccount: async () => activeDingtalkAccount,
          save: async (input, options) => {
            expect(options?.expectedAccount).toBe(activeDingtalkAccount);
            if (activeDingtalkAccount === 'ding-A' && failDingtalkForA) {
              throw new Error('transient error on ding-A');
            }
            dingtalkWrites.push({ account: activeDingtalkAccount!, artifactId: input.artifactId });
            s.putCliArtifactSave('dingtalk', activeDingtalkAccount!, input, { id: `node-${activeDingtalkAccount}`, url: 'https://alidocs.dingtalk.com/d', rev: input.rev });
          },
        },
      },
    });

    // 1) Feishu A -> B race aborts A's stale item with 0 writes to B and 0 error logs;
    //    DingTalk ding-A fails at rev 1 (logged once).
    runner.triggerAll();
    await runner.idle();
    expect(feishuWrites).toEqual([]);
    expect(s.cliArtifactSave('feishu', 'acct-A', { artifactId: 'a/r1', format: 'markdown' })).toBeUndefined();
    expect(s.cliArtifactSave('feishu', 'acct-B', { artifactId: 'a/r1', format: 'markdown' })).toBeUndefined();
    expect(dingtalkWrites).toEqual([]);
    expect(logs).toEqual(['Auto-save failed for dingtalk report r1 (rev 1)']);

    // 2) Switching DingTalk to ding-B is NOT poisoned by ding-A's #failed rev 1 entry;
    //    Feishu B's authorized trigger succeeds cleanly under acct-B.
    activeDingtalkAccount = 'ding-B';
    runner.triggerAll();
    await runner.idle();
    expect(feishuWrites).toEqual([{ account: 'acct-B', artifactId: 'a/r1' }]);
    expect(s.cliArtifactSave('feishu', 'acct-B', { artifactId: 'a/r1', format: 'markdown' })).toMatchObject({ id: 'doc-acct-B', rev: 1 });
    expect(dingtalkWrites).toEqual([{ account: 'ding-B', artifactId: 'a/r1' }]);
    expect(s.cliArtifactSave('dingtalk', 'ding-B', { artifactId: 'a/r1', format: 'markdown' })).toMatchObject({ id: 'node-ding-B', rev: 1 });

    // 3) Disabling Bot switch prevents save cleanly without poisoning rev 2; re-enabling saves rev 2.
    failDingtalkForA = false;
    s.updateReport('a', 'r1', r => ({ ok: true, value: { spec: r.spec, requests: r.requests, record: { ...r.record, rev: 2 } } }));
    s.setBotConnector('a', 'feishu', false);
    runner.trigger('feishu');
    await runner.idle();
    expect(feishuWrites).toHaveLength(1);

    s.setBotConnector('a', 'feishu', true);
    runner.trigger('feishu');
    await runner.idle();
    expect(feishuWrites).toEqual([
      { account: 'acct-B', artifactId: 'a/r1' },
      { account: 'acct-B', artifactId: 'a/r1' },
    ]);
    expect(s.cliArtifactSave('feishu', 'acct-B', { artifactId: 'a/r1', format: 'markdown' })).toMatchObject({ rev: 2 });

    await runner.close();
    s.close();
  });
});
