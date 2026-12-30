/**
 * The canonicalizer under every device signature, and the claims of a device
 * proof. A value without one canonical form throws; it is never coerced into
 * some implementation's default rendering. `proof.test.ts` pins the signed bytes.
 */
import { describe, expect, it } from 'vitest';
import { DeviceProofClaimsSchema, canonicalizeJson, type JsonValue } from '../attestation';
import { isCoreError } from '@byok-sdk/kernel';

describe('canonicalizer determinism', () => {
  it('is invariant under nested key insertion order', () => {
    const first = { outer: { b: 1, a: [{ y: true, x: null }] }, alpha: 'a' };
    const second = { alpha: 'a', outer: { a: [{ x: null, y: true }], b: 1 } };
    expect(canonicalizeJson(second as JsonValue)).toBe(canonicalizeJson(first as JsonValue));
    expect(canonicalizeJson(first as JsonValue)).toBe(
      '{"alpha":"a","outer":{"a":[{"x":null,"y":true}],"b":1}}',
    );
  });

  it('sorts object keys by UTF-16 code unit, not by locale', () => {
    // A locale-aware sort would order these differently; RFC 8785 does not.
    expect(canonicalizeJson({ b: 1, A: 2, a: 3, B: 4 } as JsonValue)).toBe(
      '{"A":2,"B":4,"a":3,"b":1}',
    );
  });
});

describe('canonicalizer fail-closed behavior', () => {
  const rejected: readonly (readonly [string, unknown])[] = [
    ['float', { a: 1.5 }],
    ['negative float', { a: -0.1 }],
    ['unsafe integer', { a: Number.MAX_SAFE_INTEGER + 2 }],
    ['NaN', { a: Number.NaN }],
    ['Infinity', { a: Number.POSITIVE_INFINITY }],
    ['undefined value', { a: undefined }],
    ['undefined array element', { a: [1, undefined] }],
    ['bigint', { a: 1n }],
    ['Date', { a: new Date('2026-01-01T00:00:00.000Z') }],
    ['Map', { a: new Map() }],
    ['function', { a: () => 1 }],
    ['symbol', { a: Symbol('s') }],
  ];

  for (const [name, value] of rejected) {
    it(`refuses ${name}`, () => {
      const error = (() => {
        try {
          canonicalizeJson(value as JsonValue);
          return undefined;
        } catch (caught: unknown) {
          return caught;
        }
      })();
      expect(isCoreError(error, 'proof_canonicalization_failed')).toBe(true);
    });
  }

  it('refuses a circular structure', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic['self'] = cyclic;
    expect(() => canonicalizeJson(cyclic as JsonValue)).toThrow(/circular/);
  });

  it('accepts the full admitted value space', () => {
    expect(
      canonicalizeJson({
        s: 'text',
        t: true,
        f: false,
        n: null,
        i: -42,
        z: 0,
        max: Number.MAX_SAFE_INTEGER,
        arr: [1, 'two', false, null, { k: 'v' }],
        obj: {},
      } as JsonValue),
    ).toBe(
      '{"arr":[1,"two",false,null,{"k":"v"}],"f":false,"i":-42,"max":9007199254740991,"n":null,"obj":{},"s":"text","t":true,"z":0}',
    );
  });

  it('normalizes negative zero', () => {
    expect(canonicalizeJson({ a: -0 } as JsonValue)).toBe('{"a":0}');
  });
});

describe('protected claims schema', () => {
  const base: Record<string, unknown> = {
    version: 1,
    tenantId: 'tenant-a',
    productId: 'product-a',
    deviceId: 'device-1',
    keyId: 'key-1',
    keyEpoch: 0,
    requestId: 'req-1',
    operation: 'truth.write',
    resource: 'task/task-1',
    method: 'PUT',
    path: '/byok/records/task.terminal/task-1',
    bodySha256: `sha256:${'ab'.repeat(32)}`,
    bodySize: 1024,
    issuedAt: '2026-08-07T10:00:00.000Z',
  };

  it('accepts its own base case', () => {
    expect(DeviceProofClaimsSchema.safeParse(base).success).toBe(true);
  });

  it('requires exactly one request binding', () => {
    const { method, path, ...withoutBinding } = base;
    void method;
    void path;
    expect(DeviceProofClaimsSchema.safeParse(withoutBinding).success).toBe(false);
    expect(
      DeviceProofClaimsSchema.safeParse({
        ...base,
        operationId: 'storage.createReservation',
      }).success,
    ).toBe(false);
    expect(
      DeviceProofClaimsSchema.safeParse({ ...withoutBinding, method: 'PUT' }).success,
    ).toBe(false);
  });

  it('binds the body by hash and size, both required', () => {
    const { bodySha256, ...withoutHash } = base;
    void bodySha256;
    const { bodySize, ...withoutSize } = base;
    void bodySize;
    expect(DeviceProofClaimsSchema.safeParse(withoutHash).success).toBe(false);
    expect(DeviceProofClaimsSchema.safeParse(withoutSize).success).toBe(false);
    expect(
      DeviceProofClaimsSchema.safeParse({ ...base, bodySha256: 'deadbeef' }).success,
    ).toBe(false);
  });

  it('rejects unknown claims and non-UTC timestamps', () => {
    expect(
      DeviceProofClaimsSchema.safeParse({ ...base, extra: 'smuggled' }).success,
    ).toBe(false);
    expect(
      DeviceProofClaimsSchema.safeParse({
        ...base,
        issuedAt: '2026-08-07T10:00:00+08:00',
      }).success,
    ).toBe(false);
  });

  it('rejects a fractional body size', () => {
    expect(DeviceProofClaimsSchema.safeParse({ ...base, bodySize: 1.5 }).success).toBe(
      false,
    );
  });
});
