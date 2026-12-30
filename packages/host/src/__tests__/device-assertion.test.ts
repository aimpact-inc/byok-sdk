/**
 * Host authentication of a device or task assertion: the row it is checked
 * against, the principal it yields, and the single use of its `jti`. The
 * envelope and every refusal of the verification itself are in
 * `packages/wire/src/__tests__/proof.test.ts`.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DEVICE_ASSERTION_MAX_TTL_MS,
  type DeviceAssertionClaims,
  type DeviceKeyRow,
  type ProofEnvelope,
  type TaskAssertionClaims,
  deviceAssertion,
  taskAssertion,
} from '@byok-sdk/wire';
import { generateEd25519KeyPair } from '@byok-sdk/wire/crypto';
import type { DeviceAssertionReplayAuthority } from '@byok-sdk/store';
import { authenticateDeviceAssertion, authenticateTaskAssertion } from '../device-assertion-auth';

/** Admits each assertion once. The real authorities run the replay conformance suite. */
function spendOnce(): DeviceAssertionReplayAuthority {
  const spent = new Set<string>();
  return {
    consume: async (input) => {
      const size = spent.size;
      return spent.add(JSON.stringify(input)).size > size;
    },
    collectExpired: async () => { throw new Error('maintenance not used by this authentication fixture'); },
  };
}

const keys = await generateEd25519KeyPair();
const ROW: DeviceKeyRow = {
  tenantId: 'tenant-a',
  productId: 'product-a',
  deviceId: 'device-1',
  publicKey: keys.publicKeyBase64Url,
  proofKeyId: 'identity',
  proofKeyEpoch: 0,
  revoked: false,
};
const expected = { issuer: 'https://api.example.com', productId: 'product-a', audience: 'host-api' } as const;

function deps(replay: DeviceAssertionReplayAuthority = spendOnce()) {
  return { lookupDevice: (): DeviceKeyRow => ROW, replay, expected, now: new Date('2026-08-12T04:45:01.000Z') } as const;
}

function freshJti(): string {
  return randomBytes(16).toString('base64url');
}

function commonClaims(): DeviceAssertionClaims {
  return {
    version: 1,
    ...expected,
    deviceId: 'device-1',
    jti: freshJti(),
    issuedAt: '2026-08-12T04:45:00.000Z',
    expiresAt: '2026-08-12T04:47:00.000Z',
  };
}

function signedEnvelope(overrides: Partial<DeviceAssertionClaims> = {}): Promise<ProofEnvelope<DeviceAssertionClaims>> {
  return deviceAssertion.sign({ ...commonClaims(), ...overrides }, keys.privateKey);
}

function signedTaskEnvelope(overrides: Partial<TaskAssertionClaims> = {}): Promise<ProofEnvelope<TaskAssertionClaims>> {
  const task = { taskId: 'task-1', agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' }, toolsetId: 'acme.read.v1' };
  return taskAssertion.sign({ ...commonClaims(), ...task, ...overrides }, keys.privateKey);
}

describe('authenticateDeviceAssertion', () => {
  it('returns a row-derived principal and consumes a valid assertion exactly once', async () => {
    const envelope = await signedEnvelope();
    const replay = spendOnce();

    await expect(authenticateDeviceAssertion(envelope, deps(replay))).resolves.toMatchObject({
      // §8.1: the result carries its own lane discriminator, so a consumer that
      // must accept ONLY device authority can say so in one comparison instead
      // of inferring it from which task-shaped fields happen to be absent.
      lane: 'device',
      device: {
        kind: 'device',
        tenantId: 'tenant-a',
        productId: 'product-a',
        deviceId: 'device-1',
      },
      issuer: expected.issuer,
      audience: expected.audience,
      jti: envelope.protected.jti,
    });
    await expect(authenticateDeviceAssertion(envelope, deps(replay))).resolves.toBeUndefined();
  });

  it('lets exactly one concurrent consumer authenticate the same assertion', async () => {
    const envelope = await signedEnvelope();
    const replay = spendOnce();
    const results = await Promise.all(
      Array.from({ length: 16 }, () => authenticateDeviceAssertion(envelope, deps(replay))),
    );
    expect(results.filter((result) => result !== undefined)).toHaveLength(1);
  });

  it('rejects every trusted-binding mismatch before consuming the JTI', async () => {
    const envelope = await signedEnvelope();
    for (const patch of [
      { issuer: 'https://other.example.com' },
      { productId: 'product-b' },
      { audience: 'other-api' },
    ]) {
      let consumed = false;
      await expect(
        authenticateDeviceAssertion(envelope, {
          ...deps({ collectExpired: async () => { throw new Error('maintenance not used by this authentication fixture'); },
            consume: () => {
              consumed = true;
              return Promise.resolve(true);
            },
          }),
          expected: { ...expected, ...patch },
        }),
      ).resolves.toBeUndefined();
      expect(consumed).toBe(false);
    }
  });

  it('rejects a row whose product or device identity does not match the requested authority', async () => {
    const envelope = await signedEnvelope();
    for (const rowPatch of [
      { productId: 'product-b' },
      { deviceId: 'device-2' },
    ]) {
      await expect(
        authenticateDeviceAssertion(envelope, {
          ...deps(),
          lookupDevice: () => ({ ...ROW, ...rowPatch }),
        }),
      ).resolves.toBeUndefined();
    }
  });

  it('looks the current row up by the claimed device id, and checks the signature with the key of that row', async () => {
    const envelope = await signedEnvelope();
    const other = await generateEd25519KeyPair();
    const spent: unknown[] = [];
    const present = (row: (deviceId: string) => unknown, input: unknown = envelope) => authenticateDeviceAssertion(input, {
      ...deps({ ...spendOnce(), consume: async (consumed) => { spent.push(consumed); return true; } }),
      lookupDevice: row as (deviceId: string) => Promise<DeviceKeyRow | undefined>,
    });

    for (const [name, row, input] of [
      ['unknown device', () => undefined],
      ['unknown device, asynchronous', async () => undefined],
      ['key of another device', async () => ({ ...ROW, publicKey: other.publicKeyBase64Url })],
      ['row without a key', async () => ({ ...ROW, publicKey: undefined })],
      ['revoked', async () => ({ ...ROW, revoked: true })],
      ['no revocation state', async () => ({ ...ROW, revoked: undefined })],
      ['malformed envelope', async () => ROW, { ...envelope, extra: 1 }],
    ] as const) await expect(present(row, input), name).resolves.toBeUndefined();
    await expect(present(async () => { throw new Error('directory unavailable'); })).rejects.toThrow('directory unavailable');
    expect(spent).toEqual([]);

    const asked: string[] = [];
    await expect(present(async (deviceId) => { asked.push(deviceId); return ROW; })).resolves.toBeDefined();
    expect(asked).toEqual(['device-1']);
    expect(spent).toHaveLength(1);
  });

  it('propagates replay-authority failures instead of degrading to signature-only auth', async () => {
    const envelope = await signedEnvelope();
    await expect(
      authenticateDeviceAssertion(
        envelope,
        deps({ collectExpired: async () => { throw new Error('maintenance not used by this authentication fixture'); },
          consume: () => Promise.reject(new Error('replay authority unavailable')),
        }),
      ),
    ).rejects.toThrow('replay authority unavailable');
  });
});

describe('authenticateTaskAssertion', () => {
  it('returns the verified task bindings and consumes the assertion exactly once', async () => {
    const envelope = await signedTaskEnvelope();
    const replay = spendOnce();

    await expect(authenticateTaskAssertion(envelope, deps(replay))).resolves.toMatchObject({
      lane: 'task',
      device: { kind: 'device', tenantId: 'tenant-a', productId: 'product-a', deviceId: 'device-1' },
      issuer: expected.issuer,
      audience: expected.audience,
      jti: envelope.protected.jti,
      taskId: 'task-1',
      agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
      toolsetId: 'acme.read.v1',
    });
    // AC11: the second use of the same assertion is refused.
    await expect(authenticateTaskAssertion(envelope, deps(replay))).resolves.toBeUndefined();
  });

  it('is told apart from a device result by `lane` alone (§8.1)', async () => {
    // The gate finding this closes: `AuthenticatedTaskAssertion` used to be an
    // EXTENSION of the device result, so a task credential satisfied every
    // device-lane type check and the only runtime difference was which extra
    // fields happened to be present. A consumer that must accept exactly one
    // lane now compares one field, and one that forgets does not typecheck.
    const task = await authenticateTaskAssertion(await signedTaskEnvelope(), deps());
    const device = await authenticateDeviceAssertion(await signedEnvelope(), deps());

    expect(task?.lane).toBe('task');
    expect(device?.lane).toBe('device');
    expect([task, device].filter((result) => result?.lane === 'task')).toEqual([task]);
  });

  it('records the consumption under the task schema segment (§8.2(2))', async () => {
    const envelope = await signedTaskEnvelope();
    const consumed: unknown[] = [];
    await expect(
      authenticateTaskAssertion(
        envelope,
        deps({ collectExpired: async () => { throw new Error('maintenance not used by this authentication fixture'); },
          consume: (input) => {
            consumed.push(input);
            return Promise.resolve(true);
          },
        }),
      ),
    ).resolves.toBeDefined();
    expect(consumed).toHaveLength(1);
    expect(consumed[0]).toMatchObject({
      schema: 'byok-task-assertion-v1',
      tenantId: 'tenant-a',
      issuer: expected.issuer,
      productId: 'product-a',
      deviceId: 'device-1',
      audience: expected.audience,
      jti: envelope.protected.jti,
    });
  });

  it('lets exactly one concurrent consumer authenticate the same assertion', async () => {
    const envelope = await signedTaskEnvelope();
    const replay = spendOnce();
    const results = await Promise.all(
      Array.from({ length: 16 }, () => authenticateTaskAssertion(envelope, deps(replay))),
    );
    expect(results.filter((result) => result !== undefined)).toHaveLength(1);
  });

  it('rejects every trusted-binding mismatch BEFORE consuming the JTI (AC11)', async () => {
    const envelope = await signedTaskEnvelope();
    for (const patch of [
      { issuer: 'https://other.example.com' },
      { productId: 'product-b' },
      { audience: 'other-api' },
    ]) {
      let consumed = false;
      await expect(
        authenticateTaskAssertion(envelope, {
          ...deps({ collectExpired: async () => { throw new Error('maintenance not used by this authentication fixture'); },
            consume: () => {
              consumed = true;
              return Promise.resolve(true);
            },
          }),
          expected: { ...expected, ...patch },
        }),
      ).resolves.toBeUndefined();
      expect(consumed, JSON.stringify(patch)).toBe(false);
    }
  });

  it('rejects an expired, not-yet-valid, over-TTL or revoked assertion before consuming the JTI (AC11)', async () => {
    const issuedAt = '2026-08-12T04:45:00.000Z';
    const cases: readonly (readonly [string, ProofEnvelope<TaskAssertionClaims>, Date, boolean])[] = [
      ['expired', await signedTaskEnvelope({ issuedAt }), new Date('2026-08-12T04:47:00.000Z'), false],
      ['not yet valid', await signedTaskEnvelope({ issuedAt }), new Date('2026-08-12T04:44:59.999Z'), false],
      [
        'over the hard TTL ceiling',
        await signedTaskEnvelope({
          issuedAt,
          expiresAt: new Date(Date.parse(issuedAt) + DEVICE_ASSERTION_MAX_TTL_MS + 1).toISOString(),
        }),
        new Date('2026-08-12T04:45:01.000Z'),
        false,
      ],
      ['revoked device', await signedTaskEnvelope({ issuedAt }), new Date('2026-08-12T04:45:01.000Z'), true],
    ];
    for (const [name, envelope, now, revoked] of cases) {
      let consumed = false;
      await expect(
        authenticateTaskAssertion(envelope, {
          ...deps({ collectExpired: async () => { throw new Error('maintenance not used by this authentication fixture'); },
            consume: () => {
              consumed = true;
              return Promise.resolve(true);
            },
          }),
          lookupDevice: () => ({ ...ROW, revoked }),
          now,
        }),
        name,
      ).resolves.toBeUndefined();
      expect(consumed, `${name}: must reject before the replay side effect`).toBe(false);
    }
  });

  it('refuses a device assertion presented to the task lane, with zero fallback (§8.1)', async () => {
    const device = await signedEnvelope();
    let consumed = false;
    await expect(
      authenticateTaskAssertion(
        device,
        deps({ collectExpired: async () => { throw new Error('maintenance not used by this authentication fixture'); },
          consume: () => {
            consumed = true;
            return Promise.resolve(true);
          },
        }),
      ),
    ).resolves.toBeUndefined();
    expect(consumed).toBe(false);
  });

  it('refuses a task assertion presented to the device lane', async () => {
    const task = await signedTaskEnvelope();
    let consumed = false;
    await expect(
      authenticateDeviceAssertion(
        task,
        deps({ collectExpired: async () => { throw new Error('maintenance not used by this authentication fixture'); },
          consume: () => {
            consumed = true;
            return Promise.resolve(true);
          },
        }),
      ),
    ).resolves.toBeUndefined();
    expect(consumed).toBe(false);
  });

  it('propagates replay-authority failures instead of degrading to signature-only auth', async () => {
    const envelope = await signedTaskEnvelope();
    await expect(
      authenticateTaskAssertion(
        envelope,
        deps({ collectExpired: async () => { throw new Error('maintenance not used by this authentication fixture'); }, consume: () => Promise.reject(new Error('replay authority unavailable')) }),
      ),
    ).rejects.toThrow('replay authority unavailable');
  });

  it('AC11: one JTI is consumable once per schema, and the lanes do not occupy each other', async () => {
    // The same `jti` under both envelope kinds, against ONE shared replay
    // authority. Four outcomes, and all four matter: each lane admits its
    // first use even after the other lane already consumed that jti, and each
    // lane refuses its own second use.
    const replay = spendOnce();
    const jti = freshJti();
    const device = await signedEnvelope({ jti });
    const task = await signedTaskEnvelope({ jti });
    expect(device.protected.jti).toBe(task.protected.jti);

    await expect(authenticateDeviceAssertion(device, deps(replay))).resolves.toBeDefined();
    await expect(authenticateTaskAssertion(task, deps(replay))).resolves.toBeDefined();
    await expect(authenticateDeviceAssertion(device, deps(replay))).resolves.toBeUndefined();
    await expect(authenticateTaskAssertion(task, deps(replay))).resolves.toBeUndefined();
  });
});
