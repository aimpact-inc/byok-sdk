/**
 * The sprint S2.2 constraint list, made executable.
 *
 * These are the properties that are cheap to state, expensive to lose, and
 * invisible in a normal test run: a `@byok-sdk/protocol` import that quietly
 * recreates the `keys → protocol` edge (§12.1), a `node:` import that breaks
 * the Workers composition, a port method that forgot its tenant parameter, a
 * `TenantId` cast outside the mint point. None of them would fail a behavioral
 * test — they only show up as a broken deployment or a cross-tenant read much
 * later.
 *
 * "Shipped source" below means `src/**` minus `src/__tests__/**`: the test tree
 * is excluded from `tsconfig.build.json` and is never reachable from the tsup
 * entries, so it may use `node:fs` to scan the shipped source. The system-tool
 * Node-only subpath is isolated from every portable core source module.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as publicApi from '../index';
import { CONTENT_HASH_PATTERN } from '../digest';
import { CORE_PORT_METHODS } from '../ports-contract';
import type { CoreStoreName } from '../stores';
import { isCanonicalTimestamp } from '../time';
import { WIRE_CONTENT_HASH_PATTERN, isWireCanonicalTimestamp } from '../wire-scalars';

/** Source interface names are test data; the shipped method inventory is the contract. */
const CORE_PORT_INTERFACES: Readonly<Record<CoreStoreName, string>> = {
  mailbox: 'MailboxStore',
  board: 'BoardStore',
  truth: 'TruthStore',
  presence: 'PresenceStore',
  objects: 'ObjectStore',
  quota: 'QuotaStore',
};

const SRC_URL = new URL('../', import.meta.url);

interface SourceFile {
  readonly path: string;
  readonly text: string;
}

function listSources(directory: URL, prefix = ''): SourceFile[] {
  const files: SourceFile[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      files.push(...listSources(new URL(`${entry.name}/`, directory), `${prefix}${entry.name}/`));
      continue;
    }
    if (!entry.name.endsWith('.ts')) continue;
    files.push({
      path: `${prefix}${entry.name}`,
      text: readFileSync(new URL(entry.name, directory), 'utf8'),
    });
  }
  return files;
}

const ALL_SOURCES = listSources(SRC_URL);
const SHIPPED_SOURCES = ALL_SOURCES.filter((file) => !file.path.startsWith('__tests__/'));

/**
 * This file necessarily writes down every pattern it forbids, so it excludes
 * itself from the scans. Every other file in the package is in scope.
 */
const SCANNER = '__tests__/constraints.test.ts';

function read(path: string): string {
  const file = ALL_SOURCES.find((candidate) => candidate.path === path);
  if (file === undefined) throw new Error(`No such source file: ${path}`);
  return file.text;
}

/** Drops comments so a scan sees declarations, not prose about declarations. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('dependency isolation', () => {
  it('declares zod as its only runtime dependency', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', SRC_URL), 'utf8'),
    ) as Record<string, unknown>;
    expect(Object.keys(manifest['dependencies'] as object)).toEqual(['zod']);
    expect(manifest['peerDependencies']).toBeUndefined();
    expect(JSON.stringify(manifest)).not.toContain('@byok-sdk/protocol');
  });

  it('never references @byok-sdk/protocol in code', () => {
    // Not merely "no import statement": any code-level mention would be a step
    // toward one, and the whole point of §12.1 is that this edge stays absent.
    const offenders = ALL_SOURCES.filter(
      (file) => file.path !== SCANNER && /@byok\/protocol/.test(stripComments(file.text)),
    );
    expect(offenders.map((file) => file.path)).toEqual([]);
  });

  it('isolates Node builtins in the Node-only sqlite-node and system-tool entries', () => {
    const nodeOnly = ['sqlite-node.ts', 'system-tool.ts'];
    const offenders = SHIPPED_SOURCES.filter((file) =>
      /from\s+'node:|require\('node:|import\('node:/.test(stripComments(file.text)),
    );
    expect(offenders.map((file) => file.path).sort()).toEqual(nodeOnly);
    expect(SHIPPED_SOURCES.filter((file) => !nodeOnly.includes(file.path)
      && /sqlite-node|system-tool/.test(stripComments(file.text))).map((file) => file.path)).toEqual([]);
    const manifest = JSON.parse(readFileSync(new URL('../package.json', SRC_URL), 'utf8'));
    expect(manifest.exports['./system-tool']).toEqual({ types: './dist/system-tool.d.ts', node: { import: './dist/system-tool.js' } });
    // #2286: a Worker bundle reaches HostLedger, so it resolves this entry too; its builtins load only when it is called.
    expect(manifest.exports['./sqlite-node']).toEqual({ types: './dist/sqlite-node.d.ts', default: './dist/sqlite-node.js' });
    const builtins = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { createWalker, manifestEntries } from './scripts/api-surface/entry-closure.mjs';
      const root = process.cwd();
      const entry = manifestEntries(root).find(entry => entry.id === '@byok-sdk/core');
      console.log(JSON.stringify(createWalker(root)(entry).nodeBuiltins));
    `], { cwd: new URL('../../../', SRC_URL), encoding: 'utf8' }));
    expect(builtins).toEqual({ workspace: [], thirdParty: [] });
  });

  it('exercises exactly the portable SDK entries in the hardened QuickJS smoke suite', () => {
    const root = new URL('../../../', SRC_URL);
    const smoke = new URL('packages/core/tests/nsh-quickjs/portable-subpaths.test.ts', root);
    const imports = [...readFileSync(smoke, 'utf8').matchAll(/import \* as \w+ from '([^']+)'/g)]
      .map(match => new URL(match[1]!, smoke).href).sort();
    const entries = JSON.parse(readFileSync(new URL('api-surface/entries.json', root), 'utf8')) as Record<string, {
      policy: { portableQuickJS?: boolean };
      facts: { target: string };
    }>;
    const portable = Object.keys(entries).filter(name => entries[name]!.policy.portableQuickJS).sort();
    // The protocol root needs Intl.Segmenter, its testing fixtures use
    // structuredClone, and the keys root and two other core entries need Node.
    expect(portable).toEqual([
      '@byok-sdk/core', '@byok-sdk/core/crypto', '@byok-sdk/core/direct-channel', '@byok-sdk/core/provider-model', '@byok-sdk/core/sealed-payload',
      '@byok-sdk/kernel', '@byok-sdk/keys/model-route', '@byok-sdk/keys/pi-catalog',
      '@byok-sdk/protocol/agent-memory', '@byok-sdk/protocol/constants', '@byok-sdk/protocol/extension-preview', '@byok-sdk/protocol/report-layout',
      '@byok-sdk/watch-worker/contract',
    ]);
    expect(imports).toEqual(portable.map(name => new URL(entries[name]!.facts.target, root).href).sort());
  });

  it('never imports any other @byok package', () => {
    const offenders = ALL_SOURCES.filter((file) =>
      /from\s+'@byok\//.test(stripComments(file.text)),
    );
    expect(offenders.map((file) => file.path)).toEqual([]);
  });

  it('reads time only through the injected clock', () => {
    const offenders = SHIPPED_SOURCES.filter((file) =>
      /Date\.now\(\)/.test(stripComments(file.text)),
    );
    expect(offenders.map((file) => file.path)).toEqual([]);
  });
});

describe('public API surface', () => {
  const ALLOWED_INDEX_MODULES = [
    './approval.js',
    './attempt.js',
    './run.js',
    './run-store.js',
    './tenant.js',
    './principals.js',
    './errors.js',
    './time.js',
    './digest.js',
    './mailbox.js',
    './board.js',
    './truth.js',
    './presence.js',
    './blob.js',
    './quota.js',
    './attestation.js',
    './device-assertion.js',
    './device-assertion-replay.js',
    './device-assertion-auth.js',
    './pairing.js',
    './capabilities.js',
    './local-skill.js',
    './stores.js',
    './ports-contract.js',
    './provider-model-id.js',
    './sealed-provider-secret.js',
    './retention.js',
    './store-compatibility.js',
    './clock.js',
  ];

  it('re-exports only contract, schema, error, and test clock modules', () => {
    const sources = [...read('index.ts').matchAll(/from '([^']+)'/g)].map((match) => match[1]!);
    expect([...new Set(sources)].sort()).toEqual([...ALLOWED_INDEX_MODULES].sort());
  });

  // S4A story O-005 answered this: the suite is the private `@byok-sdk/conformance`
  // workspace package, so core ships the port CONTRACT DATA the suite reads and
  // none of the harness that reads it.
  it('exports no conformance harness', () => {
    expect(stripComments(read('index.ts'))).not.toContain('__tests__');
    expect(Object.keys(publicApi)).not.toContain('runCoreConformance');
  });

  it('keeps provider model checks on a portable schema-free subpath', async () => {
    const subpath = await import('../provider-model');
    expect(Object.keys(subpath).sort()).toEqual([
      'PI_PROVIDER_MODEL_UNAVAILABLE_EXIT', 'classifyModelProviderHttpError', 'isProviderProfileModelId',
    ]);
  });

  it('keeps crypto primitives on @byok-sdk/core/crypto with a frozen runtime export list and private low-level internals', async () => {
    const subpath = await import('../crypto');
    expect(Object.keys(subpath).sort()).toEqual([
      'HPKE_AEAD_TAG_BYTES',
      'HPKE_P256_PUBLIC_KEY_BYTES',
      'deriveEd25519PublicKeyFromPkcs8',
      'exportEd25519PrivateKeyPkcs8',
      'generateEcdhP256KeyPair',
      'generateEcdhP256PrivateJwk',
      'generateEcdsaP256KeyPair',
      'generateEcdsaP256PrivateJwk',
      'generateEd25519KeyPair',
      'hmacSha256Sign',
      'hmacSha256Verify',
      'hpkeOpenBase',
      'hpkeSealBase',
      'importEcdhP256PrivateKeyJwk',
      'importEcdsaP256PrivateKeyJwk',
      'importEd25519PrivateKeyPkcs8',
      'randomBytes',
      'sha256',
      'signEcdsaP256',
      'signEd25519',
      'verifyEcdsaP256',
      'verifyEd25519',
    ]);
    for (const internal of [
      'setupBaseSender',
      'setupBaseRecipient',
      'hpkeAeadSeal',
      'hpkeAeadOpen',
      'hpkeNonce',
      'importP256PublicKey',
      'webCryptoSubtle',
      'importEcdsaP256PublicKey',
      'importEcdhP256PublicKeyRaw',
      'generateEcdhP256EphemeralRaw',
      'deriveEcdhP256Bits',
      'aesGcmEncrypt',
      'aesGcmDecrypt',
      'hkdfSha256',
    ]) {
      expect(Object.keys(subpath)).not.toContain(internal);
      expect(Object.keys(publicApi)).not.toContain(internal);
    }
  });

  it('keeps sealed payload v1 on its own subpath, with a frozen runtime export list', async () => {
    const subpath = await import('../sealed-payload/index');
    expect(Object.keys(subpath).sort()).toEqual([
      'MEMBER_CHAIN_OPS',
      'SEALED_CATEGORIES',
      'SEALED_CONTENT_SUITE',
      'SEALED_CONTENT_VERSION',
      'SealedContentHeaderV2Schema',
      'applyMemberChainEntries',
      'beginMemberKemRotation',
      'computeClientPairingMac',
      'computeDevicePairingMac',
      'createMemberKeyBundle',
      'decodePairingVerificationSecret',
      'deriveMemberId',
      'deriveScopeKeyId',
      'emptyMemberChainState',
      'encodePairingVerificationSecret',
      'finishMemberKemRotation',
      'formatPairingInput',
      'generateMemberKeyRecord',
      'generatePairingVerificationSecret',
      'generateScopeKey',
      'memberApprovalCode',
      'memberChainEntryHash',
      'memberChainScopeRecipients',
      'openMemberKeyRecord',
      'openScopeKeyPackage',
      'openSealedContent',
      'parseMemberKeyBundle',
      'parsePairingInput',
      'sealContent',
      'sealScopeKeyPackage',
      'signMemberChainEntry',
      'verifyClientPairingMac',
      'verifyDevicePairingMac',
      'verifyMemberChainEntry',
      'verifyMemberChainFromAnchor',
      'verifyMemberKem',
    ]);
    for (const name of Object.keys(subpath)) expect(Object.keys(publicApi)).not.toContain(name);
  });

  it('keeps direct-channel on a portable subpath with zero node:, Buffer, zod, or relay coupling', async () => {
    const subpath = await import('../direct-channel/index');
    expect(Object.keys(subpath).sort()).toEqual([
      'DIRECT_CHANNEL_AEAD_TAG_BYTES',
      'DIRECT_CHANNEL_DEFAULT_CLOCK_SKEW_MS',
      'DIRECT_CHANNEL_DEFAULT_MAX_CHALLENGE_AGE_MS',
      'DIRECT_CHANNEL_DEFAULT_MAX_FRAMES_PER_KEY',
      'DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES',
      'DIRECT_CHANNEL_FRAME_HEADER_BYTES',
      'DIRECT_CHANNEL_ID_BYTES',
      'DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES',
      'DIRECT_CHANNEL_MAX_WIRE_FRAME_BYTES',
      'DIRECT_CHANNEL_NONCE_BYTES',
      'DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES',
      'DIRECT_CHANNEL_PAIRING_SECRET_BYTES',
      'DIRECT_CHANNEL_PROTOCOL_MAX_FRAMES_PER_KEY',
      'DIRECT_CHANNEL_SESSION_ID_BYTES',
      'DIRECT_CHANNEL_SUITE',
      'DIRECT_CHANNEL_TRUST_MODES',
      'DIRECT_CHANNEL_VERSION',
      'DirectChannelError',
      'createClientDirectChannelSession',
      'createHostDirectChannelSession',
      'createPairingRequest',
      'createQrPinnedPeerTrustVerifier',
      'decodeQrPairingPayload',
      'deriveFrameNonce',
      'deriveHostKeyId',
      'deriveHostKeyIdBytes',
      'derivePhoneId',
      'derivePhoneIdBytes',
      'deriveQrPinnedTrustContextBytes',
      'encodeQrPairingPayload',
      'extractClaimedPhoneId',
      'generateHostStaticKeyRecord',
      'generatePairingSecret',
      'generatePhoneIdentityKeyRecord',
      'isDirectChannelError',
      'loadPairedHostFromStore',
      'loadPhoneIdentityFromStore',
      'openHostStaticKeys',
      'openPhoneIdentityKeys',
      'p256BytesToPublicJwk',
      'p256PublicJwkToBytes',
      'parseHandshakeMessage',
      'parsePairedHostRecord',
      'redeemPairingRequest',
      'savePairedHostToStore',
      'savePhoneIdentityToStore',
      'validateP256PublicKey',
      'verifyPairingConfirmation',
      'verifyRevocationNotice',
    ]);
    for (const name of Object.keys(subpath)) expect(Object.keys(publicApi)).not.toContain(name);
    const dcFiles = SHIPPED_SOURCES.filter((file) => file.path.startsWith('direct-channel/'));
    expect(dcFiles.length).toBeGreaterThanOrEqual(8);
    for (const file of dcFiles) {
      const code = stripComments(file.text);
      expect(code, file.path).not.toMatch(/\bBuffer\b/);
      expect(code, file.path).not.toMatch(/from\s+'(?!\.)/);
      expect(code, file.path).not.toMatch(/\b(?:eval|Function|Date\.now|tenantId|chainHead|member-chain)\b/);
    }
  });

  it('freezes the runtime export list', () => {
    expect(Object.keys(publicApi).sort()).toEqual([
      'APPROVAL_EXTENSION_AREA',
      'ATTEMPT_MAX_COMMITS',
      'BOARD_STATUSES',
      'ByokCoreError',
      'CAPABILITY_NAME_PATTERN',
      'CONTENT_HASH_PATTERN',
      'CORE_PORT_METHODS',
      'CORE_STORE_NAMES',
      'CapabilityDeclarationSchema',
      'CollectExpiredFailure',
      'CoreConflictError',
      'DEFAULT_RUN_RETRY',
      'DEVICE_ASSERTION_AUDIENCE_MAX_BYTES',
      'DEVICE_ASSERTION_DEFAULT_TTL_MS',
      'DEVICE_ASSERTION_DOMAIN_PREFIX',
      'DEVICE_ASSERTION_MAX_TTL_MS',
      'DEVICE_ASSERTION_SCHEMA_ID',
      'DEVICE_ASSERTION_VERSION',
      'DEVICE_PROOF_DOMAIN_PREFIX',
      'DEVICE_PROOF_HEADER',
      'DEVICE_PROOF_SCHEMA_ID',
      'DeviceAssertionClaimsSchema',
      'DeviceProofProtectedClaimsSchema',
      'IDLE_HEAD_APPROVAL',
      'MAILBOX_STREAM_CLOSE_CAUSES',
      'MAX_RUN_TIME',
      'MAX_SETTLED_APPROVAL_HISTORY',
      'MIN_RUN_KEEP_MS',
      'MailboxStreamClosedError',
      'NEWEST_FIRST',
      'NONCE_SIGNING_DOMAIN',
      'OBJECT_KEY_PREFIX_PATTERN',
      'PRESENCE_LEVELS',
      'PROVIDER_PROVISIONING_MAX_TTL_MS',
      'PROVIDER_PROVISIONING_OPERATIONS',
      'RUN_ATTEMPT_EXTENSION_AREA',
      'RUN_STORE_MAX_CONFLICTS',
      'RunIdReusedError',
      'RunNotFoundError',
      'RunRefusedError',
      'RunStoreError',
      'SKILL_PACK_ENTRY_PATH',
      'SKILL_PACK_FILE_MAX_BYTES',
      'SKILL_PACK_FILE_PATH_PATTERN',
      'SKILL_PACK_MAX_BYTES',
      'SKILL_PACK_MAX_FILES',
      'STORAGE_ERROR_CODES',
      'STORAGE_ERROR_HTTP_STATUS',
      'SealingPublicJwkSchema',
      'StoreConflictError',
      'StoreNotRegisteredError',
      'StoreNulByteError',
      'TASK_ASSERTION_DOMAIN_PREFIX',
      'TASK_ASSERTION_SCHEMA_ID',
      'TENANT_ID_MAX_LENGTH',
      'TRUTH_RECORD_KINDS',
      'TaskAssertionAgentRefSchema',
      'TaskAssertionClaimsSchema',
      'applyRunStep',
      'assertCanonicalTimestamp',
      'assertCapability',
      'assertCollectExpiredInput',
      'assertNoNulText',
      'assertProviderProvisioningConfigDigest',
      'attemptAdmitsCalls',
      'attemptAdmitsOutput',
      'attemptOutcome',
      'authenticateDeviceAssertion',
      'authenticateTaskAssertion',
      'canonicalizeJson',
      'canonicalizeJsonBytes',
      'checkSkillPackFileContent',
      'closedHeadApprovalBody',
      'contentHash',
      'createMutableClock',
      'decideAttempt',
      'decideHeadApproval',
      'decideHeadApprovalWithHistory',
      'decideRun',
      'deriveSealingKeyId',
      'deserializeRun',
      'deviceAssertionSigningInput',
      'deviceProofCanonicalClaims',
      'deviceProofSigningInput',
      'executeRunStep',
      'extensionRowMapKey',
      'forgetRun',
      'forgetRunStep',
      'freezePresenceHarnessFact',
      'freezePresenceRuntimeUnavailable',
      'hasCapability',
      'headApprovalWaitingId',
      'isCanonicalTimestamp',
      'isContentHash',
      'isCoreConflictError',
      'isCoreError',
      'isHeadApprovalClosed',
      'isLegalBoardTransition',
      'isLegalObjectTransition',
      'isProviderProfileModelId',
      'isSkillPackPathSafe',
      'isTenantId',
      'nonceSigningBytes',
      'objectKeyPrefix',
      'offerAttempt',
      'openProviderProvisioningSecret',
      'parseCapabilityDeclaration',
      'parseDeviceAssertionEnvelope',
      'parseDeviceProofEnvelope',
      'parseLocalSkillEntry',
      'parseProviderProvisioningRequest',
      'parseTaskAssertionEnvelope',
      'principalTenant',
      'providerProvisioningRequestDigest',
      'rememberSettledApproval',
      'reportRun',
      'reportRunStep',
      'runAttemptId',
      'runAttemptIds',
      'runConclusion',
      'runDeadline',
      'runLaneKey',
      'runQueueKey',
      'runQueuedAt',
      'runWake',
      'sameApprovalVerdictDecision',
      'sameRunSubmission',
      'sealProviderProvisioningRequest',
      'sealingKeyClaimCanonicalBytes',
      'serializeRun',
      'shouldCloseHeadApproval',
      'skillPackContentHashInput',
      'submitRun',
      'submitRunStep',
      'taskAssertionSigningInput',
      'tellExtensionRow',
      'tenantId',
      'tenantKey',
      'tenantObjectKey',
      'validateRunCommit',
      'verifyDeviceAssertion',
      'verifyTaskAssertion',
      'writeExtensionRows',
    ]);
  });
});

// ---------------------------------------------------------------------------
// I7: tenant-first, async method inventory, scanned from the source interfaces
// ---------------------------------------------------------------------------

function interfaceBody(source: string, name: string): string {
  const marker = `export interface ${name} {`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`Interface ${name} not found`);
  const open = start + marker.length - 1;
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  throw new Error(`Unbalanced braces in interface ${name}`);
}

/** Splits an interface body into member declarations on top-level `;`. */
function members(body: string): string[] {
  const result: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of body) {
    if ('({[<'.includes(char)) depth += 1;
    else if (')}]>'.includes(char)) depth -= 1;
    if (char === ';' && depth === 0) {
      result.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim().length > 0) result.push(current.trim());
  return result.filter((member) => member.length > 0);
}

interface MethodSignature {
  readonly name: string;
  readonly firstParam: string;
  readonly returnType: string;
}

function parseMethod(member: string): MethodSignature | undefined {
  const open = member.indexOf('(');
  if (open < 0) return undefined;
  const name = member.slice(0, open).trim();
  if (!/^\w+$/.test(name)) return undefined;

  let depth = 0;
  let close = -1;
  for (let index = open; index < member.length; index += 1) {
    const char = member[index];
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) {
        close = index;
        break;
      }
    }
  }
  if (close < 0) return undefined;

  const params = member.slice(open + 1, close);
  let paramDepth = 0;
  let firstParam = '';
  for (const char of params) {
    if ('({[<'.includes(char)) paramDepth += 1;
    else if (')}]>'.includes(char)) paramDepth -= 1;
    if (char === ',' && paramDepth === 0) break;
    firstParam += char;
  }
  const rest = member.slice(close + 1).trim();
  return {
    name,
    firstParam: firstParam.trim().replace(/\s+/g, ' '),
    returnType: rest.startsWith(':') ? rest.slice(1).trim().replace(/\s+/g, ' ') : '',
  };
}

const PORT_SOURCE_FILES: Readonly<Record<string, string>> = {
  MailboxStore: 'mailbox.ts',
  BoardStore: 'board.ts',
  TruthStore: 'truth.ts',
  PresenceStore: 'presence.ts',
  ObjectStore: 'blob.ts',
  QuotaStore: 'quota.ts',
};

/**
 * Member/direct-channel custody ports belong to the device, and
 * `ExtensionRowStore` / `RunStore` belong to the unified row-based execution store.
 */
const MEMBER_CUSTODY_PORTS: ReadonlySet<string> = new Set([
  'MemberKeyStore',
  'ClientKeyStore',
  'ExtensionRowStore',
  'RunStore',
]);

describe('store port inventory (I7)', () => {
  it('declares exactly the ports the composition contract names', () => {
    const declared = SHIPPED_SOURCES.flatMap((file) =>
      [...file.text.matchAll(/export interface (\w+Store) \{/g)].map((match) => match[1]!),
    ).filter((name) => !MEMBER_CUSTODY_PORTS.has(name));
    expect(declared.sort()).toEqual(Object.values(CORE_PORT_INTERFACES).sort());
    expect(Object.keys(PORT_SOURCE_FILES).sort()).toEqual(
      Object.values(CORE_PORT_INTERFACES).sort(),
    );
  });

  for (const [portName, interfaceName] of Object.entries(CORE_PORT_INTERFACES)) {
    const methods = members(
      interfaceBody(stripComments(read(PORT_SOURCE_FILES[interfaceName]!)), interfaceName),
    ).map((member) => parseMethod(member));

    it(`${interfaceName} declares exactly the contracted methods`, () => {
      expect(methods.every((method) => method !== undefined)).toBe(true);
      expect(methods.map((method) => method!.name).sort()).toEqual(
        [...CORE_PORT_METHODS[portName as keyof typeof CORE_PORT_METHODS]].sort(),
      );
    });

    for (const method of methods) {
      it(`${interfaceName}.${method?.name ?? '<unparsed>'} is async and tenant-first`, () => {
        expect(method).toBeDefined();
        // A required, branded first parameter: no bare deviceId/taskId lookup
        // exists to be called by accident (§12.6.2 layer 3/5).
        expect(method!.firstParam).toBe('tenant: TenantId');
        expect(method!.returnType.startsWith('Promise<')).toBe(true);
      });
    }
  }
});

describe('tenant mint point', () => {
  it('casts to TenantId only inside tenant.ts', () => {
    const offenders = SHIPPED_SOURCES.filter(
      (file) => file.path !== 'tenant.ts' && /as TenantId\b/.test(file.text),
    );
    expect(offenders.map((file) => file.path)).toEqual([]);
  });

  it('casts to ContentHash only inside digest.ts', () => {
    const offenders = SHIPPED_SOURCES.filter(
      (file) => file.path !== 'digest.ts' && /as ContentHash\b/.test(file.text),
    );
    expect(offenders.map((file) => file.path)).toEqual([]);
  });

  it('keeps wire scalar validators in exact parity with kernel digest and time validators', () => {
    expect(WIRE_CONTENT_HASH_PATTERN.source).toBe(CONTENT_HASH_PATTERN.source);
    expect(WIRE_CONTENT_HASH_PATTERN.flags).toBe(CONTENT_HASH_PATTERN.flags);
    for (const sample of [
      '2026-01-01T00:00:00.000Z',
      '2024-02-29T23:59:59.999Z',
      '2026-02-29T00:00:00.000Z',
      '2026-02-30T00:00:00.000Z',
      '2026-08-08T00:00:00+08:00',
      '2026-08-08T00:00:00Z',
      '2026-08-08T00:00:00.00Z',
      'not-a-timestamp',
      '',
      null,
      123,
    ]) {
      expect(isWireCanonicalTimestamp(sample), String(sample)).toBe(isCanonicalTimestamp(sample));
    }
  });

  it('mints tenant ids in test fixtures only through the factory', () => {
    const offenders = ALL_SOURCES.filter(
      (file) =>
        file.path.startsWith('__tests__/') &&
        file.path !== SCANNER &&
        /as TenantId\b/.test(file.text),
    );
    expect(offenders.map((file) => file.path)).toEqual([]);
  });
});

describe('vocabulary isolation', () => {
  // Scans run over declarations, not prose: a module has to be able to explain
  // in a comment which vocabulary it is not allowed to use.
  const WIRE_STATES = /\b(Offered|Claimed|Running|AwaitApproval|Complete|Failed|Cancelled)\b/;
  const BOARD_STATUSES = /\b(todo|in_progress|in_review|done|closed)\b/;

  it('keeps wire execution state names out of the board modules', () => {
    expect(stripComments(read('board.ts'))).not.toMatch(WIRE_STATES);
  });

  it('keeps board and wire state names out of the presence modules', () => {
    const code = stripComments(read('presence.ts'));
    expect(code).not.toMatch(BOARD_STATUSES);
    expect(code).not.toMatch(WIRE_STATES);
  });

  it('keeps presence level names out of the board modules', () => {
    const levels = /\b(online|thinking|offline)\b/;
    expect(stripComments(read('board.ts'))).not.toMatch(levels);
  });
});

describe('quota contract vocabulary', () => {
  it('accepts numeric entitlements only, never plan names or prices', () => {
    const commercial = /\b(free|pro|premium|basic|starter|enterprise|tier|price|pricing|usd|cents|billing|subscription)\b/i;
    expect(stripComments(read('quota.ts'))).not.toMatch(commercial);
  });

  it('keeps every entitlement and usage byte field on bigint', () => {
    const body = interfaceBody(stripComments(read('quota.ts')), 'TenantStorageEntitlement');
    const usage = interfaceBody(stripComments(read('quota.ts')), 'TenantStorageUsage');
    for (const member of [...members(body), ...members(usage)]) {
      if (!/Bytes|Count/.test(member)) continue;
      expect(member.replace(/\s+/g, ' ')).toMatch(/: bigint$/);
    }
  });

  it('keeps the five stable storage error codes verbatim', () => {
    expect(read('quota.ts')).toContain('storage_object_too_large');
    expect(read('quota.ts')).toContain('storage_quota_exceeded');
    expect(read('quota.ts')).toContain('storage_reservation_expired');
    expect(read('quota.ts')).toContain('storage_integrity_mismatch');
    expect(read('quota.ts')).toContain('storage_write_suspended');
  });
});

describe('device proof', () => {
  it('carries the domain prefix literal', () => {
    expect(read('attestation.ts')).toContain('byok-device-proof-v1');
  });

  it('keeps crypto out of core: verification is an injected port', () => {
    const code = stripComments(read('attestation.ts'));
    expect(code).not.toMatch(/\bcrypto\b/);
    expect(code).toMatch(/export interface DeviceProofVerifier \{/);
  });

  it('keeps its golden outside the protocol golden', () => {
    const goldenFiles = readdirSync(new URL('./golden/', new URL('__tests__/', SRC_URL)));
    expect(goldenFiles).toContain('device-proof-v1.canonical.json');
  });
});

describe('device assertion', () => {
  it('carries the domain prefix literal', () => {
    expect(read('device-assertion.ts')).toContain('byok-device-assertion-v1');
  });

  it('keeps crypto out of core: verification is an injected port', () => {
    const code = stripComments(read('device-assertion.ts'));
    expect(code).not.toMatch(/\bcrypto\b/);
    expect(code).toMatch(/export interface DeviceAssertionVerifier \{/);
  });

  it('freezes its own signing bytes with its own golden', () => {
    const goldenFiles = readdirSync(new URL('./golden/', new URL('__tests__/', SRC_URL)));
    expect(goldenFiles).toContain('device-assertion-v1.canonical.json');
  });

  it('reuses the one canonicalizer rather than growing a second one', () => {
    // A second canonicalizer would be a second byte authority; the whole
    // envelope design rests on there being exactly one.
    const code = stripComments(read('device-assertion.ts'));
    expect(code).toMatch(/from '\.\/attestation\.js'/);
    expect(code).not.toContain('function canonicalizeValue');
  });
});

describe('sealed provider secret', () => {
  it('reuses the one canonicalizer rather than growing a second one', () => {
    const code = stripComments(read('sealed-provider-secret.ts'));
    expect(code).toMatch(/from '\.\/attestation\.js'/);
    expect(code).not.toContain('function canonicalizeValue');
  });

  it('uses WebCrypto only: no node crypto, no Buffer, no third-party crypto', () => {
    for (const path of ['crypto.ts', 'hpke.ts', 'sealed-provider-secret.ts', 'webcrypto.ts']) {
      const code = stripComments(read(path));
      expect(code).not.toMatch(/\bBuffer\b/);
      expect(code).not.toMatch(/from '(?!\.|zod')/);
    }
  });

  it('exposes one-shot seal/open only: no reusable HPKE context reaches the root', () => {
    const exported = Object.keys(publicApi);
    for (const internal of ['setupBaseSender', 'setupBaseRecipient', 'hpkeAeadSeal', 'hpkeAeadOpen', 'hpkeNonce', 'hpkeSealBase', 'hpkeOpenBase']) {
      expect(exported).not.toContain(internal);
    }
    expect(stripComments(read('index.ts'))).not.toContain("'./hpke.js'");
  });
});

describe('single crypto entry (@byok-sdk/core/crypto)', () => {
  const REPO_ROOT_URL = new URL('../../../', SRC_URL);
  const CRYPTO_AUTHORITY = 'packages/core/src/webcrypto.ts';
  // Exactly two synchronous local callers remain outside WebCrypto: the local
  // daemon IPC HMAC handshake and Chromium cookie decryption in the desktop example.
  const SYNC_CRYPTO_ALLOWLIST = new Set([
    'packages/client/src/daemon/control-protocol.ts',
    'examples/desktop-bot-app/src/effects/runner/import-cookies.ts',
  ]);
  const ALLOWED_NODE_CRYPTO_EXPORTS = new Set([
    'createHash',
    'randomBytes',
    'randomUUID',
    'randomInt',
    'getRandomValues',
    'timingSafeEqual',
  ]);

  function listWorkspaceProductionSources(rootDir: 'packages' | 'examples'): SourceFile[] {
    const base = new URL(`${rootDir}/`, REPO_ROOT_URL);
    if (!existsSync(base)) return [];
    const results: SourceFile[] = [];
    const walk = (directory: URL, prefix: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (['__tests__', 'node_modules', 'dist', 'vendor'].includes(entry.name)) continue;
          walk(new URL(`${entry.name}/`, directory), `${prefix}${entry.name}/`);
          continue;
        }
        if (!/\.(?:[cm]?[jt]s|tsx)$/.test(entry.name)) continue;
        if (entry.name.endsWith('.d.ts') || entry.name.includes('.test.') || entry.name.includes('.test-support.')) continue;
        results.push({
          path: `${prefix}${entry.name}`,
          text: readFileSync(new URL(entry.name, directory), 'utf8'),
        });
      }
    };
    for (const workspace of readdirSync(base, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue;
      const srcDir = new URL(`${workspace.name}/src/`, base);
      if (!existsSync(srcDir)) continue;
      walk(srcDir, `${rootDir}/${workspace.name}/src/`);
    }
    return results;
  }

  function blankSingleLineStrings(code: string): string {
    return code.replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g, "''");
  }

  function cryptoViolations(file: SourceFile): string[] {
    const code = stripComments(file.text);
    const reasons: string[] = [];
    if (/\.subtle\b(?!\s*\.\s*digest\s*\()/.test(blankSingleLineStrings(code))) {
      reasons.push('WebCrypto subtle call outside digest()');
    }
    if (/(?:require|import)\s*\(\s*['"](?:node:)?crypto['"]\s*\)/.test(code)) {
      reasons.push('dynamic node:crypto load');
    }
    if (/['"](?:node:)?crypto['"]/.test(code)) {
      for (const match of code.matchAll(
        /\b(?:import|export)(?=\s|\{|\*)\s*((?:(?!;|\b(?:import|export)\b|\bfrom\s*['"])[\s\S])+?)\bfrom\s*['"](?:node:)?crypto['"]/g,
      )) {
        const clause = match[1]!.trim();
        if (/^type(?=\s|\{)/.test(clause)) continue;
        const named = /^\{([\s\S]*)\}$/.exec(clause);
        if (named === null) {
          reasons.push(`non-named node:crypto import (${clause})`);
          continue;
        }
        for (const item of named[1]!.split(',')) {
          const trimmed = item.trim();
          if (trimmed.length === 0 || /^type\s+/.test(trimmed)) continue;
          const imported = trimmed.split(/\s+as\s+/)[0]!.trim();
          if (!ALLOWED_NODE_CRYPTO_EXPORTS.has(imported)) {
            reasons.push(`node:crypto ${imported}`);
          }
        }
      }
    }
    return reasons;
  }

  it('parses node:crypto imports per statement without crossing prior imports', () => {
    expect(cryptoViolations({
      path: 'synthetic/allowed.ts',
      text: [
        "import { execFileSync } from 'node:child_process';",
        "import { createHash } from 'node:crypto';",
      ].join('\n'),
    })).toEqual([]);
    expect(cryptoViolations({
      path: 'synthetic/type-then-hmac.ts',
      text: [
        "import type { Foo } from './foo.js';",
        "import { createHmac } from 'node:crypto';",
      ].join('\n'),
    })).toEqual(['node:crypto createHmac']);
    expect(cryptoViolations({
      path: 'synthetic/reexport.ts',
      text: "export { createHmac } from 'node:crypto';",
    })).toEqual(['node:crypto createHmac']);
  });

  it('refuses encrypt, decrypt, sign, verify, and derive calls outside @byok-sdk/core/crypto', () => {
    const files = [
      ...listWorkspaceProductionSources('packages'),
      ...listWorkspaceProductionSources('examples'),
    ];
    expect(files.length).toBeGreaterThan(20);
    const offenders: string[] = [];
    const matchedAllowlist = new Set<string>();
    for (const file of files) {
      if (file.path === CRYPTO_AUTHORITY) continue;
      const violations = cryptoViolations(file);
      if (violations.length === 0) continue;
      if (SYNC_CRYPTO_ALLOWLIST.has(file.path)) {
        matchedAllowlist.add(file.path);
        continue;
      }
      offenders.push(`${file.path}: ${violations.join(', ')}`);
    }
    expect(offenders).toEqual([]);
    // Every allowlist entry must still match so retired exceptions cannot linger.
    expect([...matchedAllowlist].sort()).toEqual([...SYNC_CRYPTO_ALLOWLIST].sort());
  });
});
