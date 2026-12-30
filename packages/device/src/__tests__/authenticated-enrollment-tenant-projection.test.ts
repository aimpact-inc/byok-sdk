import { freshTestAgentRef, testAgentHomeConfig } from './fixtures/test-agent';
import { createTestDeviceStore } from './fixtures/device-credentials';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEnvelope } from '@byok-sdk/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthManager } from '../daemon/auth-manager';
import { type Daemon } from '../daemon/create-daemon';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { AgentSessionHandoffStore } from '../daemon/agent-session-handoff-store';
import type { JournalReceipt, LocalTaskJournal, ReceivedEnvelopeRecord } from '../daemon/journal/journal';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from './fixtures/test-server';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

// A sessionless v3 Agent offer is a fresh one in v4, and a fresh offer carries the egress policy.
const FRESH_OFFER = { session: { mode: 'fresh' as const }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY };

const roots: string[] = [];
let server: TestServer | undefined;
let daemon: Daemon | undefined;

async function tmpDir(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await daemon?.stop();
  daemon = undefined;
  await server?.close();
  server = undefined;
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

class CapturingJournal implements LocalTaskJournal {
  readonly appended: ReceivedEnvelopeRecord[] = [];

  async appendEnvelope(record: ReceivedEnvelopeRecord): Promise<JournalReceipt> {
    this.appended.push(record);
    return {
      envelopeId: record.envelopeId,
      seq: record.seq,
      bytesHash: record.bytesHash,
      committedAt: new Date().toISOString(),
      created: true,
    };
  }

  async appendWithheldOffer(): Promise<never> { throw new Error('not used'); }
  async recordAdmission(): Promise<void> {}
  async recordTransition(): Promise<void> {}
  async recordDeviceExecution(): Promise<void> {}
  async recordTerminal(): Promise<void> {}
  async listPendingTerminals(): Promise<[]> { return []; }
  async confirmTerminal(): Promise<void> {}
  async rejectTerminal(): Promise<void> {}
  async replaceRefusedTerminal(): Promise<void> {}
  async listRecoveryTasks(): Promise<[]> { return []; }
  async readTask(): Promise<undefined> { return undefined; }
  async readTaskCancellation(): Promise<undefined> { return undefined; }
  async listRecoverable(): Promise<[]> { return []; }
  async markRecovered(): Promise<void> {}
  async measureUsage(): Promise<never> { throw new Error('not used'); }
  async listPrunableConfirmedTasks(): Promise<string[]> { return []; }
  async pruneConfirmedJournalTask(): Promise<boolean> { return false; }
  async compact(): Promise<never> { throw new Error('not used'); }
  async close(): Promise<void> {}
}

describe('authenticated enrollment tenant projection', () => {
  it('persists exact tenant binding and reads it unchanged after restart', async () => {
    server = await TestServer.start();
    server.setPairingTenantId('restart-code', 'tenant-restart');
    const store = createTestDeviceStore(await tmpDir('byok-enrollment-restart-'));
    const paired = await new AuthManager({ serverUrl: server.url, store }).pair('restart-code');

    const restarted = await new AuthManager({ serverUrl: server.url, store }).loadExisting();

    expect(paired.tenantId).toBe('tenant-restart');
    expect(restarted).toEqual(paired);
  });

  it('refuses legacy and tampered enrollment records with an explicit re-pair requirement', async () => {
    const storeDir = await tmpDir('byok-enrollment-invalid-');
    const filePath = path.join(storeDir, 'device.json');
    await fs.writeFile(filePath, JSON.stringify({
      deviceId: 'device-legacy',
      accessToken: 'opaque-token',
      expiresAt: '2030-01-01T00:00:00.000Z',
      devicePrivateKeyPem: 'pem',
      devicePublicKey: 'public-key',
    }));

    const store = createTestDeviceStore(storeDir);
    await expect(store.load()).rejects.toThrow(/re-pair required/);

    await fs.writeFile(filePath, JSON.stringify({
      deviceId: 'device-tampered',
      tenantId: `tenant-${'x'.repeat(200)}`,
      accessToken: 'opaque-token',
      expiresAt: '2030-01-01T00:00:00.000Z',
      devicePrivateKeyPem: 'pem',
      devicePublicKey: 'public-key',
    }));
    await expect(store.load()).rejects.toThrow(/re-pair required/);
  });

  it('keeps a legacy record unusable for start/load but lets explicit pairing atomically replace it', async () => {
    server = await TestServer.start();
    server.setPairingTenantId('repair-code', 'tenant-repaired');
    const storeDir = await tmpDir('byok-enrollment-repair-store-');
    await fs.writeFile(path.join(storeDir, 'device.json'), JSON.stringify({
      deviceId: 'legacy-device',
      accessToken: 'legacy-token',
      expiresAt: '2030-01-01T00:00:00.000Z',
      devicePrivateKeyPem: 'legacy-pem',
      devicePublicKey: 'legacy-public-key',
    }));
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Enrollment repair test',
        productId: 'enrollment-repair-test',
        serverUrl: server.url,
        agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
        storeDir,
      },
      [new StubRuntimeAdapter('pi')],
    );

    await expect(daemon.start()).rejects.toMatchObject({ reason: 're_pair_required', cause: expect.objectContaining({ message: expect.stringMatching(/re-pair required/) }) });
    const repaired = await daemon.pair('repair-code');
    expect(repaired).toEqual({ deviceId: expect.any(String) });
    expect(await createTestDeviceStore(storeDir).load()).toMatchObject({
      deviceId: repaired.deviceId,
      tenantId: 'tenant-repaired',
    });
  });

  it('does not repair a legacy secret-bearing projection from an existing OS authority', async () => {
    server = await TestServer.start();
    server.setPairingTenantId('legacy-with-authority-code', 'tenant-legacy-authority');
    const productId = 'legacy-authority-refusal-test';
    const storeDir = await tmpDir('byok-enrollment-legacy-authority-');
    const store = createTestDeviceStore(storeDir, undefined, productId);
    const initial = new AuthManager({ serverUrl: server.url, store });
    await initial.pair('legacy-with-authority-code');
    await initial.stop();
    const filePath = path.join(storeDir, 'device.json');
    const legacy = {
      deviceId: 'legacy-device-with-authority',
      accessToken: 'legacy-token-with-authority',
      expiresAt: '2030-01-01T00:00:00.000Z',
      devicePrivateKeyPem: 'legacy-private-key-with-authority',
      devicePublicKey: 'legacy-public-key-with-authority',
    };
    await fs.writeFile(filePath, JSON.stringify(legacy));

    await expect(new AuthManager({ serverUrl: server.url, store }).loadExisting())
      .rejects.toThrow(/re-pair required/);
    expect(JSON.parse(await fs.readFile(filePath, 'utf8'))).toEqual(legacy);

    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Legacy authority refusal test',
        productId,
        serverUrl: server.url,
        agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
        storeDir,
      },
      [new StubRuntimeAdapter('pi')],
    );
    await expect(daemon.start()).rejects.toMatchObject({ reason: 're_pair_required', cause: expect.objectContaining({ message: expect.stringMatching(/re-pair required/) }) });
    expect(JSON.parse(await fs.readFile(filePath, 'utf8'))).toEqual(legacy);
  });

  it('rejects a pair response without the required authenticated tenant before writing device.json', async () => {
    const store = createTestDeviceStore(await tmpDir('byok-enrollment-pair-response-'));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      deviceId: 'device-malformed',
      accessToken: 'opaque-token',
    }), { status: 200, headers: { 'content-type': 'application/json' } })));

    await expect(new AuthManager({ serverUrl: 'http://127.0.0.1:1', store }).pair('malformed-code')).rejects.toThrow();
    expect(await store.load()).toBeUndefined();
  });

  it('preserves the exact enrolled tenant through renewal without parsing the opaque token', async () => {
    server = await TestServer.start();
    server.setPairingTenantId('renew-code', 'tenant-renew');
    const store = createTestDeviceStore(await tmpDir('byok-enrollment-renew-'));
    const auth = new AuthManager({ serverUrl: server.url, store });
    const paired = await auth.pair('renew-code');
    expect((await auth.getValidAccessToken()).split('.')).toHaveLength(1);

    server.rotateDeviceToken(paired.deviceId);
    await auth.handleUnauthorized();

    expect((await store.load())?.tenantId).toBe('tenant-renew');
    await auth.stop();
  });

  it('re-pair atomically replaces the complete enrollment binding', async () => {
    server = await TestServer.start();
    server.setPairingTenantId('first-code', 'tenant-first');
    server.setPairingTenantId('replacement-code', 'tenant-replacement');
    const store = createTestDeviceStore(await tmpDir('byok-enrollment-repair-'));
    const auth = new AuthManager({ serverUrl: server.url, store });
    const first = await auth.pair('first-code');
    const replacement = await auth.pair('replacement-code');

    expect(first.tenantId).toBe('tenant-first');
    expect(replacement.tenantId).toBe('tenant-replacement');
    expect(await store.load()).toEqual({
      deviceId: replacement.deviceId,
      tenantId: replacement.tenantId,
      devicePublicKey: replacement.devicePublicKey,
    });
    expect(await store.credentials.read()).toEqual(replacement);
    await auth.stop();
  });

  it('keeps the previous complete OS authority when re-pair credential replacement fails', async () => {
    server = await TestServer.start();
    server.setPairingTenantId('atomic-first-code', 'tenant-atomic-first');
    server.setPairingTenantId('atomic-replacement-code', 'tenant-atomic-replacement');
    const store = createTestDeviceStore(await tmpDir('byok-enrollment-atomic-replace-'));
    const auth = new AuthManager({ serverUrl: server.url, store });
    const first = await auth.pair('atomic-first-code');
    vi.spyOn(store.credentials, 'replace').mockRejectedValueOnce(new Error('injected OS replace failure'));

    await expect(auth.pair('atomic-replacement-code')).rejects.toThrow('injected OS replace failure');
    // #1094: device.json already names the replacement while the OS entry
    // still holds the first enrollment. That is a typed binding error, never
    // a silent self-heal; the OS authority stays complete and unchanged.
    await expect(auth.readCurrent()).rejects.toMatchObject({
      code: 'device_store_not_bound',
      stored: { deviceId: first.deviceId, tenantId: 'tenant-atomic-first' },
      bound: { tenantId: 'tenant-atomic-replacement' },
    });
    expect(await store.credentials.read()).toEqual(first);
    // The operator-confirmed doctor action's primitive restores the binding.
    await store.reconcileMetadata(first);
    expect(await auth.readCurrent()).toEqual(first);
    await auth.stop();
  });

  it('does not replace the OS authority when the non-secret projection cannot be written', async () => {
    server = await TestServer.start();
    server.setPairingTenantId('projection-first-code', 'tenant-projection-first');
    server.setPairingTenantId('projection-replacement-code', 'tenant-projection-replacement');
    const store = createTestDeviceStore(await tmpDir('byok-enrollment-projection-failure-'));
    const auth = new AuthManager({ serverUrl: server.url, store });
    const first = await auth.pair('projection-first-code');
    vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('injected projection failure'));

    await expect(auth.pair('projection-replacement-code')).rejects.toThrow('injected projection failure');
    expect(await store.credentials.read()).toEqual(first);
    await auth.stop();
  });

  it('a restart without the projection is a typed binding error; only the doctor primitive restores it', async () => {
    server = await TestServer.start();
    server.setPairingTenantId('projection-repair-code', 'tenant-projection-repair');
    const store = createTestDeviceStore(await tmpDir('byok-enrollment-projection-repair-'));
    const paired = await new AuthManager({ serverUrl: server.url, store }).pair('projection-repair-code');
    await store.remove();

    await expect(new AuthManager({ serverUrl: server.url, store }).loadExisting()).rejects.toMatchObject({
      code: 'device_store_not_bound', stored: { deviceId: paired.deviceId }, bound: undefined,
    });
    expect(await store.load()).toBeUndefined();

    await store.reconcileMetadata(paired);
    const restarted = await new AuthManager({ serverUrl: server.url, store }).loadExisting();
    expect(restarted).toEqual(paired);
    expect(await store.load()).toEqual({
      deviceId: paired.deviceId,
      tenantId: paired.tenantId,
      devicePublicKey: paired.devicePublicKey,
    });
  });

  it('stops before re-pairing a running daemon so active tenant composition cannot remain stale', async () => {
    server = await TestServer.start();
    server.setPairingTenantId('active-first-code', 'tenant-active-first');
    server.setPairingTenantId('active-replacement-code', 'tenant-active-replacement');
    const storeDir = await tmpDir('byok-enrollment-active-store-');
    const hostStorageRoot = await tmpDir('byok-enrollment-active-agent-home-');
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Enrollment active test',
        productId: 'enrollment-active-test',
        serverUrl: server.url,
        storeDir,
        agentHome: { hostStorageRoot },
        agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
      },
      [new StubRuntimeAdapter('pi')],
    );

    const first = await daemon.pair('active-first-code');
    await daemon.start();
    const replacement = await daemon.pair('active-replacement-code');
    expect(first).toEqual({ deviceId: expect.any(String) });
    expect(replacement).toEqual({ deviceId: expect.any(String) });
    expect(daemon.status().lifecycle).toEqual({ phase: 'stopped' });
    expect((await createTestDeviceStore(storeDir).load())?.tenantId).toBe('tenant-active-replacement');
    expect(server.httpRequests.filter((request) => request.pathname === '/byok/pair')).toHaveLength(2);
    await expect(daemon.publishReliableAgentEgress?.({
      agentRef: { agentId: 'active-repair-agent', profileRevision: 'r1' },
      sessionRef: 'active-repair-session',
      runtimeId: 'pi',
      taskId: 'active-repair-task',
      payload: { status: 'must-not-use-stale-tenant' },
    })).rejects.toThrow(/handoff/i);
  });

  it('binds final egress and journal composition to the loaded enrollment record, not host config', async () => {
    server = await TestServer.start();
    server.setPairingTenantId('daemon-code', 'tenant-daemon');
    const storeDir = await tmpDir('byok-enrollment-store-');
    const hostStorageRoot = await tmpDir('byok-enrollment-agent-home-');
    const agentRef = { agentId: 'enrollment-agent', profileRevision: 'r1' };
    const agentHome = path.join(await fs.realpath(hostStorageRoot), 'agents', agentRef.agentId);
    await fs.mkdir(agentHome, { recursive: true });
    await new AgentSessionHandoffStore().record({
      agentRef,
      taskId: 'enrollment-egress-task',
      sessionRef: 'enrollment-session',
      runtimeId: 'pi',
      cwd: agentHome,
      leaseId: 'enrollment-egress-lease',
    });
    const journal = new CapturingJournal();
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Enrollment test',
        productId: 'enrollment-test',
        serverUrl: server.url,
        storeDir,
        agentHome: { hostStorageRoot },
        agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
      },
      [new StubRuntimeAdapter('pi')],
      { journal },
    );

    const record = await daemon.pair('daemon-code');
    await daemon.start();
    const appended = await daemon.publishReliableAgentEgress?.({
      agentRef,
      sessionRef: 'enrollment-session',
      runtimeId: 'pi',
      taskId: 'enrollment-egress-task',
      payload: { status: 'authenticated' },
    });
    expect(appended).toMatchObject({ ok: true, record: { tenantId: 'tenant-daemon' } });

    const sequence = server.nextSeq();
    server.send(createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'journal identity' }, {
      taskId: 'enrollment-journal-task',
      seq: sequence,
    }));
    await vi.waitFor(() => expect(journal.appended.some((entry) => entry.taskId === 'enrollment-journal-task')).toBe(true));
    expect(journal.appended.find((entry) => entry.taskId === 'enrollment-journal-task')?.identity).toEqual({
      tenantId: 'tenant-daemon',
      productId: 'enrollment-test',
      deviceId: record.deviceId,
    });
    const observableEgress = JSON.stringify({ appended, journal: journal.appended, wire: server.received });
    const credentials = await createTestDeviceStore(storeDir, undefined, 'enrollment-test').credentials.read();
    expect(credentials).toBeDefined();
    // The access token lives only in the daemon's memory (#2045); the cloud names the one it holds.
    const accessToken = server.currentAccessToken(record.deviceId);
    expect(accessToken).toBeDefined();
    expect(observableEgress).not.toContain(accessToken);
    expect(observableEgress).not.toContain(credentials!.devicePrivateKeyPem);
  });
});
