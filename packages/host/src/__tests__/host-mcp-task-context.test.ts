import type { Server as HttpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AttemptId, installationId, lane, runId, tenantId } from '@byok-sdk/kernel';
import type { DeviceAssertionReplayAuthority } from '@byok-sdk/store';
import {
  DEVICE_ASSERTION_SCHEMA_ID,
  type DeviceAssertionClaims,
  TASK_ASSERTION_SCHEMA_ID,
  type TaskAssertionClaims,
  deviceAssertionSigningInput,
  taskAssertionSigningInput,
} from '@byok-sdk/wire';
import { CLOUD_CAPABILITIES } from '../capabilities.js';
import { type AgentRef, type ToolsetId, createEnvelope } from '@byok-sdk/wire';
import {
  createByokServer,
  HostMcpTaskAssertionError,
  verifyHostMcpTaskAssertion,
  type ByokServer,
  type CreateByokServerOptions,
} from '../server';
import { resolveHostMcpTaskContext } from '../task-assertion';
import { isSqliteAvailable } from '@byok-sdk/store/sqlite';
import { ProcessLocalDeviceAssertionReplayAuthority } from '@byok-sdk/store/internal';
import {
  connectFakeDaemonLongPoll,
  generateFakeDeviceIdentity,
  nextEnvelope,
  startServer,
  stopServer,
  TEST_AGENT_DISPATCH,
  TEST_AGENT_REF,
  TEST_CLAIMED_EXECUTOR,
  type FakeDeviceIdentity,
  type FakeLongPollDaemon,
} from './test-support';
import { DAY, PRODUCT, closeHosts, connect, hello, hostFile, openHost, pair, request, say, submit } from './embedded-support';
import { createDeviceKeys, offerPayload } from './cloud/support/harness';
import { createSqliteApp } from './cloud/support/sqlite-cloud';
import type { PairedDevice } from './cloud/support/harness';
import type { EmbeddedHost, EmbeddedHostOptions } from '../embedded';
import type { Work } from '../runs/work';

const PRODUCT_ID = 'acme';
const SHORT_HOLD_MS = 200;
const AUDIENCE = 'byok-desktop-widgets';
const WIDGET_TOOLSET: ToolsetId = 'desktop.widgets';
const FINANCE_TOOLSET: ToolsetId = 'desktop.finance';

let jtiCounter = 0;
function nextJti(): string {
  jtiCounter += 1;
  return `JTI_${String(jtiCounter).padStart(18, '0')}`;
}

function signTaskAssertion(
  identity: FakeDeviceIdentity,
  overrides: Partial<TaskAssertionClaims> & {
    issuer: string;
    deviceId: string;
    taskId: string;
  },
) {
  const now = Date.now();
  const claims: TaskAssertionClaims = {
    version: 1,
    productId: PRODUCT_ID,
    audience: AUDIENCE,
    jti: nextJti(),
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    agentRef: TEST_AGENT_REF,
    toolsetId: WIDGET_TOOLSET,
    ...overrides,
  };
  return {
    schema: TASK_ASSERTION_SCHEMA_ID,
    algorithm: 'ed25519' as const,
    protected: claims,
    signature: identity.sign(Buffer.from(taskAssertionSigningInput(claims)).toString('utf8')),
  };
}

function signDeviceAssertion(
  identity: FakeDeviceIdentity,
  overrides: Partial<DeviceAssertionClaims> & {
    issuer: string;
    deviceId: string;
  },
) {
  const now = Date.now();
  const claims: DeviceAssertionClaims = {
    version: 1,
    productId: PRODUCT_ID,
    audience: AUDIENCE,
    jti: nextJti(),
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    ...overrides,
  };
  return {
    schema: DEVICE_ASSERTION_SCHEMA_ID,
    algorithm: 'ed25519' as const,
    protected: claims,
    signature: identity.sign(Buffer.from(deviceAssertionSigningInput(claims)).toString('utf8')),
  };
}

describe('host-mcp-task-context verification (§8.2)', () => {
  const servers: HttpServer[] = [];
  const byoks: ByokServer[] = [];
  const directories: string[] = [];

  afterEach(async () => {
    for (const instance of byoks.splice(0)) await instance.close();
    for (const http of servers.splice(0)) await stopServer(http);
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  async function boot(
    opts: Partial<CreateByokServerOptions> = {},
  ): Promise<{ byok: ByokServer; baseUrl: string; issuer: string }> {
    const instance = createByokServer({
      storage: { kind: 'sqlite', path: ':memory:' },
      productId: PRODUCT_ID,
      longPollHoldMs: SHORT_HOLD_MS,
      hostMcpTaskContext: { enabled: true },
      ...opts,
    });
    byoks.push(instance);
    const started = await startServer(instance);
    servers.push(started.server);
    return { byok: instance, baseUrl: started.baseUrl, issuer: new URL(started.baseUrl).origin };
  }

  async function connectDaemon(
    started: { byok: ByokServer; baseUrl: string },
    deviceName = 'laptop-a',
  ): Promise<FakeLongPollDaemon> {
    return connectFakeDaemonLongPoll(started.baseUrl, started.byok, {
      productId: PRODUCT_ID,
      deviceName,
      capabilities: [
        'agent-home-contract',
        'agent-home-readers',
        'agent-egress-policy',
        'agent-egress-reliable-ack',
        'toolset-selection',
        'terminal-projection-selection',
        'agent-egress-fresh-session',
        CLOUD_CAPABILITIES.hostMcpTaskContext,
      ],
    });
  }

  async function startActiveTask(
    started: { byok: ByokServer; baseUrl: string },
    daemon: FakeLongPollDaemon,
    options: {
      requiredToolsets?: ToolsetId[];
      homeAccess?: 'memory-reader';
      agentRef?: AgentRef;
      claim?: boolean;
      running?: boolean;
      viaExecutionSubmit?: boolean;
    } = {},
  ): Promise<string> {
    const agentRef = options.agentRef ?? TEST_AGENT_REF;
    const taskId = options.viaExecutionSubmit
      ? (await started.byok.executions.submit({
          taskId: `exec-${globalThis.crypto.randomUUID()}`,
          deviceId: daemon.deviceId,
          payload: {
            instruction: 'render widget',
            target: { lane: 'auto' },
            agentRef,
            session: { mode: 'fresh' },
            egressPolicy: {
              policyRevision: '1',
              activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262_144 },
              reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 8192 },
              transfers: { workspace: { maxBytes: 512, allowedMimeTypes: ['text/plain'] }, transcript: 'disabled', artifact: 'disabled' },
            },
            terminalProjection: { mode: 'none' },
            ...(options.homeAccess === undefined ? {} : { homeAccess: options.homeAccess }),
            ...(options.requiredToolsets === undefined ? {} : { requiredToolsets: options.requiredToolsets }),
          },
        })).taskId
      : (await started.byok.dispatch({
          ...TEST_AGENT_DISPATCH,
          deviceId: daemon.deviceId,
          agentRef,
          instruction: 'render widget',
          ...(options.homeAccess === undefined ? {} : { homeAccess: options.homeAccess }),
          ...(options.requiredToolsets === undefined ? {} : { requiredToolsets: options.requiredToolsets }),
        })).taskId;

    const offer = await nextEnvelope(daemon);
    expect(offer.type).toBe('task.offer');

    if (options.claim ?? true) {
      const claimRes = await daemon.send(
        createEnvelope('task.claim', { deviceId: daemon.deviceId, agentRef, executor: TEST_CLAIMED_EXECUTOR }, { taskId }),
      );
      expect(claimRes.status).toBe(200);
      expect(await claimRes.json()).toMatchObject({ accepted: 1 });
    }
    if (options.running ?? true) {
      const startedRes = await daemon.send(createEnvelope('task.started', {}, { taskId }));
      expect(startedRes.status).toBe(200);
      expect(await startedRes.json()).toMatchObject({ accepted: 1 });
    }
    return taskId;
  }

  it('keeps host-mcp-task-context disabled by default with no capability, no replay maintenance, and closed verification', async () => {
    const started = await boot({ hostMcpTaskContext: undefined });
    const capabilitiesRes = await started.byok.hono.request('/byok/capabilities');
    const declared = (await capabilitiesRes.json()) as { capabilities: string[] };
    expect(declared.capabilities).not.toContain(CLOUD_CAPABILITIES.hostMcpTaskContext);

    const maintenance = await started.byok.maintenance.runNow();
    expect(maintenance.steps.find((step) => step.step === 'deviceAssertionReplay')).toEqual({
      step: 'deviceAssertionReplay',
      status: 'not-configured',
    });

    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: undefined,
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'task_context_disabled' });

    await expect(
      verifyHostMcpTaskAssertion({} as ByokServer, {
        assertion: undefined,
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'task_context_disabled' });
  });

  it('refuses invalid hostMcpTaskContext option shapes at construction', () => {
    expect(() =>
      createByokServer({ storage: { kind: 'sqlite', path: ':memory:' }, productId: PRODUCT_ID, hostMcpTaskContext: { enabled: false } as never }),
    ).toThrowError(expect.objectContaining({ code: 'coordination_input_invalid' }));

    expect(() =>
      createByokServer({
        storage: { kind: 'sqlite', path: ':memory:' },
        productId: PRODUCT_ID,
        hostMcpTaskContext: { enabled: true, replay: {} as never },
      }),
    ).toThrowError(expect.objectContaining({ code: 'coordination_input_invalid' }));
  });

  it('accepts a valid assertion for an active claimed or running task with the toolset in its frozen offer', async () => {
    const started = await boot();
    const daemon = await connectDaemon(started);

    const dispatchedTaskId = await startActiveTask(started, daemon, {
      requiredToolsets: [WIDGET_TOOLSET],
      claim: true,
      running: false,
    });
    const firstAssertion = signTaskAssertion(daemon.identity, {
      issuer: started.issuer,
      deviceId: daemon.deviceId,
      taskId: dispatchedTaskId,
    });
    const verifiedClaimed = await verifyHostMcpTaskAssertion(started.byok, {
      assertion: firstAssertion,
      issuer: started.issuer,
      audience: AUDIENCE,
      toolset: WIDGET_TOOLSET,
    });
    expect(verifiedClaimed).toEqual({
      lane: 'task',
      device: {
        kind: 'device',
        tenantId: daemon.tenantId,
        productId: PRODUCT_ID,
        deviceId: daemon.deviceId,
      },
      issuer: started.issuer,
      audience: AUDIENCE,
      jti: firstAssertion.protected.jti,
      issuedAt: firstAssertion.protected.issuedAt,
      expiresAt: firstAssertion.protected.expiresAt,
      taskId: dispatchedTaskId,
      agentRef: TEST_AGENT_REF,
      toolsetId: WIDGET_TOOLSET,
    });

    // Fresh JTI on the same active task succeeds; executions.submit path also verifies identically.
    const submittedTaskId = await startActiveTask(started, daemon, {
      requiredToolsets: [WIDGET_TOOLSET, FINANCE_TOOLSET],
      viaExecutionSubmit: true,
    });
    const secondAssertion = signTaskAssertion(daemon.identity, {
      issuer: started.issuer,
      deviceId: daemon.deviceId,
      taskId: submittedTaskId,
    });
    const verifiedRunning = await verifyHostMcpTaskAssertion(started.byok, {
      assertion: secondAssertion,
      issuer: started.issuer,
      audience: AUDIENCE,
      toolset: WIDGET_TOOLSET,
    });
    expect(verifiedRunning.taskId).toBe(submittedTaskId);

    const maintenance = await started.byok.maintenance.runNow();
    expect(maintenance.steps.find((step) => step.step === 'deviceAssertionReplay')).toMatchObject({
      step: 'deviceAssertionReplay',
      status: 'ok',
    });

    await started.byok.close();
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemon.identity, {
          issuer: started.issuer,
          deviceId: daemon.deviceId,
          taskId: submittedTaskId,
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'task_context_disabled' });
  });

  it('rejects a second use of the same jti with assertion_replayed', async () => {
    const started = await boot();
    const daemon = await connectDaemon(started);
    const taskId = await startActiveTask(started, daemon, { requiredToolsets: [WIDGET_TOOLSET] });

    const assertion = signTaskAssertion(daemon.identity, {
      issuer: started.issuer,
      deviceId: daemon.deviceId,
      taskId,
    });
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion,
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).resolves.toMatchObject({ taskId, jti: assertion.protected.jti });

    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion,
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'assertion_replayed' });
  });

  it.each([undefined, null, ''] as const)('rejects missing assertion (%j) with assertion_missing', async (missing) => {
    const started = await boot();
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: missing,
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'assertion_missing' });
  });

  it('rejects invalid, device-lane, expired, wrong-issuer/product, forged, and revoked assertions with assertion_invalid', async () => {
    const started = await boot();
    const daemon = await connectDaemon(started);
    const impostor = generateFakeDeviceIdentity();
    const taskId = await startActiveTask(started, daemon, { requiredToolsets: [WIDGET_TOOLSET] });
    const now = Date.now();

    const invalidCases: Array<[string, unknown]> = [
      ['malformed object', { not: 'an assertion' }],
      ['device assertion envelope (no fallback)', signDeviceAssertion(daemon.identity, { issuer: started.issuer, deviceId: daemon.deviceId })],
      ['forged signature', signTaskAssertion(impostor, { issuer: started.issuer, deviceId: daemon.deviceId, taskId })],
      ['forged signature with wrong audience', signTaskAssertion(impostor, { issuer: started.issuer, deviceId: daemon.deviceId, taskId, audience: 'other-audience' })],
      ['expired window', signTaskAssertion(daemon.identity, { issuer: started.issuer, deviceId: daemon.deviceId, taskId, issuedAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now - 1_000).toISOString() })],
      ['expired window with wrong audience', signTaskAssertion(daemon.identity, { issuer: started.issuer, deviceId: daemon.deviceId, taskId, audience: 'other-audience', issuedAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now - 1_000).toISOString() })],
      ['wrong issuer', signTaskAssertion(daemon.identity, { issuer: 'http://127.0.0.1:1', deviceId: daemon.deviceId, taskId })],
      ['wrong productId', signTaskAssertion(daemon.identity, { issuer: started.issuer, deviceId: daemon.deviceId, taskId, productId: 'other-product' })],
    ];

    for (const [label, assertion] of invalidCases) {
      await expect(
        verifyHostMcpTaskAssertion(started.byok, {
          assertion,
          issuer: started.issuer,
          audience: AUDIENCE,
          toolset: WIDGET_TOOLSET,
        }),
        label,
      ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'assertion_invalid' });
    }

    // Revoked device fails closed as assertion_invalid.
    await started.byok.devices.revoke(daemon.deviceId);
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemon.identity, { issuer: started.issuer, deviceId: daemon.deviceId, taskId }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'assertion_invalid' });
  });

  it('rejects a valid assertion with wrong audience as assertion_audience_mismatch without spending its jti', async () => {
    const started = await boot();
    const daemon = await connectDaemon(started);
    const taskId = await startActiveTask(started, daemon, { requiredToolsets: [WIDGET_TOOLSET] });

    const otherAudienceAssertion = signTaskAssertion(daemon.identity, {
      issuer: started.issuer,
      deviceId: daemon.deviceId,
      taskId,
      audience: 'other-audience',
    });

    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: otherAudienceAssertion,
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'assertion_audience_mismatch' });

    // Rejection happened before replay consumption, so the intended audience can still consume it once.
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: otherAudienceAssertion,
        issuer: started.issuer,
        audience: 'other-audience',
        toolset: WIDGET_TOOLSET,
      }),
    ).resolves.toMatchObject({ audience: 'other-audience', taskId });
  });

  it('rejects unknown, unclaimed, cancelled, ended, cross-device, and mismatched-AgentRef executions with task_inactive', async () => {
    const started = await boot();
    const daemonA = await connectDaemon(started, 'laptop-a');
    const daemonB = await connectDaemon(started, 'laptop-b');

    // Unknown task
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemonA.identity, {
          issuer: started.issuer,
          deviceId: daemonA.deviceId,
          taskId: 'task-does-not-exist',
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'task_inactive' });

    // Offered but unclaimed task
    const unclaimedTaskId = await startActiveTask(started, daemonA, {
      requiredToolsets: [WIDGET_TOOLSET],
      claim: false,
      running: false,
    });
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemonA.identity, {
          issuer: started.issuer,
          deviceId: daemonA.deviceId,
          taskId: unclaimedTaskId,
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'task_inactive' });

    // Active task -> cross-device and wrong AgentRef rejected
    const activeTaskId = await startActiveTask(started, daemonA, { requiredToolsets: [WIDGET_TOOLSET] });
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemonB.identity, {
          issuer: started.issuer,
          deviceId: daemonB.deviceId,
          taskId: activeTaskId,
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'task_inactive' });

    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemonA.identity, {
          issuer: started.issuer,
          deviceId: daemonA.deviceId,
          taskId: activeTaskId,
          agentRef: { agentId: TEST_AGENT_REF.agentId, profileRevision: 'rev-different' },
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'task_inactive' });

    // Host cancel immediately revokes admission
    await started.byok.tasks.cancel(activeTaskId, 'user cancelled');
    expect((await nextEnvelope(daemonA)).type).toBe('task.cancel');
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemonA.identity, {
          issuer: started.issuer,
          deviceId: daemonA.deviceId,
          taskId: activeTaskId,
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'task_inactive' });

    // Device End (task.complete) revokes admission
    const completedTaskId = await startActiveTask(started, daemonA, { requiredToolsets: [WIDGET_TOOLSET] });
    const completeRes = await daemonA.send(
      createEnvelope(
        'task.complete',
        { summary: 'done', executor: TEST_CLAIMED_EXECUTOR, agentRef: TEST_AGENT_REF, sessionRef: 'sess-test' },
        { taskId: completedTaskId },
      ),
    );
    expect(completeRes.status).toBe(200);
    expect(await completeRes.json()).toMatchObject({ accepted: 1 });
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemonA.identity, {
          issuer: started.issuer,
          deviceId: daemonA.deviceId,
          taskId: completedTaskId,
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'task_inactive' });
  });

  it('rejects calls when the toolset is not in the frozen offer or mismatches the assertion toolsetId', async () => {
    const started = await boot();
    const daemon = await connectDaemon(started);

    // A reader offer without a Host-declared default still needs a wire selection.
    const noToolsetsTaskId = await startActiveTask(started, daemon, { homeAccess: 'memory-reader' });
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemon.identity, {
          issuer: started.issuer,
          deviceId: daemon.deviceId,
          taskId: noToolsetsTaskId,
          toolsetId: WIDGET_TOOLSET,
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'toolset_not_offered' });

    // Frozen offer does not include WIDGET_TOOLSET
    const withoutWidgetTaskId = await startActiveTask(started, daemon, {
      requiredToolsets: [FINANCE_TOOLSET],
    });
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemon.identity, {
          issuer: started.issuer,
          deviceId: daemon.deviceId,
          taskId: withoutWidgetTaskId,
          toolsetId: WIDGET_TOOLSET,
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'toolset_not_offered' });

    // Frozen offer includes both toolsets, but assertion was issued for FINANCE_TOOLSET while Host requires WIDGET_TOOLSET
    const bothTaskId = await startActiveTask(started, daemon, {
      requiredToolsets: [WIDGET_TOOLSET, FINANCE_TOOLSET],
    });
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemon.identity, {
          issuer: started.issuer,
          deviceId: daemon.deviceId,
          taskId: bothTaskId,
          toolsetId: FINANCE_TOOLSET,
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'toolset_not_offered' });
  });

  it('accepts a Host reader-default toolset on a reader offer without a wire selection', async () => {
    const started = await boot();
    const daemon = await connectDaemon(started);
    const taskId = await startActiveTask(started, daemon, { homeAccess: 'memory-reader' });

    await expect(verifyHostMcpTaskAssertion(started.byok, {
      assertion: signTaskAssertion(daemon.identity, { issuer: started.issuer, deviceId: daemon.deviceId, taskId }),
      issuer: started.issuer,
      audience: AUDIENCE,
      toolset: WIDGET_TOOLSET,
      readerDefaultToolset: true,
    })).resolves.toMatchObject({ taskId, toolsetId: WIDGET_TOOLSET });
  });

  it('refuses a reader-default toolset on a writer offer even when explicitly wire-selected', async () => {
    const started = await boot();
    const daemon = await connectDaemon(started);
    const taskId = await startActiveTask(started, daemon, { requiredToolsets: [WIDGET_TOOLSET] });

    await expect(verifyHostMcpTaskAssertion(started.byok, {
      assertion: signTaskAssertion(daemon.identity, { issuer: started.issuer, deviceId: daemon.deviceId, taskId }),
      issuer: started.issuer,
      audience: AUDIENCE,
      toolset: WIDGET_TOOLSET,
      readerDefaultToolset: true,
    })).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'toolset_not_offered' });
  });

  it('fails closed with replay_store_unavailable when the replay authority errors and never downgrades', async () => {
    const cause = new Error('replay database offline');
    const brokenReplay: DeviceAssertionReplayAuthority = {
      collectExpired: async () => {
        throw cause;
      },
      consume: async () => {
        throw cause;
      },
    };
    const started = await boot({ hostMcpTaskContext: { enabled: true, replay: brokenReplay } });
    const daemon = await connectDaemon(started);
    const taskId = await startActiveTask(started, daemon, { requiredToolsets: [WIDGET_TOOLSET] });

    const error = await verifyHostMcpTaskAssertion(started.byok, {
      assertion: signTaskAssertion(daemon.identity, {
        issuer: started.issuer,
        deviceId: daemon.deviceId,
        taskId,
      }),
      issuer: started.issuer,
      audience: AUDIENCE,
      toolset: WIDGET_TOOLSET,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(HostMcpTaskAssertionError);
    expect((error as HostMcpTaskAssertionError).code).toBe('replay_store_unavailable');
    expect((error as HostMcpTaskAssertionError).cause).toBe(cause);
  });

  it('rejects issuedAt <= server start instant with assertion_predates_server only after authentication succeeds (Rules 1 & 3)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const startMs = Date.parse('2026-08-12T04:45:00.000Z');
    vi.setSystemTime(startMs);

    const started = await boot();
    const daemon = await connectDaemon(started);
    const impostor = generateFakeDeviceIdentity();
    const taskId = await startActiveTask(started, daemon, { requiredToolsets: [WIDGET_TOOLSET] });

    vi.setSystemTime(startMs + 5_000);

    // Rule 1: strictly earlier than start instant -> assertion_predates_server
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemon.identity, {
          issuer: started.issuer,
          deviceId: daemon.deviceId,
          taskId,
          issuedAt: new Date(startMs - 1).toISOString(),
          expiresAt: new Date(startMs + 60_000).toISOString(),
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'assertion_predates_server' });

    // Rule 1: equal to start instant (<= boundary, closing same-millisecond reopen) -> assertion_predates_server
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemon.identity, {
          issuer: started.issuer,
          deviceId: daemon.deviceId,
          taskId,
          issuedAt: new Date(startMs).toISOString(),
          expiresAt: new Date(startMs + 60_000).toISOString(),
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'assertion_predates_server' });

    // Rule 1: 1 ms after start instant -> accepted
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemon.identity, {
          issuer: started.issuer,
          deviceId: daemon.deviceId,
          taskId,
          issuedAt: new Date(startMs + 1).toISOString(),
          expiresAt: new Date(startMs + 60_000).toISOString(),
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).resolves.toMatchObject({ taskId, toolsetId: WIDGET_TOOLSET });

    // Rule 3: forged or expired envelopes predating server start still fail as assertion_invalid (no start-instant oracle)
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(impostor, {
          issuer: started.issuer,
          deviceId: daemon.deviceId,
          taskId,
          issuedAt: new Date(startMs - 1_000).toISOString(),
          expiresAt: new Date(startMs + 60_000).toISOString(),
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'assertion_invalid' });

    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemon.identity, {
          issuer: started.issuer,
          deviceId: daemon.deviceId,
          taskId,
          issuedAt: new Date(startMs - 10_000).toISOString(),
          expiresAt: new Date(startMs - 1_000).toISOString(),
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'assertion_invalid' });

    // Revoked device with predating issuedAt also stays assertion_invalid
    await started.byok.devices.revoke(daemon.deviceId);
    await expect(
      verifyHostMcpTaskAssertion(started.byok, {
        assertion: signTaskAssertion(daemon.identity, {
          issuer: started.issuer,
          deviceId: daemon.deviceId,
          taskId,
          issuedAt: new Date(startMs - 1_000).toISOString(),
          expiresAt: new Date(startMs + 60_000).toISOString(),
        }),
        issuer: started.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'assertion_invalid' });
  });

  const itSqlite = isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1' ? it : it.skip;

  itSqlite('rejects a pre-restart assertion after SQLite close/reopen with assertion_predates_server and admits a fresh one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'byok-task-ctx-restart-'));
    directories.push(dir);
    const storage: CreateByokServerOptions['storage'] = { kind: 'sqlite', path: join(dir, 'server.sqlite') };

    const first = await boot({ storage });
    const daemon = await connectDaemon(first);
    const dispatchedTaskId = await startActiveTask(first, daemon, { requiredToolsets: [WIDGET_TOOLSET] });
    const submittedTaskId = await startActiveTask(first, daemon, {
      requiredToolsets: [WIDGET_TOOLSET],
      viaExecutionSubmit: true,
    });

    const spentBeforeRestart = signTaskAssertion(daemon.identity, {
      issuer: first.issuer,
      deviceId: daemon.deviceId,
      taskId: dispatchedTaskId,
    });
    const spentSubmittedBeforeRestart = signTaskAssertion(daemon.identity, {
      issuer: first.issuer,
      deviceId: daemon.deviceId,
      taskId: submittedTaskId,
    });
    await expect(
      verifyHostMcpTaskAssertion(first.byok, {
        assertion: spentBeforeRestart,
        issuer: first.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).resolves.toMatchObject({ taskId: dispatchedTaskId, jti: spentBeforeRestart.protected.jti });
    await expect(
      verifyHostMcpTaskAssertion(first.byok, {
        assertion: spentSubmittedBeforeRestart,
        issuer: first.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).resolves.toMatchObject({ taskId: submittedTaskId, jti: spentSubmittedBeforeRestart.protected.jti });

    // Server-only restart over the same SQLite file (leaving both tasks active in SQLite)
    await first.byok.close();
    byoks.splice(byoks.indexOf(first.byok), 1);

    const reopened = await boot({ storage });
    // Even if close + reopen landed in the same millisecond, <= rejects both pre-restart envelopes.
    for (const envelope of [spentBeforeRestart, spentSubmittedBeforeRestart]) {
      await expect(
        verifyHostMcpTaskAssertion(reopened.byok, {
          assertion: envelope,
          issuer: first.issuer,
          audience: AUDIENCE,
          toolset: WIDGET_TOOLSET,
        }),
      ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'assertion_predates_server' });
    }

    // Ensure at least 1 ms has elapsed since reopened constructed, then mint fresh assertions.
    const reopenedAt = Date.now();
    while (Date.now() <= reopenedAt) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const freshDispatched = signTaskAssertion(daemon.identity, {
      issuer: first.issuer,
      deviceId: daemon.deviceId,
      taskId: dispatchedTaskId,
    });
    const freshSubmitted = signTaskAssertion(daemon.identity, {
      issuer: first.issuer,
      deviceId: daemon.deviceId,
      taskId: submittedTaskId,
    });
    await expect(
      verifyHostMcpTaskAssertion(reopened.byok, {
        assertion: freshDispatched,
        issuer: first.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).resolves.toMatchObject({ taskId: dispatchedTaskId, jti: freshDispatched.protected.jti });
    await expect(
      verifyHostMcpTaskAssertion(reopened.byok, {
        assertion: freshSubmitted,
        issuer: first.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).resolves.toMatchObject({ taskId: submittedTaskId, jti: freshSubmitted.protected.jti });

    await expect(
      verifyHostMcpTaskAssertion(reopened.byok, {
        assertion: freshDispatched,
        issuer: first.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'assertion_replayed' });
  });

  itSqlite('honors an explicit replay authority as given across SQLite close/reopen with no start-instant floor (Rule 2)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const startMs = Date.parse('2026-08-12T04:45:00.000Z');
    vi.setSystemTime(startMs);

    const dir = mkdtempSync(join(tmpdir(), 'byok-task-ctx-explicit-replay-'));
    directories.push(dir);
    const storage: CreateByokServerOptions['storage'] = { kind: 'sqlite', path: join(dir, 'server.sqlite') };

    const backing = new ProcessLocalDeviceAssertionReplayAuthority();
    let consumeCalls = 0;
    let collectExpiredCalls = 0;
    const sharedReplay: DeviceAssertionReplayAuthority = {
      consume: async (input) => {
        consumeCalls += 1;
        return backing.consume(input);
      },
      collectExpired: async (tenant, input) => {
        collectExpiredCalls += 1;
        return backing.collectExpired(tenant, input);
      },
    };

    const first = await boot({ storage, hostMcpTaskContext: { enabled: true, replay: sharedReplay } });
    const daemon = await connectDaemon(first);
    const taskId = await startActiveTask(first, daemon, { requiredToolsets: [WIDGET_TOOLSET] });

    vi.setSystemTime(startMs + 1_000);
    const spentBeforeRestart = signTaskAssertion(daemon.identity, {
      issuer: first.issuer,
      deviceId: daemon.deviceId,
      taskId,
    });
    const unspentBeforeRestart = signTaskAssertion(daemon.identity, {
      issuer: first.issuer,
      deviceId: daemon.deviceId,
      taskId,
    });

    vi.setSystemTime(startMs + 2_000);
    await expect(
      verifyHostMcpTaskAssertion(first.byok, {
        assertion: spentBeforeRestart,
        issuer: first.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).resolves.toMatchObject({ taskId, jti: spentBeforeRestart.protected.jti });
    expect(consumeCalls).toBe(1);

    await first.byok.close();
    byoks.splice(byoks.indexOf(first.byok), 1);

    // Reopen at a later instant with the same explicit replay authority
    vi.setSystemTime(startMs + 10_000);
    const reopened = await boot({ storage, hostMcpTaskContext: { enabled: true, replay: sharedReplay } });
    vi.setSystemTime(startMs + 11_000);

    // Previously spent assertion is rejected by the explicit ledger as assertion_replayed (not assertion_predates_server)
    await expect(
      verifyHostMcpTaskAssertion(reopened.byok, {
        assertion: spentBeforeRestart,
        issuer: first.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).rejects.toMatchObject({ name: 'HostMcpTaskAssertionError', code: 'assertion_replayed' });
    expect(consumeCalls).toBe(2);

    // Valid unspent assertion minted before reopen still verifies under the explicit durable ledger
    await expect(
      verifyHostMcpTaskAssertion(reopened.byok, {
        assertion: unspentBeforeRestart,
        issuer: first.issuer,
        audience: AUDIENCE,
        toolset: WIDGET_TOOLSET,
      }),
    ).resolves.toMatchObject({ taskId, jti: unspentBeforeRestart.protected.jti });
    expect(consumeCalls).toBe(3);

    // Cloud maintenance invokes collectExpired on the same explicit replay instance
    const maintenance = await reopened.byok.maintenance.runNow();
    expect(maintenance.steps.find((step) => step.step === 'deviceAssertionReplay')).toMatchObject({
      step: 'deviceAssertionReplay',
      status: 'ok',
    });
    expect(collectExpiredCalls).toBe(1);
  });

  it('reuses an existing cloud composition replay authority when present and lets explicit replay win', () => {
    const cloudReplay = new ProcessLocalDeviceAssertionReplayAuthority();
    const explicitReplay = new ProcessLocalDeviceAssertionReplayAuthority();

    const defaultResolved = resolveHostMcpTaskContext({ enabled: true });
    expect(defaultResolved?.enforceStartFloor).toBe(true);

    const reused = resolveHostMcpTaskContext({ enabled: true }, cloudReplay);
    expect(reused?.replay).toBe(cloudReplay);
    expect(reused?.enforceStartFloor).toBe(false);

    const overridden = resolveHostMcpTaskContext({ enabled: true, replay: explicitReplay }, cloudReplay);
    expect(overridden?.replay).toBe(explicitReplay);
    expect(overridden?.enforceStartFloor).toBe(false);
  });
});

describe('App.verifyTaskAssertion', () => {
  const ISSUER = 'http://host.test';
  const CAPABILITIES = ['agent-home-contract', 'agent-home-readers', 'toolset-selection', CLOUD_CAPABILITIES.hostMcpTaskContext];
  type Claims = Partial<TaskAssertionClaims> & { readonly taskId: string };

  afterEach(async () => {
    vi.useRealTimers();
    await closeHosts();
  });

  const open = (options: Partial<EmbeddedHostOptions> = {}) => openHost({ hostMcpTaskContext: { enabled: true }, ...options });
  const agentOf = (run: string): AgentRef => ({ agentId: `agent-${run}`, profileRevision: 'rev-1' });
  const signerOf = ({ keys }: Pick<PairedDevice, 'keys'>) => ({ sign: keys.signRawNonce }) as FakeDeviceIdentity;
  const signs = (device: PairedDevice, claims: Claims, signer: Pick<PairedDevice, 'keys'> = device) =>
    signTaskAssertion(signerOf(signer), { issuer: ISSUER, deviceId: device.deviceId, productId: PRODUCT, ...claims });
  const verifies = (host: EmbeddedHost, assertion: unknown, more: { audience?: string; toolset?: ToolsetId; readerDefaultToolset?: true } = {}) =>
    host.app.verifyTaskAssertion({ assertion, issuer: ISSUER, audience: AUDIENCE, toolset: WIDGET_TOOLSET, ...more });
  const refused = (code: string) => ({ name: 'HostMcpTaskAssertionError', code });

  const offers = async (host: EmbeddedHost, device: PairedDevice, run: string, toolsets: readonly ToolsetId[] = [WIDGET_TOOLSET], work: Partial<Work> = {}) => {
    const requiredToolsets = toolsets.length === 0 ? {} : { requiredToolsets: [...toolsets] };
    return submit(host, device, run, { offer: { ...offerPayload(), agentRef: agentOf(run), ...requiredToolsets }, ...work });
  };
  const claims = async (host: EmbeddedHost, device: PairedDevice, taskId: string, run: string) => {
    const claim = createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: agentOf(run), executor: TEST_CLAIMED_EXECUTOR }, { taskId });
    expect(await say(host, device, claim)).toEqual(['accepted']);
  };
  /** A run at work on the device, and what its assertions say. */
  async function works(host: EmbeddedHost, device: PairedDevice, run: string, toolsets?: readonly ToolsetId[], work?: Partial<Work>): Promise<Claims> {
    const taskId = await offers(host, device, run, toolsets, work);
    await claims(host, device, taskId, run);
    expect(await say(host, device, createEnvelope('task.started', {}, { taskId }))).toEqual(['accepted']);
    return { taskId, agentRef: agentOf(run) };
  }
  const reads: Partial<Work> = { home: { access: 'reader', lane: lane('chat') } };

  it('is off without the option, and no device hears of it', async () => {
    const host = await openHost({ deviceAssertionReplay: new ProcessLocalDeviceAssertionReplayAuthority() });
    const declared = await (await request(host, '/byok/capabilities')).json() as { capabilities: string[] };
    expect(declared.capabilities).not.toContain(CLOUD_CAPABILITIES.hostMcpTaskContext);
    const device = await connect(host, CAPABILITIES);
    await expect(verifies(host, signs(device, await works(host, device, 'r')))).rejects.toMatchObject(refused('task_context_disabled'));
    expect((await (await openHost()).maintain()).steps).toContainEqual({ step: 'deviceAssertionReplay', status: 'not-configured' });
  });

  it('refuses options that cannot work, and leaves the file free', async () => {
    const path = hostFile();
    const unfit: readonly (readonly [Partial<EmbeddedHostOptions>, string])[] = [
      [{ hostMcpTaskContext: { enabled: false } as never }, 'coordination_input_invalid'],
      [{ hostMcpTaskContext: { enabled: true, replay: {} as never } }, 'coordination_input_invalid'],
      // The devices would send no assertion.
      [{ capabilities: { schema: 'byok-capabilities-v1', version: 1, capabilities: ['blobs.contentproxy'] } }, 'capability_port_undeclared'],
    ];
    for (const [options, code] of unfit) await expect(open({ path, ...options })).rejects.toMatchObject({ code });
    await open({ path });

    const deviceAssertionReplay = new ProcessLocalDeviceAssertionReplayAuthority();
    const taskContext = { tenant: tenantId('a') };
    // Nobody keeps the used ids by default, because an App can run in many processes.
    expect(() => createSqliteApp({ taskContext, instanceProductId: PRODUCT })).toThrow(expect.objectContaining({ code: 'coordination_input_invalid' }));
    expect(() => createSqliteApp({ taskContext, deviceAssertionReplay })).toThrow(expect.objectContaining({ code: 'coordination_input_invalid' }));
    expect(createSqliteApp({ taskContext, instanceProductId: PRODUCT, deviceAssertionReplay }).app.capabilities.capabilities).toContain(CLOUD_CAPABILITIES.hostMcpTaskContext);
  });

  it('tells who calls, for a claimed and for a running attempt, until the Host closes', async () => {
    const host = await open();
    const declared = await (await request(host, '/byok/capabilities')).json() as { capabilities: string[] };
    expect(declared.capabilities).toContain(CLOUD_CAPABILITIES.hostMcpTaskContext);
    const device = await connect(host, CAPABILITIES);
    const taskId = await offers(host, device, 'claimed');
    await claims(host, device, taskId, 'claimed');
    const assertion = signs(device, { taskId, agentRef: agentOf('claimed') });
    const { jti, issuedAt, expiresAt } = assertion.protected;
    expect(await verifies(host, assertion)).toEqual({
      lane: 'task', device: { kind: 'device', tenantId: host.tenant, productId: PRODUCT, deviceId: device.deviceId },
      issuer: ISSUER, audience: AUDIENCE, jti, issuedAt, expiresAt, taskId, agentRef: agentOf('claimed'), toolsetId: WIDGET_TOOLSET,
    });
    const running = await works(host, device, 'running', [WIDGET_TOOLSET, FINANCE_TOOLSET]);
    expect(await verifies(host, signs(device, running))).toMatchObject(running);
    expect((await host.maintain()).steps).toContainEqual(expect.objectContaining({ step: 'deviceAssertionReplay', status: 'ok' }));
    await host.close();
    await expect(verifies(host, signs(device, running))).rejects.toMatchObject(refused('task_context_disabled'));
  });

  it('takes an assertion once', async () => {
    const host = await open();
    const device = await connect(host, CAPABILITIES);
    const assertion = signs(device, await works(host, device, 'r'));
    const both = await Promise.allSettled([verifies(host, assertion), verifies(host, assertion)]);
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(verifies(host, assertion)).rejects.toMatchObject(refused('assertion_replayed'));
  });

  it('refuses what is no valid assertion of a device of this Host', async () => {
    const host = await open();
    const device = await connect(host, CAPABILITIES);
    const task = await works(host, device, 'r');
    for (const missing of [undefined, null, '']) await expect(verifies(host, missing)).rejects.toMatchObject(refused('assertion_missing'));

    const stranger = { keys: createDeviceKeys() };
    const now = Date.now();
    const over = { issuedAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now - 1_000).toISOString() };
    const audience = 'other-audience';
    const good = signs(device, task);
    for (const [label, assertion] of [
      ['malformed', { not: 'an assertion' }],
      ['of a device, without a task', signDeviceAssertion(signerOf(device), { issuer: ISSUER, deviceId: device.deviceId, productId: PRODUCT })],
      ['forged', signs(device, task, stranger)],
      ['forged for another audience', signs(device, { ...task, audience }, stranger)],
      ['changed after it was signed', { ...good, protected: { ...good.protected, toolsetId: FINANCE_TOOLSET } }],
      ['expired', signs(device, { ...task, ...over })],
      ['expired for another audience', signs(device, { ...task, ...over, audience })],
      ['for another Host', signs(device, { ...task, issuer: 'http://127.0.0.1:1' })],
      ['for another product', signs(device, { ...task, productId: 'other-product' })],
    ] as const) await expect(verifies(host, assertion), label).rejects.toMatchObject(refused('assertion_invalid'));

    await host.app.revokeDevice(host.tenant, device.deviceId);
    await expect(verifies(host, signs(device, task))).rejects.toMatchObject(refused('assertion_invalid'));
  });

  it('refuses an assertion for another audience without using it up', async () => {
    const host = await open();
    const device = await connect(host, CAPABILITIES);
    const assertion = signs(device, { ...await works(host, device, 'r'), audience: 'other-audience' });
    await expect(verifies(host, assertion)).rejects.toMatchObject(refused('assertion_audience_mismatch'));
    expect(await verifies(host, assertion, { audience: 'other-audience' })).toMatchObject({ audience: 'other-audience' });
  });

  it('refuses a device of another tenant, also for its own run', async () => {
    const host = await open();
    const elsewhere = tenantId('elsewhere');
    const stranger = await pair(host, (await host.app.createPairingCode(elsewhere, { productId: PRODUCT })).code);
    const device = await connect(host, CAPABILITIES);
    const own = await works(host, device, 'r');
    expect(await say(host, stranger, hello(stranger, PRODUCT, CAPABILITIES))).toEqual(['accepted']);
    // The ids of runs are unique within a tenant only.
    await host.runs.submit(elsewhere, {
      run: runId('r'), installation: installationId(stranger.deviceId), offer: { ...offerPayload(), agentRef: agentOf('r'), requiredToolsets: [WIDGET_TOOLSET] },
      home: { access: 'writer' }, wait: BigInt(DAY), retry: { delays: [], failures: false },
    }, BigInt(Date.now()));
    await claims(host, stranger, own.taskId, 'r');
    await expect(verifies(host, signs(stranger, own))).rejects.toMatchObject(refused('assertion_invalid'));
    expect(await verifies(host, signs(device, own))).toMatchObject(own);
  });

  it('refuses an attempt that is not at work on this device for this Agent', async () => {
    const host = await open();
    const [device, other] = [await connect(host, CAPABILITIES), await connect(host, CAPABILITIES)];
    const inactive = async (label: string, by: PairedDevice, task: Claims) =>
      expect(verifies(host, signs(by, task)), label).rejects.toMatchObject(refused('task_inactive'));
    await inactive('unknown', device, { taskId: 'none.1' });
    await inactive('an id that no attempt can have', device, { taskId: 'none\0.1' });
    await inactive('not claimed', device, { taskId: await offers(host, device, 'offered'), agentRef: agentOf('offered') });

    const task = await works(host, device, 'active');
    await inactive('of another device', other, task);
    await inactive('of another Agent', device, { ...task, agentRef: agentOf('other') });
    await inactive('of another revision of the Agent', device, { ...task, agentRef: { ...agentOf('active'), profileRevision: 'rev-2' } });
    expect(await verifies(host, signs(device, task))).toMatchObject(task);
    await host.runs.cancel(host.tenant, runId('active'), 'the user stopped it', BigInt(Date.now()));
    await inactive('cancelled, and the device did not confirm it yet', device, task);

    const done = await works(host, device, 'done');
    expect(await say(host, device, createEnvelope('task.complete', {
      summary: 'done', executor: TEST_CLAIMED_EXECUTOR, agentRef: agentOf('done'), sessionRef: 'session',
    }, { taskId: done.taskId }))).toEqual(['accepted']);
    await inactive('completed', device, done);

    const first = await works(host, device, 'again', undefined, { retry: { delays: [0n], failures: true } });
    expect(await say(host, device, createEnvelope('task.fail', {
      reason: 'busy', retryable: true, executor: TEST_CLAIMED_EXECUTOR, agentRef: agentOf('again'),
    }, { taskId: first.taskId }))).toEqual(['accepted']);
    const second = { ...first, taskId: 'again.2' };
    await claims(host, device, second.taskId, 'again');
    await inactive('an earlier attempt of the run', device, first);
    expect(await verifies(host, signs(device, second))).toMatchObject(second);
  });

  it('refuses an attempt that is cancelled while its assertion is checked', async () => {
    const host = await open();
    const device = await connect(host, CAPABILITIES);
    const task = await works(host, device, 'r');
    const { runs } = host;
    const offer = runs.offer.bind(runs);
    runs.offer = async (tenant, attempt: AttemptId) => {
      const found = await offer(tenant, attempt);
      await runs.cancel(tenant, runId('r'), 'the user stopped it', BigInt(Date.now()));
      return found;
    };
    await expect(verifies(host, signs(device, task))).rejects.toMatchObject(refused('task_inactive'));
  });

  it('refuses a toolset that the offer does not have or the assertion does not name', async () => {
    const host = await open();
    const device = await connect(host, CAPABILITIES);
    const notOffered = refused('toolset_not_offered');
    await expect(verifies(host, signs(device, await works(host, device, 'reader', [], reads)))).rejects.toMatchObject(notOffered);
    await expect(verifies(host, signs(device, await works(host, device, 'finance', [FINANCE_TOOLSET])))).rejects.toMatchObject(notOffered);
    const both = await works(host, device, 'both', [WIDGET_TOOLSET, FINANCE_TOOLSET]);
    await expect(verifies(host, signs(device, { ...both, toolsetId: FINANCE_TOOLSET }))).rejects.toMatchObject(notOffered);
    await expect(verifies(host, signs(device, both), { toolset: 'No Toolset' as ToolsetId })).rejects.toMatchObject(notOffered);
  });

  it('takes a toolset that every reader has only for a reader', async () => {
    const host = await open();
    const device = await connect(host, CAPABILITIES);
    const reader = await works(host, device, 'reader', [], reads);
    expect(await verifies(host, signs(device, reader), { readerDefaultToolset: true })).toMatchObject(reader);
    const writer = await works(host, device, 'writer');
    await expect(verifies(host, signs(device, writer), { readerDefaultToolset: true })).rejects.toMatchObject(refused('toolset_not_offered'));
  });

  it('refuses every assertion while nobody can say whether it was used', async () => {
    const cause = new Error('replay database offline');
    const consume = vi.fn<DeviceAssertionReplayAuthority['consume']>().mockRejectedValueOnce(cause).mockResolvedValueOnce('yes' as never);
    const host = await open({ hostMcpTaskContext: { enabled: true, replay: { consume, collectExpired: async () => { throw cause; } } } });
    const device = await connect(host, CAPABILITIES);
    const task = await works(host, device, 'r');
    const error = await verifies(host, signs(device, task)).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(HostMcpTaskAssertionError);
    expect(error).toMatchObject({ code: 'replay_store_unavailable', cause });
    await expect(verifies(host, signs(device, task))).rejects.toMatchObject(refused('replay_store_unavailable'));
  });

  it('refuses after a restart what was issued before it, and says so only for an authentic assertion', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-08-12T04:45:00.000Z');
    vi.setSystemTime(start);
    const path = hostFile();
    const first = await open({ path });
    const device = await connect(first, CAPABILITIES);
    const task = await works(first, device, 'r');
    vi.setSystemTime(start + 1);
    const used = signs(device, task);
    expect(await verifies(first, used)).toMatchObject(task);
    await first.close();

    // The Host opens in the same millisecond.
    const host = await open({ path });
    await expect(verifies(host, used)).rejects.toMatchObject(refused('assertion_predates_server'));
    vi.setSystemTime(start + 5_000);
    const issued = (at: number, expires = start + 60_000) => ({ ...task, issuedAt: new Date(at).toISOString(), expiresAt: new Date(expires).toISOString() });
    await expect(verifies(host, signs(device, issued(start)))).rejects.toMatchObject(refused('assertion_predates_server'));
    const fresh = signs(device, issued(start + 2));
    expect(await verifies(host, fresh)).toMatchObject(task);
    await expect(verifies(host, fresh)).rejects.toMatchObject(refused('assertion_replayed'));
    await expect(verifies(host, signs(device, issued(start), { keys: createDeviceKeys() }))).rejects.toMatchObject(refused('assertion_invalid'));
    await expect(verifies(host, signs(device, issued(start - 10_000, start - 1_000)))).rejects.toMatchObject(refused('assertion_invalid'));
    await host.app.revokeDevice(host.tenant, device.deviceId);
    await expect(verifies(host, signs(device, issued(start)))).rejects.toMatchObject(refused('assertion_invalid'));
  });

  it.each(['hostMcpTaskContext', 'deviceAssertionReplay'] as const)('takes after a restart what the authority of %s did not see yet', async (from) => {
    const replay = new ProcessLocalDeviceAssertionReplayAuthority();
    const collects = vi.spyOn(replay, 'collectExpired');
    const path = hostFile();
    const options = from === 'hostMcpTaskContext' ? { path, hostMcpTaskContext: { enabled: true, replay } as const } : { path, deviceAssertionReplay: replay };
    const first = await open(options);
    const device = await connect(first, CAPABILITIES);
    const task = await works(first, device, 'r');
    const [used, unused] = [signs(device, task), signs(device, task)];
    expect(await verifies(first, used)).toMatchObject(task);
    await first.close();

    const host = await open(options);
    await expect(verifies(host, used)).rejects.toMatchObject(refused('assertion_replayed'));
    expect(await verifies(host, unused)).toMatchObject(task);
    expect(collects).toHaveBeenCalled();
  });
});
