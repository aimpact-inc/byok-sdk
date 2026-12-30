import { createServer, type Server } from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hash as canonicalHash } from '@byok-sdk/kernel';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import {
  deviceAssertion,
  taskAssertion,
  type AgentHomeProjectionCompletionRequest,
  type AgentHomeProjectionPayload,
} from '@byok-sdk/wire';
import { AgentHomeManager } from '../agent-home.js';
import {
  Assertions,
  AssertionError,
  BadAudienceError,
  LIFETIME_MS,
  requestDeviceAssertion,
  requestTaskAssertion,
} from '../assertions.js';
import { EmbeddedPairingError } from '../daemon/daemon-errors.js';
import {
  DeviceRoot,
  HomeError,
  type HomeUse,
  resolveHostLayout,
  tenantKeyFor,
} from '../homes.js';
import { Identity, IdentityError, forget, stored } from '../identity.js';
import { InMemoryProfileStore, Profiles, ProjectionError } from '../profiles.js';
import {
  ProviderError,
  Providers,
  checkAddress,
  checkTemperature,
  isLanHost,
  refusalCode,
  type Provider,
} from '../providers.js';
import { SqliteProviderProfileStore } from '../sqlite-profile-store.js';
import { InMemoryProviderProfileStore } from '../profile-store.js';
import { InMemoryDeviceCredentialBackend } from './fixtures/device-credentials.js';

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-parts-a-'));
});

afterEach(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

async function startPairServer(options?: {
  readonly tenantId?: string;
  readonly deviceId?: string;
  readonly rejectCode?: boolean;
  readonly conflictOnce?: boolean;
}): Promise<{ server: Server; url: string; setDeviceId: (id: string) => void; close: () => Promise<void> }> {
  const tenantId = options?.tenantId ?? 'tenant-alpha';
  let deviceId = options?.deviceId ?? 'device-alpha';
  let conflicts = options?.conflictOnce ? 1 : 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      res.setHeader('content-type', 'application/json');
      if (req.url === '/byok/pair' && req.method === 'POST') {
        if (options?.rejectCode || body.pairingCode === 'BAD-CODE') {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: 'invalid pairing code', code: 'pairing_code_invalid' }));
          return;
        }
        if (conflicts > 0) {
          conflicts -= 1;
          res.statusCode = 409;
          res.end(JSON.stringify({
            error: 'device superseded',
            code: 'device_superseded',
            currentDeviceDigest: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          }));
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({
          tenantId,
          deviceId,
          accessToken: 'tok-initial',
          expiresIn: 3600,
        }));
        return;
      }
      if (req.url === '/byok/challenge' && req.method === 'POST') {
        res.statusCode = 200;
        res.end(JSON.stringify({ nonce: 'nonce-123' }));
        return;
      }
      if (req.url === '/byok/token' && req.method === 'POST') {
        res.statusCode = 200;
        res.end(JSON.stringify({ accessToken: 'tok-renewed', expiresIn: 3600 }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('unexpected address');
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    setDeviceId: (id: string) => { deviceId = id; },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe('DeviceRoot and Homes', () => {
  it('opens root, rejects second owner as busy, recovers orphan workers with retry, and cleans tmp', async () => {
    const rootPath = path.join(tempRoot, 'device-root');
    let attempts = 0;
    const seenOrphans: (string | undefined)[] = [];
    const root = await DeviceRoot.open(rootPath, {
      processLedger: {
        async reconcile() {
          attempts += 1;
          if (attempts === 1) throw new Error('worker group still alive');
          return { recorded: 1, found: 1, terminated: 1, survived: 0, liveWriter: 0 };
        },
      },
    });
    const unsub = root.onOrphans((state) => seenOrphans.push(state?.message));
    await expect(DeviceRoot.open(rootPath)).rejects.toMatchObject({ code: 'busy' });

    const tmpMarker = path.join(root.path, 'tmp', 'stale');
    await fs.mkdir(path.dirname(tmpMarker), { recursive: true });
    await fs.writeFile(tmpMarker, 'leftover');

    const homes = await root.recover({ retryDelayMs: 5, maxRetryDelayMs: 10 });
    unsub();
    expect(attempts).toBe(2);
    expect(seenOrphans[0]).toContain('worker group still alive');
    expect(seenOrphans.at(-1)).toBeUndefined();
    expect(root.orphans()).toBeUndefined();
    await expect(fs.stat(tmpMarker)).rejects.toThrow();

    expect(homes.restartNeeded()).toEqual([]);
    const layout = resolveHostLayout({ productId: 'demo-app', productName: 'DemoApp', platform: 'linux', homeDir: '/home/tester' });
    expect(layout.agentHomes).toBe('/home/tester/.local/share/demo-app/agents');

    await homes.close();
  });

  it('acquires writer/reader leases, rejects unsupported access and invalid ids, remembers reader sessions, and pins reader sessions', async () => {
    const rootPath = path.join(tempRoot, 'homes-root');
    const root = await DeviceRoot.open(rootPath);
    const homes = await root.recover();

    await expect(homes.acquire('agent-1', 'memory_commit')).rejects.toMatchObject({ code: 'unsupported', access: 'memory_commit' });
    await expect(homes.acquire('agent-1', 'projection')).rejects.toMatchObject({ code: 'unsupported', access: 'projection' });
    await expect(homes.acquire('agent-1', 'retention_cleanup')).rejects.toMatchObject({ code: 'unsupported', access: 'retention_cleanup' });
    await expect(homes.acquire('../bad', 'writer')).rejects.toMatchObject({ code: 'invalid_agent' });
    await expect(homes.read('agent-1', 'bad/run')).rejects.toMatchObject({ code: 'invalid_run' });

    const writer = await homes.acquire('agent-1', 'writer');
    expect(writer.isReader).toBe(false);
    expect(writer.path).toBe(path.join(homes.path, 'agents', 'agent-1'));
    expect(writer.runPath).toBeUndefined();
    await expect(homes.acquire('agent-1', 'writer')).rejects.toMatchObject({ code: 'busy' });

    const reader = await homes.read('agent-1', 'run-1');
    expect(reader.isReader).toBe(true);
    expect(reader.runPath).toBe(path.join(homes.path, 'agents', 'agent-1', '.byok', 'runs', 'run-1'));
    await reader.remember('sess-1');
    expect(await homes.isOfReader('agent-1', 'sess-1')).toBe(true);
    expect(await homes.isOfReader('agent-1', 'sess-missing')).toBe(false);
    await reader.release();

    const resumed = await homes.read('agent-1', 'run-2', 'sess-1');
    expect(resumed.runPath).toBe(path.join(homes.path, 'agents', 'agent-1', '.byok', 'runs', 'run-1'));
    await resumed.release();

    await expect(homes.read('agent-1', 'run-3', 'sess-missing')).rejects.toMatchObject({ code: 'no_session' });
    homes.pinReaderSessions({ agentId: 'agent-1', profileRevision: '1' }, ['sess-1']);

    const homeUse: HomeUse = { isReader: true, resume: 'sess-1', memory: 'read', project: 'alpha' };
    expect(homeUse.project).toBe('alpha');

    await writer.release();
    expect(writer.path).toBeUndefined();
    await homes.close();
  });

  it('quarantines tenant homes and throws HomeError(other_tenant) when tenant changes mid-run', async () => {
    const rootPath = path.join(tempRoot, 'tenant-root');
    const tenantA = tenantKeyFor('https://host-a.example', 'tenant-1');
    const tenantB = tenantKeyFor('https://host-b.example', 'tenant-1');
    expect(tenantA).not.toBe(tenantB);
    expect(tenantKeyFor('http://127.0.0.1:4000', 't1')).toBe(tenantKeyFor('http://localhost:9999', 't1'));

    const root1 = await DeviceRoot.open(rootPath);
    root1.setTenant(tenantA);
    const homes1 = await root1.recover();
    const leaseA = await homes1.acquire('agent-a', 'writer');
    await fs.writeFile(path.join(leaseA.path!, 'note.txt'), 'from-a');
    await leaseA.release();

    root1.setTenant(tenantB);
    await expect(homes1.acquire('agent-a', 'writer')).rejects.toMatchObject({
      code: 'other_tenant',
    } satisfies Partial<HomeError>);
    await homes1.close();

    const root2 = await DeviceRoot.open(rootPath);
    root2.setTenant(tenantB);
    const homes2 = await root2.recover();
    const leaseB = await homes2.acquire('agent-a', 'writer');
    await expect(fs.stat(path.join(leaseB.path!, 'note.txt'))).rejects.toThrow();
    await leaseB.release();
    await homes2.close();

    const root3 = await DeviceRoot.open(rootPath);
    root3.setTenant(tenantA);
    const homes3 = await root3.recover();
    const leaseA2 = await homes3.acquire('agent-a', 'writer');
    expect(await fs.readFile(path.join(leaseA2.path!, 'note.txt'), 'utf8')).toBe('from-a');
    await leaseA2.release();
    await homes3.close();
  });
});

describe('Identity', () => {
  it('pairs, keeps 0.57.1 device.json format, reads stored, unpairs, and supports pairEmbedded', async () => {
    const srv = await startPairServer({ tenantId: 'tenant-123', deviceId: 'dev-123' });
    const rootPath = path.join(tempRoot, 'id-root');
    const creds = new InMemoryDeviceCredentialBackend();
    const root = await DeviceRoot.open(rootPath);
    try {
      const identity = await Identity.open(
        root,
        { serverUrl: srv.url, productId: 'prod-a', deviceName: 'devbox' },
        creds,
      );
      expect(identity.installation()).toBeUndefined();
      expect(identity.origin()).toBe(srv.url);

      const bad = await identity.pair('BAD-CODE').catch((err) => err);
      expect(bad).toBeInstanceOf(IdentityError);
      expect((bad as IdentityError).code).toBe('code_rejected');

      const installed = await identity.pair('GOOD-CODE');
      expect(installed).toEqual({ tenantId: 'tenant-123', deviceId: 'dev-123' });
      expect(identity.tenant()).toBe('tenant-123');
      expect(identity.pairing()).toEqual({
        origin: srv.url,
        productId: 'prod-a',
        installation: installed,
      });

      const deviceJson = JSON.parse(await fs.readFile(path.join(rootPath, 'device.json'), 'utf8')) as Record<string, unknown>;
      expect(Object.keys(deviceJson).sort()).toEqual(['deviceId', 'devicePublicKey', 'tenantId']);

      const cold = await stored({ rootPath, productId: 'prod-a', origin: srv.url, credentials: creds });
      expect(cold.paired?.installation).toEqual(installed);
      expect(cold.unfinished).toBeUndefined();

      expect(await identity.accessToken()).toBe('tok-initial');
      identity.rejectToken('tok-stale');
      expect(await identity.accessToken()).toBe('tok-initial');
      identity.rejectToken('tok-initial');
      expect(await identity.accessToken()).toBe('tok-renewed');
      await identity.unpair();
      expect(identity.installation()).toBeUndefined();

      const embeddedServer = {
        machines: { list: async () => [] as { deviceId: string }[] },
        pairing: { createPairingCode: async () => ({ code: 'EMB-CODE' }) },
      };
      const embedded = await identity.pairEmbedded(embeddedServer);
      expect(embedded).toEqual({ deviceId: 'dev-123' });

      await expect(identity.pairEmbedded({
        machines: { list: async () => [{ deviceId: 'other-device' }] },
        pairing: { createPairingCode: async () => ({ code: 'NEVER' }) },
      })).rejects.toBeInstanceOf(EmbeddedPairingError);

      await forget(root, 'prod-a', creds, { origin: srv.url });
      expect((await stored({ rootPath, productId: 'prod-a', origin: srv.url, credentials: creds })).paired).toBeUndefined();
      await identity.stop();
    } finally {
      await root.close();
      await srv.close();
    }
  });

  it('refuses unpair with IdentityError(homes) when keepHomes fails', async () => {
    const srv = await startPairServer({ tenantId: 'tenant-homes', deviceId: 'dev-homes' });
    const rootPath = path.join(tempRoot, 'id-homes-fail');
    const creds = new InMemoryDeviceCredentialBackend();
    const root = await DeviceRoot.open(rootPath);
    try {
      const identity = await Identity.open(
        root,
        { serverUrl: srv.url, productId: 'prod-h', deviceName: 'devbox' },
        creds,
      );
      await identity.pair('GOOD-CODE');
      const originalKeep = root.keepHomes.bind(root);
      root.keepHomes = async () => { throw new Error('disk full'); };
      const err = await identity.unpair().catch((e) => e);
      expect(err).toBeInstanceOf(IdentityError);
      expect((err as IdentityError).code).toBe('homes');
      expect(identity.installation()).toEqual({ tenantId: 'tenant-homes', deviceId: 'dev-homes' });
      root.keepHomes = originalKeep;
      await identity.stop();
    } finally {
      await root.close();
      await srv.close();
    }
  });

  it('marks unmarked homes as unknown when forget is called without origin', async () => {
    const srv = await startPairServer({ tenantId: 'tenant-no-origin', deviceId: 'dev-no-origin' });
    const rootPath = path.join(tempRoot, 'id-forget-no-origin');
    const creds = new InMemoryDeviceCredentialBackend();
    const root = await DeviceRoot.open(rootPath);
    try {
      const identity = await Identity.open(
        root,
        { serverUrl: srv.url, productId: 'prod-no', deviceName: 'devbox' },
        creds,
      );
      await identity.pair('GOOD-CODE');
      await fs.mkdir(path.join(rootPath, 'agents', 'agent-unmarked'), { recursive: true });
      await forget(root, 'prod-no', creds);
      expect(await fs.readFile(path.join(rootPath, 'homes-tenant'), 'utf8')).toBe('unknown');
      await identity.stop();
    } finally {
      await root.close();
    }

    const nextTenant = tenantKeyFor(srv.url, 'tenant-next');
    const root2 = await DeviceRoot.open(rootPath);
    root2.setTenant(nextTenant);
    const homes2 = await root2.recover();
    try {
      const lease = await homes2.acquire('agent-unmarked', 'writer');
      await lease.release();
      expect(await fs.readFile(path.join(rootPath, 'homes-tenant'), 'utf8')).toBe(nextTenant);
    } finally {
      await homes2.close();
      await srv.close();
    }
  });
});

describe('Providers', () => {
  it('validates address, temperature, headers, puts/resolves over 0.57.1 SQLite schema, keeps revision on key rotation, and tracks elsewhere', async () => {
    expect(() => checkAddress('http://example.com/v1', false)).toThrow(ProviderError);
    expect(() => checkAddress('https://user:pass@example.com/v1', false)).toThrow(ProviderError);
    expect(() => checkAddress('http://192.168.1.5:11434/v1', false)).toThrow(ProviderError);
    expect(() => checkAddress('http://192.168.1.5:11434/v1', true)).not.toThrow();
    expect(() => checkAddress('http://0.0.0.0:11434/v1', true)).toThrow(ProviderError);
    expect(isLanHost('macmini.local')).toBe(true);
    expect(isLanHost('box.ts.net')).toBe(true);
    expect(isLanHost('example.com')).toBe(false);
    expect(() => checkTemperature(Number.NaN)).toThrow(ProviderError);
    expect(() => checkTemperature(Number.POSITIVE_INFINITY)).toThrow(ProviderError);
    expect(refusalCode('missing_key')).toBe('provider_profile_key_missing');

    const rootPath = path.join(tempRoot, 'prov-root');
    const root = await DeviceRoot.open(rootPath);
    const dbPath = path.join(rootPath, 'providers.sqlite');
    const sqliteStore = new SqliteProviderProfileStore({ path: dbPath });
    const secretStore = new InMemoryKeyStore();
    const providers = Providers.open(root, {
      profileStore: sqliteStore,
      secretStore,
      place: { kind: 'system' },
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });
    const otherPlaceProviders = Providers.open(root, {
      profileStore: sqliteStore,
      secretStore,
      place: { kind: 'file', path: '/tmp/alt.keys' },
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });

    try {
      const base: Provider = {
        protocol: 'openai_chat',
        vendor: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o',
        contextTokens: 128_000,
        outputTokens: 4_096,
        temperature: -0,
        headers: { 'X-Title': 'demo' },
      };

      const badTemp = await providers.put('main', { ...base, temperature: Number.NaN }, ['image-input'], { kind: 'set', key: 'sk-1' }).catch((e) => e);
      expect(badTemp).toBeInstanceOf(ProviderError);
      expect((badTemp as ProviderError).code).toBe('temperature');

      const badHeader = await providers.put('main', { ...base, headers: { Authorization: 'Bearer x' } }, [], { kind: 'set', key: 'sk-1' }).catch((e) => e);
      expect(badHeader).toBeInstanceOf(ProviderError);
      expect((badHeader as ProviderError).code).toBe('headers');

      const badTokens = await providers.put('main', { ...base, contextTokens: Number.MAX_SAFE_INTEGER + 1 }, [], { kind: 'set', key: 'sk-1' }).catch((e) => e);
      expect(badTokens).toBeInstanceOf(ProviderError);
      expect((badTokens as ProviderError).code).toBe('tokens');

      const put1 = await providers.put('main', base, ['image-input'], { kind: 'set', key: 'sk-1' });
      expect(put1.key).toBe('stored');
      expect(Object.is(put1.provider.temperature, 0)).toBe(true);

      // Rotating only the key leaves revision and hash unchanged.
      const put2 = await providers.put('main', base, ['image-input'], { kind: 'set', key: 'sk-2' });
      expect(put2.binding).toEqual(put1.binding);

      const resolved = await providers.resolve({ ...put1.binding, requiredCapabilities: [] }, 'gpt-4o');
      expect(resolved.key).toBe('sk-2');
      expect(resolved.seesImages).toBe(false);

      const resolvedImg = await providers.resolve(put1.binding);
      expect(resolvedImg.seesImages).toBe(true);

      await expect(providers.resolve({ ...put1.binding, profileRevision: '999' })).rejects.toMatchObject({
        code: 'refused',
        refusal: 'other_revision',
        refusalCode: 'provider_profile_revision_mismatch',
      });
      await expect(providers.resolve(put1.binding, 'other-model')).rejects.toMatchObject({
        code: 'refused',
        refusal: 'other_model',
      });

      // Missing key state refuses resolution.
      const putMissing = await providers.put('no-key', { ...base, model: 'gpt-4o-mini' }, [], { kind: 'missing' });
      expect(putMissing.key).toBe('missing');
      await expect(providers.resolve(putMissing.binding)).rejects.toMatchObject({
        code: 'refused',
        refusal: 'missing_key',
      });

      // Nothing to keep when address changes.
      await expect(providers.put('main', { ...base, baseUrl: 'https://other.example/v1' }, [], { kind: 'keep' })).rejects.toMatchObject({
        code: 'nothing_to_keep',
      });

      // Track multiple secret stores via elsewhere().
      await otherPlaceProviders.put('main', base, ['image-input'], { kind: 'keep' });
      expect(await providers.elsewhere('main')).toEqual([{ kind: 'file', path: '/tmp/alt.keys' }]);
      expect(await providers.remove('main')).toBe(true);
      expect(await otherPlaceProviders.elsewhere('main')).toEqual([]);
      expect(await sqliteStore.get('main')).toBeDefined();

      // Reopen with 0.57.1 SqliteProviderProfileStore directly to confirm DDL parity.
      const reopened = new SqliteProviderProfileStore({ path: dbPath, readOnly: true });
      expect(await reopened.get('no-key')).toBeDefined();
      await reopened.close();
    } finally {
      await providers.close();
      await root.close();
    }
  });

  it('rejects LAN HTTP URLs that 0.57.1 provider_profile schema cannot represent', async () => {
    const rootPath = path.join(tempRoot, 'prov-lan');
    const root = await DeviceRoot.open(rootPath);
    const providers = Providers.open(root, {
      profileStore: new InMemoryProviderProfileStore(),
      secretStore: new InMemoryKeyStore(),
    });
    try {
      await expect(providers.put('lan', {
        protocol: 'openai_chat',
        baseUrl: 'http://192.168.1.50:11434/v1',
        allowLanHttp: true,
        model: 'llama3',
        contextTokens: 8192,
        outputTokens: 1024,
      }, [], { kind: 'not_needed' })).rejects.toMatchObject({ code: 'base_url' });
    } finally {
      await providers.close();
      await root.close();
    }
  });
});

describe('Profiles', () => {
  it('validates persona hash, orders revisions, writes 0.57.1 AGENTS.md home layout, sends receipts, and enforces session binding', async () => {
    const rootPath = path.join(tempRoot, 'profiles-root');
    const homeManager = new AgentHomeManager({ hostStorageRoot: rootPath });
    const store = new InMemoryProfileStore();
    const receipts: AgentHomeProjectionCompletionRequest[] = [];
    const profiles = new Profiles(store, { complete: async (c) => { receipts.push(c); } }, { homeManager });

    const makePush = (rev: string, reqId: string, persona: string, hostRevision?: number): AgentHomeProjectionPayload => {
      const projection = { schemaVersion: 'bot-profile.v1', persona };
      return {
        requestId: reqId,
        agentRef: { agentId: 'bot-1', profileRevision: rev },
        projectionHash: `sha256:${canonicalHash(projection)}`,
        projection,
        ...(hostRevision === undefined ? {} : { hostRevision }),
      };
    };

    const pushV2 = makePush('2', '00000000-0000-4000-8000-000000000002', 'You are Bot V2.', 1);
    expect(await profiles.take(pushV2)).toBe('applied');
    expect(await fs.readFile(path.join(rootPath, 'agents', 'bot-1', 'AGENTS.md'), 'utf8')).toBe('You are Bot V2.');
    expect(receipts.at(-1)?.outcome).toBe('applied');

    expect(await profiles.take(makePush('1', '00000000-0000-4000-8000-000000000001', 'Old'))).toBe('stale');
    expect(await profiles.take(makePush('2', '00000000-0000-4000-8000-000000000022', 'You are Bot V2.', 1))).toBe('idempotent');
    expect(await profiles.take(makePush('2', '00000000-0000-4000-8000-000000000023', 'Different', 1))).toBe('conflict');

    const badHash = { ...makePush('3', '00000000-0000-4000-8000-000000000003', 'Tampered'), projectionHash: `sha256:${'0'.repeat(64)}` };
    await expect(profiles.take(badHash)).rejects.toBeInstanceOf(ProjectionError);

    await profiles.bindSession({
      attemptId: 'att-1',
      agentRef: { agentId: 'bot-1', profileRevision: '2' },
      runtimeId: 'pi',
      withoutAsking: false,
      newSessionRef: 'sess-a',
    });
    expect(profiles.of('att-1')).toEqual({
      profileRevision: '2',
      projectionHash: pushV2.projectionHash,
    });
    await expect(profiles.bindSession({
      attemptId: 'att-2',
      agentRef: { agentId: 'bot-1', profileRevision: '2' },
      runtimeId: 'pi',
      withoutAsking: true,
      resumeSessionRef: 'sess-a',
    })).rejects.toMatchObject({ code: 'record' });
    profiles.forget('att-1');
    expect(profiles.of('att-1')).toBeUndefined();

    // Replay into an empty ProfileStore after disk already applied the projection.
    const emptyStore = new InMemoryProfileStore();
    const replayed = new Profiles(emptyStore, { complete: async () => {} }, { homeManager });
    expect(await replayed.take(makePush('2', '00000000-0000-4000-8000-000000000099', 'You are Bot V2.', 1))).toBe('idempotent');
    expect((await replayed.brief({ agentId: 'bot-1', profileRevision: '2' })).instructions).toBe('You are Bot V2.');
  });
});

describe('Assertions', () => {
  it('validates audiences, signs and verifies device and task assertions, enforces task close and re-pairing, and exposes control-socket clients', async () => {
    expect(LIFETIME_MS).toBe(120_000);
    expect(typeof requestDeviceAssertion).toBe('function');
    expect(typeof requestTaskAssertion).toBe('function');

    const srv1 = await startPairServer({ tenantId: 'tenant-1', deviceId: 'dev-1' });
    const rootPath = path.join(tempRoot, 'assert-root');
    const creds = new InMemoryDeviceCredentialBackend();
    const root = await DeviceRoot.open(rootPath);
    try {
      const identity = await Identity.open(
        root,
        { serverUrl: srv1.url, productId: 'prod-assert', deviceName: 'devbox' },
        creds,
      );
      expect(() => new Assertions(identity, ['dup', 'dup'])).toThrow(BadAudienceError);
      expect(() => new Assertions(identity, [' padded '])).toThrow(BadAudienceError);

      const assertions = new Assertions(identity, ['api.example']);
      expect(assertions.knows('api.example')).toBe(true);
      expect(assertions.knows('unknown')).toBe(false);
      await expect(assertions.device('unknown')).rejects.toMatchObject({ code: 'audience' });
      await expect(assertions.device('api.example')).rejects.toMatchObject({ code: 'identity' });

      await identity.pair('GOOD-CODE');
      const record = await creds.read();
      expect(record).toBeDefined();
      const row = {
        tenantId: record!.tenantId,
        productId: 'prod-assert',
        deviceId: record!.deviceId,
        publicKey: record!.devicePublicKey,
        proofKeyId: 'identity',
        proofKeyEpoch: 0,
        revoked: false,
      };

      const devEnv = await assertions.device('api.example');
      await deviceAssertion.verify(
        devEnv,
        { issuer: srv1.url, productId: 'prod-assert', audience: 'api.example' },
        row,
        new Date(devEnv.protected.issuedAt),
      );

      const task = assertions.forTask('task-1', { agentId: 'bot-1', profileRevision: '1' });
      const tool = task.toolset('toolset-a');
      const taskEnv = await tool.issue('api.example');
      await taskAssertion.verify(
        taskEnv,
        { issuer: srv1.url, productId: 'prod-assert', audience: 'api.example' },
        row,
        new Date(taskEnv.protected.issuedAt),
      );
      expect(taskEnv.protected.toolsetId).toBe('toolset-a');
      expect(taskEnv.protected.jti).not.toBe(devEnv.protected.jti);

      // Re-pairing invalidates assertions for the previous task's installation.
      srv1.setDeviceId('dev-2');
      await identity.pair('REPAIR-CODE');
      await expect(tool.issue('api.example')).rejects.toMatchObject({
        code: 'other_pairing',
      } satisfies Partial<AssertionError>);

      task.close();
      await expect(tool.issue('api.example')).rejects.toMatchObject({
        code: 'task_over',
      } satisfies Partial<AssertionError>);
      await identity.stop();
    } finally {
      await root.close();
      await srv1.close();
    }
  });
});
