import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import { botId, cardId, personId, threadId, turnId } from '@byok-sdk/bot-collaboration';
import { type Card, DIRECT_OWNER } from '@byok-sdk/bot-collaboration/rules';
import { HostMcpTaskAssertionError } from '@byok-sdk/host';
import type { Outcome } from '@byok-sdk/host/extensions';
import { tenantId } from '@byok-sdk/kernel';
import { checkWatchCatalog, watchManagedSecrets, type WatchConfig, type WatchInboxHit, type WatchSourceDescriptor } from '@byok-sdk/watch-worker/contract';
import { watchTemplateDigest, type WatchTemplate } from '@byok-sdk/watch-worker/custody';
import { newWatchId, WatchPluginStore, type Watch } from '@byok-sdk/watch-worker/host';
import { runCustody } from '../../custody/child.ts';
import {
  CF_CLI_PIN, cfInstallLayout, CLOUDFLARE_CLI_SKILL_ID, cloudflareCliProvisioning, createCloudflareCliRunner,
  ensureCloudflareCli, npmNodeInvocation, parseCloudflareWhoami, parseDeviceCodePrompt, requireCloudflareCli,
  writePrebuiltWatchWorker, type CfCommand, type CloudflareCliRunner, type WatchWorkerDeployInput,
} from '../../watch/cf-cli.ts';
import {
  ADMIN_KEY_ENTRY, CloudflareCustodyError, credentialEntry, WATCH_CREDENTIAL_NAMESPACE,
  type CloudflareCustodyRequest,
} from '../../watch/custody/protocol.ts';
import { parseCloudflareCustodyRequest, runCloudflareCustody, runCloudflareCustodyCommand } from '../../watch/custody/role.ts';
import { WATCH_CATALOG } from '../../watch/sources.ts';
import { BotsStage } from '../../test/bots-stage.test-support.ts';
import { testCaller } from '../../test/report-store.test-support.ts';
import { mainThread, type TaskCallers, type WatchPort } from '../bots/contract.ts';
import { watchBindingFile, watchBindingStore, type ConnectedBinding } from './binding.ts';
import type { AskCustody } from './custody-process.ts';
import { createWatchDomain } from './domain.ts';
import { watchPort } from '../bots/watch-port.ts';
import { lateWatchRoute, WATCH_LIST_ROUTE } from '../bots/watch-tool.ts';
import { CLOUDFLARE_PUT_SECRET, WatchService, WORKER_READY_POLL_MS, WORKER_READY_TIMEOUT_MS, WRITE_ARRIVES_MS } from './service.ts';
import type { CloudflareLoginEvent } from './types.ts';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const DATA_KEY = 'data-key-value-0123456789';
/** A keyed source beside the shipped keyless one: the data-key flow a fork's own sources use. */
const DATA_SECRET = 'DATA_API_KEY';
const PUSH_SECRET = 'PUSH_HMAC_KEY';
const PUSH_SECRET_OLD = 'PUSH_HMAC_KEY_OLD';
const KEYED: WatchSourceDescriptor = {
  id: 'keyed', label: 'Keyed quote', unit: 'USD', params: { symbol: { type: 'string', maxLength: 12, description: 'Symbol' } },
  tz: 'UTC', channel: { mode: 'do_alarm_pull', cadence: '1m', calendar: { days: ['mon', 'tue', 'wed', 'thu', 'fri'], sessions: [{ from: '00:00', to: '24:00' }], holidays: { through: 2027, dates: [] } } },
  secrets: [DATA_SECRET],
};
const PUSH_SOURCE: WatchSourceDescriptor = {
  id: 'vendor-hook', label: 'Vendor hook', unit: 'USD', tz: 'UTC',
  params: { account: { type: 'string', maxLength: 24, description: 'Account' } },
  channel: {
    mode: 'signed_vendor_push',
    vendor: 'acme',
    auth: { scheme: 'hmac-sha256', currentSecret: PUSH_SECRET, previousSecret: PUSH_SECRET_OLD },
    replayWindowSec: 300,
    maxClockSkewSec: 60,
    eventIdStrategy: 'vendor_event_id',
  },
  secrets: [PUSH_SECRET],
};
const CATALOG = [...WATCH_CATALOG, KEYED];
const TEMPLATE: WatchTemplate = { bytes: new TextEncoder().encode('export default {};'), compatibilityDate: '2026-11-25' };
const CONFIG: WatchConfig = {
  title: 'EUR/USD above 1.2', source: { id: 'fx-rate', params: { base: 'EUR', quote: 'USD' } }, condition: { op: 'gt', value: 1.2 },
  every: 'release', window: 'source', sustain: 1, cooldown: '1d',
};
const WATCH_ID = 'a'.repeat(64);

const hex = async (text: string) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex');
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

/**
 * The `cf` CLI runner and the deployed Worker in one fake world: `cf` deploys the script and writes secrets without any
 * stored Cloudflare API token, and `fetch` serves `watch-inbox.v1`, status, dry runs and the admin HTTP routes.
 */
class World {
  digest = '';
  inboxKeyHash = '';
  adminKeyHash = '';
  bindingId = '';
  workerSecrets = new Map<string, string>();
  inbox: WatchInboxHit[] = [];
  latestSeq = 0;
  events: string[] = [];
  watches = new Map<string, { version: number; state: string }>();
  generation = 1;
  sealed = false;
  /** Optional hook to inject a `cf` deploy or secret failure. */
  onDeploy: ((scriptName: string, generation: number) => void | Promise<void>) | undefined;
  onPutSecret: ((scriptName: string, name: string) => void | Promise<void>) | undefined;

  async #applyDeploy(input: WatchWorkerDeployInput, initialSecrets?: Readonly<Record<string, string>>): Promise<void> {
    this.events.push(`cf deploy ${input.scriptName}`);
    await this.onDeploy?.(input.scriptName, input.generation);
    this.bindingId = input.bindingId;
    if (initialSecrets) {
      if (initialSecrets.BYOK_WATCH_INBOX_KEY_SHA256) this.inboxKeyHash = initialSecrets.BYOK_WATCH_INBOX_KEY_SHA256;
      if (initialSecrets.BYOK_WATCH_ADMIN_KEY_SHA256) this.adminKeyHash = initialSecrets.BYOK_WATCH_ADMIN_KEY_SHA256;
    }
    if (input.generation !== this.generation) {
      // A template switch: the next generation is a new, empty hub (ADR-059 D5).
      this.generation = input.generation;
      this.sealed = this.generation > 1;
      this.watches.clear();
      this.inbox = [];
    }
    this.digest = input.templateDigest;
  }

  readonly cf: CloudflareCliRunner = {
    connectWorker: async input => {
      await this.#applyDeploy(input, input.secrets);
      return { url: `https://${input.scriptName}.acme.workers.dev` };
    },
    upgradeWorker: async input => {
      await this.#applyDeploy(input);
    },
    putSecret: async input => {
      this.events.push(`cf secret ${input.scriptName} ${input.name}`);
      await this.onPutSecret?.(input.scriptName, input.name);
      if (input.name === 'BYOK_WATCH_INBOX_KEY_SHA256') this.inboxKeyHash = input.value;
      else this.workerSecrets.set(input.name, input.value);
    },
    deleteSecret: async input => {
      this.events.push(`cf delete secret ${input.scriptName} ${input.name}`);
      this.workerSecrets.delete(input.name);
    },
  };

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const auth = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
    const hash = await hex(auth);
    if (url.pathname.startsWith('/v1/generation/')) {
      if (hash !== this.adminKeyHash) return json({ error: 'unauthorized', message: 'no' }, 401);
      const { generation } = JSON.parse(String(init!.body)) as { generation: number };
      const route = url.pathname.split('/').pop();
      this.events.push(`${route} ${generation}`);
      if (generation === this.generation) this.sealed = route === 'seal';
      return json({ generation: this.generation, sealed: this.sealed, latestSeq: this.latestSeq, pending: this.inbox.length });
    }
    if (url.pathname.startsWith('/v1/watches/')) {
      if (hash !== this.adminKeyHash) return json({ error: 'unauthorized', message: 'no' }, 401);
      const watchId = url.pathname.split('/').pop()!;
      this.events.push(`${method} watch ${watchId}`);
      if (method === 'DELETE') { this.watches.delete(watchId); return new Response(null, { status: 204 }); }
      const put = JSON.parse(String(init!.body)) as { version: number; state: string };
      this.watches.set(watchId, put);
      return json(this.run(watchId));
    }
    if (hash !== this.inboxKeyHash) return json({ error: 'unauthorized', message: 'no' }, 401);
    if (url.pathname === '/v1/status') {
      return json({ inboxProtocol: 1, templateDigest: this.digest, bindingId: this.bindingId, generation: this.generation, day: '2026-12-04',
        usage: { checks: 3, rowWrites: 4, alarms: 3 }, watches: [...this.watches.keys()].map(id => this.run(id)) });
    }
    if (url.pathname === '/v1/inbox') {
      const after = Number(url.searchParams.get('after'));
      return json({ inboxProtocol: 1, bindingId: this.bindingId, generation: this.generation, hits: this.inbox.filter(hit => hit.seq > after), latestSeq: this.latestSeq });
    }
    if (url.pathname === '/v1/inbox/ack') {
      const { through } = JSON.parse(String(init!.body)) as { through: number };
      this.events.push(`ack ${through}`);
      this.inbox = this.inbox.filter(hit => hit.seq > through);
      return json({ through, pending: this.inbox.length });
    }
    if (url.pathname === '/v1/dry-run') return json({ ok: true, value: 1.21, asOf: 1_764_806_400_000, checkedAt: 1_764_850_000_000, satisfied: true, nextCheckAt: null });
    return json({ error: 'not_found', message: 'no' }, 404);
  }) as typeof fetch;

  run(watchId: string) {
    const watch = this.watches.get(watchId)!;
    return { watchId, version: watch.version, state: watch.state, health: 'ok', lastCheckedAt: 1_764_850_000_000, nextCheckAt: null,
      lastValue: 1.19, lastAsOf: 1_764_806_400_000, lastError: null, pendingHits: 0 };
  }

  hit(seq: number, watchId = WATCH_ID, version = 1): WatchInboxHit {
    const hit = { generation: this.generation, seq, watchId, version, checkedAt: 1_764_850_000_000, asOf: 1_764_806_400_000, value: 1.21, previous: 1.19 };
    this.inbox.push(hit);
    this.latestSeq = seq;
    return hit;
  }
}

/** Creates a fake `cf` Node script for sign-in, prebuilt Worker deploys, and Worker secret operations. */
async function createFakeCf(
  dir: string,
  stateFile: string,
  options: { readonly initialSignedIn?: boolean; readonly loginDelayMs?: number; readonly emitDeployUrl?: boolean } = {},
): Promise<CfCommand> {
  const script = path.join(dir, 'fake-cf.mjs');
  const secretLog = path.join(dir, 'secret-stdin.log');
  const secretHistory = path.join(dir, 'secret-log.jsonl');
  const deployLog = path.join(dir, 'deploy-log.jsonl');
  await writeFile(stateFile, JSON.stringify({
    signedIn: options.initialSignedIn ?? false,
    emitDeployUrl: options.emitDeployUrl ?? true,
  }), 'utf8');
  await writeFile(script, `
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    const stateFile = ${JSON.stringify(stateFile)};
    const secretLog = ${JSON.stringify(secretLog)};
    const secretHistory = ${JSON.stringify(secretHistory)};
    const deployLog = ${JSON.stringify(deployLog)};
    const args = process.argv.slice(2);
    const readState = () => JSON.parse(readFileSync(stateFile, 'utf8'));
    if (args[0] === 'auth' && args[1] === 'whoami') {
      const st = readState();
      if (!st.signedIn) {
        process.stderr.write('You are not logged in. Run \`cf auth login\` to authenticate.\\n');
        process.exit(1);
      }
      process.stdout.write(JSON.stringify({
        authenticated: true,
        email: 'owner@example.com',
        accounts: [{ id: ${JSON.stringify(ACCOUNT)}, name: 'Acme Workers' }],
      }) + '\\n');
      process.exit(0);
    }
    if (args[0] === 'auth' && args[1] === 'login') {
      if (args.includes('--no-browser')) {
        process.stdout.write('Open this URL to sign in: https://dash.cloudflare.com/oauth2/device\\nOne-time code: ABCD-EFGH\\n');
      }
      setTimeout(() => {
        const st = readState();
        writeFileSync(stateFile, JSON.stringify({ ...st, signedIn: true }), 'utf8');
        process.stdout.write('Successfully authenticated.\\n');
        process.exit(0);
      }, ${options.loginDelayMs ?? 120});
    } else if (args[0] === 'auth' && args[1] === 'logout') {
      const st = readState();
      writeFileSync(stateFile, JSON.stringify({ ...st, signedIn: false }), 'utf8');
      process.stdout.write('Logged out.\\n');
      process.exit(0);
    } else if (args[0] === 'deploy') {
      if (args.length !== 2 || args[1] !== '--prebuilt') {
        process.stderr.write('Expected cf deploy --prebuilt, got: ' + args.join(' ') + '\\n');
        process.exit(2);
      }
      const outRoot = path.join(process.cwd(), '.cloudflare', 'output', 'v1');
      const rootConfig = JSON.parse(readFileSync(path.join(outRoot, 'config.json'), 'utf8'));
      const workerDir = path.join(outRoot, 'workers', 'default');
      const workerConfig = JSON.parse(readFileSync(path.join(workerDir, 'worker.config.json'), 'utf8'));
      const bundle = readFileSync(path.join(workerDir, 'bundle', workerConfig.manifest.mainModule), 'utf8');
      appendFileSync(deployLog, JSON.stringify({
        args,
        account: process.env.CLOUDFLARE_ACCOUNT_ID,
        rootConfig,
        workerConfig,
        bundle,
      }) + '\\n', 'utf8');
      const st = readState();
      if (st.emitDeployUrl !== false) {
        process.stdout.write('Deployed ' + workerConfig.name + ' triggers\\n  https://' + workerConfig.name + '.acme.workers.dev\\n');
      }
      process.exit(0);
    } else if (args[0] === 'workers' && args[1] === 'secrets' && ['update', 'delete'].includes(args[2])) {
      let body = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => { body += chunk; });
      process.stdin.on('end', () => {
        const record = JSON.stringify({ args, body, account: process.env.CLOUDFLARE_ACCOUNT_ID });
        writeFileSync(secretLog, record, 'utf8');
        appendFileSync(secretHistory, record + '\\n', 'utf8');
        process.exit(0);
      });
    } else {
      process.stderr.write('Unexpected fake-cf args: ' + args.join(' ') + '\\n');
      process.exit(2);
    }
  `, 'utf8');
  return { command: process.execPath, args: [script] };
}

let root: string;
let world: World;
let secrets: InMemoryKeyStore<string>;
let requests: CloudflareCustodyRequest[];
let fakeCf: CfCommand;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'byok-watch-'));
  world = new World();
  secrets = new InMemoryKeyStore<string>();
  requests = [];
  fakeCf = await createFakeCf(root, path.join(root, 'cf-auth-state.json'), { initialSignedIn: true });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

/** The custody role in process: the same request check and operations, with OS store and `cf` runner injected. */
const custody: AskCustody = async request => {
  const checked = parseCloudflareCustodyRequest(JSON.parse(JSON.stringify(request)));
  requests.push(checked);
  return runCloudflareCustody(checked, {
    secrets: secrets.scope(WATCH_CREDENTIAL_NAMESPACE), template: TEMPLATE, sourceSecrets: [DATA_SECRET], cf: world.cf, fetch: world.fetch,
  }) as never;
};
const scoped = () => secrets.scope(WATCH_CREDENTIAL_NAMESPACE);

const watchDbPath = () => path.join(root, 'watch.sqlite');

function seedWatches(rows: readonly Watch[]): void {
  if (rows.length === 0) return;
  const store = new WatchPluginStore(watchDbPath());
  try {
    for (const row of rows) {
      store.applyWatchWrite(row.botId, { watchId: row.id, version: row.version, config: row.config, state: row.state }, row.createdAt);
    }
  } finally {
    store.close();
  }
}

function fakeK8() {
  const turns: Array<{ botId: string; key: string; request: string; turnId: string }> = [];
  const byKey = new Map<string, string>();
  const port: WatchPort & { turns: typeof turns; offers: number } = {
    turns, offers: 0,
    startBotTurn: async input => {
      const existing = byKey.get(`${input.botId}:${input.key}`);
      if (existing) return existing;
      const turnId = `turn-${turns.length + 1}`;
      byKey.set(`${input.botId}:${input.key}`, turnId);
      turns.push({ ...input, turnId });
      world.events.push(`commit ${turnId}`);
      return turnId;
    },
    isBotActive: () => true,
    isTurnOpen: () => false,
    mainThreadId: bot => `main/${bot}`,
    classifyPermanentRefusal: () => undefined,
    offerChanged: async () => { port.offers += 1; },
  };
  return port;
}

/** The actions of a card as the Host uses them. The card is also the key of the call. */
function cardsOf(watches: WatchService, bot = 'b') {
  const id = botId(bot);
  const group = watches.actions({ askedBy: async () => ({ bot: id, thread: mainThread(id), turn: turnId('t') }) });
  const action = (name: string) => group.actions.find(item => item.definition.about.name === name)!;
  const call = (card: string, draft: object, signal: AbortSignal) =>
    ({ tenant: tenantId('desktop'), id: `call-${card}`, key: card, input: JSON.stringify(draft), credential: null, signal });
  return {
    group,
    offer: () => group.offer(id),
    check: (name: string, draft: object) => action(name).check(JSON.stringify(draft)),
    run: (card: string, name: string, draft: object, signal = new AbortController().signal) => action(name).run(call(card, draft, signal)),
    find: (card: string, name: string, draft: object = {}) => action(name).find(call(card, draft, new AbortController().signal)),
    face: (card: string, name: string, draft: object) => group.face(openCard(card, name, draft), null, id),
  };
}

function openCard(card: string, name: string, draft: object): Card {
  const thread = threadId('main/b');
  const turn = turnId('t');
  return {
    id: cardId(card), digest: 'sha256:0',
    about: { thread, turn, root: turn, ofMain: true, authority: 'owner', audience: DIRECT_OWNER, owner: personId('owner') },
    proposal: { kind: 'action', action: { name, contract: 'c', repeatable: true }, target: { kind: 'no_account' }, summary: 'words', draft: JSON.stringify(draft) },
  };
}

/** Runs several cards at once and keeps what came of each. */
function runner(watches: WatchService) {
  const settled = new Map<string, Outcome>();
  const cards = cardsOf(watches);
  return {
    settled,
    start: (card: string, name: string, draft: object) => { void cards.run(card, name, draft).then(outcome => { settled.set(card, outcome); }); },
  };
}

async function service(
  k8 = fakeK8(),
  extra: { enabledBots?: readonly string[]; now?: () => number; cf?: CfCommand; onAuthEvent?: (event: CloudflareLoginEvent) => void; changed?: () => void; seed?: readonly Watch[] } = {},
) {
  if (extra.seed) seedWatches(extra.seed);
  const store = watchBindingStore(watchBindingFile(root));
  const watches = await WatchService.create({
    store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => extra.cf ?? fakeCf,
    ...(extra.onAuthEvent ? { onAuthEvent: extra.onAuthEvent } : {}),
    changed: extra.changed ?? (() => {}), fetch: (input, init) => world.fetch(input, init),
    ...(extra.now ? { now: extra.now } : {}),
    // The doorbell never rings here: the reader drains when it starts and on `drain()`.
    openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
  });
  await watches.prepare({ enabledBots: () => extra.enabledBots ?? ['b'] });
  await watches.bind(k8);
  return { watches, k8, store };
}

async function connected(k8 = fakeK8(), seed?: readonly Watch[], extra: { enabledBots?: readonly string[]; now?: () => number } = {}) {
  const made = await service(k8, { ...extra, ...(seed ? { seed } : {}) });
  await made.watches.connect(ACCOUNT);
  return made;
}

describe('catalog', () => {
  it('ships one valid, keyless example source', () => {
    expect(checkWatchCatalog(WATCH_CATALOG)).toBe(WATCH_CATALOG);
    expect(WATCH_CATALOG.map(source => source.id)).toEqual(['fx-rate']);
    expect(WATCH_CATALOG.flatMap(source => source.secrets)).toEqual([]);
    expect(checkWatchCatalog(CATALOG)).toBe(CATALOG);
  });
});

describe('Cloudflare cf CLI native login, whoami, secret stdin, and preinstall (ADR-058 D5)', () => {
  it('reports provisioning refusals through watch.login without starting a login flow', async () => {
    let failInstall!: (error: Error) => void;
    const pending = new Promise<never>((_, fail) => { failInstall = fail; });
    const install = vi.fn(() => pending);
    const provisioning = cloudflareCliProvisioning(install);
    const signal = new AbortController().signal;
    const onAuthEvent = vi.fn();
    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, binding: null, template: TEMPLATE, catalog: CATALOG, custody,
      cf: () => { requireCloudflareCli(provisioning); return fakeCf; },
      cfProvisioned: provisioning.settled, changed: () => {}, onAuthEvent,
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await watches.bind(fakeK8());
      provisioning.start(signal);
      const { handlers } = await createWatchDomain({ watches } as Parameters<typeof createWatchDomain>[0]);
      await expect(handlers['watch.login'](undefined)).rejects.toMatchObject({
        code: 'invalid_params', message: expect.stringMatching(/^cloudflare_cli_installing:/),
      });
      expect(watches.view().login).toEqual({ status: 'idle' });
      const sentinel = 'provisioning subprocess output';
      failInstall(new Error(sentinel));
      await provisioning.settled;
      provisioning.start(signal);
      await expect(handlers['watch.login'](undefined)).rejects.toMatchObject({
        code: 'invalid_params', message: expect.stringMatching(/^cloudflare_cli_unavailable:/),
      });
      expect(install).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledOnce();
      expect(String(log.mock.calls[0]?.[0])).not.toContain(sentinel);
      expect(onAuthEvent).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      await watches.close();
    }
  });

  it('parses device-code verification URL + one-time code and whoami JSON/text outputs', () => {
    expect(parseDeviceCodePrompt('Visit https://dash.cloudflare.com/oauth2/device\nEnter code: WXYZ-9876')).toEqual({
      verificationUrl: 'https://dash.cloudflare.com/oauth2/device',
      userCode: 'WXYZ-9876',
    });
    expect(parseDeviceCodePrompt('https://dash.cloudflare.com/oauth2/device?user_code=QWER-1234')).toEqual({
      verificationUrl: 'https://dash.cloudflare.com/oauth2/device?user_code=QWER-1234',
      userCode: 'QWER-1234',
    });
    expect(parseDeviceCodePrompt('No URL here, code: ABCD-1234')).toBeUndefined();
    expect(parseCloudflareWhoami(`Email: dev@example.com\nAcme Corp | ${ACCOUNT}`, 42)).toEqual({
      status: 'signed_in', email: 'dev@example.com', accounts: [{ id: ACCOUNT, name: 'Acme Corp' }], checkedAt: 42,
    });
    expect(parseCloudflareWhoami('You are not logged in.', 42)).toEqual({ status: 'signed_out', checkedAt: 42 });
  });

  it('runs cf auth login --no-browser, emits bridge challenge events, and updates whoami + logout state', async () => {
    const stateFile = path.join(root, 'login-state.json');
    const cf = await createFakeCf(root, stateFile, { initialSignedIn: false, loginDelayMs: 180 });
    const events: CloudflareLoginEvent[] = [];
    const { watches } = await service(fakeK8(), { cf, onAuthEvent: event => events.push(event) });

    expect(watches.view().auth).toMatchObject({ status: 'signed_out' });
    expect(watches.view().login).toEqual({ status: 'idle' });

    await watches.login('device-code');
    expect(watches.view().login).toMatchObject({
      status: 'challenge',
      mode: 'device-code',
      verificationUrl: 'https://dash.cloudflare.com/oauth2/device',
      userCode: 'ABCD-EFGH',
    });
    expect(events).toContainEqual({
      state: 'challenge', mode: 'device-code',
      verificationUrl: 'https://dash.cloudflare.com/oauth2/device', userCode: 'ABCD-EFGH',
    });

    await vi.waitFor(() => expect(watches.view().auth).toMatchObject({
      status: 'signed_in',
      email: 'owner@example.com',
      accounts: [{ id: ACCOUNT, name: 'Acme Workers' }],
    }));
    expect(watches.view().login).toEqual({ status: 'idle' });
    expect(events.at(-1)).toEqual({
      state: 'succeeded', email: 'owner@example.com', accounts: [{ id: ACCOUNT, name: 'Acme Workers' }],
    });
    // ContextPack facts never leak email or account info.
    expect(JSON.stringify(watches.facts())).not.toContain('owner@example.com');

    await watches.logout();
    expect(watches.view().auth).toMatchObject({ status: 'signed_out' });
    await watches.close();
  });

  it('writes data-source secrets through fake cf on stdin without leaking the sentinel in argv or receipts', async () => {
    const sentinel = 'SENTINEL-DATA-SECRET-9999';
    await scoped().write(credentialEntry(`source:${DATA_SECRET}`), sentinel);
    const runner = createCloudflareCliRunner(fakeCf);
    const result = await runCloudflareCustody(
      { op: 'put_secret', accountId: ACCOUNT, bindingId: 'abcd1234', name: DATA_SECRET },
      { secrets: scoped(), template: TEMPLATE, sourceSecrets: [DATA_SECRET], cf: runner },
    );
    expect(JSON.stringify(result)).not.toContain(sentinel);
    const written = JSON.parse(await readFile(path.join(root, 'secret-stdin.log'), 'utf8')) as { args: string[]; body: string; account: string };
    expect(written.account).toBe(ACCOUNT);
    expect(written.args.join(' ')).not.toContain(sentinel);
    expect(written.body).toBe(sentinel);
  });

  it('deletes a Worker secret via cf with the bound account and no secret value', async () => {
    const runner = createCloudflareCliRunner(fakeCf);
    await runner.deleteSecret({ accountId: ACCOUNT, scriptName: 'byok-watch-abcd1234', name: PUSH_SECRET_OLD });
    expect(JSON.parse(await readFile(path.join(root, 'secret-stdin.log'), 'utf8'))).toEqual({
      args: ['workers', 'secrets', 'delete', PUSH_SECRET_OLD, '--worker', 'byok-watch-abcd1234', '--force'],
      body: '',
      account: ACCOUNT,
    });
  });

  it('preinstalls pinned cf into the Host-owned prefix with Node npm, upgrades drifted versions, and writes the cloudflare-cli skill', async () => {
    const layout = cfInstallLayout(root);
    const calls: { command: string; args: readonly string[] }[] = [];
    const writeFakeInstall = async (version: string) => {
      await mkdir(layout.binDir, { recursive: true });
      await writeFile(layout.executable, '#!/bin/sh\necho ok\n');
      if (process.platform !== 'win32') await chmod(layout.executable, 0o755);
      await mkdir(path.dirname(layout.packageJson), { recursive: true });
      await writeFile(layout.packageJson, JSON.stringify({ name: CF_CLI_PIN.package, version }), 'utf8');
    };
    const pinnedSpec = `${CF_CLI_PIN.package}@${CF_CLI_PIN.version}`;
    const installed = await ensureCloudflareCli(root, {
      run: async (command, args) => {
        calls.push({ command, args });
        await writeFakeInstall(CF_CLI_PIN.version);
      },
    });
    expect(installed).toEqual({
      binDir: layout.binDir, executable: layout.executable, skillId: CLOUDFLARE_CLI_SKILL_ID, skillDir: layout.skillDir,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(expect.arrayContaining(['install', '--global', '--prefix', layout.prefix, pinnedSpec]));
    expect(await readFile(layout.skillFile, 'utf8')).toContain(`name: ${CLOUDFLARE_CLI_SKILL_ID}`);
    // Second call skips npm install because the binary and pinned version already match.
    await ensureCloudflareCli(root, { run: async () => { throw new Error('should not reinstall'); } });
    // A drifted install (for example an older unpinned 0.15.0) is reinstalled at the pinned version.
    await writeFakeInstall('0.15.0');
    await ensureCloudflareCli(root, {
      run: async (command, args) => {
        calls.push({ command, args });
        await writeFakeInstall(CF_CLI_PIN.version);
      },
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args).toContain(pinnedSpec);
  });

  it('deploys prebuilt Build Output Specification v1 via cf deploy --prebuilt and requires a URL on initial connect', async () => {
    const runner = createCloudflareCliRunner(fakeCf);
    const digest = await watchTemplateDigest(TEMPLATE.bytes);
    const connectedResult = await runner.connectWorker({
      accountId: ACCOUNT,
      scriptName: 'byok-watch-abcd1234',
      bindingId: 'abcd1234',
      generation: 1,
      templateDigest: digest,
      template: TEMPLATE,
      secrets: { BYOK_WATCH_INBOX_KEY_SHA256: '1'.repeat(64), BYOK_WATCH_ADMIN_KEY_SHA256: '2'.repeat(64) },
    });
    expect(connectedResult).toEqual({ url: 'https://byok-watch-abcd1234.acme.workers.dev' });
    const deploys = (await readFile(path.join(root, 'deploy-log.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line) as {
        args: string[];
        account: string;
        rootConfig: Record<string, unknown>;
        workerConfig: Record<string, unknown>;
        bundle: string;
      });
    expect(deploys).toHaveLength(1);
    expect(deploys[0]).toEqual({
      args: ['deploy', '--prebuilt'],
      account: ACCOUNT,
      rootConfig: { buildContext: { isPreview: false } },
      workerConfig: {
        name: 'byok-watch-abcd1234',
        compatibilityDate: TEMPLATE.compatibilityDate,
        workersDev: true,
        env: {
          BYOK_WATCH_BINDING_ID: { type: 'text', value: 'abcd1234' },
          BYOK_WATCH_GENERATION: { type: 'text', value: '1' },
          BYOK_WATCH_TEMPLATE_DIGEST: { type: 'text', value: digest },
          BYOK_WATCH_HUB: { type: 'durable-object', worker: 'byok-watch-abcd1234', exportName: 'WatchHub' },
        },
        exports: {
          WatchHub: { type: 'durable-object', storage: 'sqlite' },
        },
        manifest: {
          type: 'complete',
          mainModule: 'worker.js',
          modules: { 'worker.js': { type: 'esm' } },
        },
      },
      bundle: new TextDecoder().decode(TEMPLATE.bytes),
    });

    // Initial connect must fail closed with connect_incomplete when deploy exits 0 without reporting a URL.
    await writeFile(path.join(root, 'cf-auth-state.json'), JSON.stringify({ signedIn: true, emitDeployUrl: false }), 'utf8');
    await expect(runner.connectWorker({
      accountId: ACCOUNT,
      scriptName: 'byok-watch-abcd1234',
      bindingId: 'abcd1234',
      generation: 1,
      templateDigest: digest,
      template: TEMPLATE,
      secrets: { BYOK_WATCH_INBOX_KEY_SHA256: '1'.repeat(64), BYOK_WATCH_ADMIN_KEY_SHA256: '2'.repeat(64) },
    })).rejects.toMatchObject({ code: 'connect_incomplete' });
  });
});

describe('Cloudflare custody role', () => {
  it('connects through cf without storing any Cloudflare token, keeps the admin key, and answers without a credential', async () => {
    const result = await custody({ op: 'connect', accountId: ACCOUNT, bindingId: 'abcd1234', inboxKeyHash: 'f'.repeat(64) });
    expect(result).toMatchObject({ scriptName: 'byok-watch-abcd1234', url: 'https://byok-watch-abcd1234.acme.workers.dev', generation: 1 });
    const adminKey = (await scoped().read(ADMIN_KEY_ENTRY))!;
    expect(world.adminKeyHash).toBe(await hex(adminKey));
    expect(JSON.stringify(result)).not.toContain(adminKey);
  });

  it('refuses to write a secret the catalog does not name, and one custody does not hold', async () => {
    await expect(custody({ op: 'put_secret', accountId: ACCOUNT, bindingId: 'abcd1234', name: 'OTHER_KEY' })).rejects.toMatchObject({ code: 'custody_request_invalid' });
    await expect(custody({ op: 'put_secret', accountId: ACCOUNT, bindingId: 'abcd1234', name: DATA_SECRET })).rejects.toMatchObject({ code: 'watch_secret_missing' });
  });

  it('refuses legacy token ops and requests with any field it does not know', () => {
    expect(() => parseCloudflareCustodyRequest({ op: 'disconnect', token: 'x' })).toThrow(/Cloudflare custody request/);
    expect(() => parseCloudflareCustodyRequest({ op: 'verify_editor', accountId: ACCOUNT, bindingId: 'abcd1234' })).toThrow(/Cloudflare custody request/);
    expect(() => parseCloudflareCustodyRequest({ op: 'connect', accountId: 'nope', bindingId: 'abcd1234', inboxKeyHash: 'f'.repeat(64) })).toThrow();
  });

  it('prints one receipt line and exits 1 on a refusal', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    output.on('data', chunk => { text += String(chunk); });
    input.end(JSON.stringify({ op: 'put_secret', accountId: ACCOUNT, bindingId: 'abcd1234', name: DATA_SECRET }));
    const code = await runCloudflareCustodyCommand(input, output, () => ({
      secrets: scoped(), template: TEMPLATE, sourceSecrets: [DATA_SECRET], cf: world.cf, fetch: world.fetch,
    }));
    expect(code).toBe(1);
    expect(JSON.parse(text)).toEqual({ ok: false, code: 'watch_secret_missing', message: expect.any(String) });
  });
});

describe('keys custody child', () => {
  it('stores a data-source watch credential where the Cloudflare role reads it, and answers with its name only', async () => {
    const input = new PassThrough();
    input.end(JSON.stringify({ op: 'watch_credential', credential: `source:${DATA_SECRET}`, secret: ` ${DATA_KEY} ` }));
    const result = await runCustody(input, path.join(root, 'keys.db'), secrets as never);
    expect(result).toEqual({ status: { credential: `source:${DATA_SECRET}`, stored: true } });
    expect(await scoped().read(credentialEntry(`source:${DATA_SECRET}`))).toBe(DATA_KEY);
  });

  it('refuses legacy Cloudflare token credentials and names outside source:<CATALOG_SECRET>', async () => {
    for (const credential of ['cloudflare_admin_token', 'cloudflare_editor_token', 'source:lower']) {
      const input = new PassThrough();
      input.end(JSON.stringify({ op: 'watch_credential', credential, secret: 'x' }));
      await expect(runCustody(input, path.join(root, 'keys.db'), secrets as never)).rejects.toMatchObject({ code: 'custody_request_invalid' });
    }
  });
});

describe('WatchService', () => {
  it('has no connection, no action and no secret in the Worker before connecting', async () => {
    const { watches } = await service();
    expect(watches.facts()).toEqual({ connection: 'none', secrets: { [DATA_SECRET]: 'missing' } });
    expect(cardsOf(watches).offer()).toEqual({ names: [], draftChoices: {} });
    expect(watches.view().connection).toEqual({ state: 'none' });
  });

  it('connects: the record holds the inbox key whose hash the Worker checks, the file is private, and hits commit before their ack', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    world.hit(1);
    world.hit(2);
    const { watches, k8 } = await connected(fakeK8(), [row]);
    const binding = (await watchBindingStore(watchBindingFile(root)).read()) as ConnectedBinding;
    expect(binding).toMatchObject({ state: 'connected', accountId: ACCOUNT, generation: 1, secretsInWorker: [] });
    expect(world.inboxKeyHash).toBe(await hex(binding.inboxKey));
    expect((await stat(watchBindingFile(root))).mode & 0o777).toBe(0o600);
    // ADR-059 D6: the Host never sends its inbox key to custody, only its hash.
    expect(JSON.stringify(requests)).not.toContain(binding.inboxKey);
    await vi.waitFor(() => expect(world.events).toContain('ack 2'));
    expect(world.events.indexOf('commit turn-1')).toBeLessThan(world.events.indexOf('ack 2'));
    expect(k8.turns).toHaveLength(1);
    expect(k8.turns[0]).toMatchObject({ botId: 'b' });
    expect(watches.watchStore.hits(WATCH_ID).map(hit => ({ seq: hit.seq, turnCommitted: hit.turnCommitted, acked: hit.ackedAt !== undefined }))).toEqual([
      { seq: 1, turnCommitted: true, acked: true },
      { seq: 2, turnCommitted: true, acked: true },
    ]);
    await vi.waitFor(() => expect(watches.facts().status?.watches).toHaveLength(1));
    expect(watches.facts().connection).toBe('connected');
    expect(k8.offers).toBeGreaterThan(0);
    await watches.close();
  });

  it('moves a data secret from missing to in_custody to in_worker, and offers cloudflare_put_secret only in between', async () => {
    const { watches } = await connected();
    expect(watches.facts().secrets[DATA_SECRET]).toBe('missing');
    await scoped().write(credentialEntry(`source:${DATA_SECRET}`), DATA_KEY);
    await watches.credentialsChanged();
    expect(watches.facts().secrets[DATA_SECRET]).toBe('in_custody');
    expect(cardsOf(watches).offer()).toMatchObject({
      names: expect.arrayContaining([CLOUDFLARE_PUT_SECRET]), draftChoices: { [CLOUDFLARE_PUT_SECRET]: { name: [DATA_SECRET] } },
    });
    await watches.putSecret(DATA_SECRET);
    expect(world.workerSecrets.get(DATA_SECRET)).toBe(DATA_KEY);
    expect(watches.facts().secrets[DATA_SECRET]).toBe('in_worker');
    expect(cardsOf(watches).offer().names).not.toContain(CLOUDFLARE_PUT_SECRET);
    await watches.close();
  });

  it('writes a confirmed watch to the Worker and gives back which one it is', async () => {
    const { watches } = await connected();
    const createdId = newWatchId('card-1');
    const outcome = await cardsOf(watches).run('card-1', 'watch_create', { config: CONFIG });
    expect(outcome).toEqual({ kind: 'done', receipt: JSON.stringify({ watchId: createdId, version: 1, state: 'active' }) });
    expect(world.watches.get(createdId)).toMatchObject({ version: 1, state: 'active' });
    expect(watches.watchRows('b').map(row => row.id)).toEqual([createdId]);
    await watches.close();
  });

  it('pauses a watch in the Worker before the plugin store, and refuses while the Worker runs another template', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const { watches } = await connected(fakeK8(), [row]);
    world.watches.set(WATCH_ID, { version: 1, state: 'active' });
    await watches.setWatchState(WATCH_ID, 'paused');
    expect(world.watches.get(WATCH_ID)?.state).toBe('paused');
    expect(watches.watchRows('b')).toMatchObject([{ id: WATCH_ID, state: 'paused' }]);
    expect(watches.view().watches).toMatchObject([{ id: WATCH_ID, title: CONFIG.title, health: 'ok', hitTurns: 0 }]);

    world.digest = 'e'.repeat(64);
    await watches.refresh();
    expect(watches.facts().connection).toBe('upgrade_needed');
    expect(watches.view().connection).toMatchObject({ state: 'upgrade_needed' });
    await expect(watches.setWatchState(WATCH_ID, 'active')).rejects.toMatchObject({ code: 'watch_upgrade_needed' });
    await watches.close();
  });

  it('resumes the new generation after sealing, draining, switching, and restoring every plugin watch', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 3, config: CONFIG, state: 'paused', createdAt: 1 };
    const second: Watch = { ...row, id: 'b'.repeat(64), state: 'active' };
    const k8 = fakeK8();
    const { watches, store } = await connected(k8, [row, second]);
    world.watches.set(WATCH_ID, { version: 3, state: 'paused' });
    world.digest = 'e'.repeat(64);
    await watches.refresh();
    expect(watches.view().connection).toMatchObject({ state: 'upgrade_needed', generation: 1 });
    world.hit(7, second.id, 3);
    world.events.length = 0;

    await watches.upgradeTemplate();
    // The deploy seals again and switches only from a sealed, drained generation; the watches follow on the new hub.
    expect(world.events).toEqual([
      'seal 1', 'commit turn-1', 'ack 7', 'seal 1', `cf deploy byok-watch-${world.bindingId}`,
      `PUT watch ${WATCH_ID}`, `PUT watch ${second.id}`, 'resume 2',
    ]);
    expect(world.generation).toBe(2);
    expect(world.watches.get(WATCH_ID)).toMatchObject({ version: 3, state: 'paused' });
    expect(((await store.read()) as ConnectedBinding).generation).toBe(2);
    await watches.refresh();
    expect(watches.view().connection).toMatchObject({ state: 'connected', generation: 2 });
    // The next generation's seqs start again at 1; its reader (here, after a restart) reads it from cursor 0.
    await watches.close();
    world.hit(1, second.id, 3);
    const restarted = await service(k8);
    await vi.waitFor(() => expect(restarted.watches.watchStore.hits(second.id).map(hit => `${hit.generation}:${hit.seq}`)).toEqual(['1:7', '2:1']));
    expect(k8.turns).toHaveLength(2);
    await restarted.watches.close();
  });

  it('keeps a watch that failed to write back after a switch in the record, and writes only it again after a restart', async () => {
    const rows: Watch[] = [
      { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 },
      { id: 'b'.repeat(64), botId: 'b', version: 2, config: CONFIG, state: 'paused', createdAt: 2 },
    ];
    const k8 = fakeK8();
    const { watches, store } = await connected(k8, rows);
    world.digest = 'e'.repeat(64);
    await watches.refresh();
    // The first watch's write back to the new hub fails once.
    const realFetch = world.fetch;
    let failing = true;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      if (failing && String(input).endsWith(`/v1/watches/${WATCH_ID}`)) throw new TypeError('socket hang up');
      return realFetch(input, init);
    }) as typeof fetch;
    await expect(watches.upgradeTemplate()).rejects.toMatchObject({ code: 'watch_restore_failed' });
    expect(world.generation).toBe(2);
    expect(world.events).not.toContain('resume 2');
    expect(world.sealed).toBe(true);
    expect(world.watches.has('b'.repeat(64))).toBe(true);
    expect(world.watches.has(WATCH_ID)).toBe(false);
    expect(((await store.read()) as ConnectedBinding)).toMatchObject({ generation: 2, restoring: [WATCH_ID] });
    expect(watches.view().watches.find(watch => watch.id === WATCH_ID)?.restoring).toBe(true);
    expect(watches.view().connection).toMatchObject({ generation: 2 });
    await watches.close();

    // After a restart the Host writes back only the missing watch; it does not switch again.
    failing = false;
    world.events.length = 0;
    const restarted = await service(k8);
    await vi.waitFor(async () => expect(((await store.read()) as ConnectedBinding).restoring).toBeUndefined());
    expect(world.watches.get(WATCH_ID)).toMatchObject({ version: 1, state: 'active' });
    expect(world.events.filter(event => !event.startsWith('commit') && !event.startsWith('ack'))).toEqual([`PUT watch ${WATCH_ID}`, 'resume 2']);
    expect(world.generation).toBe(2);
    // The store write resolves before the service adopts the binding, so the view can trail the store by a tick.
    await vi.waitFor(() => expect(restarted.watches.view().watches.every(watch => !watch.restoring)).toBe(true));
    await restarted.watches.close();
  });

  it('retries an unconfirmed resume after restart without rewriting the restored watches', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const k8 = fakeK8();
    const { watches, store } = await connected(k8, [row]);
    world.digest = 'e'.repeat(64);
    await watches.refresh();
    const realFetch = world.fetch;
    let loseResumeReceipt = true;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const response = await realFetch(input, init);
      if (loseResumeReceipt && String(input).endsWith('/v1/generation/resume')) throw new TypeError('socket hang up');
      return response;
    }) as typeof fetch;

    await expect(watches.upgradeTemplate()).rejects.toMatchObject({ code: 'watch_restore_failed' });
    expect(world.sealed).toBe(false);
    expect(await store.read()).toMatchObject({ generation: 2, restoring: [] });
    await watches.close();

    loseResumeReceipt = false;
    world.events.length = 0;
    const restarted = await service(k8);
    await vi.waitFor(async () => expect(((await store.read()) as ConnectedBinding).restoring).toBeUndefined());
    expect(world.events).toEqual(['resume 2']);
    await restarted.watches.close();
  });

  it('resumes the old generation when the deploy is refused, and finishes a switch whose receipt was lost', async () => {
    const { watches, store } = await connected();
    world.digest = 'e'.repeat(64);
    await watches.refresh();
    world.onDeploy = () => { throw new CloudflareCustodyError('cloudflare_unauthorized', 'Sign in with cf auth login first'); };
    await expect(watches.upgradeTemplate()).rejects.toMatchObject({ code: 'cloudflare_unauthorized' });
    expect(world.events).toContain('resume 1');
    expect(world.sealed).toBe(false);
    expect(world.generation).toBe(1);
    expect(((await store.read()) as ConnectedBinding).generation).toBe(1);

    // The upload lands but its answer is lost: the Host still names generation 1, the Worker serves 2.
    let lost = true;
    world.onDeploy = () => {
      if (lost) {
        lost = false;
        world.generation = 2; world.sealed = true; world.watches.clear(); world.inbox = [];
        throw new TypeError('socket hang up');
      }
    };
    await watches.upgradeTemplate();
    expect(world.generation).toBe(2);
    expect(world.events).toContain('resume 2');
    expect(world.sealed).toBe(false);
    expect(((await store.read()) as ConnectedBinding).generation).toBe(2);
    await watches.refresh();
    expect(watches.view().connection).toMatchObject({ state: 'connected', generation: 2 });
    await watches.close();
  });

  it('rotates the inbox key through cf: the old key is refused and the reader goes on with the new one', async () => {
    const { watches } = await connected();
    const before = ((await watchBindingStore(watchBindingFile(root)).read()) as ConnectedBinding).inboxKey;
    await watches.rotateInboxKey();
    const after = ((await watchBindingStore(watchBindingFile(root)).read()) as ConnectedBinding).inboxKey;
    expect(after).not.toBe(before);
    expect(world.inboxKeyHash).toBe(await hex(after));
    await watches.refresh();
    expect(watches.view().lastError).toBeNull();
    await watches.close();
  });

  it('disconnects: custody deletes the admin key, the Host deletes its record and inbox key, data secrets stay', async () => {
    const { watches, k8 } = await connected();
    await scoped().write(credentialEntry(`source:${DATA_SECRET}`), DATA_KEY);
    await watches.disconnect();
    await expect(readFile(watchBindingFile(root))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await scoped().read(ADMIN_KEY_ENTRY)).toBeUndefined();
    // The owner's data secret stays theirs for the next connection.
    expect(await scoped().read(credentialEntry(`source:${DATA_SECRET}`))).toEqual(expect.any(String));
    expect(watches.facts().connection).toBe('none');
    expect(k8.offers).toBeGreaterThan(1);
    await watches.close();
  });

  it('fills a new Worker from the plugin store when the owner connects again after a disconnect', async () => {
    const rows: Watch[] = [
      { id: WATCH_ID, botId: 'b', version: 3, config: CONFIG, state: 'active', createdAt: 1 },
      { id: 'b'.repeat(64), botId: 'b', version: 2, config: CONFIG, state: 'removed', createdAt: 2 },
    ];
    const { watches, store } = await connected(fakeK8(), rows);
    await watches.disconnect();
    // The owner deleted the old Worker; the new one starts with an empty hub.
    world.watches.clear();
    await watches.connect(ACCOUNT);
    expect(world.watches.get(WATCH_ID)).toMatchObject({ version: 3, state: 'active' });
    expect(world.watches.has('b'.repeat(64))).toBe(false);
    expect(((await store.read()) as ConnectedBinding).restoring).toBeUndefined();
    expect(watches.view().watches.every(watch => !watch.restoring)).toBe(true);
    await watches.close();
  });

  it('offers cloudflare_put_secret after a restart when custody still holds a data secret', async () => {
    const first = await connected();
    await scoped().write(credentialEntry(`source:${DATA_SECRET}`), DATA_KEY);
    await first.watches.close();
    const k8 = fakeK8();
    const { watches } = await service(k8);
    expect(cardsOf(watches).offer()).toMatchObject({
      names: expect.arrayContaining([CLOUDFLARE_PUT_SECRET]), draftChoices: { [CLOUDFLARE_PUT_SECRET]: { name: [DATA_SECRET] } },
    });
    // K8 built its offer before bind read the presence; bind asks it to rebuild.
    expect(k8.offers).toBeGreaterThan(0);
    await watches.close();
  });

  it('keeps a refused connect from leaving a record, so the owner can retry', async () => {
    world.onDeploy = () => { throw new CloudflareCustodyError('cloudflare_unauthorized', 'Sign in with cf auth login first'); };
    const { watches } = await service();
    await expect(watches.connect(ACCOUNT)).rejects.toMatchObject({ code: 'cloudflare_unauthorized' });
    expect(watches.view().connection).toEqual({ state: 'none' });
    expect(watches.view().lastError).toMatchObject({ code: 'cloudflare_unauthorized' });
    await watches.close();
  });

  it('keeps the binding id when the Worker was created but the connect failed after it, across a restart, and starts no second Worker', async () => {
    let createdScript = '';
    world.onDeploy = scriptName => {
      createdScript = scriptName;
      throw new CloudflareCustodyError('connect_incomplete', `Worker ${scriptName} was deployed, but writing its credentials failed`);
    };
    const first = await service();
    await expect(first.watches.connect(ACCOUNT)).rejects.toMatchObject({ code: 'connect_incomplete' });
    const uploads = () => world.events.filter(event => event.startsWith('cf deploy '));
    expect(uploads()).toHaveLength(1);
    expect(uploads()[0]).toBe(`cf deploy ${createdScript}`);
    expect(first.watches.view().connection).toEqual({ state: 'interrupted', accountId: ACCOUNT, scriptName: createdScript });
    expect(first.watches.view().lastError?.message).toContain(createdScript);
    await first.watches.close();

    // The Host restarts: the record still names the Worker the owner has to find, and a connect is refused.
    world.onDeploy = undefined;
    const second = await service();
    expect(second.watches.view().connection).toEqual({ state: 'interrupted', accountId: ACCOUNT, scriptName: createdScript });
    await expect(second.watches.connect(ACCOUNT)).rejects.toMatchObject({ code: 'watch_already_connected' });
    expect(uploads()).toHaveLength(1);

    // Once the owner deleted it, Disconnect clears the record and a new connect is a new binding.
    await second.watches.disconnect();
    expect(second.watches.view().connection).toEqual({ state: 'none' });
    await second.watches.connect(ACCOUNT);
    expect(uploads()).toHaveLength(2);
    expect(uploads()[1]).not.toBe(`cf deploy ${createdScript}`);
    await second.watches.close();
  });

  it('waits for a new Worker to stop answering 503 not_configured before restoring watches and starting the reader', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const k8 = fakeK8();
    world.hit(1);
    const realFetch = world.fetch;
    let notConfigured = 2;
    let statusCalls = 0;
    (world as { fetch: typeof fetch }).fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/status') statusCalls += 1;
      if (notConfigured > 0) {
        if (url.pathname === '/v1/status') notConfigured -= 1;
        return json({ error: 'not_configured', message: 'the Worker bindings, vars or secrets are missing' }, 503);
      }
      return realFetch(input, init);
    }) as typeof fetch;
    const { watches } = await service(k8, { seed: [row] });

    let settled = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const connecting = watches.connect(ACCOUNT).then(() => { settled = true; });
      while (vi.getTimerCount() === 0) await new Promise<void>(resolve => { setImmediate(() => resolve()); });
      expect(statusCalls).toBe(1);
      expect(settled).toBe(false);
      expect(world.watches.size).toBe(0);
      expect(k8.turns).toEqual([]);

      await vi.advanceTimersByTimeAsync(WORKER_READY_POLL_MS);
      expect(statusCalls).toBe(2);
      expect(settled).toBe(false);
      expect(world.watches.size).toBe(0);
      expect(k8.turns).toEqual([]);

      await vi.advanceTimersByTimeAsync(WORKER_READY_POLL_MS);
      await connecting;
    } finally {
      vi.useRealTimers();
    }
    expect(settled).toBe(true);
    expect(world.watches.get(WATCH_ID)).toMatchObject({ version: 1, state: 'active' });
    await vi.waitFor(() => expect(world.events).toContain('ack 1'));
    expect(k8.turns).toHaveLength(1);
    expect(watches.view().lastError).toBeNull();
    await watches.close();
  });

  it('reports worker_not_ready once, keeps the plugin watches to restore, and still finishes when a new Worker never becomes ready', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    let statusCalls = 0;
    (world as { fetch: typeof fetch }).fetch = (async (input: string | URL | Request) => {
      if (new URL(String(input)).pathname === '/v1/status') statusCalls += 1;
      return json({ error: 'not_configured', message: 'the Worker bindings, vars or secrets are missing' }, 503);
    }) as typeof fetch;
    const reported: Array<{ readonly code: string; readonly message: string; readonly at: number }> = [];
    let lastSeen: { readonly code: string; readonly message: string; readonly at: number } | null = null;
    let watches: WatchService | undefined;
    const made = await service(fakeK8(), {
      seed: [row],
      changed: () => {
        const err = watches?.view().lastError ?? null;
        if (err && err !== lastSeen) {
          lastSeen = err;
          reported.push(err);
        }
      },
    });
    watches = made.watches;

    let settled = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const connecting = watches.connect(ACCOUNT).then(() => { settled = true; });
      while (vi.getTimerCount() === 0) await new Promise<void>(resolve => { setImmediate(() => resolve()); });
      expect(statusCalls).toBe(1);
      expect(settled).toBe(false);
      expect(reported).toEqual([]);

      await vi.advanceTimersByTimeAsync(WORKER_READY_TIMEOUT_MS - WORKER_READY_POLL_MS);
      expect(settled).toBe(false);
      expect(reported).toEqual([]);

      await vi.advanceTimersByTimeAsync(WORKER_READY_POLL_MS);
      await connecting;
    } finally {
      vi.useRealTimers();
    }
    expect(settled).toBe(true);
    expect(statusCalls).toBeGreaterThanOrEqual(WORKER_READY_TIMEOUT_MS / WORKER_READY_POLL_MS + 1);
    expect(watches.view().connection).toMatchObject({ state: 'connected', generation: 1 });
    expect(watches.view().lastError).toMatchObject({ code: 'worker_not_ready' });
    expect(reported.map(error => error.code)).toEqual(['worker_not_ready']);
    expect(world.watches.size).toBe(0);
    expect(watches.view().watches.find(watch => watch.id === WATCH_ID)?.restoring).toBe(true);
    await watches.close();
  });

  it('survives an active watch whose source was removed, projects remaining valid usage, and populates upgradeImpact only on upgrade_needed', async () => {
    const removedSourceConfig: WatchConfig = {
      title: 'Legacy feed above 10',
      source: { id: 'removed-source', params: {} },
      condition: { op: 'gt', value: 10 },
      every: '5m',
      window: 'source',
      sustain: 1,
      cooldown: '1h',
    };
    const keyedConfig: WatchConfig = {
      title: 'Keyed quote above 50',
      source: { id: 'keyed', params: { symbol: 'AAPL' } },
      condition: { op: 'gt', value: 50 },
      every: '1h',
      window: 'source',
      sustain: 1,
      cooldown: '1h',
    };
    const removedId = 'c'.repeat(64);
    const keyedId = 'd'.repeat(64);
    const deletedId = 'e'.repeat(64);
    const rows: Watch[] = [
      { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 },
      { id: removedId, botId: 'b', version: 1, config: removedSourceConfig, state: 'active', createdAt: 2 },
      { id: keyedId, botId: 'b', version: 1, config: keyedConfig, state: 'paused', createdAt: 3 },
      { id: deletedId, botId: 'b', version: 1, config: removedSourceConfig, state: 'removed', createdAt: 4 },
    ];
    seedWatches(rows);
    const k8 = fakeK8();
    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store,
      dbPath: watchDbPath(),
      binding: await store.read(),
      template: TEMPLATE,
      catalog: CATALOG,
      custody,
      cf: () => fakeCf,
      changed: () => {},
      fetch: world.fetch,
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
      now: () => Date.parse('2026-12-04T12:00:00Z'),
    });
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    expect(watches.view().upgradeImpact).toBeNull();
    // Valid active watch (fx-rate, daily release = 1 check/day) still projects; removed-source watch does not throw.
    expect(watches.view().usage.projected.checksPerDay).toBe(1);

    await watches.connect(ACCOUNT);
    await vi.waitFor(() => expect(watches.facts().connection).toBe('connected'));
    expect(watches.view().upgradeImpact).toBeNull();
    expect(watches.view().usage.projected.checksPerDay).toBe(1);

    // Switch Worker digest to trigger upgrade_needed; upgradeImpact reflects non-removed watches.
    world.digest = 'f'.repeat(64);
    await watches.refresh();
    const view = watches.view();
    expect(view.connection).toMatchObject({ state: 'upgrade_needed' });
    expect(view.usage.projected.checksPerDay).toBe(1);
    expect(view.upgradeImpact).toEqual({
      totalWatches: 3,
      affectedCount: 2,
      breakingCount: 1,
      actionRequiredCount: 1,
      recoveredCount: 0,
      items: [
        {
          watchId: removedId,
          title: removedSourceConfig.title,
          sourceId: 'removed-source',
          state: 'active',
          severity: 'breaking',
          reasons: ['source_removed'],
          configMessage: expect.any(String),
          missingSecrets: [],
          pendingSecrets: [],
        },
        {
          watchId: keyedId,
          title: keyedConfig.title,
          sourceId: 'keyed',
          state: 'paused',
          severity: 'action_required',
          reasons: ['secret_missing'],
          missingSecrets: [DATA_SECRET],
          pendingSecrets: [],
        },
      ],
    });
    await watches.close();
  });

  it('exposes signed_vendor_push endpoint URLs, optional rotation secrets, and deleteSecret through custody (ADR-063 D2.3)', async () => {
    const pushCatalog = [...CATALOG, PUSH_SOURCE];
    const managedSecrets = [...new Set(pushCatalog.flatMap(watchManagedSecrets))];
    const pushCustody: AskCustody = async request => {
      const checked = parseCloudflareCustodyRequest(JSON.parse(JSON.stringify(request)));
      requests.push(checked);
      return runCloudflareCustody(checked, {
        secrets: scoped(), template: TEMPLATE, sourceSecrets: managedSecrets, cf: world.cf, fetch: world.fetch,
      }) as never;
    };
    const pushConfig: WatchConfig = {
      title: 'Vendor payout above 500',
      source: { id: 'vendor-hook', params: { account: 'acct_1' } },
      condition: { op: 'gt', value: 500 },
      sustain: 1,
      cooldown: '1h',
    };
    seedWatches([{ id: WATCH_ID, botId: 'b', version: 1, config: pushConfig, state: 'active', createdAt: 1 }]);
    const k8 = fakeK8();
    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: pushCatalog, custody: pushCustody,
      cf: () => fakeCf, changed: () => {}, fetch: world.fetch, openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    expect(watches.view().pushEndpoints).toEqual([]);
    expect(watches.view().usage.projected.pushWatchCount).toBe(1);

    await watches.connect(ACCOUNT);
    expect(watches.view().pushEndpoints).toEqual([{
      sourceId: 'vendor-hook',
      label: 'Vendor hook',
      vendor: 'acme',
      url: `https://byok-watch-${world.bindingId}.acme.workers.dev/v1/push/vendor-hook`,
    }]);
    expect(watches.view().secrets).toEqual([
      { name: DATA_SECRET, state: 'missing' },
      { name: PUSH_SECRET, state: 'missing' },
      { name: PUSH_SECRET_OLD, state: 'missing', optional: true },
    ]);

    await scoped().write(credentialEntry(`source:${PUSH_SECRET_OLD}`), 'retired-secret-value');
    await watches.credentialsChanged();
    await watches.putSecret(PUSH_SECRET_OLD);
    expect(world.workerSecrets.get(PUSH_SECRET_OLD)).toBe('retired-secret-value');
    expect(watches.facts().secrets[PUSH_SECRET_OLD]).toBe('in_worker');

    await watches.deleteSecret(PUSH_SECRET_OLD);
    expect(world.workerSecrets.has(PUSH_SECRET_OLD)).toBe(false);
    expect(await scoped().read(credentialEntry(`source:${PUSH_SECRET_OLD}`))).toBeUndefined();
    expect(watches.facts().secrets[PUSH_SECRET_OLD]).toBe('missing');
    await watches.close();
  });

  it('upgrades an existing Worker once, advances the generation, and resumes watches when cf deploy exits 0 without printing a URL', async () => {
    const cfDir = path.join(root, 'upgrade-no-url-cf');
    await mkdir(cfDir, { recursive: true });
    const stateFile = path.join(cfDir, 'state.json');
    const cfCmd = await createFakeCf(cfDir, stateFile, { initialSignedIn: true, emitDeployUrl: true });
    const cliRunner = createCloudflareCliRunner(cfCmd);
    const deployLogPath = path.join(cfDir, 'deploy-log.jsonl');
    const secretLogPath = path.join(cfDir, 'secret-log.jsonl');
    let appliedDeploys = 0;
    let appliedSecrets = 0;

    type DeployEntry = {
      args: string[];
      workerConfig: {
        name: string;
        env: Record<string, { type: string; value?: string; worker?: string; exportName?: string }>;
        exports: Record<string, { type: string; storage?: string }>;
      };
    };
    const readJsonl = async <T>(file: string): Promise<T[]> => {
      const raw = await readFile(file, 'utf8').catch(() => '');
      return raw.trim() ? raw.trim().split('\n').map(line => JSON.parse(line) as T) : [];
    };
    const syncFakeCfToWorld = async () => {
      const deploys = await readJsonl<DeployEntry>(deployLogPath);
      for (; appliedDeploys < deploys.length; appliedDeploys += 1) {
        const cfg = deploys[appliedDeploys]!.workerConfig;
        const bindingId = cfg.env.BYOK_WATCH_BINDING_ID?.value ?? '';
        const generation = Number(cfg.env.BYOK_WATCH_GENERATION?.value ?? '1');
        const digest = cfg.env.BYOK_WATCH_TEMPLATE_DIGEST?.value ?? '';
        world.bindingId = bindingId;
        if (generation !== world.generation) {
          world.generation = generation;
          world.sealed = generation > 1;
          world.watches.clear();
          world.inbox = [];
        }
        world.digest = digest;
      }
      const secretOps = await readJsonl<{ args: string[]; body: string }>(secretLogPath);
      for (; appliedSecrets < secretOps.length; appliedSecrets += 1) {
        const op = secretOps[appliedSecrets]!;
        if (op.args[2] === 'update') {
          const name = op.args[3]!;
          if (name === 'BYOK_WATCH_INBOX_KEY_SHA256') world.inboxKeyHash = op.body;
          else if (name === 'BYOK_WATCH_ADMIN_KEY_SHA256') world.adminKeyHash = op.body;
          else world.workerSecrets.set(name, op.body);
        }
      }
    };

    const syncedFetch: typeof fetch = async (input, init) => {
      await syncFakeCfToWorld();
      return world.fetch(input, init);
    };
    const cliCustody: AskCustody = async request => {
      const checked = parseCloudflareCustodyRequest(JSON.parse(JSON.stringify(request)));
      requests.push(checked);
      return runCloudflareCustody(checked, {
        secrets: scoped(), template: TEMPLATE, sourceSecrets: [DATA_SECRET], cf: cliRunner, fetch: syncedFetch,
      }) as never;
    };

    const row: Watch = { id: WATCH_ID, botId: 'b', version: 2, config: CONFIG, state: 'active', createdAt: 1 };
    seedWatches([row]);
    const k8 = fakeK8();
    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody: cliCustody,
      cf: () => cfCmd, changed: () => {}, fetch: syncedFetch,
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);

    await watches.connect(ACCOUNT);
    await syncFakeCfToWorld();
    const initialBinding = (await store.read()) as ConnectedBinding;
    expect(initialBinding).toMatchObject({ state: 'connected', generation: 1 });
    const verifiedUrl = initialBinding.url;

    // Trigger upgrade_needed, then configure fake cf to exit 0 without printing a URL on upgrade.
    world.digest = 'e'.repeat(64);
    await watches.refresh();
    expect(watches.view().connection).toMatchObject({ state: 'upgrade_needed', generation: 1, url: verifiedUrl });
    await writeFile(stateFile, JSON.stringify({ signedIn: true, emitDeployUrl: false }), 'utf8');
    world.events.length = 0;

    await watches.upgradeTemplate();
    await syncFakeCfToWorld();

    const deploys = await readJsonl<DeployEntry>(deployLogPath);
    expect(deploys).toHaveLength(2);
    expect(deploys[1]!.args).toEqual(['deploy', '--prebuilt']);
    expect(deploys[1]!.workerConfig.env.BYOK_WATCH_GENERATION).toEqual({ type: 'text', value: '2' });
    expect(deploys[1]!.workerConfig.exports).toEqual({ WatchHub: { type: 'durable-object', storage: 'sqlite' } });

    const upgradedBinding = (await store.read()) as ConnectedBinding;
    expect(upgradedBinding).toMatchObject({ state: 'connected', url: verifiedUrl, generation: 2 });
    expect(upgradedBinding.restoring).toBeUndefined();
    expect(world.generation).toBe(2);
    expect(world.sealed).toBe(false);
    expect(world.watches.get(WATCH_ID)).toMatchObject({ version: 2, state: 'active' });
    expect(world.events).toEqual(['seal 1', 'seal 1', `PUT watch ${WATCH_ID}`, 'resume 2']);

    await watches.refresh();
    expect(watches.view().connection).toMatchObject({ state: 'connected', generation: 2, url: verifiedUrl });
    await watches.close();
  });

  it('offers a Bot only its own watches, lists only them, and nothing without Cloudflare', async () => {
    const otherId = 'b'.repeat(64);
    const { watches } = await connected(fakeK8(), [
      { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 },
      { id: otherId, botId: 'other', version: 1, config: { ...CONFIG, title: 'Other Bot watch' }, state: 'active', createdAt: 2 },
    ], { enabledBots: ['b', 'other', 'new'] });

    expect(cardsOf(watches, 'disabled').offer()).toEqual({ names: [], draftChoices: {} });
    expect(cardsOf(watches, 'new').offer()).toEqual({ names: ['watch_create'], draftChoices: {} });
    const own = (id: string) => ({
      names: ['watch_create', 'watch_update', 'watch_pause', 'watch_resume', 'watch_remove'],
      draftChoices: { watch_update: { watchId: [id] }, watch_pause: { watchId: [id] }, watch_resume: { watchId: [id] }, watch_remove: { watchId: [id] } },
    });
    expect(cardsOf(watches, 'b').offer()).toEqual(own(WATCH_ID));
    expect(cardsOf(watches, 'other').offer()).toEqual(own(otherId));

    const ask = async (assertion: string, args: object = {}) => {
      const callers: TaskCallers = {
        running: async () => null,
        verify: async ({ assertion: bot }) => {
          if (bot === 'forged') throw new HostMcpTaskAssertionError('assertion_invalid', 'forged');
          if (bot === 'other-task') throw new HostMcpTaskAssertionError('toolset_not_offered', 'not offered');
          return { taskId: 'task', agent: { agentId: String(bot), profileRevision: 'r' }, caller: bot === 'ended' ? null : testCaller(String(bot), 'turn') };
        },
      };
      const route = lateWatchRoute();
      const request = () => new Request(`http://127.0.0.1${WATCH_LIST_ROUTE}`, { method: 'POST', body: JSON.stringify({ assertion, arguments: args }) });
      expect(route.matches(request())).toBe(true);
      expect((await route.handle(request())).status).toBe(503);
      route.bind(watches.listHandler(callers));
      const response = await route.handle(request());
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    expect(await ask('b')).toMatchObject({ status: 200, body: { ok: true, value: { connection: 'connected', watches: [{ id: WATCH_ID }] } } });
    expect(await ask('other')).toMatchObject({ body: { ok: true, value: { watches: [{ id: otherId }] } } });
    expect(await ask('disabled')).toMatchObject({ body: { ok: false, failure: { error: 'connector_off' } } });
    expect(await ask('ended')).toMatchObject({ body: { ok: false, failure: { error: 'task_inactive' } } });
    expect(await ask('other-task')).toMatchObject({ body: { ok: false, failure: { error: 'task_inactive' } } });
    expect(await ask('b', { all: true })).toMatchObject({ body: { ok: false, failure: { error: 'invalid_arguments' } } });
    expect(await ask('forged')).toEqual({ status: 401, body: { error: 'unauthorized' } });
    await watches.close();
  });

  it('starts a turn of the Bot for a hit, also when the Bot only suggests, and only one for the same hit', async () => {
    const stage = await BotsStage.open();
    try {
      const bot = await stage.bot('writer', {}, 'observe');
      const picture = await stage.board().current();
      const port = watchPort({ host: stage.host, roster: stage.bots.roster, turnLog: stage.turnLog, picture: () => picture });
      const hit = { botId: bot, key: 'hit-1', request: 'The euro rose', authority: 'outside' } as const;
      const turn = await port.startBotTurn(hit);
      expect(await port.startBotTurn(hit)).toBe(turn);
      expect(port.isTurnOpen(turn)).toBe(true);
      expect((await stage.running(mainThread(bot))).offer.instruction).toContain('The euro rose');
      expect((await stage.finish(mainThread(bot))).turn.id).toBe(turn);
      expect((await stage.state(mainThread(bot))).running).toBeNull();
      expect(port.isTurnOpen(turn)).toBe(false);

      // The Host has the turn, but the watches could not write that down, so they send the hit again.
      expect(await port.startBotTurn(hit)).toBe(turn);
      expect(port.isTurnOpen(turn)).toBe(false);
      const next = await port.startBotTurn({ ...hit, key: 'hit-2', request: 'The euro fell' });
      expect(port.isTurnOpen(next)).toBe(true);
      expect((await stage.running(mainThread(bot))).offer.instruction).toContain('The euro fell');
    } finally {
      await stage.dispose();
    }
  });

  it('gives a Bot actions that a turn can use', async () => {
    const { watches } = await connected(fakeK8(), [{ id: WATCH_ID, botId: 'writer', version: 1, config: CONFIG, state: 'active', createdAt: 1 }], { enabledBots: ['writer'] });
    await scoped().write(credentialEntry(`source:${DATA_SECRET}`), DATA_KEY);
    await watches.credentialsChanged();
    const stage = await BotsStage.open(deps => [watches.actions(deps)]);
    try {
      const bot = await stage.bot('writer');
      const work = await stage.thread('work', null, bot);
      await stage.say(work, 'Tell me when the euro rises');
      const offer = JSON.stringify((await stage.running(work)).offer);
      for (const name of [...watches.standingRuleActions(), CLOUDFLARE_PUT_SECRET, WATCH_ID, DATA_SECRET]) expect(offer).toContain(name);
    } finally {
      await stage.dispose();
      await watches.close();
    }
  });

  it('reads the source once for an open card, shows the value, and makes no watch when the source says nothing', async () => {
    const realFetch = world.fetch;
    let failDryRun = false;
    let reads = 0;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      if (new URL(String(input)).pathname === '/v1/dry-run') {
        reads += 1;
        if (failDryRun) return json({ ok: false, code: 'source_http_error', message: 'Upstream 503' });
      }
      return realFetch(input, init);
    }) as typeof fetch;
    let changes = 0;
    const { watches } = await service(fakeK8(), { changed: () => { changes += 1; } });
    await watches.connect(ACCOUNT);
    const cards = cardsOf(watches);
    const draft = { config: CONFIG };

    expect(cards.face('read-ok', 'watch_create', draft)).toEqual({
      subject: { kind: 'watch', action: 'watch_create', watchId: newWatchId('read-ok'), config: CONFIG, source: expect.objectContaining({ unit: expect.any(String) }) },
      undoability: 'unknown',
    });
    const before = changes;
    await vi.waitFor(() => expect(cards.face('read-ok', 'watch_create', draft)).toMatchObject({ subject: { preview: { value: 1.21, satisfied: true } } }));
    expect(changes).toBeGreaterThan(before);
    expect(await cards.run('read-ok', 'watch_create', draft)).toMatchObject({ kind: 'done' });
    expect(reads).toBe(1);

    failDryRun = true;
    cards.face('read-fails', 'watch_create', draft);
    await vi.waitFor(() => expect(watches.watchStore.watchCheckByCard('read-fails')?.status).toBe('failed'));
    expect(cards.face('read-fails', 'watch_create', draft)).not.toHaveProperty('subject.preview');
    expect(reads).toBe(2);
    const puts = world.events.filter(event => event.startsWith('PUT')).length;
    expect(await cards.run('read-fails', 'watch_create', draft)).toMatchObject({ kind: 'not_done', why: 'watch_test_failed: The test read of the data source did not work (source_http_error).' });
    expect(world.events.filter(event => event.startsWith('PUT'))).toHaveLength(puts);
    await watches.close();
  });

  it('reads and sends nothing for a Bot from the moment that the owner turned its Cloudflare off', async () => {
    const enabledBots = ['b'];
    const { watches } = await connected(fakeK8(), [{ id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 }], { enabledBots });
    await scoped().write(credentialEntry(`source:${DATA_SECRET}`), DATA_KEY);
    await watches.credentialsChanged();
    const cards = cardsOf(watches);
    const realFetch = world.fetch;
    const asked: string[] = [];
    let onStatus = () => {};
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const { pathname } = new URL(String(input));
      asked.push(pathname);
      if (pathname === '/v1/status') onStatus();
      return realFetch(input, init);
    }) as typeof fetch;

    // While the read of an open card is on its way, and then while a run reads the source.
    onStatus = () => { enabledBots.length = 0; };
    cards.face('open', 'watch_create', { config: CONFIG });
    await vi.waitFor(() => expect(watches.watchStore.watchCheckByCard('open')).toMatchObject({ status: 'failed', errorCode: 'watch_not_enabled' }));
    let reads = 0;
    onStatus = () => { reads += 1; if (reads === 2) enabledBots.length = 0; };
    enabledBots.push('b');
    expect(await cards.run('run', 'watch_create', { config: CONFIG })).toMatchObject({ kind: 'not_done', why: expect.stringMatching(/^watch_not_enabled: /) });
    expect(asked).toEqual(['/v1/status', '/v1/status', '/v1/status']);

    // From now on nothing is asked at all.
    asked.length = 0;
    const before = world.events.length;
    cards.face('late', 'watch_create', { config: CONFIG });
    expect(watches.watchStore.watchCheckByCard('late')).toBeUndefined();
    expect(cards.check('watch_pause', { watchId: WATCH_ID })).toMatch(/^watch_not_enabled/);
    for (const [name, draft] of [['watch_create', { config: CONFIG }], ['watch_pause', { watchId: WATCH_ID }], [CLOUDFLARE_PUT_SECRET, { name: DATA_SECRET }]] as const) {
      expect(await cards.run(`off-${name}`, name, draft)).toMatchObject({ kind: 'not_done', why: expect.stringMatching(/^watch_not_enabled: /) });
    }
    expect(asked).toEqual([]);
    expect(world.events).toHaveLength(before);
    await watches.close();
  });

  it('ends the read of an open card when it closes, and asks nothing after it', async () => {
    const { watches } = await connected();
    const realFetch = world.fetch;
    const asked: string[] = [];
    const entered = Promise.withResolvers<void>();
    const answers = Promise.withResolvers<void>();
    let isOver = false;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      asked.push(new URL(String(input)).pathname);
      entered.resolve();
      const stopped = new Promise<never>((_, reject) => {
        init?.signal?.addEventListener('abort', () => setTimeout(() => { isOver = true; reject(new Error('aborted')); }, 50));
      });
      await Promise.race([answers.promise, stopped]);
      return realFetch(input, init);
    }) as typeof fetch;
    const reads = vi.spyOn(watches.watchStore, 'watchCheckByCard');
    cardsOf(watches).face('open', 'watch_create', { config: CONFIG });
    await entered.promise;
    reads.mockClear();
    await watches.close();
    expect(isOver).toBe(true);
    answers.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(asked).toEqual(['/v1/status']);
    expect(reads).not.toHaveBeenCalled();
  });

  it('finishes a change that is on its way when it closes, and begins nothing after it', async () => {
    const entered = Promise.withResolvers<void>();
    const arrives = Promise.withResolvers<void>();
    const { watches } = await connected();
    const realFetch = world.fetch;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      if (init?.method === 'PUT') {
        entered.resolve();
        await arrives.promise;
      }
      return realFetch(input, init);
    }) as typeof fetch;
    const ran = cardsOf(watches).run('late', 'watch_create', { config: CONFIG });
    await entered.promise;
    const closed = watches.close();
    const refresh = vi.spyOn(watches, 'refresh');
    arrives.resolve();
    expect(await ran).toMatchObject({ kind: 'done' });
    await closed;
    expect(refresh).not.toHaveBeenCalled();
  });

  it('serializes concurrent watch_create cards so BOT_WATCH_MAX = 8 cannot be bypassed', async () => {
    const existing: Watch[] = Array.from({ length: 7 }, (_, i) => ({
      id: String(i + 1).repeat(64).slice(0, 64),
      botId: 'b',
      version: 1,
      config: { ...CONFIG, title: `Watch ${i + 1}` },
      state: 'active',
      createdAt: i + 1,
    }));
    const { watches } = await connected(fakeK8(), existing);
    const realFetch = world.fetch;
    let firstPutStarted!: () => void;
    let releaseFirstPut!: () => void;
    const waitStarted = new Promise<void>(resolve => { firstPutStarted = resolve; });
    const holdFirstPut = new Promise<void>(resolve => { releaseFirstPut = resolve; });
    let holdOnce = true;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      if (holdOnce && init?.method === 'PUT' && new URL(String(input)).pathname.startsWith('/v1/watches/')) {
        holdOnce = false;
        firstPutStarted();
        await holdFirstPut;
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const { settled, start } = runner(watches);
    start('card-8', 'watch_create', { config: { ...CONFIG, title: 'Watch 8' } });
    await waitStarted;
    start('card-9', 'watch_create', { config: { ...CONFIG, title: 'Watch 9' } });
    releaseFirstPut();

    await vi.waitFor(() => expect(settled.size).toBe(2));
    expect(settled.get('card-8')).toMatchObject({ kind: 'done', receipt: expect.stringContaining(newWatchId('card-8')) });
    expect(settled.get('card-9')).toEqual({ kind: 'not_done', why: 'watch_limit: This Bot has 8 watches already. Remove one first.' });
    expect(watches.liveWatches('b')).toHaveLength(8);
    expect(world.watches.size).toBe(8);
    await watches.close();
  });

  it('re-drains stranded local pending hits during refresh() after a transient recover() failure on bind()', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const initial = await connected(fakeK8(), [row]);
    const binding = (await initial.store.read()) as ConnectedBinding;
    // Persist an uncommitted hit locally while the Worker inbox stays empty (simulating crash before turn commit).
    initial.watches.watchStore.recordInboxPage(binding.bindingId, [{
      generation: 1,
      seq: 1,
      watchId: WATCH_ID,
      version: 1,
      checkedAt: 1_764_850_000_000,
      asOf: 1_764_806_400_000,
      value: 1.21,
      previous: 1.19,
    }], { catalog: CATALOG, isBotActive: () => true, now: 1_764_850_000_000 });
    expect(initial.watches.watchStore.pendingTurnGroups()).toHaveLength(1);
    await initial.watches.close();

    // Restart with a transient startBotTurn error during bind() recovery, then succeed on refresh().
    const k8 = fakeK8();
    const realStart = k8.startBotTurn;
    let failOnce = true;
    k8.startBotTurn = async input => {
      if (failOnce) {
        failOnce = false;
        throw new Error('transient_ledger_busy');
      }
      return realStart(input);
    };
    const restarted = await service(k8);
    expect(k8.turns).toHaveLength(0);
    expect(restarted.watches.watchStore.pendingTurnGroups()).toHaveLength(1);
    expect(restarted.watches.view().lastError?.message).toContain('transient_ledger_busy');

    await restarted.watches.refresh();
    expect(k8.turns).toHaveLength(1);
    expect(restarted.watches.watchStore.pendingTurnGroups()).toHaveLength(0);
    await restarted.watches.close();
  });

  it('coordinates concurrent inbox hits with delayed watch_create and watch_update custody writes so hits are never dropped as unknown_watch or superseded (R2)', async () => {
    const k8 = fakeK8();
    const doorbellListeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
    const ringDoorbell = (latestSeq: number) => {
      for (const fn of doorbellListeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ latestSeq }) });
      }
    };
    const realFetch = world.fetch;
    let holdWatchId: string | undefined;
    let holdVersion = 0;
    let holdSeq = 0;
    let putEntered!: () => void;
    let releasePut!: () => void;
    let putWaiting: Promise<void> | undefined;
    let putGate: Promise<void> | undefined;
    const armHold = (watchId: string, version: number, seq: number) => {
      holdWatchId = watchId;
      holdVersion = version;
      holdSeq = seq;
      putWaiting = new Promise<void>(resolve => { putEntered = resolve; });
      putGate = new Promise<void>(resolve => { releasePut = resolve; });
    };
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (holdWatchId && init?.method === 'PUT' && url.pathname === `/v1/watches/${holdWatchId}`) {
        const targetId = holdWatchId;
        const version = holdVersion;
        const seq = holdSeq;
        holdWatchId = undefined;
        // Worker commits the watch write and immediately fires a hit + doorbell BEFORE returning the HTTP response!
        const response = await realFetch(input, init);
        world.hit(seq, targetId, version);
        ringDoorbell(seq);
        putEntered();
        await putGate;
        return response;
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({
        addEventListener: (type, listener) => {
          const list = doorbellListeners.get(type) ?? [];
          list.push(listener as (event: { data?: unknown }) => void);
          doorbellListeners.set(type, list);
        },
        close: () => { doorbellListeners.clear(); },
      }),
    });
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    await watches.connect(ACCOUNT);

    const { settled, start } = runner(watches);

    // 1. Delayed watch_create: hit seq 1 arrives while custody PUT is still in flight.
    const createdId = newWatchId('r2-create');
    armHold(createdId, 1, 1);
    start('r2-create', 'watch_create', { config: CONFIG });
    await putWaiting;
    // Allow inbox GET to run and hit the config-write gate; verify Worker is NOT acked and hit is NOT dropped yet.
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(world.events).not.toContain('ack 1');
    expect(watches.watchStore.hits(createdId)).toEqual([]);

    releasePut();
    await vi.waitFor(() => expect(settled.has('r2-create')).toBe(true));
    await vi.waitFor(() => expect(world.events).toContain('ack 1'));
    expect(k8.turns).toHaveLength(1);
    expect(watches.watchStore.hits(createdId)).toMatchObject([{ seq: 1, version: 1, disposition: 'turn', turnCommitted: true }]);

    // 2. Delayed watch_update: v2 hit seq 2 arrives while custody PUT is still in flight.
    armHold(createdId, 2, 2);
    const updatedConfig: WatchConfig = { ...CONFIG, title: 'EUR/USD above 1.25', condition: { op: 'gt', value: 1.25 } };
    start('r2-update', 'watch_update', { watchId: createdId, config: updatedConfig });
    await putWaiting;
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(world.events).not.toContain('ack 2');
    expect(watches.watchStore.hits(createdId)).toHaveLength(1);

    releasePut();
    await vi.waitFor(() => expect(settled.has('r2-update')).toBe(true));
    await vi.waitFor(() => expect(world.events).toContain('ack 2'));
    expect(k8.turns).toHaveLength(2);
    expect(watches.watchStore.hits(createdId)).toMatchObject([
      { seq: 1, version: 1, disposition: 'turn', turnCommitted: true },
      { seq: 2, version: 2, disposition: 'turn', turnCommitted: true },
    ]);
    await watches.close();
  });

  it('persists watch_pending_writes across lost custody receipts (watch_create & watch_update) and restart so hits wait unacked instead of dropping as unknown_watch/superseded (F2)', async () => {
    const k8 = fakeK8();
    const doorbellListeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
    const ringDoorbell = (latestSeq: number) => {
      for (const fn of doorbellListeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ latestSeq }) });
      }
    };
    const realFetch = world.fetch;
    let dropPutTarget: { watchId: string; version: number; seq: number } | undefined;
    let refusePutTarget: string | undefined;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (refusePutTarget && init?.method === 'PUT' && url.pathname === `/v1/watches/${refusePutTarget}`) {
        refusePutTarget = undefined;
        return new Response(JSON.stringify({ error: 'bad_request', message: 'invalid watch config' }), {
          status: 400, headers: { 'content-type': 'application/json' },
        });
      }
      if (dropPutTarget && init?.method === 'PUT' && url.pathname === `/v1/watches/${dropPutTarget.watchId}`) {
        const target = dropPutTarget;
        dropPutTarget = undefined;
        // Worker applies PUT and immediately fires a hit, then the HTTP response is lost before reaching Host!
        await realFetch(input, init);
        world.hit(target.seq, target.watchId, target.version);
        throw new TypeError('socket hang up');
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const makeSvc = async () => {
      const store = watchBindingStore(watchBindingFile(root));
      return WatchService.create({
        store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
        changed: () => {}, fetch: (input, init) => world.fetch(input, init),
        openDoorbell: () => ({
          addEventListener: (type, listener) => {
            const list = doorbellListeners.get(type) ?? [];
            list.push(listener as (event: { data?: unknown }) => void);
            doorbellListeners.set(type, list);
          },
          close: () => { doorbellListeners.clear(); },
        }),
      });
    };

    const watches1 = await makeSvc();
    await watches1.prepare({ enabledBots: () => ['b'] });
    await watches1.bind(k8);
    await watches1.connect(ACCOUNT);

    const { settled, start: start1 } = runner(watches1);

    // 1. Definite Worker refusal clears watch_pending_writes immediately (no stuck awaiting_write).
    const refusedId = newWatchId('f2-refused');
    refusePutTarget = refusedId;
    start1('f2-refused', 'watch_create', { config: CONFIG });
    await vi.waitFor(() => expect(settled.has('f2-refused')).toBe(true));
    expect(watches1.watchStore.pendingWrite(refusedId)).toBeUndefined();

    // 2. Lost watch_create receipt: Worker applied watch + hit seq 1 arrives while receipt is missing.
    const createdId = newWatchId('f2-create');
    dropPutTarget = { watchId: createdId, version: 1, seq: 1 };
    start1('f2-create', 'watch_create', { config: CONFIG });
    await vi.waitFor(() => expect(settled.has('f2-create')).toBe(true));
    expect(settled.get('f2-refused')).toMatchObject({ kind: 'not_done' });
    expect(settled.get('f2-create')).toEqual({ kind: 'unknown', why: 'the Worker gave no answer: worker_unreachable' });
    expect(watches1.watchStore.pendingWrite(createdId)).toMatchObject({ watchId: createdId, version: 1, targetState: 'active' });
    expect(watches1.watchStore.watch(createdId)).toBeUndefined();

    // Ring doorbell -> reader fetches seq 1 -> stored as 'awaiting_write' (turnCommitted=false), NOT acked on Worker!
    ringDoorbell(1);
    await vi.waitFor(() => expect(watches1.watchStore.hits(createdId)).toHaveLength(1));
    expect(watches1.watchStore.hits(createdId)[0]).toMatchObject({ seq: 1, disposition: 'awaiting_write', turnCommitted: false });
    expect(world.events).not.toContain('ack 1');
    expect(k8.turns).toHaveLength(0);

    // Full restart: prepare() + bind() probes /v1/status -> reconciles pendingWrite -> commits watch_settings + delivers Turn + acks Worker!
    await watches1.close();
    const watches2 = await makeSvc();
    await watches2.prepare({ enabledBots: () => ['b'] });
    await watches2.bind(k8);
    await vi.waitFor(() => expect(world.events).toContain('ack 1'));
    expect(watches2.watchStore.pendingWrite(createdId)).toBeUndefined();
    expect(watches2.watchStore.watch(createdId)).toMatchObject({ id: createdId, version: 1, state: 'active' });
    expect(k8.turns).toHaveLength(1);
    expect(watches2.watchStore.hits(createdId)[0]).toMatchObject({ seq: 1, disposition: 'turn', turnCommitted: true });

    // 3. Lost watch_update receipt (v1 -> v2): Worker applies v2 + fires v2 hit seq 2.
    const { settled: settled2, start: start2 } = runner(watches2);
    const updatedConfig: WatchConfig = { ...CONFIG, title: 'EUR/USD above 1.25', condition: { op: 'gt', value: 1.25 } };
    dropPutTarget = { watchId: createdId, version: 2, seq: 2 };
    start2('f2-update', 'watch_update', { watchId: createdId, config: updatedConfig });
    await vi.waitFor(() => expect(settled2.has('f2-update')).toBe(true));
    expect(watches2.watchStore.pendingWrite(createdId)).toMatchObject({ watchId: createdId, version: 2, targetState: 'active' });

    ringDoorbell(2);
    await vi.waitFor(() => expect(watches2.watchStore.hits(createdId)).toHaveLength(2));
    expect(watches2.watchStore.hits(createdId)[1]).toMatchObject({ seq: 2, version: 2, disposition: 'awaiting_write', turnCommitted: false });
    expect(world.events).not.toContain('ack 2');
    expect(k8.turns).toHaveLength(1);

    // Refresh probes /v1/status -> reconciles v2 -> promotes seq 2 -> delivers Turn #2 -> acks Worker!
    await watches2.refresh();
    await vi.waitFor(() => expect(world.events).toContain('ack 2'));
    expect(watches2.watchStore.watch(createdId)).toMatchObject({ id: createdId, version: 2, state: 'active' });
    expect(k8.turns).toHaveLength(2);
    expect(watches2.watchStore.hits(createdId)[1]).toMatchObject({ seq: 2, version: 2, disposition: 'turn', turnCommitted: true });
    await watches2.close();
  });

  it('auto-reconciles lost custody receipts in a live session with backoff retry (no restart/refresh) and unblocks Worker acks for all watches (#469 P1)', async () => {
    const k8 = fakeK8();
    const otherWatch: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const doorbellListeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
    const ringDoorbell = (latestSeq: number) => {
      for (const fn of doorbellListeners.get('message') ?? []) fn({ data: JSON.stringify({ latestSeq }) });
    };
    const realFetch = world.fetch;
    const createdId = newWatchId('live-reconcile-create');
    let dropPut = true;
    let statusFailuresRemaining = 0;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (dropPut && init?.method === 'PUT' && url.pathname === `/v1/watches/${createdId}`) {
        dropPut = false;
        await realFetch(input, init);
        // Hit seq 1 for the new watch (awaiting_write) + hit seq 2 for the other active watch.
        world.hit(1, createdId, 1);
        world.hit(2, WATCH_ID, 1);
        statusFailuresRemaining = 1; // First background /v1/status retry fails transiently to prove backoff retry!
        throw new TypeError('socket hang up');
      }
      if (statusFailuresRemaining > 0 && url.pathname === '/v1/status') {
        statusFailuresRemaining -= 1;
        throw new TypeError('transient status failure');
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      reconcileBackoffMs: 120, changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({
        addEventListener: (type, listener) => {
          const list = doorbellListeners.get(type) ?? [];
          list.push(listener as (event: { data?: unknown }) => void);
          doorbellListeners.set(type, list);
        },
        close: () => { doorbellListeners.clear(); },
      }),
    });
    watches.watchStore.applyWatchWrite(otherWatch.botId, { watchId: otherWatch.id, version: 1, config: otherWatch.config, state: 'active' }, 1);
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    await watches.connect(ACCOUNT);

    const { settled, start } = runner(watches);

    start('live-reconcile-create', 'watch_create', { config: CONFIG });
    await vi.waitFor(() => expect(settled.has('live-reconcile-create')).toBe(true));
    ringDoorbell(2);

    // Without any manual refresh() or restart, background reconciliation retries past the transient status error,
    // commits createdId, delivers both Turns, and advances Worker ack through seq 2!
    await vi.waitFor(() => expect(world.events).toContain('ack 2'), { timeout: 5_000 });
    expect(watches.watchStore.pendingWrites()).toEqual([]);
    expect(watches.watchStore.watch(createdId)).toMatchObject({ id: createdId, version: 1, state: 'active' });
    expect(k8.turns).toHaveLength(2);
    expect(watches.watchStore.hits().map(h => [h.seq, h.disposition, h.turnCommitted, h.ackedAt !== undefined])).toEqual([
      [1, 'turn', true, true],
      [2, 'turn', true, true],
    ]);
    await watches.close();
  });

  it('reconciles or fails closed before mutating a watch with an unresolved pending write, and counts pending writes in reservations (#469 P1)', async () => {
    const existing: Watch[] = Array.from({ length: 7 }, (_, i) => ({
      id: String(i + 1).repeat(64).slice(0, 64),
      botId: 'b',
      version: 1,
      config: { ...CONFIG, title: `Watch ${i + 1}` },
      state: 'active',
      createdAt: i + 1,
    }));
    const w1 = existing[0]!.id;
    const k8 = fakeK8();
    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      changed: () => {}, fetch: (input, init) => world.fetch(input, init),
    });
    for (const row of existing) {
      watches.watchStore.applyWatchWrite(row.botId, { watchId: row.id, version: row.version, config: row.config, state: row.state }, row.createdAt);
    }
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    await watches.connect(ACCOUNT);

    const realFetch = world.fetch;
    let failStatus = false;
    let dropNextPut = false;
    const putVersions: { watchId: string; version: number; state: string }[] = [];
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (failStatus && url.pathname === '/v1/status') throw new TypeError('status down');
      if (init?.method === 'PUT' && url.pathname.startsWith('/v1/watches/')) {
        const body = JSON.parse(String(init.body)) as { version: number; state: string };
        putVersions.push({ watchId: url.pathname.split('/').pop()!, version: body.version, state: body.state });
        if (dropNextPut) {
          dropNextPut = false;
          failStatus = true; // Worker becomes unreachable right as the PUT receipt drops (after pre-write /v1/status verified!).
          await realFetch(input, init);
          throw new TypeError('socket hang up');
        }
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const { settled, start } = runner(watches);

    // 1. Lost receipt on watch_create #8: nobody knows yet whether it is there, so it takes slot #8.
    const w8 = newWatchId('pending-slot-8');
    dropNextPut = true;
    start('pending-slot-8', 'watch_create', { config: { ...CONFIG, title: 'Watch 8' } });
    await vi.waitFor(() => expect(settled.has('pending-slot-8')).toBe(true));
    expect(watches.watchStore.pendingWrite(w8)).toBeDefined();
    failStatus = false;
    world.watches.delete(w8); // The Worker does not show it yet, and it can still arrive.
    start('pending-slot-9', 'watch_create', { config: { ...CONFIG, title: 'Watch 9' } });
    await vi.waitFor(() => expect(settled.get('pending-slot-9')).toEqual({ kind: 'not_done', why: 'watch_limit: This Bot has 8 watches already. Remove one first.' }));
    expect(watches.watchStore.pendingWrite(w8)).toBeDefined();
    world.watches.set(w8, { version: 1, state: 'active' });

    // 2. Lost receipt on watch_update (v1 -> v2) for w1 while /v1/status drops right after PUT:
    // setWatchState(w1, 'paused') MUST fail closed instead of clobbering watch_pending_writes or sending stale v1!
    await watches.refresh(); // reconcile w8 first so w1 update starts cleanly
    expect(watches.watchStore.watch(w8)).toBeDefined();
    dropNextPut = true;
    const updatedCfg: WatchConfig = { ...CONFIG, title: 'Watch 1 v2', condition: { op: 'gt', value: 1.3 } };
    start('pending-update-w1', 'watch_update', { watchId: w1, config: updatedCfg });
    await vi.waitFor(() => expect(settled.has('pending-update-w1')).toBe(true));
    expect(watches.watchStore.pendingWrite(w1)).toMatchObject({ watchId: w1, version: 2, targetState: 'active' });

    putVersions.length = 0;
    await expect(watches.setWatchState(w1, 'paused')).rejects.toMatchObject({ code: 'watch_unreachable' });
    expect(putVersions).toEqual([]); // Zero stale v1 write sent!
    expect(watches.watchStore.pendingWrite(w1)).toMatchObject({ watchId: w1, version: 2, targetState: 'active' });

    // Once /v1/status recovers, setWatchState reconciles v2 first and writes version 2 (never stale version 1)!
    failStatus = false;
    await watches.setWatchState(w1, 'paused');
    expect(putVersions).toEqual([{ watchId: w1, version: 2, state: 'paused' }]);
    expect(watches.watchStore.watch(w1)).toMatchObject({ id: w1, version: 2, state: 'paused' });
    await watches.close();
  });

  it('offers and takes nothing when boot /v1/status is unverified and skips redundant idle acks after restart (#469 P2)', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    world.hit(1);
    const k8 = fakeK8();
    const { watches } = await connected(k8, [row]);
    await vi.waitFor(() => expect(world.events).toContain('ack 1'));
    await watches.close();

    // Restart while /v1/status is unreachable: nobody knows whether this app fits the Worker.
    const realFetch = world.fetch;
    let statusDown = true;
    let ackPosts = 0;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (statusDown && url.pathname === '/v1/status') throw new TypeError('status offline');
      if (url.pathname === '/v1/inbox/ack') ackPosts += 1;
      return realFetch(input, init);
    }) as typeof fetch;

    const store = watchBindingStore(watchBindingFile(root));
    const restarted = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      changed: () => {}, fetch: (input, init) => world.fetch(input, init),
    });
    await restarted.prepare({ enabledBots: () => ['b'] });
    expect(restarted.connected()).toBe(false);
    const cards = cardsOf(restarted);
    expect(cards.offer().names).toEqual([]);
    expect(cards.check('watch_create', { config: CONFIG })).toBe('The watches do not answer now. Try again later.');
    expect(cards.check(CLOUDFLARE_PUT_SECRET, { name: DATA_SECRET })).toBe('The watches do not answer now. Try again later.');

    // Bring /v1/status back, bind, and confirm repeated idle drainPendingHits() sends ZERO redundant acks for already-acked seq 1!
    statusDown = false;
    await restarted.bind(k8);
    expect(restarted.connected()).toBe(true);
    expect(cards.offer().names).toContain('watch_create');
    expect(cards.check('watch_create', { config: CONFIG })).toBeNull();
    ackPosts = 0;
    restarted.drainPendingHits();
    restarted.drainPendingHits();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(ackPosts).toBe(0);
    await restarted.close();
  });

  it('ignores stale in-flight /v1/status responses started before a newer pending write so hits are never cleared as unknown_watch (R1)', async () => {
    const k8 = fakeK8();
    const doorbellListeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
    const ringDoorbell = (latestSeq: number) => {
      for (const fn of doorbellListeners.get('message') ?? []) fn({ data: JSON.stringify({ latestSeq }) });
    };
    const realFetch = world.fetch;
    const createdId = newWatchId('r1-stale-status');
    let holdStatus = false;
    let statusHeld!: () => void;
    let releaseStaleStatus!: () => void;
    const staleStatusEntered = new Promise<void>(resolve => { statusHeld = resolve; });
    const staleStatusGate = new Promise<void>(resolve => { releaseStaleStatus = resolve; });
    let dropCreatePut = false;

    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (holdStatus && url.pathname === '/v1/status') {
        holdStatus = false;
        // Capture the OLD empty Worker snapshot BEFORE watch_create writes anything, then delay its delivery!
        const staleResponse = await realFetch(input, init);
        statusHeld();
        await staleStatusGate;
        return staleResponse;
      }
      if (dropCreatePut && init?.method === 'PUT' && url.pathname === `/v1/watches/${createdId}`) {
        dropCreatePut = false;
        await realFetch(input, init);
        world.hit(1, createdId, 1);
        throw new TypeError('socket hang up');
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      reconcileBackoffMs: 120, changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({
        addEventListener: (type, listener) => {
          const list = doorbellListeners.get(type) ?? [];
          list.push(listener as (event: { data?: unknown }) => void);
          doorbellListeners.set(type, list);
        },
        close: () => { doorbellListeners.clear(); },
      }),
    });
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    await watches.connect(ACCOUNT);

    // 1. Start an in-flight /v1/status probe BEFORE watch_create begins (captures empty watches: []).
    holdStatus = true;
    const staleRefresh = watches.refresh();
    await staleStatusEntered;

    // 2. While that earlier /v1/status is delayed, run watch_create whose custody PUT lands + loses its receipt.
    //    refresh() holds the lock, so let it end first.
    releaseStaleStatus();
    await staleRefresh;

    // Re-arm on an unserialized status probe (simulating boot/doorbell/background status in flight during a write):
    let staleHitEntered!: () => void;
    let releaseStale2!: () => void;
    const stale2Entered = new Promise<void>(resolve => { staleHitEntered = resolve; });
    const stale2Gate = new Promise<void>(resolve => { releaseStale2 = resolve; });
    let holdSecondStatus = true;
    const wrappedFetch = world.fetch;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (holdSecondStatus && url.pathname === '/v1/status') {
        holdSecondStatus = false;
        const staleResponse = await realFetch(input, init);
        staleHitEntered();
        await stale2Gate;
        return staleResponse;
      }
      return wrappedFetch(input, init);
    }) as typeof fetch;

    // Kick off a background refresh BEFORE the write starts (we test unserialized probe via prepare() on a second
    // instance OR via dryRun/status). Even simpler: trigger a background reconcile tick while an older status is held!
    // Put a dummy pending write to fire the unserialized background /v1/status timer, clear it, then lose watch_create!
    const dummyId = newWatchId('r1-dummy');
    watches.watchStore.putPendingWrite({
      watchId: dummyId, botId: 'b', action: 'watch_create', version: 1, config: CONFIG, targetState: 'active', createdAt: 1,
    });
    watches.drainPendingHits();
    await stale2Entered; // Unserialized background /v1/status is now in flight with watches: []!
    watches.watchStore.clearPendingWrite(dummyId, { catalog: CATALOG, isBotActive: () => true, now: 2 });

    // Now watch_create runs, writes to Worker, loses its receipt -> watch_pending_writes holds createdId.
    const { settled, start } = runner(watches);
    dropCreatePut = true;
    start('r1-stale-status', 'watch_create', { config: CONFIG });
    await vi.waitFor(() => expect(settled.has('r1-stale-status')).toBe(true));
    expect(watches.watchStore.pendingWrite(createdId)).toBeDefined();

    // Release the STALE earlier /v1/status response (watches: []) AFTER watch_create's #activeConfigWriteIds cleared!
    releaseStale2();
    ringDoorbell(1);
    await vi.waitFor(() => expect(watches.watchStore.hits(createdId)).toHaveLength(1));
    // Stale status MUST NOT have cleared createdId or turned seq 1 into unknown_watch!
    expect(watches.watchStore.pendingWrite(createdId)).toBeDefined();
    expect(watches.watchStore.hits(createdId)[0]).toMatchObject({ seq: 1, disposition: 'awaiting_write', turnCommitted: false });
    expect(world.events).not.toContain('ack 1');

    // Fresh scheduled status probe reconciles createdId, delivers Turn #1, and acks 1!
    await vi.waitFor(() => expect(world.events).toContain('ack 1'), { timeout: 5_000 });
    expect(watches.watchStore.watch(createdId)).toMatchObject({ id: createdId, version: 1, state: 'active' });
    expect(k8.turns).toHaveLength(1);
    expect(watches.watchStore.hits(createdId)[0]).toMatchObject({ seq: 1, disposition: 'turn', turnCommitted: true });
    await watches.close();
  });

  it('refuses restoreWatches and post-reconcile setWatchState during upgrade_needed without writing to the mismatched Worker (R3)', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const k8 = fakeK8();
    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      changed: () => {}, fetch: (input, init) => world.fetch(input, init),
    });
    watches.watchStore.applyWatchWrite(row.botId, { watchId: row.id, version: 1, config: row.config, state: 'active' }, 1);
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    await watches.connect(ACCOUNT);

    // 1. Seed a pending `restoring` list and mismatch the Worker digest: restoreWatches MUST fail closed & keep `restoring`!
    const current = (await store.read()) as ConnectedBinding;
    await store.write({ ...current, restoring: [WATCH_ID] });
    await watches.close();

    world.digest = 'e'.repeat(64);
    world.events.length = 0;
    const watches2 = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      changed: () => {}, fetch: (input, init) => world.fetch(input, init),
    });
    await watches2.prepare({ enabledBots: () => ['b'] });
    await watches2.bind(k8);
    await expect(watches2.restoreWatches()).rejects.toMatchObject({ code: 'watch_upgrade_needed' });
    expect(world.events.filter(e => e.startsWith('PUT watch'))).toEqual([]);
    expect(((await store.read()) as ConnectedBinding).restoring).toEqual([WATCH_ID]);

    // 2. Restore matching digest, clear restoring, plant an unresolved pending write, then flip Worker to mismatched
    //    digest right before setWatchState: #reconcileBeforeWrite refreshes /v1/status -> sees upgrade_needed -> refuses!
    world.digest = await watchTemplateDigest(TEMPLATE.bytes);
    await watches2.refresh();
    await watches2.restoreWatches();
    expect(watches2.connected()).toBe(true);
    watches2.watchStore.putPendingWrite({
      watchId: WATCH_ID, botId: 'b', action: 'watch_update', version: 2, config: { ...CONFIG, title: 'v2' }, targetState: 'active', createdAt: 10,
    });
    world.digest = 'e'.repeat(64);
    world.events.length = 0;
    await expect(watches2.setWatchState(WATCH_ID, 'paused')).rejects.toMatchObject({ code: 'watch_upgrade_needed' });
    expect(world.events.filter(e => e.startsWith('PUT watch'))).toEqual([]);
    await watches2.close();
  });

  it('restarts inbox reader on post-upgrade status failure, blocks out-of-order /v1/status clobbering upgrade_needed, and refreshes before restoreWatches (#484)', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const k8 = fakeK8();
    const doorbellListeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
    const ringDoorbell = (latestSeq: number) => {
      for (const fn of doorbellListeners.get('message') ?? []) fn({ data: JSON.stringify({ latestSeq }) });
    };
    const realFetch = world.fetch;
    let failGen2Status = false;
    let holdFirstStatus = false;
    let firstStatusHeld!: () => void;
    let releaseFirstStatus!: () => void;
    const firstStatusEntered = new Promise<void>(resolve => { firstStatusHeld = resolve; });
    const firstStatusGate = new Promise<void>(resolve => { releaseFirstStatus = resolve; });

    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/status') {
        if (failGen2Status && world.generation === 2) {
          throw new TypeError('post-deploy status blip');
        }
        if (holdFirstStatus) {
          holdFirstStatus = false;
          const staleConnectedResponse = await realFetch(input, init);
          firstStatusHeld();
          await firstStatusGate;
          return staleConnectedResponse;
        }
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      reconcileBackoffMs: 25, changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({
        addEventListener: (type, listener) => {
          const list = doorbellListeners.get(type) ?? [];
          list.push(listener as (event: { data?: unknown }) => void);
          doorbellListeners.set(type, list);
        },
        close: () => { doorbellListeners.clear(); },
      }),
    });
    watches.watchStore.applyWatchWrite(row.botId, { watchId: row.id, version: 1, config: row.config, state: 'active' }, 1);
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    await watches.connect(ACCOUNT);

    // 1. upgradeTemplate() fails transiently on post-deploy /v1/status -> reader MUST still restart and recover via restoreWatches()!
    world.digest = 'e'.repeat(64);
    await watches.refresh();
    failGen2Status = true;
    await expect(watches.upgradeTemplate()).rejects.toMatchObject({ code: 'watch_unreachable' });
    expect(((await store.read()) as ConnectedBinding)).toMatchObject({ generation: 2, restoring: [WATCH_ID] });
    expect(doorbellListeners.get('message')?.length).toBeGreaterThan(0); // Reader restarted in finally!

    // Complete restoreWatches cleanly now that gen 2 status answers; then verify reader delivers gen 2 hit via doorbell!
    failGen2Status = false;
    await watches.restoreWatches();
    expect(((await store.read()) as ConnectedBinding).restoring).toBeUndefined();
    world.hit(1, WATCH_ID, 1);
    ringDoorbell(1);
    await vi.waitFor(() => expect(world.events).toContain('ack 1'));
    expect(k8.turns).toHaveLength(1);

    // 2. Stale in-flight /v1/status (probeSeq N, returning 'connected') MUST NOT overwrite newer 'upgrade_needed' (probeSeq N+1)!
    holdFirstStatus = true;
    const dummyId = newWatchId('484-dummy');
    watches.watchStore.putPendingWrite({
      watchId: dummyId, botId: 'b', action: 'watch_create', version: 1, config: CONFIG, targetState: 'active', createdAt: 1,
    });
    watches.drainPendingHits();
    await firstStatusEntered; // Unserialized status #1 (connected) is now delayed in flight!
    watches.watchStore.clearPendingWrite(dummyId, { catalog: CATALOG, isBotActive: () => true, now: 2 });

    // Worker switches to mismatched digest and serialized refresh() completes status #2 (upgrade_needed).
    world.digest = 'e'.repeat(64);
    await watches.refresh();
    expect(watches.facts().connection).toBe('upgrade_needed');
    expect(watches.connected()).toBe(false);

    // Release delayed status #1 ('connected') -> MUST be dropped by sequence fence!
    releaseFirstStatus();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(watches.facts().connection).toBe('upgrade_needed');
    expect(watches.connected()).toBe(false);

    // 3. Cached 'connected' status + pending restoring list -> Worker mismatches -> restoreWatches() refreshes FIRST and refuses!
    world.digest = await watchTemplateDigest(TEMPLATE.bytes);
    await watches.refresh();
    expect(watches.connected()).toBe(true);
    const current = (await store.read()) as ConnectedBinding;
    await store.write({ ...current, restoring: [WATCH_ID] });
    // Re-bind via fresh instance that starts verified 'connected' with cached status, then Worker mismatches before restoreWatches().
    await watches.close();
    const watches2 = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      changed: () => {}, fetch: (input, init) => world.fetch(input, init),
    });
    await watches2.prepare({ enabledBots: () => ['b'] });
    expect(watches2.connected()).toBe(true); // Cached 'connected' from prepare()!
    // Prevent bind() from auto-restoring immediately so we test explicit restoreWatches() with stale cached 'connected'.
    await store.write({ ...current, restoring: [WATCH_ID] });
    await watches2.bind(k8);
    // Re-seed restoring on binding record after bind's auto-restore finishes, while #status still caches 'connected'.
    await vi.waitFor(async () => expect(((await store.read()) as ConnectedBinding).restoring).toBeUndefined());
    await watches2.close();

    // Clean direct test of #484 P2 #3: prepare() caches 'connected', then Worker mismatches, then restoreWatches() runs!
    await store.write({ ...current, restoring: [WATCH_ID] });
    const watches3 = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      changed: () => {}, fetch: (input, init) => world.fetch(input, init),
    });
    await watches3.prepare({ enabledBots: () => ['b'] });
    expect(watches3.connected()).toBe(true);
    // Flip digest BEFORE bind()/restoreWatches() while #status is cached 'connected'!
    world.digest = 'e'.repeat(64);
    world.events.length = 0;
    // Bind sees #status already defined (cached 'connected' from prepare), then restoreWatches() MUST refresh FIRST!
    await watches3.bind(k8);
    await expect(watches3.restoreWatches()).rejects.toMatchObject({ code: 'watch_upgrade_needed' });
    expect(world.events.filter(e => e.startsWith('PUT watch'))).toEqual([]);
    expect(((await store.read()) as ConnectedBinding).restoring).toEqual([WATCH_ID]);
    await watches3.close();
  });

  it('fences status generation-mismatch failures in both orderings against stale responses (W-001)', async () => {
    const k8 = fakeK8();
    const realFetch = world.fetch;
    let holdMode: 'none' | 'connected' | 'mismatch' = 'none';
    let heldEntered!: () => void;
    let releaseHeld!: () => void;
    let entered = new Promise<void>(resolve => { heldEntered = resolve; });
    let gate = new Promise<void>(resolve => { releaseHeld = resolve; });
    const resetGate = () => {
      entered = new Promise<void>(resolve => { heldEntered = resolve; });
      gate = new Promise<void>(resolve => { releaseHeld = resolve; });
    };

    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/status' && holdMode !== 'none') {
        const mode = holdMode;
        holdMode = 'none';
        const res = await realFetch(input, init);
        const body = await res.json() as Record<string, unknown>;
        const captured = mode === 'mismatch'
          ? new Response(JSON.stringify({ ...body, generation: world.generation + 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
          : new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
        heldEntered();
        await gate;
        return captured;
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      reconcileBackoffMs: 25, changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    await watches.connect(ACCOUNT);
    expect(watches.connected()).toBe(true);

    // Ordering A: delayed gen-1 'connected' resolves AFTER newer gen-2 mismatch -> stays upgrade_needed (connected() === false).
    resetGate();
    holdMode = 'connected';
    const triggerA = newWatchId('w001-a');
    watches.watchStore.putPendingWrite({
      watchId: triggerA, botId: 'b', action: 'watch_create', version: 1, config: CONFIG, targetState: 'active',
      bindingId: ((await store.read()) as ConnectedBinding).bindingId, generation: 1, createdAt: 1,
    });
    watches.drainPendingHits();
    await entered; // Older status probe (gen-1 connected) is held in flight.
    watches.watchStore.clearPendingWrite(triggerA, { catalog: CATALOG, isBotActive: () => true, now: 2 });

    world.generation = 2; // Worker is now ahead of record -> newer refresh() hits watch_inbox_generation_mismatch!
    await watches.refresh();
    expect(watches.facts().connection).toBe('upgrade_needed');
    expect(watches.connected()).toBe(false);

    releaseHeld(); // Release stale gen-1 connected response -> MUST be ignored!
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(watches.facts().connection).toBe('upgrade_needed');
    expect(watches.connected()).toBe(false);

    // Ordering B: delayed gen-2 mismatch resolves AFTER newer verified gen-1 'connected' -> stays connected!
    world.generation = 1;
    await watches.refresh();
    expect(watches.connected()).toBe(true);

    resetGate();
    holdMode = 'mismatch';
    const triggerB = newWatchId('w001-b');
    watches.watchStore.putPendingWrite({
      watchId: triggerB, botId: 'b', action: 'watch_create', version: 1, config: CONFIG, targetState: 'active',
      bindingId: ((await store.read()) as ConnectedBinding).bindingId, generation: 1, createdAt: 3,
    });
    watches.drainPendingHits();
    await entered; // Older status probe (delayed mismatch) is held in flight.
    watches.watchStore.clearPendingWrite(triggerB, { catalog: CATALOG, isBotActive: () => true, now: 4 });

    await watches.refresh(); // Newer status probe succeeds with verified gen-1 'connected'!
    expect(watches.connected()).toBe(true);
    expect(watches.facts().connection).toBe('connected');

    releaseHeld(); // Release stale mismatch -> MUST be ignored by #applyStatusFailure fence!
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(watches.connected()).toBe(true);
    expect(watches.facts().connection).toBe('connected');
    await watches.close();
  });

  it('refuses restoreWatches and preserves restoring when status refresh fails despite cached connected status (W-002)', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const k8 = fakeK8();
    const realFetch = world.fetch;
    let offline = false;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      if (offline) throw new TypeError('worker unreachable');
      return realFetch(input, init);
    }) as typeof fetch;

    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    watches.watchStore.applyWatchWrite(row.botId, { watchId: row.id, version: 1, config: row.config, state: 'active' }, 1);
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    await watches.connect(ACCOUNT);
    const current = (await store.read()) as ConnectedBinding;
    await watches.close();

    // Boot 2: prepare() caches verified 'connected' while restoring is pending, then Worker becomes unreachable!
    await store.write({ ...current, restoring: [WATCH_ID] });
    const watches2 = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    await watches2.prepare({ enabledBots: () => ['b'] });
    expect(watches2.connected()).toBe(true); // Cached connected from prepare().

    offline = true;
    world.events.length = 0;
    await watches2.bind(k8);
    await expect(watches2.restoreWatches()).rejects.toMatchObject({ code: 'watch_unreachable' });
    expect(world.events.filter(e => e.startsWith('PUT watch'))).toEqual([]);
    expect(((await store.read()) as ConnectedBinding).restoring).toEqual([WATCH_ID]);

    // GK-006: refresh() with pending restoring propagates watch_unreachable, preserves restoring, and still drains independent pending hits.
    const independentWatchId = newWatchId('gk006-independent');
    watches2.watchStore.applyWatchWrite('b', { watchId: independentWatchId, version: 1, config: CONFIG, state: 'active' }, 1);
    watches2.watchStore.recordInboxPage(
      current.bindingId,
      [{ generation: current.generation, seq: 99, watchId: independentWatchId, version: 1, checkedAt: 50, asOf: 50, value: 1.4, previous: 1.1 }],
      { catalog: CATALOG, isBotActive: () => true, now: 50 },
    );
    const turnsBeforeRefresh = k8.turns.length;
    await expect(watches2.refresh()).rejects.toMatchObject({ code: 'watch_unreachable' });
    expect(world.events.filter(e => e.startsWith('PUT watch'))).toEqual([]);
    expect(((await store.read()) as ConnectedBinding).restoring).toEqual([WATCH_ID]);
    expect(k8.turns.length).toBe(turnsBeforeRefresh + 1);

    // GK-006: refresh() with pending restoring during upgrade_needed propagates watch_upgrade_needed and preserves restoring.
    offline = false;
    world.digest = 'e'.repeat(64);
    await expect(watches2.refresh()).rejects.toMatchObject({ code: 'watch_upgrade_needed' });
    expect(world.events.filter(e => e.startsWith('PUT watch'))).toEqual([]);
    expect(((await store.read()) as ConnectedBinding).restoring).toEqual([WATCH_ID]);

    // Once Worker matches and is reachable again, restoreWatches() succeeds and clears restoring.
    world.digest = await watchTemplateDigest(TEMPLATE.bytes);
    await watches2.restoreWatches();
    expect(((await store.read()) as ConnectedBinding).restoring).toBeUndefined();
    expect(world.events.filter(e => e.startsWith('PUT watch')).length).toBeGreaterThanOrEqual(1);
    await watches2.close();
  });

  it('reconciles pending watch_create across template upgrade with and without an inbox hit, and protects cross-generation pending writes (W-003)', async () => {
    const k8 = fakeK8();
    const store = watchBindingStore(watchBindingFile(root));
    const db = watchDbPath();
    const watches1 = await WatchService.create({
      store, dbPath: db, binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    await watches1.prepare({ enabledBots: () => ['b'] });
    await watches1.bind(k8);
    await watches1.connect(ACCOUNT);
    const binding1 = (await store.read()) as ConnectedBinding;

    // Case A (WITH inbox hit): lost watch_create receipt on gen 1 — Worker already created WATCH_ID and produced hit seq 1,
    // while watch.sqlite only has watch_pending_writes(WATCH_ID, bindingId, generation: 1) and the hit is awaiting_write.
    world.watches.set(WATCH_ID, { version: 1, state: 'active' });
    world.hit(1, WATCH_ID, 1);
    watches1.watchStore.putPendingWrite({
      watchId: WATCH_ID, botId: 'b', action: 'watch_create', version: 1, config: CONFIG, targetState: 'active',
      bindingId: binding1.bindingId, generation: 1, createdAt: 10,
    });
    // Also plant a cross-generation pending write bound to gen 99 to prove empty gen-1/gen-2 status NEVER clears it!
    const crossGenId = newWatchId('w003-cross-gen');
    watches1.watchStore.putPendingWrite({
      watchId: crossGenId, botId: 'b', action: 'watch_create', version: 1, config: CONFIG, targetState: 'active',
      bindingId: binding1.bindingId, generation: 99, createdAt: 11,
    });
    // Ingest hit 1 while WATCH_ID is still pending -> stored as awaiting_write (unacked on Worker!).
    watches1.watchStore.recordInboxPage(
      binding1.bindingId,
      [{ generation: 1, seq: 1, watchId: WATCH_ID, version: 1, checkedAt: 20, asOf: 20, value: 1.25, previous: 1.1 }],
      { catalog: CATALOG, isBotActive: () => true, now: 20 },
    );
    expect(watches1.watchStore.hits(WATCH_ID)[0]?.disposition).toBe('awaiting_write');
    await watches1.close();

    // Restart with newer app template (Worker still serves older digest -> upgrade_needed on gen 1!).
    world.digest = 'e'.repeat(64);
    const watches2 = await WatchService.create({
      store, dbPath: db, binding: await store.read(), template: TEMPLATE, catalog: CATALOG, custody, cf: () => fakeCf,
      changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    await watches2.prepare({ enabledBots: () => ['b'] });
    expect(watches2.facts().connection).toBe('upgrade_needed');
    // Reconciled during upgrade_needed status! WATCH_ID is now in watch_settings; gen-99 pending write untouched!
    expect(watches2.watchStore.watch(WATCH_ID)?.state).toBe('active');
    expect(watches2.watchStore.pendingWrite(WATCH_ID)).toBeUndefined();
    expect(watches2.watchStore.pendingWrite(crossGenId)?.generation).toBe(99);
    await watches2.bind(k8);
    // Hit 1 promoted -> committed Turn -> acked on gen 1!
    await vi.waitFor(() => expect(world.events).toContain('ack 1'));
    expect(k8.turns).toHaveLength(1);
    // Template upgrade succeeds cleanly (no generation_not_drained!) and restores WATCH_ID onto gen 2!
    await watches2.upgradeTemplate();
    expect(((await store.read()) as ConnectedBinding).generation).toBe(2);
    expect(world.watches.get(WATCH_ID)?.state).toBe('active');
    expect(watches2.watchStore.pendingWrite(crossGenId)?.generation).toBe(99);

    // Case B (WITHOUT inbox hit): pending create on gen 2 reconciled directly inside upgradeTemplate() before switching to gen 3!
    const WATCH_ID_2 = newWatchId('w003-no-hit');
    const CONFIG_2 = { ...CONFIG, title: 'GBP/USD > 1.3', source: { id: 'fx-rate', params: { base: 'GBP', quote: 'USD' } } };
    world.digest = 'd'.repeat(64);
    await watches2.refresh();
    expect(watches2.facts().connection).toBe('upgrade_needed');
    // Plant gen-2 watch on Worker + matching watch_pending_writes AFTER refresh so upgradeTemplate() itself must reconcile it before sealing!
    world.watches.set(WATCH_ID_2, { version: 1, state: 'active' });
    watches2.watchStore.putPendingWrite({
      watchId: WATCH_ID_2, botId: 'b', action: 'watch_create', version: 1, config: CONFIG_2, targetState: 'active',
      bindingId: binding1.bindingId, generation: 2, createdAt: 30,
    });
    await watches2.upgradeTemplate();
    expect(((await store.read()) as ConnectedBinding).generation).toBe(3);
    expect(watches2.watchStore.watch(WATCH_ID_2)?.state).toBe('active');
    expect(watches2.watchStore.pendingWrite(WATCH_ID_2)).toBeUndefined();
    expect(world.watches.get(WATCH_ID_2)?.state).toBe('active');
    expect(world.watches.get(WATCH_ID)?.state).toBe('active');
    expect(watches2.watchStore.pendingWrite(crossGenId)?.generation).toBe(99);
    await watches2.close();
  });

  it('refreshes status before every config mutation even with zero pending writes (GK-001)', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const k8 = fakeK8();
    const realFetch = world.fetch;
    let offline = false;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      if (offline) throw new TypeError('worker offline');
      return realFetch(input, init);
    }) as typeof fetch;

    const { watches } = await connected(k8, [row]);
    expect(watches.connected()).toBe(true);
    expect(watches.watchStore.pendingWrites()).toEqual([]);

    // Worker silently advances to gen 2 while cached #status is still 'connected' and pendingWrites is empty!
    world.generation = 2;
    world.events.length = 0;
    await expect(watches.setWatchState(WATCH_ID, 'removed')).rejects.toMatchObject({ code: 'watch_upgrade_needed' });
    expect(world.events.filter(e => e.startsWith('DELETE watch') || e.startsWith('PUT watch'))).toEqual([]);
    expect(watches.watchStore.watch(WATCH_ID)?.state).toBe('active');
    expect(watches.watchStore.pendingWrites()).toEqual([]);

    // Restore gen 1 -> verify connected -> then Worker goes offline with zero pending writes!
    world.generation = 1;
    await watches.refresh();
    expect(watches.connected()).toBe(true);
    offline = true;
    world.events.length = 0;
    await expect(watches.setWatchState(WATCH_ID, 'paused')).rejects.toMatchObject({ code: 'watch_unreachable' });
    expect(world.events.filter(e => e.startsWith('PUT watch'))).toEqual([]);
    expect(watches.watchStore.watch(WATCH_ID)?.state).toBe('active');
    await watches.close();
  });

  it('fences dry-run generation mismatch through #applyStatusFailure so subsequent mutations fail closed (GK-002)', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const k8 = fakeK8();
    const { watches } = await connected(k8, [row]);
    expect(watches.connected()).toBe(true);

    // Worker advances to gen 2 right before the test read of a card.
    world.generation = 2;
    cardsOf(watches).face('gk002-pull-card', 'watch_create', { config: CONFIG });
    await vi.waitFor(() => expect(watches.watchStore.watchCheckByCard('gk002-pull-card')).toMatchObject({ status: 'failed', errorCode: 'watch_inbox_generation_mismatch' }));
    expect(watches.connected()).toBe(false);
    expect(watches.facts().connection).toBe('upgrade_needed');

    // Subsequent pause MUST fail closed with watch_upgrade_needed and issue zero PUT watch writes.
    world.events.length = 0;
    await expect(watches.setWatchState(WATCH_ID, 'paused')).rejects.toMatchObject({ code: 'watch_upgrade_needed' });
    expect(world.events.filter(e => e.startsWith('PUT watch'))).toEqual([]);
    await watches.close();
  });

  it('retires prior-binding pending writes on disconnect and scopes hits/mutations by (bindingId, generation) across reconnect (GK-003)', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const k8 = fakeK8();
    let failNextPause = false;
    const wrappedCustody: AskCustody = async request => {
      if (failNextPause && request.op === 'write_watch' && request.put.state === 'paused') {
        failNextPause = false;
        throw new CloudflareCustodyError('custody_timeout', 'Pause receipt timed out');
      }
      return custody(request);
    };

    const doorbellListeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
    const ringDoorbell = (latestSeq: number) => {
      for (const fn of doorbellListeners.get('message') ?? []) fn({ data: JSON.stringify({ latestSeq }) });
    };
    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG,
      custody: wrappedCustody, cf: () => fakeCf, changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({
        addEventListener: (type, listener) => {
          const list = doorbellListeners.get(type) ?? [];
          list.push(listener as (event: { data?: unknown }) => void);
          doorbellListeners.set(type, list);
        },
        close: () => { doorbellListeners.clear(); },
      }),
    });
    watches.watchStore.applyWatchWrite(row.botId, { watchId: row.id, version: 1, config: row.config, state: 'active' }, 1);
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    await watches.connect(ACCOUNT);
    const firstBinding = (await store.read()) as ConnectedBinding;

    // 1. Pause times out -> watch_pending_writes holds (WATCH_ID, firstBinding.bindingId, gen 1).
    failNextPause = true;
    await expect(watches.setWatchState(WATCH_ID, 'paused')).rejects.toMatchObject({ code: 'custody_timeout' });
    expect(watches.watchStore.pendingWrite(WATCH_ID, firstBinding.bindingId, 1)).toBeDefined();

    // 2. Intentional disconnect retires firstBinding's pending writes cleanly.
    await watches.disconnect();
    expect(watches.watchStore.pendingWrites()).toEqual([]);

    // 3. Reconnect to a fresh binding; also plant a stale cross-binding pending write to prove scoping defense-in-depth!
    await watches.connect(ACCOUNT);
    const secondBinding = (await store.read()) as ConnectedBinding;
    expect(secondBinding.bindingId).not.toBe(firstBinding.bindingId);
    watches.watchStore.putPendingWrite({
      watchId: WATCH_ID, botId: 'b', action: 'watch_pause', version: 1, config: CONFIG, targetState: 'paused',
      bindingId: firstBinding.bindingId, generation: 1, createdAt: 99,
    });

    // 4. Hit on secondBinding MUST commit Turn #1 and ack (never stranded in awaiting_write!).
    world.hit(1, WATCH_ID, 1);
    ringDoorbell(1);
    await vi.waitFor(() => expect(world.events).toContain('ack 1'));
    expect(k8.turns).toHaveLength(1);

    // 5. Removing WATCH_ID on secondBinding MUST succeed (never blocked by stale firstBinding pending write!).
    await watches.setWatchState(WATCH_ID, 'removed');
    expect(watches.watchStore.watch(WATCH_ID)?.state).toBe('removed');
    await watches.close();
  });

  it('sequences active-reader inbox generation mismatch at request start so delayed mismatch cannot clobber newer verified status (GK-005)', async () => {
    const k8 = fakeK8();
    const doorbellListeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
    const ringDoorbell = (latestSeq: number) => {
      for (const fn of doorbellListeners.get('message') ?? []) fn({ data: JSON.stringify({ latestSeq }) });
    };
    const realFetch = world.fetch;
    let holdNextInbox = false;
    let inboxEntered!: () => void;
    let releaseInbox!: () => void;
    const inboxGateEntered = new Promise<void>(resolve => { inboxEntered = resolve; });
    const inboxGate = new Promise<void>(resolve => { releaseInbox = resolve; });

    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/inbox' && holdNextInbox) {
        holdNextInbox = false;
        const res = await realFetch(input, init);
        const body = await res.json() as Record<string, unknown>;
        const mismatchResponse = new Response(
          JSON.stringify({ ...body, generation: world.generation + 1 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
        inboxEntered();
        await inboxGate;
        return mismatchResponse;
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG,
      custody, cf: () => fakeCf, changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({
        addEventListener: (type, listener) => {
          const list = doorbellListeners.get(type) ?? [];
          list.push(listener as (event: { data?: unknown }) => void);
          doorbellListeners.set(type, list);
        },
        close: () => { doorbellListeners.clear(); },
      }),
    });
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    await watches.connect(ACCOUNT);
    expect(watches.connected()).toBe(true);

    // 1. Trigger an active-reader GET /v1/inbox poll whose response will return a delayed gen-2 mismatch.
    holdNextInbox = true;
    ringDoorbell(1);
    await inboxGateEntered; // Request-start probeSeq N is now bound to this older inbox poll.

    // 2. While that older inbox poll is delayed, a NEWER refresh() succeeds with verified gen-1 'connected' (probeSeq N+1).
    await watches.refresh();
    expect(watches.connected()).toBe(true);
    expect(watches.facts().connection).toBe('connected');

    // 3. Release the delayed older inbox mismatch -> MUST be ignored by request-start sequence fence!
    releaseInbox();
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(watches.connected()).toBe(true);
    expect(watches.facts().connection).toBe('connected');
    await watches.close();
  });

  it('advances sequence fence and retains upgrade_needed on dry-run template mismatch against overlapping mutation preflight (#502 GK-001, #511 GK-002)', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const k8 = fakeK8();
    const realFetch = world.fetch;
    let holdFirstStatus = false;
    let armDryRunFollowupBlip = false;
    let statusCallsAfterArm = 0;
    let followupBlipped = false;
    let statusEntered!: () => void;
    let releaseStatus!: () => void;
    const entered = new Promise<void>(resolve => { statusEntered = resolve; });
    const gate = new Promise<void>(resolve => { releaseStatus = resolve; });

    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/status') {
        if (holdFirstStatus) {
          holdFirstStatus = false;
          const staleOk = await realFetch(input, init);
          statusEntered();
          await gate;
          return staleOk;
        }
        if (armDryRunFollowupBlip) {
          statusCallsAfterArm += 1;
          // Call 1 is runner.dryRun()'s own /v1/status -> returns mismatched digest -> watch_upgrade_needed!
          // Call 2 is #dryRun()'s follow-up #refreshStatus() -> throws transient network error!
          if (statusCallsAfterArm === 2) {
            armDryRunFollowupBlip = false;
            followupBlipped = true;
            throw new TypeError('transient status blip after dry-run mismatch');
          }
        }
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const { watches } = await connected(k8, [row]);
    expect(watches.connected()).toBe(true);

    // 1. Start setWatchState(WATCH_ID, 'removed') whose preflight /v1/status (probeSeq N) is held in flight with stale 'connected'.
    holdFirstStatus = true;
    world.events.length = 0;
    const removePromise = watches.setWatchState(WATCH_ID, 'removed');
    await entered;

    // 2. While preflight is held, Worker digest mismatches and the test read of a card (#dryRun, probeSeq N+1) hits watch_upgrade_needed!
    // Arm the ALREADY-captured wrapper so dryRun's follow-up #refreshStatus() genuinely throws a transient error!
    world.digest = 'e'.repeat(64);
    armDryRunFollowupBlip = true;

    cardsOf(watches).face('gk502-001-card', 'watch_create', { config: CONFIG });
    await vi.waitFor(() => expect(watches.watchStore.watchCheckByCard('gk502-001-card')).toMatchObject({ status: 'failed', errorCode: 'watch_upgrade_needed' }));
    expect(followupBlipped).toBe(true);
    expect(watches.facts().connection).toBe('upgrade_needed');
    expect(watches.connected()).toBe(false);

    // 3. Release older preflight /v1/status (probeSeq N, 'connected') -> MUST be rejected by sequence fence, ZERO DELETE sent!
    releaseStatus();
    await expect(removePromise).rejects.toMatchObject({ code: 'watch_upgrade_needed' });
    expect(world.events.filter(e => e.startsWith('DELETE watch') || e.startsWith('PUT watch'))).toEqual([]);
    expect(watches.watchStore.watch(WATCH_ID)?.state).toBe('active');
    await watches.close();
  });

  it('verifies live compatibility before each restoration write in #restore(), preserving remaining entries and draining independent hits (#502 GK-002)', async () => {
    const WATCH_ID_2 = newWatchId('gk502-002-second');
    const WATCH_ID_3 = newWatchId('gk502-002-independent');
    const CONFIG_2: WatchConfig = { ...CONFIG, title: 'GBP/USD > 1.3', source: { id: 'fx-rate', params: { base: 'GBP', quote: 'USD' } } };
    const k8 = fakeK8();
    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG,
      custody, cf: () => fakeCf, changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    watches.watchStore.applyWatchWrite('b', { watchId: WATCH_ID, version: 1, config: CONFIG, state: 'active' }, 1);
    watches.watchStore.applyWatchWrite('b', { watchId: WATCH_ID_2, version: 1, config: CONFIG_2, state: 'active' }, 2);
    watches.watchStore.applyWatchWrite('b', { watchId: WATCH_ID_3, version: 1, config: CONFIG, state: 'active' }, 3);
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    await watches.connect(ACCOUNT);
    const current = (await store.read()) as ConnectedBinding;
    await watches.close();

    // Boot 2 with pending restoring: [WATCH_ID, WATCH_ID_2] + independent pending hit on WATCH_ID_3.
    await store.write({ ...current, restoring: [WATCH_ID, WATCH_ID_2] });
    const realFetch = world.fetch;
    let mismatchAfterFirstPut = false;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const res = await realFetch(input, init);
      const url = new URL(String(input));
      if (mismatchAfterFirstPut && init?.method === 'PUT' && url.pathname === `/v1/watches/${WATCH_ID}`) {
        mismatchAfterFirstPut = false;
        world.generation = 2; // Worker moves to gen 2 right after write #1 finishes!
      }
      return res;
    }) as typeof fetch;

    const watches2 = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG,
      custody, cf: () => fakeCf, changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    // Hold restoring until explicit refresh() by preparing first, then letting refresh() drive #restore() cleanly.
    await watches2.prepare({ enabledBots: () => ['b'] });
    // Clear restoring during bind() so bind() doesn't auto-restore before we arm mismatchAfterFirstPut!
    await store.write({ ...current });
    await watches2.close();

    // Clean boot: bind() with no restoring, then seed restoring + independent hit and run refresh()!
    const watches3 = await WatchService.create({
      store, dbPath: watchDbPath(), binding: { ...current, restoring: [WATCH_ID, WATCH_ID_2] }, template: TEMPLATE, catalog: CATALOG,
      custody, cf: () => fakeCf, changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    await watches3.prepare({ enabledBots: () => ['b'] });
    watches3.watchStore.recordInboxPage(
      current.bindingId,
      [{ generation: 1, seq: 55, watchId: WATCH_ID_3, version: 1, checkedAt: 50, asOf: 50, value: 1.5, previous: 1.1 }],
      { catalog: CATALOG, isBotActive: () => true, now: 50 },
    );
    mismatchAfterFirstPut = true;
    world.events.length = 0;
    await watches3.bind(k8);
    // bind()'s auto-restore triggers restoreWatches() -> write #1 runs, then gen moves to 2, write #2 MUST NOT run!
    await vi.waitFor(async () => expect(((await store.read()) as ConnectedBinding).restoring).toEqual([WATCH_ID_2]));
    expect(world.events.filter(e => e === `PUT watch ${WATCH_ID}`)).toHaveLength(1);
    expect(world.events.filter(e => e === `PUT watch ${WATCH_ID_2}`)).toEqual([]);

    // Independent pending hit was drained during bind(), and an additional pending hit still drains on refresh() before throwing watch_upgrade_needed!
    const turnsBefore = k8.turns.length;
    watches3.watchStore.recordInboxPage(
      current.bindingId,
      [{ generation: 1, seq: 56, watchId: WATCH_ID_3, version: 1, checkedAt: 60, asOf: 60, value: 1.6, previous: 1.5 }],
      { catalog: CATALOG, isBotActive: () => true, now: 60 },
    );
    await expect(watches3.refresh()).rejects.toMatchObject({ code: 'watch_upgrade_needed' });
    expect(k8.turns.length).toBe(turnsBefore + 1);
    expect(((await store.read()) as ConnectedBinding).restoring).toEqual([WATCH_ID_2]);
    expect(world.events.filter(e => e === `PUT watch ${WATCH_ID_2}`)).toEqual([]);
    await watches3.close();
  });

  it('retires abandoned pending writes on damaged-binding disconnect so fresh hits and mutations succeed after reconnect (#502 GK-003)', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const k8 = fakeK8();
    const doorbellListeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
    const ringDoorbell = (latestSeq: number) => {
      for (const fn of doorbellListeners.get('message') ?? []) fn({ data: JSON.stringify({ latestSeq }) });
    };
    const store = watchBindingStore(watchBindingFile(root));
    // Simulate damaged binding record (binding: null, damaged: '...') while watch.sqlite still holds an abandoned
    // pending write + unattempted hit from the lost old binding!
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: null, damaged: 'Corrupt binding JSON', template: TEMPLATE, catalog: CATALOG,
      custody, cf: () => fakeCf, changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({
        addEventListener: (type, listener) => {
          const list = doorbellListeners.get(type) ?? [];
          list.push(listener as (event: { data?: unknown }) => void);
          doorbellListeners.set(type, list);
        },
        close: () => { doorbellListeners.clear(); },
      }),
    });
    watches.watchStore.applyWatchWrite(row.botId, { watchId: row.id, version: 1, config: row.config, state: 'active' }, 1);
    watches.watchStore.putPendingWrite({
      watchId: WATCH_ID, botId: 'b', action: 'watch_pause', version: 1, config: CONFIG, targetState: 'paused',
      bindingId: '0123456789abcdef', generation: 1, createdAt: 10,
    });
    watches.watchStore.recordInboxPage(
      '0123456789abcdef',
      [{ generation: 1, seq: 1, watchId: WATCH_ID, version: 1, checkedAt: 20, asOf: 20, value: 1.3, previous: 1.1 }],
      { catalog: CATALOG, isBotActive: () => true, now: 20 },
    );
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);

    // Disconnect clears the damaged binding AND retires abandoned pending writes from watch.sqlite!
    await watches.disconnect();
    expect(watches.watchStore.pendingWrites()).toEqual([]);

    // Reconnect to a fresh Worker -> new hit on WATCH_ID commits Turn and acks, and removal succeeds!
    await watches.connect(ACCOUNT);
    const turnsBefore = k8.turns.length;
    world.hit(1, WATCH_ID, 1);
    ringDoorbell(1);
    await vi.waitFor(() => expect(world.events).toContain('ack 1'));
    expect(k8.turns.length).toBe(turnsBefore + 1);
    await watches.setWatchState(WATCH_ID, 'removed');
    expect(watches.watchStore.watch(WATCH_ID)?.state).toBe('removed');
    await watches.close();
  });

  it('fences #syncAckThrough against generation mismatch so gen-1 unacked watermark never acks gen-2 Worker (#502 GK-004)', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const k8 = fakeK8();
    const { watches, store } = await connected(k8, [row]);
    const binding = (await store.read()) as ConnectedBinding;

    // Seed a locally committed UNACKED gen-1 hit (seq 1, turn_committed = 1, acked_at = null) in watch.sqlite.
    watches.watchStore.recordInboxPage(
      binding.bindingId,
      [{ generation: 1, seq: 1, watchId: WATCH_ID, version: 1, checkedAt: 10, asOf: 10, value: 1.25, previous: 1.1 }],
      { catalog: CATALOG, isBotActive: () => true, now: 10 },
    );
    const pendingGroup = watches.watchStore.pendingTurnGroups()[0]!;
    watches.watchStore.commitTurnGroup(pendingGroup.turnKey, 'turn-gen1-local');
    expect(watches.watchStore.hasUnackedCommittedHits(binding.bindingId, 1)).toBe(true);

    // Worker has already moved to generation 2 and holds an UNSEEN hit seq 1 in gen-2 inbox!
    world.generation = 2;
    world.inbox = [];
    world.hit(1, WATCH_ID, 1);
    world.events.length = 0;

    // refresh() detects watch_inbox_generation_mismatch -> #syncAckThrough MUST NOT send ack 1 to gen 2!
    await watches.refresh();
    expect(watches.facts().connection).toBe('upgrade_needed');
    expect(world.events.filter(e => e.startsWith('ack '))).toEqual([]);
    expect(world.inbox).toHaveLength(1); // Unseen gen-2 hit seq 1 is still intact!

    // Contrast: same-generation template-only mismatch (gen 1, older digest) DOES still allow gen-1 ack to flush!
    world.generation = 1;
    world.digest = 'e'.repeat(64);
    world.inbox = [];
    world.hit(1, WATCH_ID, 1);
    world.events.length = 0;
    await watches.refresh();
    expect(watches.facts().connection).toBe('upgrade_needed');
    await vi.waitFor(() => expect(world.events).toContain('ack 1'));
    await watches.close();
  });

  it('lets a run read the source itself while the read for its card still waits, and then ignores the late answer', async () => {
    const realFetch = world.fetch;
    let holdDryRun = true;
    let dryRunEntered!: () => void;
    let releaseDryRun!: () => void;
    const entered = new Promise<void>(resolve => { dryRunEntered = resolve; });
    const gate = new Promise<void>(resolve => { releaseDryRun = resolve; });
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      if (new URL(String(input)).pathname === '/v1/dry-run' && holdDryRun) {
        holdDryRun = false;
        const res = await realFetch(input, init);
        dryRunEntered();
        await gate;
        return res;
      }
      return realFetch(input, init);
    }) as typeof fetch;
    const { watches } = await connected();
    const cards = cardsOf(watches);
    cards.face('late-read', 'watch_create', { config: CONFIG });
    await entered;
    expect(watches.watchStore.watchCheck('late-read')?.status).toBe('checking');
    expect(watches.switchExportRefusal()).toContain('pending watch dry-run checks');

    expect(await cards.run('late-read', 'watch_create', { config: CONFIG })).toMatchObject({ kind: 'done' });
    releaseDryRun();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(watches.watchStore.watchCheck('late-read')).toMatchObject({ status: 'applied', botId: 'b' });
    await watches.close();
  });

  it('finds a change that arrived without an answer, and never sends it again', async () => {
    const realFetch = world.fetch;
    let drop = true;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      const response = await realFetch(input, init);
      if (drop && init?.method === 'PUT') { drop = false; throw new TypeError('socket hang up'); }
      return response;
    }) as typeof fetch;
    const { watches } = await connected();
    const cards = cardsOf(watches);
    expect(await cards.run('lost', 'watch_create', { config: CONFIG })).toMatchObject({ kind: 'unknown' });
    const found = { kind: 'done', receipt: JSON.stringify({ watchId: newWatchId('lost'), version: 1, state: 'active' }) };
    expect(await cards.find('lost', 'watch_create')).toEqual(found);
    expect(world.events.filter(event => event.startsWith('PUT'))).toHaveLength(1);
    await watches.close();

    // The same after a restart.
    const { watches: restarted } = await service();
    expect(await cardsOf(restarted).find('lost', 'watch_create')).toEqual(found);
    await restarted.close();
  });

  it('says that a change did not happen only when it cannot arrive any more', async () => {
    const realFetch = world.fetch;
    let offline = false;
    let drop = true;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      if (offline) throw new TypeError('offline');
      if (drop && init?.method === 'PUT') { drop = false; throw new TypeError('socket hang up'); }
      return realFetch(input, init);
    }) as typeof fetch;
    let now = 1_764_850_000_000;
    const { watches } = await connected(fakeK8(), [{ id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 }], { now: () => now });
    world.watches.set(WATCH_ID, { version: 1, state: 'active' });
    drop = true;
    const cards = cardsOf(watches);
    expect(await cards.run('nowhere', 'watch_pause', { watchId: WATCH_ID })).toMatchObject({ kind: 'unknown' });
    expect(await cards.find('nowhere', 'watch_pause')).toMatchObject({ kind: 'unknown' });
    // Until then nobody else changes the watch, so a later look still compares the right thing.
    await expect(watches.setWatchState(WATCH_ID, 'removed')).rejects.toMatchObject({ code: 'watch_unreachable' });

    now += WRITE_ARRIVES_MS;
    offline = true;
    expect(await cards.find('nowhere', 'watch_pause')).toMatchObject({ kind: 'unknown' });
    offline = false;
    expect(await cards.find('nowhere', 'watch_pause')).toEqual({ kind: 'not_done', why: 'watch_unchanged: The watch was not changed.' });
    expect(watches.watchStore.watch(WATCH_ID)?.state).toBe('active');
    await watches.close();
  });

  it('does not say what became of a change when Cloudflare was disconnected before the answer', async () => {
    const realFetch = world.fetch;
    let drop = true;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      if (drop && init?.method === 'PUT') { drop = false; throw new TypeError('socket hang up'); }
      return realFetch(input, init);
    }) as typeof fetch;
    const { watches } = await connected();
    const cards = cardsOf(watches);
    expect(await cards.run('cut', 'watch_create', { config: CONFIG })).toMatchObject({ kind: 'unknown' });
    await watches.disconnect();
    expect(await cards.find('cut', 'watch_create')).toMatchObject({ kind: 'unknown' });
    await watches.close();
  });

  it('sends nothing for a card that was stopped while it waited for its turn', async () => {
    const realFetch = world.fetch;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    let hold = true;
    (world as { fetch: typeof fetch }).fetch = (async (input, init) => {
      if (hold && init?.method === 'PUT') { hold = false; started(); await gate; }
      return realFetch(input, init);
    }) as typeof fetch;
    const { watches } = await connected();
    const cards = cardsOf(watches);
    const first = cards.run('first', 'watch_create', { config: CONFIG });
    await entered;
    const stop = new AbortController();
    const second = cards.run('second', 'watch_create', { config: CONFIG }, stop.signal);
    stop.abort();
    const found = cards.find('second', 'watch_create');
    release();
    expect(await first).toMatchObject({ kind: 'done' });
    expect(await second).toMatchObject({ kind: 'not_done' });
    expect(await found).toMatchObject({ kind: 'not_done' });
    expect(world.events.filter(event => event.startsWith('PUT'))).toEqual([`PUT watch ${newWatchId('first')}`]);
    await watches.close();
  });

  it('knows that a data key arrived only from its own record, and tells no answer of Cloudflare', async () => {
    const { watches } = await connected();
    await scoped().write(credentialEntry(`source:${DATA_SECRET}`), DATA_KEY);
    await watches.credentialsChanged();
    const cards = cardsOf(watches);
    const draft = { name: DATA_SECRET };
    expect(cards.check(CLOUDFLARE_PUT_SECRET, draft)).toBeNull();
    world.onPutSecret = () => { throw new CloudflareCustodyError('cloudflare_api_error', `cf said: ${DATA_KEY}`); };
    const lost = await cards.run('key', CLOUDFLARE_PUT_SECRET, draft);
    expect(lost).toEqual({ kind: 'unknown', why: 'Cloudflare gave no clear answer: cloudflare_api_error' });
    expect(await cards.find('key', CLOUDFLARE_PUT_SECRET, draft)).toMatchObject({ kind: 'unknown' });

    world.onPutSecret = undefined;
    expect(await cards.run('key-2', CLOUDFLARE_PUT_SECRET, draft)).toEqual({ kind: 'done', receipt: JSON.stringify(draft) });
    expect(await cards.find('key-2', CLOUDFLARE_PUT_SECRET, draft)).toMatchObject({ kind: 'done' });
    expect(cards.check(CLOUDFLARE_PUT_SECRET, draft)).toMatch(/^watch_secret_missing/);
    await watches.close();
  });

  it('fences remote ack across onPage commit return and readerFetch when Worker advances to gen 2 while startBotTurn is held (#511 GK-001)', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const baseK8 = fakeK8();
    let holdFirstTurn = true;
    let turnEntered!: () => void;
    let releaseTurn!: () => void;
    const entered = new Promise<void>(resolve => { turnEntered = resolve; });
    const gate = new Promise<void>(resolve => { releaseTurn = resolve; });

    const k8: typeof baseK8 = {
      ...baseK8,
      startBotTurn: async input => {
        if (holdFirstTurn) {
          holdFirstTurn = false;
          turnEntered();
          await gate;
        }
        return baseK8.startBotTurn(input);
      },
    };
    const doorbellListeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
    const ringDoorbell = (latestSeq: number) => {
      for (const fn of doorbellListeners.get('message') ?? []) fn({ data: JSON.stringify({ latestSeq }) });
    };
    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG,
      custody, cf: () => fakeCf, changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({
        addEventListener: (type, listener) => {
          const list = doorbellListeners.get(type) ?? [];
          list.push(listener as (event: { data?: unknown }) => void);
          doorbellListeners.set(type, list);
        },
        close: () => { doorbellListeners.clear(); },
      }),
    });
    watches.watchStore.applyWatchWrite(row.botId, { watchId: row.id, version: 1, config: row.config, state: 'active' }, 1);
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    await watches.connect(ACCOUNT);

    // 1. Deliver gen-1 seq=1 hit -> reader starts commit(hits) -> startBotTurn() is HELD in flight!
    world.hit(1, WATCH_ID, 1);
    ringDoorbell(1);
    await entered;

    // 2. While gen-1 startBotTurn() is held, Worker advances to gen 2 with an UNSEEN hit seq=1 and refresh() detects mismatch!
    world.generation = 2;
    world.inbox = [];
    world.hit(1, WATCH_ID, 1);
    world.events.length = 0;
    const refreshPromise = watches.refresh();
    await vi.waitFor(() => expect(watches.facts().connection).toBe('upgrade_needed'));

    // 3. Release gen-1 startBotTurn() -> commit() finishes locally, MUST return ackThrough: 0 & send ZERO POST /v1/inbox/ack to gen 2!
    releaseTurn();
    await refreshPromise;
    await vi.waitFor(() => expect(baseK8.turns).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(world.events.filter(e => e.startsWith('ack '))).toEqual([]);
    expect(world.inbox).toHaveLength(1); // Unseen gen-2 hit seq=1 survives untouched!
    expect(watches.watchStore.hits(WATCH_ID)[0]?.turnCommitted).toBe(true);
    expect(watches.watchStore.hits(WATCH_ID)[0]?.ackedAt).toBeUndefined();
    await watches.close();
  });

  it('invalidates generation verification immediately on custody generation_mismatch in #sealAndDrain so held gen-1 turn never acks gen-2 (#515 GK-001)', async () => {
    const row: Watch = { id: WATCH_ID, botId: 'b', version: 1, config: CONFIG, state: 'active', createdAt: 1 };
    const baseK8 = fakeK8();
    let holdFirstTurn = true;
    let turnEntered!: () => void;
    let releaseTurn!: () => void;
    const turnStarted = new Promise<void>(resolve => { turnEntered = resolve; });
    const turnGate = new Promise<void>(resolve => { releaseTurn = resolve; });

    const k8: typeof baseK8 = {
      ...baseK8,
      startBotTurn: async input => {
        if (holdFirstTurn) {
          holdFirstTurn = false;
          turnEntered();
          await turnGate;
        }
        return baseK8.startBotTurn(input);
      },
    };
    let holdDeploy = true;
    let deployEntered!: () => void;
    let releaseDeploy!: () => void;
    const deployStarted = new Promise<void>(resolve => { deployEntered = resolve; });
    const deployGate = new Promise<void>(resolve => { releaseDeploy = resolve; });
    let sawSealMismatch = false;

    const wrappedCustody: AskCustody = async request => {
      if (request.op === 'seal_generation') {
        try {
          return await custody(request);
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code === 'generation_mismatch') sawSealMismatch = true;
          throw error;
        }
      }
      if (request.op === 'upgrade_template' && holdDeploy) {
        holdDeploy = false;
        deployEntered();
        await deployGate;
      }
      return custody(request);
    };

    const doorbellListeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
    const ringDoorbell = (latestSeq: number) => {
      for (const fn of doorbellListeners.get('message') ?? []) fn({ data: JSON.stringify({ latestSeq }) });
    };
    const store = watchBindingStore(watchBindingFile(root));
    const watches = await WatchService.create({
      store, dbPath: watchDbPath(), binding: await store.read(), template: TEMPLATE, catalog: CATALOG,
      custody: wrappedCustody, cf: () => fakeCf, changed: () => {}, fetch: (input, init) => world.fetch(input, init),
      openDoorbell: () => ({
        addEventListener: (type, listener) => {
          const list = doorbellListeners.get(type) ?? [];
          list.push(listener as (event: { data?: unknown }) => void);
          doorbellListeners.set(type, list);
        },
        close: () => { doorbellListeners.clear(); },
      }),
    });
    watches.watchStore.applyWatchWrite(row.botId, { watchId: row.id, version: 1, config: row.config, state: 'active' }, 1);
    await watches.prepare({ enabledBots: () => ['b'] });
    await watches.bind(k8);
    await watches.connect(ACCOUNT);

    // Put Host in same-generation template-only upgrade_needed (gen 1 verified in #status).
    world.digest = 'e'.repeat(64);
    await watches.refresh();
    expect(watches.facts().connection).toBe('upgrade_needed');

    // 1. Deliver gen-1 seq=1 hit -> reader starts commit(hits) -> startBotTurn() is HELD in flight!
    world.hit(1, WATCH_ID, 1);
    ringDoorbell(1);
    await turnStarted;

    // 2. While gen-1 startBotTurn() is held, Worker advances to gen 2 with an UNSEEN hit seq=1!
    world.generation = 2;
    world.inbox = [];
    world.hit(1, WATCH_ID, 1);
    world.events.length = 0;

    // 3. Call upgradeTemplate() -> #sealAndDrain observes custody seal_generation = generation_mismatch,
    //    immediately invalidates #status + sets #aheadOfRecord = true, and pauses inside held deploy!
    const upgradePromise = watches.upgradeTemplate();
    await deployStarted;
    expect(sawSealMismatch).toBe(true);

    // 4. Release held gen-1 startBotTurn() while deploy is still in flight -> ZERO POST /v1/inbox/ack sent to gen 2!
    releaseTurn();
    await vi.waitFor(() => expect(baseK8.turns).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(world.events.filter(e => e.startsWith('ack '))).toEqual([]);
    expect(world.inbox).toHaveLength(1); // Unseen gen-2 hit seq=1 survives untouched!

    // 5. Release deploy -> upgrade finishes to gen 2, new gen-2 reader delivers and acks gen-2's unseen hit seq=1!
    releaseDeploy();
    await upgradePromise;
    await vi.waitFor(() => expect(baseK8.turns).toHaveLength(2));
    await vi.waitFor(() => expect(world.events).toContain('ack 1'));
    expect(world.inbox).toHaveLength(0);
    await watches.close();
  });
});

const runFileAsync = promisify(execFile);
/**
 * Real pinned `cf` CLI smoke test (`src/watch/cf-pin.json`): validates the Build Output Specification v1
 * written by `writePrebuiltWatchWorker` against `cf deploy --prebuilt --dry-run` with no Cloudflare credentials.
 */
describe.runIf(process.env.CI === 'true')('real pinned cf deploy --prebuilt --dry-run', () => {
  it('validates generated Build Output Specification v1 for initial connect and upgrade without credentials', { timeout: 180_000 }, async () => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'byok-cf-real-'));
    try {
      const installPrefix = path.join(scratch, 'prefix');
      await mkdir(installPrefix, { recursive: true });
      const npm = npmNodeInvocation(process.env);
      const spec = `${CF_CLI_PIN.package}@${CF_CLI_PIN.version}`;
      await runFileAsync(
        npm.command,
        [...npm.args, 'install', '--prefix', installPrefix, '--ignore-scripts', '--no-audit', '--no-fund', '--no-progress', spec],
        { cwd: installPrefix, env: process.env, timeout: 150_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      );
      const pkgPath = path.join(installPrefix, 'node_modules', CF_CLI_PIN.package, 'package.json');
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { version?: string; bin?: string | Record<string, string> };
      expect(pkg.version).toBe(CF_CLI_PIN.version);
      const relBin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.cf;
      expect(typeof relBin).toBe('string');
      const cfEntry = path.resolve(path.dirname(pkgPath), relBin!);
      const cfCommand = { command: process.platform === 'win32' ? npm.command : 'node', args: [cfEntry] };

      const emptyHome = path.join(scratch, 'home');
      await mkdir(emptyHome, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: emptyHome,
        XDG_CONFIG_HOME: emptyHome,
        XDG_CACHE_HOME: emptyHome,
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
        CLOUDFLARE_TELEMETRY_DISABLED: '1',
        NO_COLOR: '1',
      };
      delete env.CLOUDFLARE_API_TOKEN;
      delete env.CLOUDFLARE_API_KEY;
      delete env.FORCE_COLOR;

      const template: WatchTemplate = {
        bytes: new TextEncoder().encode('export class WatchHub {} export default { fetch() { return new Response("ok"); } };\n'),
        compatibilityDate: '2026-11-25',
      };
      const digest = await watchTemplateDigest(template.bytes);

      for (const generation of [1, 2]) {
        const workDir = path.join(scratch, `deploy-gen-${generation}`);
        await mkdir(workDir, { recursive: true });
        await writePrebuiltWatchWorker(workDir, {
          scriptName: 'byok-watch-abcd1234',
          bindingId: 'abcd1234',
          generation,
          templateDigest: digest,
          template,
        });
        const { stdout, stderr } = await runFileAsync(
          cfCommand.command,
          [...cfCommand.args, 'deploy', '--prebuilt', '--dry-run'],
          { cwd: workDir, env, timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true },
        );
        const output = `${stdout}\n${stderr}`;
        expect(output).toContain('env.BYOK_WATCH_HUB (WatchHub, defined in byok-watch-abcd1234)');
        expect(output).toContain('env.BYOK_WATCH_BINDING_ID ("abcd1234")');
        expect(output).toContain(`env.BYOK_WATCH_GENERATION ("${generation}")`);
        expect(output).toContain('env.BYOK_WATCH_TEMPLATE_DIGEST');
        expect(output).toContain('--dry-run: exiting now.');
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});

it('can be left out: the rest of the Host needs nothing of the watches, types included', async () => {
  const app = path.resolve(import.meta.dirname, '../../..');
  const modules = path.resolve(app, '../../node_modules');
  const root = await mkdtemp(path.join(os.tmpdir(), 'desktop-no-watch-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'tsconfig.json');
  await writeFile(project, JSON.stringify({
    extends: path.join(app, 'tsconfig.json'), compilerOptions: { typeRoots: [path.join(modules, '@types')] },
    include: [], files: [path.join(app, 'src/host/compose.ts')],
  }));
  const { stdout } = await promisify(execFile)(process.execPath, [path.join(modules, 'typescript/bin/tsc'), '-p', project, '--listFilesOnly'], { maxBuffer: 16 * 1024 * 1024 });
  const files = stdout.trim().split(/\r?\n/u);
  expect(files.some(file => file.endsWith('src/host/compose.ts'))).toBe(true);
  expect(files.filter(file => /src\/(?:host\/)?watch\/|watch-worker/u.test(file))).toEqual([]);
}, 60_000);
