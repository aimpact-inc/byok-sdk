/**
 * The three envelopes a device signs.
 *
 * The golden files pin the signed bytes. The signatures and the header next to
 * them are the values that the tests of byok-rust pin for the same claims and
 * the same key (`crates/byok-wire/tests/proof.rs`), so a drift on either side
 * is a failure here. Regenerate a golden file deliberately with
 * `BYOK_CORE_UPDATE_GOLDEN=1`, and treat any diff as a breaking change to the
 * signature format.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isCoreError } from '@byok-sdk/kernel';
import { canonicalizeJson, MAX_DEVICE_PROOF_HEADER_BYTES, type DeviceProofClaims, type JsonObject } from '../attestation';
import { DEVICE_ASSERTION_MAX_TTL_MS, type DeviceAssertionClaims, type TaskAssertionClaims } from '../device-assertion';
import {
  deviceAssertion,
  deviceProof,
  ProofVerifyError,
  taskAssertion,
  type AssertionKind,
  type DeviceKeyRow,
  type ExpectedBinding,
  type ProofEnvelope,
  type ProofKind,
  type ProofLimits,
  type ProofRefusal,
  type ProofRequest,
} from '../proof';
import { importEd25519PrivateKeyPkcs8, sha256, signEd25519 } from '../webcrypto';

const PUBLIC_KEY = '6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw';
/** RFC 8410 PKCS8 of the 32-byte secret. */
const privateKeyOf = (byte: number) =>
  importEd25519PrivateKeyPkcs8(
    Uint8Array.from([...Buffer.from('302e020100300506032b657004220420', 'hex'), ...new Array<number>(32).fill(byte)]),
  );
const KEY = await privateKeyOf(7);
const OTHER_KEY = await privateKeyOf(8);

interface Golden {
  readonly schema: string;
  readonly domainPrefix: string;
  readonly note: string;
  readonly cases: readonly {
    readonly name: string;
    readonly claims: JsonObject;
    readonly canonicalJson: string;
    readonly signingInputUtf8: string;
    readonly signingInputHex: string;
  }[];
}

function golden(kind: ProofKind<unknown>, file: string): Golden {
  const url = new URL(`./golden/${file}`, import.meta.url);
  const read = JSON.parse(readFileSync(url, 'utf8')) as Golden;
  if (process.env['BYOK_CORE_UPDATE_GOLDEN'] !== '1') return read;
  const cases = read.cases.map(({ name, claims }) => {
    const input = Buffer.from(kind.signingInput(kind.claims(claims)));
    const signingInputUtf8 = input.toString('utf8');
    const canonicalJson = signingInputUtf8.slice(kind.domainPrefix.length);
    return { name, claims, canonicalJson, signingInputUtf8, signingInputHex: input.toString('hex') };
  });
  const updated = { schema: kind.schema, domainPrefix: kind.domainPrefix, note: read.note, cases };
  writeFileSync(url, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
  return updated;
}

const PROOF = golden(deviceProof, 'device-proof-v1.canonical.json');
const DEVICE = golden(deviceAssertion, 'device-assertion-v1.canonical.json');
const TASK = golden(taskAssertion, 'task-assertion-v1.canonical.json');

const KINDS: readonly {
  readonly kind: ProofKind<unknown>;
  readonly schema: string;
  readonly golden: Golden;
  readonly signatures: readonly string[];
}[] = [
  {
    kind: deviceProof,
    schema: 'byok-device-proof-v1',
    golden: PROOF,
    signatures: [
      'f3ClBuuhBqdIb5c2rC2qkx5sAonZrQuX_8UfihwjvtGJJ86LjbaDh-B2zDdktKTqnFF58j4wGJszgdDPg-brCg',
      '1Tghi9xcKHgd4BMS_vkzH-cAJw0y-_4Ta3CeXmZA6KkcFe4MHqXJuuXhwXgNRRw8tyRDweKKKDc57I2VIfhMBA',
      '3XYPKBbhnPznduH5QA0qLqeJ0IT8wPA26opheMjiaDyvV52YNydqqHBEh0kGggFIpK8CdsB47WQjYPe4zVP_Cg',
    ],
  },
  {
    kind: deviceAssertion,
    schema: 'byok-device-assertion-v1',
    golden: DEVICE,
    signatures: [
      'dBXRQuOQT5CNMc-bJoJTKa6eu8En-gq0arSdtaq-xT_wRX66zUBqtjrjhXBM85a4mBMK0pgT0Zwpb-Bl39oCDw',
      'j5KTrYTPU5rTQaw47O8PdUG04yZcLWicWN5Vfi4ytp_AK8H_IS5agN7mViY6kpcNRZZtgRWJpYglYZAaIMOcAA',
    ],
  },
  {
    kind: taskAssertion,
    schema: 'byok-task-assertion-v1',
    golden: TASK,
    signatures: [
      '8mWB0wnEg7M3RVlW3t5TI6ylrt8EULCk_AsFInaXeUfouHGJUxRxhiWRdYb2R9iNrf2FsBaPqqGOfXdFyVxzDw',
      '5O7l4quLWR253JOmhQJar6pwxkfZUZ5I4FQRrdRliJEb5fuP9Pvf4YWCxpLJFx7cIs_oMPXtlLFENMfozHrSCg',
    ],
  },
];
/** `base64url(JSON.stringify(envelope))` of the second proof case. */
const PROOF_HEADER =
  'eyJzY2hlbWEiOiJieW9rLWRldmljZS1wcm9vZi12MSIsImFsZ29yaXRobSI6ImVkMjU1MTkiLCJwcm90ZWN0ZWQiOnsidmVyc2lvbiI6MSwidGVuYW50SWQiOiJ0ZW5hbnQtYiIsInByb2R1Y3RJZCI6InByb2R1Y3QtYiIsImRldmljZUlkIjoiZGV2aWNlLTIiLCJrZXlJZCI6ImtleS0yIiwia2V5RXBvY2giOjcsInJlcXVlc3RJZCI6InJlcS0yIiwib3BlcmF0aW9uIjoic3RvcmFnZS5yZXNlcnZlIiwicmVzb3VyY2UiOiJyZXNlcnZhdGlvbi9yZXMtMSIsIm9wZXJhdGlvbklkIjoic3RvcmFnZS5jcmVhdGVSZXNlcnZhdGlvbiIsImJvZHlTaGEyNTYiOiJzaGEyNTY6Y2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZGNkY2RjZCIsImJvZHlTaXplIjowLCJpc3N1ZWRBdCI6IjIwMjYtMDgtMDdUMTA6MDA6MDAuMDAwWiIsImV4cGlyZXNBdCI6IjIwMjYtMDgtMDdUMTA6MDU6MDAuMDAwWiIsIm5vbmNlIjoibi1hYmMifSwic2lnbmF0dXJlIjoiMVRnaGk5eGNLSGdkNEJNU192a3pILWNBSncweS1fNFRhM0NlWG1aQTZLa2NGZTRNSHFYSnV1WGh3WGdOUlJ3OHR5UkR3ZUtLS0RjNTdJMlZJZmhNQkEifQ';

function errorOf(run: () => unknown): unknown {
  try {
    run();
    return undefined;
  } catch (error) {
    return error;
  }
}

/** Other domains than its own that the same key signs, or could sign, the same claims under. */
async function foreignSignatures(kind: ProofKind<unknown>, claims: object): Promise<string[]> {
  const domains = ['', 'byok-nonce-v1\n', ...KINDS.map((other) => other.kind.domainPrefix)].filter((domain) => domain !== kind.domainPrefix);
  return Promise.all(domains.map(async (domain) =>
    Buffer.from(await signEd25519(KEY, new TextEncoder().encode(domain + canonicalizeJson(claims as JsonObject)))).toString('base64url')));
}

/** The members in reverse order, in depth. */
function reversed(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([name, member]) => [name, reversed(member)]));
}

/** The code of a refused verification, or `verified`. */
async function outcome(verification: Promise<void>): Promise<ProofRefusal | 'verified'> {
  try {
    await verification;
    return 'verified';
  } catch (error) {
    if (error instanceof ProofVerifyError) return error.code;
    throw error;
  }
}

describe('signed bytes', () => {
  for (const { kind, schema, golden: file, signatures } of KINDS) {
    it(`reproduces the frozen bytes and signatures of ${schema}`, async () => {
      expect([kind.schema, kind.domainPrefix]).toEqual([schema, `${schema}\n`]);
      expect([file.schema, file.domainPrefix]).toEqual([schema, `${schema}\n`]);
      expect(file.cases).toHaveLength(signatures.length);
      for (const [index, { claims, canonicalJson, signingInputUtf8, signingInputHex }] of file.cases.entries()) {
        expect(signingInputUtf8).toBe(`${schema}\n${canonicalJson}`);
        expect(canonicalJson).toBe(canonicalizeJson(claims));
        // The order of the members of the input is not signed.
        for (const input of [claims, reversed(claims)]) {
          expect(Buffer.from(kind.signingInput(kind.claims(input))).toString('hex')).toBe(signingInputHex);
        }
        const envelope = await kind.sign(kind.claims(claims), KEY);
        expect(envelope).toEqual({ schema, algorithm: 'ed25519', protected: claims, signature: signatures[index] });
        expect(kind.decode(JSON.parse(JSON.stringify(envelope)))).toEqual(envelope);
      }
    });
  }

  it('ends every domain in its only newline, so no domain is a prefix of another one', () => {
    const domains = KINDS.map(({ kind }) => kind.domainPrefix);
    expect(new Set(domains).size).toBe(3);
    for (const domain of domains) expect(domain.indexOf('\n')).toBe(domain.length - 1);
  });

  it('does not sign an absent optional claim', async () => {
    const claims = deviceProof.claims({ ...PROOF.cases[0]!.claims, nonce: undefined });
    expect((await deviceProof.sign(claims, KEY)).signature).toBe(KINDS[0]!.signatures[0]);
  });

  it('does not sign claims that break a rule', async () => {
    const claims = { ...DEVICE.cases[0]!.claims, jti: 'short' } as unknown as DeviceAssertionClaims;
    await expect(deviceAssertion.sign(claims, KEY)).rejects.toSatisfy((error) => isCoreError(error, 'assertion_envelope_invalid'));
  });
});

describe('the proof header', () => {
  it('is the base64url of the envelope, in both directions', async () => {
    const envelope = await deviceProof.sign(deviceProof.claims(PROOF.cases[1]!.claims), KEY);
    expect(deviceProof.encodeHeader(envelope)).toBe(PROOF_HEADER);
    expect(deviceProof.decodeHeader(PROOF_HEADER)).toEqual(envelope);
  });

  it('refuses a value that is empty, too long, or not base64url of JSON', async () => {
    const notUtf8 = Buffer.from([0x22, 0xff, 0x22]).toString('base64url');
    for (const value of ['', 'e30=', 'e', 'e30', notUtf8, 'A'.repeat(MAX_DEVICE_PROOF_HEADER_BYTES + 1)]) {
      expect(isCoreError(errorOf(() => deviceProof.decodeHeader(value)), 'proof_envelope_invalid'), value.slice(0, 9)).toBe(true);
    }
    const claims = deviceProof.claims({ ...PROOF.cases[1]!.claims, resource: 'r'.repeat(MAX_DEVICE_PROOF_HEADER_BYTES) });
    const envelope = await deviceProof.sign(claims, KEY);
    expect(isCoreError(errorOf(() => deviceProof.encodeHeader(envelope)), 'proof_envelope_invalid')).toBe(true);
  });
});

describe('decode', () => {
  const codeOf = (kind: ProofKind<unknown>) => (kind === deviceProof ? 'proof_envelope_invalid' : 'assertion_envelope_invalid');

  for (const { kind, schema, golden: file, signatures } of KINDS) {
    const valid = { schema, algorithm: 'ed25519', protected: file.cases[0]!.claims, signature: signatures[0]! };

    it(`refuses every other shape as ${schema}`, () => {
      const hostile = { ...valid, get protected(): never { throw new Error('trap'); } };
      const refused: readonly (readonly [string, unknown])[] = [
        ['an unknown algorithm', { ...valid, algorithm: 'rsa' }],
        ['an extra member', { ...valid, devicePublicKey: 'x' }],
        ['a missing member', { schema, algorithm: 'ed25519', protected: valid.protected }],
        ['an extra claim', { ...valid, protected: { ...valid.protected, callerPid: 1 } }],
        ['a missing claim', { ...valid, protected: { ...valid.protected, productId: undefined } }],
        ['a padded signature', { ...valid, signature: `${valid.signature.slice(0, 84)}==` }],
        // `verify` refuses a proof signature of the wrong length.
        ...(kind === deviceProof ? [] : [['a truncated signature', { ...valid, signature: valid.signature.slice(0, 80) }] as const]),
        ['another schema version', { ...valid, schema: schema.replace('v1', 'v2') }],
        ['a throwing getter', hostile],
        ...[undefined, null, 42, 'text', [], {}].map((value) => [`the value ${JSON.stringify(value)}`, value] as const),
      ];
      for (const [name, input] of refused) {
        expect(isCoreError(errorOf(() => kind.decode(input)), codeOf(kind)), name).toBe(true);
      }
    });

    it(`refuses the other two kinds as ${schema}, relabelled or not`, () => {
      for (const other of KINDS) {
        if (other.kind === kind) continue;
        const envelope = { schema: other.schema, algorithm: 'ed25519', protected: other.golden.cases[0]!.claims, signature: other.signatures[0]! };
        expect(isCoreError(errorOf(() => kind.decode(envelope)), codeOf(kind))).toBe(true);
        expect(isCoreError(errorOf(() => kind.decode({ ...envelope, schema })), codeOf(kind))).toBe(true);
      }
    });
  }

  it('bounds the claims of an assertion', () => {
    const device = DEVICE.cases[0]!.claims;
    const task = TASK.cases[0]!.claims;
    for (const [kind, claims] of [[deviceAssertion, device], [taskAssertion, task]] as const) {
      expect(kind.claims({ ...claims, audience: 'a'.repeat(256) })).toBeDefined();
      // The audience is bounded in UTF-8 bytes, so 86 characters of three bytes are too many.
      for (const patch of [{ audience: 'a'.repeat(257) }, { audience: '受'.repeat(86) }, { audience: ['a', 'b'] }, { jti: 'tooshort' }]) {
        expect(() => kind.claims({ ...claims, ...patch }), JSON.stringify(patch).slice(0, 40)).toThrow();
      }
    }
    const agentRef = (agentId: string, profileRevision = 'rev-1') => ({ agentRef: { agentId, profileRevision } });
    for (const patch of [
      { taskId: undefined }, { taskId: '' }, { toolsetId: undefined }, { toolsetId: 'Acme.Read.V1' }, { toolsetId: 'acme.read.' },
      { agentRef: undefined }, { agentRef: 'agent-1' }, { agentRef: { agentId: 'agent-1' } },
      { agentRef: { agentId: 'agent-1', profileRevision: 'rev-1', tenantId: 'tenant-a' } },
      agentRef('..'), agentRef('a/b'), agentRef('CON'), agentRef('a\u0001b'), agentRef('agent-1', 'r'.repeat(161)),
    ]) {
      expect(() => taskAssertion.claims({ ...task, ...patch }), JSON.stringify(patch).slice(0, 80)).toThrow();
    }
  });
});

const ISSUED = '2026-08-12T04:45:00.000Z';
const at = (offsetMs: number) => new Date(Date.parse(ISSUED) + offsetMs);
const ROW: DeviceKeyRow = {
  tenantId: 'tenant-a',
  productId: 'product-a',
  deviceId: 'device-1',
  publicKey: PUBLIC_KEY,
  proofKeyId: 'identity',
  proofKeyEpoch: 0,
  revoked: false,
};
/** Rows that a caller without types could pass. None may verify. */
const BAD_ROWS: readonly (readonly [ProofRefusal, object])[] = [
  ['tenant', { tenantId: '' }],
  ['device', { deviceId: 'device-2' }],
  ['product', { productId: 'product-b' }],
  ['revoked', { revoked: true }],
  ['revoked', { revoked: undefined }],
  ['revoked', { revoked: 'no' }],
  ['revoked', { revoked: null }],
  ['malformed_key', { publicKey: undefined }],
  ['malformed_key', { publicKey: '' }],
  ['malformed_key', { publicKey: 'abc' }],
  ['malformed_key', { publicKey: 123 }],
  // Well formed, but the key of another device.
  ['signature', { publicKey: 'A'.repeat(43) }],
];

describe('verifying an assertion', () => {
  const EXPECTED: ExpectedBinding = { issuer: 'https://api.example.com', productId: 'product-a', audience: 'host-api' };
  const common = {
    version: 1,
    ...EXPECTED,
    deviceId: 'device-1',
    jti: 'AAAAAAAAAAAAAAAAAAAAAA',
    issuedAt: ISSUED,
    expiresAt: at(120_000).toISOString(),
  } as const;
  const task = { ...common, taskId: 'task-1', agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' }, toolsetId: 'acme.read.v1' } as const;

  function suite<C extends DeviceAssertionClaims>(kind: AssertionKind<C>, claims: C) {
    interface Change {
      readonly claims?: object;
      readonly expected?: object;
      readonly row?: object;
      readonly now?: Date;
      readonly maxLifetimeMs?: number;
    }
    const verified = async (change: Change = {}) =>
      outcome(
        kind.verify(
          await kind.sign({ ...claims, ...change.claims }, KEY),
          { ...EXPECTED, ...change.expected },
          { ...ROW, ...change.row } as DeviceKeyRow,
          change.now ?? at(1_000),
          change.maxLifetimeMs,
        ),
      );

    it(`${kind.schema} verifies against the binding, the row and the time`, async () => {
      expect(await verified()).toBe('verified');
      for (const [code, row] of BAD_ROWS) expect(await verified({ row }), JSON.stringify(row)).toBe(code);
      for (const [code, expected] of [
        ['issuer', { issuer: 'https://other.example.com' }],
        ['product', { productId: 'product-b' }],
        ['audience', { audience: 'other-api' }],
        ['expected', { issuer: '' }],
        ['expected', { productId: ' product-a' }],
        ['expected', { audience: 'host-api ' }],
        ['expected', { audience: 'a'.repeat(257) }],
      ] as const) expect(await verified({ expected }), JSON.stringify(expected).slice(0, 50)).toBe(code);
    });

    it(`${kind.schema} is valid from its issue to just before its expiry, for at most the ceiling`, async () => {
      for (const [now, code] of [
        [at(-1), 'not_yet_valid'], [at(0), 'verified'], [at(119_999), 'verified'], [at(120_000), 'expired'], [new Date(Number.NaN), 'limits'],
      ] as const) expect(await verified({ now }), String(now.getTime())).toBe(code);
      const lasting = (ms: number) => ({ expiresAt: at(ms).toISOString() });
      expect(await verified({ claims: lasting(DEVICE_ASSERTION_MAX_TTL_MS) })).toBe('verified');
      expect(await verified({ claims: lasting(DEVICE_ASSERTION_MAX_TTL_MS + 1) })).toBe('lifetime');
      expect(await verified({ claims: lasting(0) })).toBe('expiry_order');
      expect(await verified({ maxLifetimeMs: 119_999 })).toBe('lifetime');
      for (const maxLifetimeMs of [DEVICE_ASSERTION_MAX_TTL_MS + 1, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(await verified({ maxLifetimeMs }), String(maxLifetimeMs)).toBe('limits');
      }
    });

    it(`${kind.schema} gives claims that nobody can change after the check`, async () => {
      const signed = await kind.sign(claims, KEY);
      for (const envelope of [signed, kind.decode(structuredClone(signed))]) {
        await kind.verify(envelope, EXPECTED, ROW, at(1_000));
        expect(() => { Object.assign(envelope.protected, { deviceId: 'device-2' }); }).toThrow(TypeError);
        expect(() => { Object.assign(envelope, { protected: { ...claims, deviceId: 'device-2' } }); }).toThrow(TypeError);
      }
      // A copy has the same type and can change, so it does not verify.
      for (const copy of [structuredClone(signed), { ...signed }]) {
        await expect(kind.verify(copy, EXPECTED, ROW, at(1_000))).rejects.toSatisfy((error) => isCoreError(error, 'assertion_envelope_invalid'));
      }
    });

    it(`${kind.schema} refuses a signature of another key, or claims changed after it`, async () => {
      const verify = (envelope: ProofEnvelope<C>) => outcome(kind.verify(envelope, EXPECTED, ROW, at(1_000)));
      expect(await verify(await kind.sign(claims, OTHER_KEY))).toBe('signature');
      const envelope = await kind.sign(claims, KEY);
      const changes = [
        { jti: 'BBBBBBBBBBBBBBBBBBBBBB' },
        ...(kind.schema === taskAssertion.schema
          // An unpaired surrogate is legal in JSON: a refusal, not another error.
          ? [{ taskId: 'task-2' }, { taskId: '\ud800' }, { agentRef: { agentId: 'agent-2', profileRevision: 'rev-1' } }, { agentRef: { agentId: 'agent-1', profileRevision: 'rev-2' } }, { toolsetId: 'acme.propose.v1' }]
          : []),
      ];
      for (const change of changes) {
        const changed = kind.decode({ ...envelope, protected: { ...claims, ...change } });
        expect(await verify(changed), JSON.stringify(change)).toBe('signature');
      }
    });
  }

  suite<DeviceAssertionClaims>(deviceAssertion, common);
  suite<TaskAssertionClaims>(taskAssertion, task);

  it('refuses a signature over the same claims in every other domain', async () => {
    for (const [kind, claims] of [[deviceAssertion, common], [taskAssertion, task]] as const) {
      for (const signature of await foreignSignatures(kind, claims)) {
        const envelope = kind.decode({ schema: kind.schema, algorithm: 'ed25519', protected: claims, signature });
        expect(await outcome(kind.verify(envelope as never, EXPECTED, ROW, at(1_000)))).toBe('signature');
      }
    }
  });
});

describe('verifying a device proof', async () => {
  const body = new TextEncoder().encode('{"a":1}');
  const REQUEST: ProofRequest = { method: 'PUT', path: '/byok/records/x?y=1', operation: 'truth.write', resource: 'task/task-1', body };
  const CLAIMS: DeviceProofClaims = {
    version: 1,
    tenantId: 'tenant-a',
    productId: 'product-a',
    deviceId: 'device-1',
    keyId: 'identity',
    keyEpoch: 0,
    requestId: 'req-1',
    operation: 'truth.write',
    resource: 'task/task-1',
    method: 'PUT',
    path: '/byok/records/x?y=1',
    bodySha256: `sha256:${Buffer.from(await sha256(body)).toString('hex')}`,
    bodySize: body.byteLength,
    issuedAt: ISSUED,
  };
  interface Change {
    readonly claims?: object;
    readonly request?: object;
    readonly row?: object;
    readonly now?: Date;
    readonly limits?: ProofLimits;
  }
  const verified = async (change: Change = {}) =>
    outcome(
      deviceProof.verify(
        await deviceProof.sign({ ...CLAIMS, ...change.claims }, KEY),
        { ...REQUEST, ...change.request },
        { ...ROW, ...change.row } as DeviceKeyRow,
        change.now ?? at(1_000),
        change.limits,
      ),
    );

  it('verifies only against the request it was made for', async () => {
    expect(await verified()).toBe('verified');
    for (const [code, request] of [
      ['operation', { operation: 'truth.read' }],
      ['resource', { resource: 'task/task-2' }],
      ['method', { method: 'POST' }],
      ['path', { path: '/byok/records/x' }],
      ['body_size', { body: body.subarray(1) }],
      ['body_hash', { body: new TextEncoder().encode('{"a":2}') }],
    ] as const) expect(await verified({ request }), code).toBe(code);
    expect(await verified({ claims: { method: undefined, path: undefined, operationId: 'records.put' } })).toBe('operation_id');
  });

  it('verifies only against the current row of the claimed device', async () => {
    for (const [code, row] of BAD_ROWS) expect(await verified({ row }), JSON.stringify(row)).toBe(code);
    expect(await verified({ row: { tenantId: 'tenant-b' } })).toBe('tenant');
    expect(await verified({ row: { proofKeyId: 'identity-2' } })).toBe('key_id');
    expect(await verified({ row: { proofKeyEpoch: 1 } })).toBe('key_epoch');
  });

  it('refuses a signature of another length or domain, claims changed after it, and a copy', async () => {
    const envelope = await deviceProof.sign(CLAIMS, KEY);
    const verify = (change: object) => outcome(deviceProof.verify(deviceProof.decode({ ...envelope, ...change }), REQUEST, ROW, at(1_000)));
    expect(await verify({})).toBe('verified');
    for (const signature of ['A', 'AAAA', 'A'.repeat(86), 'A'.repeat(200)]) expect(await verify({ signature }), signature).toBe('signature');
    for (const signature of await foreignSignatures(deviceProof, CLAIMS)) expect(await verify({ signature })).toBe('signature');
    for (const copy of [structuredClone(envelope), { ...envelope }]) {
      await expect(deviceProof.verify(copy, REQUEST, ROW, at(1_000))).rejects.toSatisfy((error) => isCoreError(error, 'proof_envelope_invalid'));
    }
    for (const requestId of ['request-2', '\ud800']) expect(await verify({ protected: { ...CLAIMS, requestId } })).toBe('signature');
  });

  it('allows the clock skew on both sides and bounds the lifetime', async () => {
    for (const [now, code] of [
      [at(-60_001), 'not_yet_valid'], [at(-60_000), 'verified'], [at(60_000), 'verified'], [at(60_001), 'expired'], [new Date(Number.NaN), 'limits'],
    ] as const) expect(await verified({ now }), String(now.getTime())).toBe(code);
    const lasting = (ms: number) => ({ expiresAt: at(ms).toISOString() });
    // Unlike an assertion, a proof may expire the instant it is issued.
    expect(await verified({ claims: lasting(0) })).toBe('verified');
    expect(await verified({ claims: lasting(-1) })).toBe('expiry_order');
    expect(await verified({ claims: lasting(300_000) })).toBe('verified');
    expect(await verified({ claims: lasting(300_001) })).toBe('lifetime');
    expect(await verified({ claims: lasting(0), now: at(60_001), limits: { clockSkewMs: 60_001 } })).toBe('verified');
    expect(await verified({ claims: lasting(1_000), now: at(3_001), limits: { clockSkewMs: 2_000 } })).toBe('expired');
    for (const limits of [
      { clockSkewMs: 300_001 }, { clockSkewMs: -1 }, { clockSkewMs: Number.NaN }, { maxLifetimeMs: 900_001 }, { maxLifetimeMs: -1 },
    ]) expect(await verified({ limits }), JSON.stringify(limits)).toBe('limits');
  });
});
