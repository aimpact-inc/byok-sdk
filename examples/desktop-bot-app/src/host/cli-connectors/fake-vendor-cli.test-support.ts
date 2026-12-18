import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CliConnectorId } from '../../bridge/domains/cli-connectors.ts';
import pins from './pins.json' with { type: 'json' };

/**
 * Offline stand-ins for the pinned `lark-cli` and `dws` binaries (S4 / #3326). They keep two accounts' remote
 * documents and files in JSON next to the managed install, so tests can count remote objects exactly. Nothing
 * here reaches a vendor service.
 *
 * Folder listing (`dws doc +list --folder`, `lark-cli api GET /open-apis/drive/v1/files`) follows the command
 * shapes recorded in docs/researches/2026-12-14-feishu-dingtalk-oss-integration.md. Only the DingTalk listing
 * has been run against a real account (#3166); the Feishu shape and every response body here are models.
 */

export type FakeLabel = 'A' | 'B';

export interface FakeAccountSpec {
  readonly label: FakeLabel;
  readonly key: string;
  readonly appId?: string;
  readonly openId?: string;
  readonly corpId?: string;
  readonly userId?: string;
  readonly profile?: string;
}

export interface FakeDoc {
  readonly id: string;
  readonly title: string;
  readonly content: string;
  readonly creates: number;
  readonly updates: number;
  /** The Host folder the document was created in; `null` once moved out (or created outside any folder). */
  readonly folder?: string | null;
  /** `false` while a vendor-side asynchronous commit has not finished. */
  readonly complete?: boolean;
}

export interface FakeFile {
  readonly id: string;
  readonly name: string;
  readonly bytes: string;
  readonly uploads: number;
  readonly folder?: string | null;
  readonly complete?: boolean;
}

export interface FakeRemoteState {
  nextId: number;
  accounts: Record<FakeLabel, { docs: FakeDoc[]; files: FakeFile[] }>;
}

export interface FakeConfigState {
  configured: boolean;
  activeAccount: FakeLabel | null;
  expiredAccount: FakeLabel | null;
}

export interface FakeHooksState {
  delayMs?: number;
  /** Hang before writing anything until the Host aborts the child. */
  hang?: boolean;
  failDoc?: boolean;
  failUpload?: boolean;
  switchOnDoc?: FakeLabel;
  logoutOnDoc?: boolean;
  /** Apply the remote write, then hang until killed: the Host never sees the receipt (late completion). */
  writeThenHang?: boolean;
  /** Apply the remote write, then exit non-zero without an id, as `dws` `doc_create_missing_node_id` does. */
  writeThenFail?: boolean;
  /** Create the object but leave its vendor-side commit unfinished (`complete: false`) and exit non-zero. */
  writeIncomplete?: boolean;
  /** Fail every folder listing. */
  failList?: boolean;
}

export interface FakeCallRecord {
  readonly area: string;
  readonly verb: string;
  readonly args: readonly string[];
  readonly activeAccount: FakeLabel | null;
}

export const FAKE_ACCOUNTS: Readonly<Record<CliConnectorId, Readonly<Record<FakeLabel, FakeAccountSpec>>>> = {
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
const hangUntilKilled = () => {
  const timer = setInterval(() => {}, 1000);
  process.on('SIGTERM', () => { clearInterval(timer); process.exit(143); });
};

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
  if (hooks.hang) return hangUntilKilled();
  const delay = typeof hooks.delayMs === 'number' && hooks.delayMs > 0 ? hooks.delayMs : 0;
  if (delay > 0) setTimeout(fn, delay);
  else fn();
};

// After the remote state is written: either report the receipt, or lose it the way the hooks describe.
const finishWrite = respond => {
  writeJson('remote.json', remote);
  if (hooks.writeThenHang) return hangUntilKilled();
  if (hooks.writeThenFail) fail(lark ? 'Feishu operation failed' : 'doc_create_missing_node_id');
  if (hooks.writeIncomplete) fail(lark ? 'upload commit pending' : 'doc_create_chunk_commit_unknown');
  respond();
};

// DingTalk renames a same-name sibling with a numeric suffix (live run, #3166); Feishu behaviour is not observed.
const uniqueName = (bucket, folder, name) => {
  if (lark) return name;
  const taken = new Set([...bucket.docs.map(doc => doc.folder + '/' + doc.title), ...bucket.files.map(entry => entry.folder + '/' + entry.name)]);
  if (!taken.has(folder + '/' + name)) return name;
  for (let n = 1; ; n++) if (!taken.has(folder + '/' + name + '(' + n + ')')) return name + '(' + n + ')';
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
} else if ((area === 'doc' && verb === '+list') || (area === 'api' && verb === 'GET')) {
  // Folder read-back: dws doc +list --folder <F> --page-all; lark-cli api GET /open-apis/drive/v1/files --params {folder_token}.
  if (hooks.failList) fail();
  const label = resolveWriteLabel();
  if (!label) fail('Not signed in');
  const folder = lark ? JSON.parse(option('--params') || '{}').folder_token : option('--folder');
  if (!folder) fail('Missing folder');
  const bucket = remote.accounts[label];
  const entries = [
    ...bucket.docs.filter(doc => doc.folder === folder).map(doc => ({ id: doc.id, name: doc.title, complete: doc.complete !== false, kind: 'doc' })),
    ...bucket.files.filter(entry => entry.folder === folder).map(entry => ({ id: entry.id, name: entry.name, complete: entry.complete !== false, kind: 'file' })),
  ];
  if (lark) json({ code: 0, data: { files: entries.map(entry => ({ token: entry.id, name: entry.name, type: entry.kind === 'doc' ? 'docx' : 'file', ...(entry.complete ? {} : { status: 'processing' }) })), has_more: false } });
  else json({ success: true, nodes: entries.map(entry => ({ nodeId: entry.id, name: entry.name, ...(entry.complete ? {} : { status: 'uploading' }) })) });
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
      const folder = option(lark ? '--parent-token' : '--folder') || null;
      const title = uniqueName(bucket, folder, option(lark ? '--title' : '--name') || 'Untitled');
      bucket.docs.push({ id: docId, title, content, creates: 1, updates: 0, folder, complete: !hooks.writeIncomplete });
    } else if (verb === '+update') {
      docId = option(lark ? '--doc' : '--node');
      const existing = bucket.docs.find(doc => doc.id === docId);
      if (!existing) fail('Cross-account or unknown document ' + docId);
      existing.content = content;
      existing.updates += 1;
    } else {
      fail('Unsupported doc verb');
    }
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
    finishWrite(() => {
      if (lark) json({ ok: true, data: { document: { document_id: docId, url } } });
      else json({ ok: true, complete: true, data: { nodeId: docId, result: { docUrl: url } } });
    });
  });
} else if (area === 'drive' && verb === '+upload') {
  const bytes = fs.readFileSync(option('--file'), 'utf8');
  runAfterDelay(() => {
    if (hooks.failUpload) fail();
    const label = resolveWriteLabel();
    if (!label) fail('Not signed in');
    const bucket = remote.accounts[label];
    const targetId = option(lark ? '--file-token' : '--node');
    const folder = option(lark ? '--folder-token' : '--folder') || null;
    const requested = option(lark ? '--name' : '--file-name') || 'artifact';
    let fileId;
    if (targetId) {
      const existing = bucket.files.find(entry => entry.id === targetId);
      if (!existing) fail('Cross-account or unknown file ' + targetId);
      existing.bytes = bytes;
      existing.name = requested;
      existing.uploads += 1;
      fileId = targetId;
    } else {
      fileId = 'file-' + label.toLowerCase() + '-' + remote.nextId++;
      bucket.files.push({ id: fileId, name: uniqueName(bucket, folder, requested), bytes, uploads: 1, folder, complete: !hooks.writeIncomplete });
    }
    const url = 'https://example.com/' + label.toLowerCase() + '/files/' + fileId;
    finishWrite(() => {
      if (lark) json({ ok: true, data: { file_token: fileId, url } });
      else json({ success: true, nodeId: fileId, file: { docUrl: url } });
    });
  });
} else {
  fail('Unknown command');
}
`;

const emptyRemote = (): FakeRemoteState => ({ nextId: 1, accounts: { A: { docs: [], files: [] }, B: { docs: [], files: [] } } });

async function readJson<T>(target: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(target, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export type FakeCli = Awaited<ReturnType<typeof installFakeCli>>;

/** Installs a fake pinned CLI where `managedCli(root, id)` looks for it, signed in as `initialAccount`. */
export async function installFakeCli(root: string, id: CliConnectorId, initialAccount: FakeLabel | null = 'A', brokenShebang = false) {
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
  await writeFile(remotePath, JSON.stringify(emptyRemote()));

  const remote = () => readJson<FakeRemoteState>(remotePath, emptyRemote());
  return {
    prefix,
    setState: async (patch: Partial<FakeConfigState>) => {
      const current = await readJson<FakeConfigState>(statePath, { configured: true, activeAccount: null, expiredAccount: null });
      await writeFile(statePath, JSON.stringify({ ...current, ...patch }));
    },
    setHooks: async (hooks: FakeHooksState) => {
      await writeFile(hooksPath, JSON.stringify(hooks));
    },
    remote,
    /** Applies an owner-side change (move, rename, delete) to the remote state between Host runs. */
    mutateRemote: async (change: (state: FakeRemoteState) => void) => {
      const state = await remote();
      change(state);
      await writeFile(remotePath, JSON.stringify(state));
    },
    seedRemoteDoc: async (label: FakeLabel, doc: FakeDoc) => {
      const state = await remote();
      state.accounts[label].docs.push(doc);
      await writeFile(remotePath, JSON.stringify(state));
    },
    calls: async (): Promise<FakeCallRecord[]> => {
      try {
        const text = (await readFile(callsPath, 'utf8')).trim();
        return text === '' ? [] : text.split('\n').map(line => JSON.parse(line) as FakeCallRecord);
      } catch {
        return [];
      }
    },
  };
}
