/**
 * Presence carries the conn.hello capability matrix (#1103): a Host reads
 * each runtime's capabilities before dispatch, through the same store read it
 * already uses for presence. Core keeps its own copy of the shape, because
 * core does not depend on the protocol package; the type check below holds
 * the two equal.
 */
import { describe, expect, expectTypeOf, it } from 'vitest';
import type {
  PresenceHarnessFact,
  PresenceRuntimeCapabilities,
} from '../../../../store/src/presence.js';
import type { HarnessInfo } from '@byok-sdk/wire';
import { createAppHarness, TENANT_A } from './support/harness';

const MATRIX = {
  steer: false, images: true, resume: true, approvalInteractive: false, mcpToolsets: true, skills: true, messageDraft: true,
  selectionModes: ['device-default', 'adapter-model'], defaultModelModes: ['adapter-model'], effort: false,
  serviceTier: true, serviceTierFallback: true, accounts: true,
  toolAuthorizationAuto: true, durableLane: false, preparedLane: false,
  isolation: { userInstructions: true, userOutputStyle: false, userMemory: true, userSkills: false, userHookContext: true, userMcpServers: true, sessionPersistence: true },
} as const;

describe('presence capability matrix', () => {
  it('core keeps the protocol capability shape', () => {
    // Core's copy is readonly; the zod-inferred protocol type is not.
    expectTypeOf<Required<Omit<PresenceRuntimeCapabilities, 'isolation' | 'selectionModes' | 'defaultModelModes'>>>()
      .toEqualTypeOf<Readonly<Required<Omit<HarnessInfo['capabilities'], 'isolation' | 'selectionModes' | 'defaultModelModes'>>>>();
    expectTypeOf<PresenceRuntimeCapabilities['defaultModelModes']>()
      .toEqualTypeOf<Readonly<NonNullable<HarnessInfo['capabilities']['defaultModelModes']>> | undefined>();
    expectTypeOf<Required<NonNullable<PresenceRuntimeCapabilities['isolation']>>>()
      .toEqualTypeOf<Readonly<Required<NonNullable<HarnessInfo['capabilities']['isolation']>>>>();
    expectTypeOf<PresenceHarnessFact['versionPolicy']>()
      .toEqualTypeOf<Readonly<NonNullable<HarnessInfo['versionPolicy']>> | undefined>();
    expectTypeOf<PresenceHarnessFact['readerResourceFolders']>().toEqualTypeOf<HarnessInfo['readerResourceFolders']>();
  });

  it('stores only the wire v9 policy fields on direct presence publication', async () => {
    const harness = createAppHarness({ presenceMinimumIntervalMs: 0 });
    const device = await harness.pairDevice(TENANT_A);
    const versionPolicy = { state: 'allow', minimumVersion: '2.1.336', qualifiedVersion: '2.1.312' } as const;
    await harness.core.presence.publish(TENANT_A, {
      deviceId: device.deviceId,
      level: 'online',
      ttlMs: 60_000,
      minimumIntervalMs: 0,
      harnesses: [{ id: 'claude', capabilities: MATRIX, versionPolicy }],
    });
    const hint = await harness.core.presence.read(TENANT_A, device.deviceId);
    expect(hint?.harnesses?.[0]?.versionPolicy).toEqual({ state: 'allow', minimumVersion: '2.1.336' });
  });

  it('stores and reads back every matrix field, drops unknown keys, and preserves each executor’s selection modes', async () => {
    const harness = createAppHarness({ presenceMinimumIntervalMs: 0 });
    const device = await harness.pairDevice(TENANT_A);
    const runtimeUnavailable = [{ id: 'grok', cause: 'not_installed', retryable: true }];
    const response = await harness.request('/byok/presence', {
      method: 'PUT',
      headers: { ...device.authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        level: 'online',
        harnesses: [
          { id: 'claude', version: '2.1.336', readerResourceFolders: true, capabilities: { ...MATRIX, futureFlag: true, isolation: { ...MATRIX.isolation, futureSource: true } } },
          { id: 'codex', version: '0.165.0', capabilities: { selectionModes: ['subscription'], effort: true } },
        ],
        runtimeUnavailable,
      }),
    });
    expect(response.status).toBe(200);
    const hint = await harness.core.presence.read(TENANT_A, device.deviceId);
    expect(hint?.harnesses).toEqual([
      { id: 'claude', version: '2.1.336', readerResourceFolders: true, capabilities: MATRIX },
      { id: 'codex', version: '0.165.0', capabilities: { selectionModes: ['subscription'], effort: true } },
    ]);
    expect(hint?.runtimeUnavailable).toEqual(runtimeUnavailable);
    expect((await harness.app.readTenantReadiness(TENANT_A)).devices[0]?.presence).toMatchObject({
      harnesses: hint?.harnesses, runtimeUnavailable,
    });
    expect(Object.isFrozen(hint?.harnesses?.[0]?.capabilities?.isolation)).toBe(true);
  });
});
