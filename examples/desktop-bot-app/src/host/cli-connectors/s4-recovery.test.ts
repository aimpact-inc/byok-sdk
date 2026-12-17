import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { CliConnectorId, CliSaveParams } from '../../bridge/domains/cli-connectors.ts';
import type { HostBridgeEvent } from '../../bridge/protocol.ts';
import { seedReport } from '../../test/report-store.test-support.ts';
import { createReportAutoSave, type AutoSaveCliConnector, type ReportAutoSave } from '../connectors/auto-save.ts';
import { HostStore } from '../store/store.ts';
import { createCliConnectorDomain, createCliConnectors } from './domain.ts';
import pins from './pins.json' with { type: 'json' };
import type { StoredCliArtifact } from './service.ts';

interface FakeAccountSpec {
  readonly label: 'A' | 'B';
  readonly key: string;
  readonly appId?: string;
  readonly openId?: string;
  readonly corpId?: string;
  readonly userId?: string;
  readonly profile?: string;
}

interface FakeDoc {
  readonly id: string;
  readonly title: string;
  readonly content: string;
  readonly creates: number;
  readonly updates: number;
}

interface FakeFile {
  readonly id: string;
  readonly name: string;
  readonly bytes: string;
  readonly uploads: number;
}

interface FakeRemoteState {
  nextId: number;
  accounts: Record<'A' | 'B', { docs: FakeDoc[]; files: FakeFile[] }>;
}

interface FakeConfigState {
  configured: boolean;
  activeAccount: 'A' | 'B' | null;
  expiredAccount: 'A' | 'B' | null;
}

interface FakeHooksState {
  delayMs?: number;
  hang?: boolean;
  failDoc?: boolean;
  failUpload?: boolean;
  switchOnDoc?: 'A' | 'B';
  logoutOnDoc?: boolean;
}

interface FakeCallRecord {
  readonly area: string;
  readonly verb: string;
  readonly args: readonly string[];
  readonly activeAccount: 'A' | 'B' | null;
}

const ACCOUNTS: Readonly<Record<CliConnectorId, Readonly<Record<'A' | 'B', FakeAccountSpec>>>> = {
  feishu: {
    A: { label: 'A', appId: 'app1', openId: 'ou_alice', key: JSON.stringify(['app1', 'ou_alice']) },
    B: { label: 'B', appId: 'app1', openId: 'ou_bob', key: JSON.stringify(['app1', 'ou_bob']) },
  },
  dingtalk: {
    A: { label: 'A', corpId: 'corp1', userId: '001', profile: 'corp1:001', key: JSON.stringify(['corp1', '001']) },
    B: { label: 'B', corpId: 'corp2', userId: '002', profile: 'corp2:002', key: JSON.stringify(['corp2', '002']) },
  },
};

const fakeVendorCliScript = String.raw`const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const lark = process.argv[1].endsWith('lark-cli');
const prefix = path.dirname(lark ? process.env.LARKSUITE_CLI_CONFIG_DIR : process.env.DWS_CONFIG_DIR);
const file = name => path.join(prefix, name);
const readJson = (name, fallback) => fs.existsSync(file(name)) ? JSON.parse(fs.readFileSync(file(name), 'utf8')) : fallback;
const writeJson = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
const option = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const fail = (message = '/secret/local/path token_secret_xyz') => {
  console.error(message);
  process.exit(1);
};
const json = data => console.log(JSON.stringify(data));

const ACCOUNTS = lark
  ? {
      A: { appId: 'app1', openId: 'ou_alice' },
      B: { appId: 'app1', openId: 'ou_bob' },
    }
  : {
      A: { corpId: 'corp1', userId: '001', profile: 'corp1:001' },
      B: { corpId: 'corp2', userId: '002', profile: 'corp2:002' },
    };

const state = readJson('state.json', { configured: true, activeAccount: null, expiredAccount: null });
const hooks = readJson('hooks.json', {});
const remote = readJson('remote.json', {
  nextId: 1,
  accounts: { A: { docs: [], files: [] }, B: { docs: [], files: [] } },
});
const [area, verb] = args;
fs.appendFileSync(file('calls.jsonl'), JSON.stringify({ area, verb, args, activeAccount: state.activeAccount }) + '\n');

const resolveWriteLabel = () => {
  if (lark) return state.activeAccount;
  const profile = option('--profile');
  if (!profile) return null;
  if (profile === ACCOUNTS.A.profile) return 'A';
  if (profile === ACCOUNTS.B.profile) return 'B';
  return null;
};

const runAfterDelay = fn => {
  if (hooks.hang) {
    const timer = setInterval(() => {}, 1000);
    process.on('SIGTERM', () => { clearInterval(timer); process.exit(143); });
    return;
  }
  const delay = typeof hooks.delayMs === 'number' && hooks.delayMs > 0 ? hooks.delayMs : 0;
  if (delay > 0) setTimeout(fn, delay);
  else fn();
};

if (area === 'auth' && verb === 'status') {
  if (lark && !state.configured) {
    console.error(JSON.stringify({ ok: false, error: { type: 'config', subtype: 'not_configured' } }));
    process.exit(3);
  }
  const acct = state.activeAccount ? ACCOUNTS[state.activeAccount] : null;
  if (lark) {
    const exp = state.expiredAccount ? ACCOUNTS[state.expiredAccount] : null;
    json({
      appId: 'app1',
      identities: {
        user: acct
          ? { available: true, status: 'ready', openId: acct.openId }
          : { available: false, status: 'missing', ...(exp ? { openId: exp.openId } : {}) },
      },
    });
  } else {
    json(acct
      ? { success: true, authenticated: true, corp_id: acct.corpId, user_id: acct.userId }
      : { success: true, authenticated: false, message: '未登录' });
  }
} else if (area === 'profile' && verb === 'list') {
  json({ success: true, profiles: state.expiredAccount ? [{ isCurrent: true, status: 'expired' }] : [] });
} else if (area === 'auth' && verb === 'logout') {
  state.activeAccount = null;
  state.expiredAccount = null;
  writeJson('state.json', state);
  json({ ok: true, loggedOut: true });
} else if (area === 'docs' || area === 'doc') {
  const content = fs.readFileSync(0, 'utf8');
  runAfterDelay(() => {
    if (hooks.failDoc) fail();
    const label = resolveWriteLabel();
    if (!label) fail('Not signed in');
    const bucket = remote.accounts[label];
    let docId;
    if (verb === '+create') {
      docId = 'doc-' + label.toLowerCase() + '-' + remote.nextId++;
      const title = option(lark ? '--title' : '--name') || 'Untitled';
      bucket.docs.push({ id: docId, title, content, creates: 1, updates: 0 });
    } else if (verb === '+update') {
      docId = option(lark ? '--doc' : '--node');
      const existing = bucket.docs.find(doc => doc.id === docId);
      if (!existing) fail('Cross-account or unknown document ' + docId);
      existing.content = content;
      existing.updates += 1;
    } else {
      fail('Unsupported doc verb');
    }
    writeJson('remote.json', remote);
    if (hooks.switchOnDoc) {
      state.activeAccount = hooks.switchOnDoc;
      writeJson('state.json', state);
      delete hooks.switchOnDoc;
      writeJson('hooks.json', hooks);
    }
    if (hooks.logoutOnDoc) {
      state.activeAccount = null;
      writeJson('state.json', state);
      delete hooks.logoutOnDoc;
      writeJson('hooks.json', hooks);
    }
    const url = 'https://example.com/' + label.toLowerCase() + '/docs/' + docId;
    if (lark) json({ ok: true, data: { document: { document_id: docId, url } } });
    else json({ ok: true, complete: true, data: { nodeId: docId, result: { docUrl: url } } });
  });
} else if (area === 'drive' && verb === '+upload') {
  const bytes = fs.readFileSync(option('--file'), 'utf8');
  runAfterDelay(() => {
    if (hooks.failUpload) fail();
    const label = resolveWriteLabel();
    if (!label) fail('Not signed in');
    const bucket = remote.accounts[label];
    const targetId = option(lark ? '--file-token' : '--node');
    const name = option(lark ? '--name' : '--file-name') || 'artifact';
    let fileId;
    if (targetId) {
      const existing = bucket.files.find(entry => entry.id === targetId);
      if (!existing) fail('Cross-account or unknown file ' + targetId);
      existing.bytes = bytes;
      existing.name = name;
      existing.uploads += 1;
      fileId = targetId;
    } else {
      fileId = 'file-' + label.toLowerCase() + '-' + remote.nextId++;
      bucket.files.push({ id: fileId, name, bytes, uploads: 1 });
    }
    writeJson('remote.json', remote);
    const url = 'https://example.com/' + label.toLowerCase() + '/files/' + fileId;
    if (lark) json({ ok: true, data: { file_token: fileId, url } });
    else json({ success: true, nodeId: fileId, file: { docUrl: url } });
  });
} else {
  fail('Unknown command');
}
`;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function installFakeCli(root: string, id: CliConnectorId, initialAccount: 'A' | 'B' | null = 'A', brokenShebang = false) {
  const pin = pins[id];
  const prefix = path.join(root, 'host', 'tools', pin.binary);
  const pkg = path.join(prefix, 'lib', 'node_modules', pin.package);
  await mkdir(path.join(pkg, pin.nativeDirectory), { recursive: true });
  await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ version: pin.version }));
  const binaryPath = path.join(pkg, pin.nativeDirectory, pin.binary);
  await writeFile(
    binaryPath,
    brokenShebang ? '#!/nonexistent-byok-s4-bin\n' : `#!${process.execPath}\n${fakeVendorCliScript}`,
    { mode: 0o700 },
  );
  const statePath = path.join(prefix, 'state.json');
  const hooksPath = path.join(prefix, 'hooks.json');
  const remotePath = path.join(prefix, 'remote.json');
  const callsPath = path.join(prefix, 'calls.jsonl');
  await writeFile(statePath, JSON.stringify({ configured: true, activeAccount: initialAccount, expiredAccount: null } satisfies FakeConfigState));
  await writeFile(hooksPath, JSON.stringify({} satisfies FakeHooksState));
  await writeFile(remotePath, JSON.stringify({ nextId: 1, accounts: { A: { docs: [], files: [] }, B: { docs: [], files: [] } } } satisfies FakeRemoteState));

  const readJson = async <T>(target: string, fallback: T): Promise<T> => {
    try {
      const { readFile } = await import('node:fs/promises');
      return JSON.parse(await readFile(target, 'utf8')) as T;
    } catch {
      return fallback;
    }
  };
  return {
    prefix,
    setState: async (patch: Partial<FakeConfigState>) => {
      const current = await readJson<FakeConfigState>(statePath, { configured: true, activeAccount: null, expiredAccount: null });
      await writeFile(statePath, JSON.stringify({ ...current, ...patch }));
    },
    setHooks: async (hooks: FakeHooksState) => {
      await writeFile(hooksPath, JSON.stringify(hooks));
    },
    remote: () => readJson<FakeRemoteState>(remotePath, { nextId: 1, accounts: { A: { docs: [], files: [] }, B: { docs: [], files: [] } } }),
    seedRemoteDoc: async (label: 'A' | 'B', doc: FakeDoc) => {
      const remote = await readJson<FakeRemoteState>(remotePath, { nextId: 1, accounts: { A: { docs: [], files: [] }, B: { docs: [], files: [] } } });
      remote.accounts[label].docs.push(doc);
      await writeFile(remotePath, JSON.stringify(remote));
    },
    calls: async (): Promise<FakeCallRecord[]> => {
      try {
        const { readFile } = await import('node:fs/promises');
        const text = (await readFile(callsPath, 'utf8')).trim();
        return text === '' ? [] : text.split('\n').map(line => JSON.parse(line) as FakeCallRecord);
      } catch {
        return [];
      }
    },
  };
}

function seedSimpleReport(store: HostStore, botId: string, turnId: string, title: string, markdown = 'Revenue grew steadily.') {
  const caller = { activeTurn: () => ({ id: turnId, botId, threadId: `main:${botId}`, source: 'user' as const }), inputRoot: () => undefined };
  const { reportId } = seedReport(store, caller, { title, heading: 'Summary', markdown });
  return { id: reportId, rev: store.report(botId, reportId)!.record.rev };
}

async function stagingEntries(root: string): Promise<string[]> {
  try {
    return await readdir(path.join(root, 'host', 'connector-staging'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function bumpReport(store: HostStore, botId: string, key: string) {
  const result = store.updateReport(botId, key, current => ({
    ok: true,
    value: {
      spec: current.spec,
      requests: current.requests,
      record: { ...current.record, rev: current.record.rev + 1 },
    },
  }));
  if (!result || !result.ok) throw new Error('Failed to bump report');
  return result.rev;
}

function readSchemaVersion(dbPath: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (db.prepare(`SELECT value FROM meta WHERE key = 'schema'`).get() as { value: number }).value;
  } finally {
    db.close();
  }
}

async function createTestHost(
  root: string,
  dbPath: string,
  options?: {
    readonly shutdown?: AbortSignal;
    readonly putOverride?: (
      id: CliConnectorId,
      account: string,
      artifact: Pick<CliSaveParams, 'artifactId' | 'format'>,
      remote: StoredCliArtifact,
      commit: () => void,
    ) => void;
    readonly afterConnectedAccount?: Partial<Record<CliConnectorId, (account: string | undefined) => Promise<void> | void>>;
  },
) {
  const store = HostStore.open(dbPath);
  const events: HostBridgeEvent[] = [];
  const logs: string[] = [];
  let autoSave: ReportAutoSave | undefined;

  const customPutStore = {
    cliArtifactSave: (id: CliConnectorId, account: string, artifact: Pick<CliSaveParams, 'artifactId' | 'format'>) =>
      store.cliArtifactSave(id, account, artifact),
    putCliArtifactSave: (id: CliConnectorId, account: string, artifact: Pick<CliSaveParams, 'artifactId' | 'format'>, remote: StoredCliArtifact) => {
      const commit = () => store.putCliArtifactSave(id, account, artifact, remote);
      if (options?.putOverride) options.putOverride(id, account, artifact, remote, commit);
      else commit();
    },
  };

  const cliConnectors = createCliConnectors(
    root,
    customPutStore,
    event => events.push(event),
    options?.shutdown,
    id => autoSave?.trigger(id),
  );
  const domain = await createCliConnectorDomain({ cliConnectors });

  const autoSaveCliConnectors: Record<CliConnectorId, AutoSaveCliConnector> = {
    feishu: {
      connectedAccount: async () => {
        const account = await cliConnectors.feishu.connectedAccount();
        await options?.afterConnectedAccount?.feishu?.(account);
        return account;
      },
      save: (input, saveOptions) => cliConnectors.feishu.save(input, saveOptions),
    },
    dingtalk: {
      connectedAccount: async () => {
        const account = await cliConnectors.dingtalk.connectedAccount();
        await options?.afterConnectedAccount?.dingtalk?.(account);
        return account;
      },
      save: (input, saveOptions) => cliConnectors.dingtalk.save(input, saveOptions),
    },
  };

  autoSave = createReportAutoSave({
    store,
    notion: {
      view: async () => ({ state: 'none' }),
      save: async () => {},
    },
    cliConnectors: autoSaveCliConnectors,
    changed: () => {},
    ...(options?.shutdown === undefined ? {} : { shutdownSignal: options.shutdown }),
    logError: message => logs.push(message),
  });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await autoSave?.close();
    await domain.close?.();
    store.close();
  };

  return { store, cliConnectors, domain, autoSave, events, logs, close };
}

describe.skipIf(process.platform === 'win32').each(['feishu', 'dingtalk'] as const)(
  'S4 %s CLI write-recovery and schema-18 account-switch hardening',
  id => {
    const otherId: CliConnectorId = id === 'feishu' ? 'dingtalk' : 'feishu';
    const accountA = ACCOUNTS[id].A.key;
    const accountB = ACCOUNTS[id].B.key;

    it('shares manual + Bot auto-save identity and account-scoped cli_artifact_saves, and keeps manual save working when Bot switch is off', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), `byok-s4-${id}-shared-`));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const cli = await installFakeCli(root, id, 'A');
      const dbPath = path.join(root, 'host', 'store.sqlite');
      const host = await createTestHost(root, dbPath);
      cleanups.push(() => host.close());

      expect(readSchemaVersion(dbPath)).toBe(19);
      host.store.saveBot({ id: 'bot1', name: 'Analyst', role: 'Reads', persona: 'Concise.', model: 'pi' }, () => {});
      const { id: reportKey } = seedSimpleReport(host.store, 'bot1', 't1', 'Quarterly Forecast');
      expect(reportKey).toBe('r1');
      // Pages stay manual (ADR-0070 / ADR-0087) and must never be auto-saved.
      host.store.createPage({
        activeTurn: () => ({ id: 't1', botId: 'bot1', threadId: 'main:bot1', source: 'user' }),
        inputRoot: () => undefined,
      }, { title: 'Interactive Page', bytes: 24 }, () => () => {});

      const h = host.domain.handlers;
      const savePayload = {
        artifactId: 'bot1/r1',
        format: 'markdown',
        title: 'Quarterly Forecast',
        content: '## Summary\n\nRevenue grew steadily.',
        rev: 1,
      } as const;
      const manualResult = await h[`${id}.save`](savePayload);
      expect(manualResult).toMatchObject({ rev: 1 });
      expect(host.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toMatchObject({ rev: 1 });
      expect(host.store.cliArtifactSave(id, accountB, { artifactId: 'bot1/r1', format: 'markdown' })).toBeUndefined();

      // Turning Bot switch ON does not duplicate rev 1 because manual save already recorded the shared receipt.
      host.store.setBotConnector('bot1', id, true);
      expect(host.store.cliPending(id, accountA)).toEqual([]);
      host.autoSave.trigger(id);
      await host.autoSave.idle();
      expect((await cli.remote()).accounts.A.docs).toHaveLength(1);

      // Bumping report to rev 2 updates the SAME remote doc in place via Bot auto-save.
      expect(bumpReport(host.store, 'bot1', 'r1')).toBe(2);
      host.autoSave.trigger(id);
      await host.autoSave.idle();

      const docsAfterAuto = (await cli.remote()).accounts.A.docs;
      expect(docsAfterAuto).toHaveLength(1);
      expect(docsAfterAuto[0]).toMatchObject({ creates: 1, updates: 1 });
      expect(await h[`${id}.saved`]({ artifactId: 'bot1/r1', format: 'markdown' })).toMatchObject({
        url: manualResult.url,
        rev: 2,
      });

      // Manual non-markdown format upload keeps its own format-scoped receipt while Bot auto-save skips non-reports.
      const fileFormat = id === 'feishu' ? 'html' : 'pdf';
      const rawBytes = fileFormat === 'html' ? '<!doctype html><p>Q4</p>' : '%PDF-1.4\n%%EOF';
      const content = fileFormat === 'html' ? rawBytes : Buffer.from(rawBytes).toString('base64');
      expect(await h[`${id}.save`]({ artifactId: 'bot1/r1', format: fileFormat, title: 'Quarterly Forecast', content, rev: 1 })).toMatchObject({ rev: 1 });
      expect((await cli.remote()).accounts.A.files).toHaveLength(1);

      // Disabling Bot switch stops automatic updates at rev 3, while manual save still updates the same doc.
      host.store.setBotConnector('bot1', id, false);
      expect(bumpReport(host.store, 'bot1', 'r1')).toBe(3);
      host.autoSave.trigger(id);
      await host.autoSave.idle();
      expect((await cli.remote()).accounts.A.docs[0]).toMatchObject({ creates: 1, updates: 1 });

      expect(await h[`${id}.save`]({ ...savePayload, content: '## Summary\n\nManual rev 3.', rev: 3 })).toMatchObject({ rev: 3 });
      expect((await cli.remote()).accounts.A.docs[0]).toMatchObject({ creates: 1, updates: 2, content: '## Summary\n\nManual rev 3.' });
      expect(host.logs).toEqual([]);

      await host.close();
      const reopened = HostStore.open(dbPath);
      cleanups.push(async () => reopened.close());
      expect(reopened.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toMatchObject({
        id: docsAfterAuto[0]!.id,
        rev: 3,
      });
      expect(reopened.cliArtifactSave(id, accountB, { artifactId: 'bot1/r1', format: 'markdown' })).toBeUndefined();
    });

    it('skips queued account A saves on A -> B switch, keeps the receipt of a write A already completed, and never duplicates it', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), `byok-s4-${id}-switch-`));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const cli = await installFakeCli(root, id, 'A');
      const dbPath = path.join(root, 'host', 'store.sqlite');

      let flipAfterPending = true;
      const host = await createTestHost(root, dbPath, {
        afterConnectedAccount: {
          [id]: async (account: string | undefined) => {
            if (account === accountA && flipAfterPending) {
              flipAfterPending = false;
              await cli.setState({ activeAccount: 'B' });
            }
          },
        },
      });
      cleanups.push(() => host.close());

      host.store.saveBot({ id: 'bot1', name: 'Analyst', role: 'Reads', persona: 'Concise.', model: 'pi' }, () => {});
      host.store.setBotConnector('bot1', id, true);
      seedSimpleReport(host.store, 'bot1', 't1', 'Switch Race Alpha');
      seedSimpleReport(host.store, 'bot1', 't2', 'Switch Race Beta');

      // 1) Pre-dispatch race: pending() selects [r1, r2] under A, then account switches A -> B before save() executes.
      host.autoSave.trigger(id);
      await host.autoSave.idle();

      expect((await cli.remote()).accounts.A.docs).toEqual([]);
      expect((await cli.remote()).accounts.B.docs).toEqual([]);
      expect(host.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toBeUndefined();
      expect(host.store.cliArtifactSave(id, accountB, { artifactId: 'bot1/r1', format: 'markdown' })).toBeUndefined();
      expect(host.store.cliArtifactSave(id, accountB, { artifactId: 'bot1/r2', format: 'markdown' })).toBeUndefined();
      expect(host.logs).toEqual([]);

      // 2) Mid-flight race: switch back to A, let r1 start on A and flip A -> B inside vendor.document.
      await cli.setState({ activeAccount: 'A' });
      await cli.setHooks({ switchOnDoc: 'B' });
      host.autoSave.trigger(id);
      await host.autoSave.idle();

      // r1 completed on A and keeps A's receipt; r2 is skipped before dispatch with no write to B.
      const remoteMidFlight = await cli.remote();
      expect(remoteMidFlight.accounts.A.docs.map(doc => doc.title)).toEqual(['Switch Race Alpha']);
      expect(remoteMidFlight.accounts.B.docs).toEqual([]);
      const receiptOnA = { id: remoteMidFlight.accounts.A.docs[0]!.id, rev: 1 };
      expect(host.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toMatchObject(receiptOnA);
      expect(host.store.cliArtifactSave(id, accountB, { artifactId: 'bot1/r1', format: 'markdown' })).toBeUndefined();
      expect(host.store.cliArtifactSave(id, accountB, { artifactId: 'bot1/r2', format: 'markdown' })).toBeUndefined();
      expect(host.logs).toEqual([]);

      // 3) Positive control: B explicitly triggers/authorizes its own save -> succeeds under B without #failed poisoning!
      host.autoSave.trigger(id);
      await host.autoSave.idle();

      const remoteAfterB = await cli.remote();
      expect(remoteAfterB.accounts.B.docs.map(doc => doc.title)).toEqual(['Switch Race Alpha', 'Switch Race Beta']);
      expect(host.store.cliArtifactSave(id, accountB, { artifactId: 'bot1/r1', format: 'markdown' })).toMatchObject({
        id: remoteAfterB.accounts.B.docs[0]!.id,
        rev: 1,
      });
      expect(host.store.cliArtifactSave(id, accountB, { artifactId: 'bot1/r2', format: 'markdown' })).toMatchObject({
        id: remoteAfterB.accounts.B.docs[1]!.id,
        rev: 1,
      });
      expect(host.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toMatchObject(receiptOnA);

      // 4) Back on A, only the skipped r2 is created; r1 keeps its original document.
      await cli.setState({ activeAccount: 'A' });
      host.autoSave.trigger(id);
      await host.autoSave.idle();
      expect((await cli.remote()).accounts.A.docs.map(doc => doc.title)).toEqual(['Switch Race Alpha', 'Switch Race Beta']);
      expect(host.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toMatchObject(receiptOnA);
      expect(host.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r2', format: 'markdown' })).toMatchObject({ rev: 1 });
      expect(host.logs).toEqual([]);
    });

    it('recovers across SQLite crash-restart + account switch without title claiming, and records exact schema-18 replay duplicate on A', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), `byok-s4-${id}-lost-receipt-`));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const cli = await installFakeCli(root, id, 'A');
      const dbPath = path.join(root, 'host', 'store.sqlite');

      let failFirstPut = true;
      const host1 = await createTestHost(root, dbPath, {
        putOverride: (_connector, account, _artifact, _remote, commit) => {
          if (account === accountA && failFirstPut) {
            failFirstPut = false;
            throw new Error('Simulated crash before SQLite receipt commit');
          }
          commit();
        },
      });
      cleanups.push(() => host1.close());

      host1.store.saveBot({ id: 'bot1', name: 'Analyst', role: 'Reads', persona: 'Concise.', model: 'pi' }, () => {});
      host1.store.setBotConnector('bot1', id, true);
      seedSimpleReport(host1.store, 'bot1', 't1', 'Weekly Close');

      // A writes doc-a-1 remotely, then artifacts.put throws before SQLite commit.
      host1.autoSave.trigger(id);
      await host1.autoSave.idle();

      expect((await cli.remote()).accounts.A.docs).toHaveLength(1);
      const lostRemoteDocId = (await cli.remote()).accounts.A.docs[0]!.id;
      expect(host1.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toBeUndefined();
      expect(host1.store.cliPending(id, accountA)).toHaveLength(1);
      expect(host1.logs).toHaveLength(1);
      await host1.close();

      // Reopen on Account B where a same-title doc already exists remotely -> B never claims A's receipt or guesses by title.
      await cli.seedRemoteDoc('B', {
        id: 'doc-b-preexisting',
        title: 'Weekly Close',
        content: 'Unrelated B document with identical title',
        creates: 1,
        updates: 0,
      });
      await cli.setState({ activeAccount: 'B' });

      const host2 = await createTestHost(root, dbPath);
      cleanups.push(() => host2.close());
      expect(readSchemaVersion(dbPath)).toBe(19);
      expect(host2.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toBeUndefined();
      expect(host2.store.cliArtifactSave(id, accountB, { artifactId: 'bot1/r1', format: 'markdown' })).toBeUndefined();

      host2.autoSave.trigger(id);
      await host2.autoSave.idle();

      const remoteOnB = await cli.remote();
      expect(remoteOnB.accounts.B.docs).toHaveLength(2);
      expect(remoteOnB.accounts.B.docs[0]).toMatchObject({ id: 'doc-b-preexisting', updates: 0 });
      const createdOnB = remoteOnB.accounts.B.docs[1]!;
      expect(createdOnB.id).not.toBe(lostRemoteDocId);
      expect(createdOnB.id).not.toBe('doc-b-preexisting');
      expect(host2.store.cliArtifactSave(id, accountB, { artifactId: 'bot1/r1', format: 'markdown' })).toMatchObject({
        id: createdOnB.id,
        rev: 1,
      });
      expect(host2.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toBeUndefined();
      await host2.close();

      // Reopen SQLite on Account A:
      // Schema 18 has no pre-dispatch delivery table and ReportAutoSaveRunner.#failed is in-memory only.
      // Because neither @larksuite/cli@1.0.101 nor dingtalk-workspace-cli@1.0.72 supports a client idempotency key
      // or exact account+target+attempt read-back without title guessing (S4 gate), schema-18 replay creates a second
      // remote doc on A rather than guessing by title — proving why vendor read-back/idempotency is required before schema 19.
      await cli.setState({ activeAccount: 'A' });
      const host3 = await createTestHost(root, dbPath);
      cleanups.push(() => host3.close());
      expect(host3.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toBeUndefined();
      expect(host3.store.cliPending(id, accountA)).toHaveLength(1);

      host3.autoSave.trigger(id);
      await host3.autoSave.idle();

      const remoteAfterReopenA = await cli.remote();
      expect(remoteAfterReopenA.accounts.A.docs).toHaveLength(2);
      expect(remoteAfterReopenA.accounts.A.docs[0]!.id).toBe(lostRemoteDocId);
      expect(host3.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toMatchObject({
        id: remoteAfterReopenA.accounts.A.docs[1]!.id,
        rev: 1,
      });
      await host3.close();
    });

    it('serializes overlapping manual save and Bot auto-save queue via #queue without duplicate first-creates', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), `byok-s4-${id}-concurrency-`));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const cli = await installFakeCli(root, id, 'A');
      const dbPath = path.join(root, 'host', 'store.sqlite');
      const host = await createTestHost(root, dbPath);
      cleanups.push(() => host.close());

      host.store.saveBot({ id: 'bot1', name: 'Analyst', role: 'Reads', persona: 'Concise.', model: 'pi' }, () => {});
      host.store.setBotConnector('bot1', id, true);
      seedSimpleReport(host.store, 'bot1', 't1', 'Concurrent Report', 'Initial draft content.');

      await cli.setHooks({ delayMs: 30 });
      const h = host.domain.handlers;

      // Sub-case A: manual save + Bot auto-save overlap at rev 1.
      const manualRev1 = h[`${id}.save`]({
        artifactId: 'bot1/r1',
        format: 'markdown',
        title: 'Concurrent Report',
        content: '## Summary\n\nInitial draft content.',
        rev: 1,
      });
      host.autoSave.trigger(id);
      await Promise.all([manualRev1, host.autoSave.idle()]);

      expect((await cli.remote()).accounts.A.docs).toHaveLength(1);
      expect((await cli.calls()).filter(call => call.verb === '+create')).toHaveLength(1);
      const firstDocId = (await cli.remote()).accounts.A.docs[0]!.id;

      // Sub-case B: overlapping manual save (rev 2) + report bump to rev 3 + Bot auto-save serializes into updates on the same doc.
      expect(bumpReport(host.store, 'bot1', 'r1')).toBe(2);
      const manualRev2 = h[`${id}.save`]({
        artifactId: 'bot1/r1',
        format: 'markdown',
        title: 'Concurrent Report',
        content: '## Summary\n\nSecond draft content.',
        rev: 2,
      });
      expect(bumpReport(host.store, 'bot1', 'r1')).toBe(3);
      host.autoSave.trigger(id);
      await Promise.all([manualRev2, host.autoSave.idle()]);

      const docs = (await cli.remote()).accounts.A.docs;
      expect(docs).toHaveLength(1);
      expect(docs[0]!.id).toBe(firstDocId);
      expect(docs[0]!.creates).toBe(1);
      expect(docs[0]!.updates).toBe(2);
      expect(host.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toMatchObject({
        id: firstDocId,
        rev: 3,
      });
      expect((await cli.calls()).filter(call => call.verb === '+create')).toHaveLength(1);
    });

    it('fails closed on timeout, abort and Bot switch revocation, and keeps a completed receipt across mid-flight logout', async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), `byok-s4-${id}-faults-`));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const cli = await installFakeCli(root, id, 'A');
      const otherCli = await installFakeCli(root, otherId, 'A');
      const dbPath = path.join(root, 'host', 'store.sqlite');

      // 1) Timeout mid-flight on target connector fails closed without leaving staging files or bogus receipts; unrelated connector continues.
      {
        const timeoutHost = await createTestHost(root, dbPath, { shutdown: AbortSignal.timeout(250) });
        cleanups.push(() => timeoutHost.close());
        await cli.setHooks({ hang: true });

        await expect(timeoutHost.cliConnectors[id].save({
          artifactId: 'bot1/r-timeout',
          format: 'markdown',
          title: 'Timeout Test',
          content: 'body',
          rev: 1,
        })).rejects.toMatchObject({ name: 'TimeoutError' });
        expect(timeoutHost.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r-timeout', format: 'markdown' })).toBeUndefined();
        expect(await stagingEntries(root)).toEqual([]);
        await timeoutHost.close();
      }

      // Unrelated connector works independently after target timeout.
      await cli.setHooks({});
      {
        const unrelatedHost = await createTestHost(root, dbPath);
        cleanups.push(() => unrelatedHost.close());
        const ok = await unrelatedHost.cliConnectors[otherId].save({
          artifactId: 'bot-other/r0',
          format: 'markdown',
          title: 'Unrelated Save',
          content: 'still works',
          rev: 1,
        });
        expect(ok).toMatchObject({ rev: 1 });
        expect((await otherCli.remote()).accounts.A.docs).toHaveLength(1);
        await unrelatedHost.close();
      }

      // 2) Abort / shutdown mid-flight leaves zero receipts on pending items while local tasks/unrelated store work continue.
      {
        const shutdown = new AbortController();
        const abortHost = await createTestHost(root, dbPath, { shutdown: shutdown.signal });
        cleanups.push(() => abortHost.close());
        abortHost.store.saveBot({ id: 'bot1', name: 'Analyst', role: 'Reads', persona: 'Concise.', model: 'pi' }, () => {});
        abortHost.store.setBotConnector('bot1', id, true);
        seedSimpleReport(abortHost.store, 'bot1', 't1', 'Abort Alpha');
        seedSimpleReport(abortHost.store, 'bot1', 't2', 'Abort Beta');

        await cli.setHooks({ hang: true });
        abortHost.autoSave.trigger(id);
        await expect.poll(async () => (await cli.calls()).some(call => call.verb === '+create'), { timeout: 5_000 }).toBe(true);
        shutdown.abort();
        await abortHost.close();

        const checkStore = HostStore.open(dbPath);
        expect(checkStore.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toBeUndefined();
        expect(checkStore.cliArtifactSave(id, accountA, { artifactId: 'bot1/r2', format: 'markdown' })).toBeUndefined();
        expect(await stagingEntries(root)).toEqual([]);
        checkStore.close();
      }

      // 3) Grant revocation (Bot switch turned OFF) mid-queue after pending() selected [r1, r2]:
      //    r1 (already in-flight) finishes, while r2 hits enabled() === false in CliConnectorService.save and skips cleanly;
      //    manual save for r2 still works while Bot switch is off.
      await cli.setHooks({ delayMs: 80 });
      {
        const priorCreates = (await cli.calls()).filter(call => call.verb === '+create').length;
        const revokeHost = await createTestHost(root, dbPath);
        cleanups.push(() => revokeHost.close());
        revokeHost.store.setBotConnector('bot1', id, true);
        revokeHost.autoSave.trigger(id);
        await expect.poll(async () => (await cli.calls()).filter(call => call.verb === '+create').length, { timeout: 5_000 }).toBeGreaterThan(priorCreates);
        revokeHost.store.setBotConnector('bot1', id, false);
        await revokeHost.autoSave.idle();

        expect((await cli.remote()).accounts.A.docs).toHaveLength(1);
        expect(revokeHost.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toMatchObject({ rev: 1 });
        expect(revokeHost.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r2', format: 'markdown' })).toBeUndefined();
        expect(revokeHost.logs).toEqual([]);

        // Manual save for r2 still works even while Bot switch is off.
        expect(await revokeHost.domain.handlers[`${id}.save`]({
          artifactId: 'bot1/r2',
          format: 'markdown',
          title: 'Abort Beta',
          content: 'Manual save after revocation',
          rev: 1,
        })).toMatchObject({ rev: 1 });
        await revokeHost.close();
      }

      // 4) Logout during a remote write that completes keeps its receipt; the unrelated connector succeeds.
      {
        const logoutHost = await createTestHost(root, dbPath);
        cleanups.push(() => logoutHost.close());
        const r3 = seedSimpleReport(logoutHost.store, 'bot1', 't3', 'Logout Guard Report');
        await cli.setHooks({ logoutOnDoc: true });
        await expect(logoutHost.domain.handlers[`${id}.save`]({
          artifactId: `bot1/${r3.id}`,
          format: 'markdown',
          title: 'Logout Guard Report',
          content: 'Keeps its receipt after logout',
          rev: 1,
        })).resolves.toMatchObject({ rev: 1 });

        expect(logoutHost.store.cliArtifactSave(id, accountA, { artifactId: `bot1/${r3.id}`, format: 'markdown' })).toMatchObject({ rev: 1 });
        expect(await logoutHost.domain.handlers[`${id}.view`](undefined)).toEqual({ state: 'none' });
        expect(await logoutHost.domain.handlers[`${otherId}.save`]({
          artifactId: 'bot-other/r1',
          format: 'markdown',
          title: 'Other Connector Continues',
          content: 'Unaffected',
          rev: 1,
        })).toMatchObject({ rev: 1 });
        await logoutHost.close();
      }
    });

    it('fails closed when local CLI binary is missing (cli.present() === false) or fails to spawn while unrelated tasks continue', async () => {
      // Sub-case A: binary completely absent (cli.present() === false)
      {
        const root = await mkdtemp(path.join(os.tmpdir(), `byok-s4-${id}-missing-cli-`));
        cleanups.push(() => rm(root, { recursive: true, force: true }));
        await installFakeCli(root, otherId, 'A');
        const dbPath = path.join(root, 'host', 'store.sqlite');
        const host = await createTestHost(root, dbPath);
        cleanups.push(() => host.close());

        host.store.saveBot({ id: 'bot1', name: 'Analyst', role: 'Reads', persona: 'Concise.', model: 'pi' }, () => {});
        host.store.saveBot({ id: 'bot2', name: 'Planner', role: 'Plans', persona: 'Concise.', model: 'pi' }, () => {});
        host.store.setBotConnector('bot1', id, true);
        host.store.setBotConnector('bot1', otherId, true);
        seedSimpleReport(host.store, 'bot1', 't1', 'Missing Binary Report');

        expect(await host.domain.handlers[`${id}.view`](undefined)).toEqual({ state: 'none' });
        expect(await host.cliConnectors[id].connectedAccount()).toBeUndefined();
        expect(await host.domain.handlers[`${id}.saved`]({ artifactId: 'bot1/r1', format: 'markdown' })).toBeNull();
        await expect(host.domain.handlers[`${id}.save`]({
          artifactId: 'bot1/r1',
          format: 'markdown',
          title: 'Missing Binary Report',
          content: 'Should fail closed',
          rev: 1,
        })).rejects.toMatchObject({ code: 'method_failed', message: 'The connector could not complete this request.' });

        host.autoSave.triggerAll();
        await host.autoSave.idle();

        expect(host.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toBeUndefined();
        expect(host.store.cliArtifactSave(otherId, ACCOUNTS[otherId].A.key, { artifactId: 'bot1/r1', format: 'markdown' })).toMatchObject({
          rev: 1,
        });
        expect(seedSimpleReport(host.store, 'bot2', 't2', 'Unrelated Local Task')).toEqual({ id: 'r2', rev: 1 });
        expect(host.logs).toEqual([]);
        await host.close();
      }

      // Sub-case B: binary exists & version matches (cli.present() === true) but execFile fails to spawn (ENOENT interpreter)
      {
        const root = await mkdtemp(path.join(os.tmpdir(), `byok-s4-${id}-spawn-fail-`));
        cleanups.push(() => rm(root, { recursive: true, force: true }));
        await installFakeCli(root, id, null, true);
        await installFakeCli(root, otherId, 'A');
        const dbPath = path.join(root, 'host', 'store.sqlite');
        const host = await createTestHost(root, dbPath);
        cleanups.push(() => host.close());

        host.store.saveBot({ id: 'bot1', name: 'Analyst', role: 'Reads', persona: 'Concise.', model: 'pi' }, () => {});
        host.store.setBotConnector('bot1', id, true);
        host.store.setBotConnector('bot1', otherId, true);
        seedSimpleReport(host.store, 'bot1', 't1', 'Spawn Failure Report');

        const projectedState = await host.cliConnectors[id].view().then(view => view.state, () => 'interrupted' as const);
        expect(projectedState).toBe('interrupted');

        let bridgeError: unknown;
        try {
          await host.domain.handlers[`${id}.save`]({
            artifactId: 'bot1/r1',
            format: 'markdown',
            title: 'Spawn Failure Report',
            content: 'Should fail safely',
            rev: 1,
          });
        } catch (error) {
          bridgeError = error;
        }
        expect(bridgeError).toMatchObject({ code: 'method_failed', message: 'The connector could not complete this request.' });
        expect(String(bridgeError)).not.toContain('nonexistent-byok-s4-bin');

        host.autoSave.triggerAll();
        await host.autoSave.idle();

        expect(host.store.cliArtifactSave(id, accountA, { artifactId: 'bot1/r1', format: 'markdown' })).toBeUndefined();
        expect(host.store.cliArtifactSave(otherId, ACCOUNTS[otherId].A.key, { artifactId: 'bot1/r1', format: 'markdown' })).toMatchObject({
          rev: 1,
        });
        expect(host.logs).toEqual([`Auto-save pending check failed for ${id}`]);
        await host.close();
      }
    });
  },
);
