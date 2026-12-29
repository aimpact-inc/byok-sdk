/**
 * The wire's sealed member and core's sealed content agree (#654 E3a).
 *
 * `@byok-sdk/protocol` repeats the header rules because it does not depend on
 * core. This package depends on both, so it proves the two equal: what core
 * seals, the wire schema accepts; what the wire schema accepts, core reads as
 * a header; a field that one rejects, the other rejects too. It also opens
 * every inline sealed line of the golden corpus with the corpus scope key
 * and the golden member that signed it,
 * so those lines are real ciphertext under the binding a receiver rebuilds
 * from the split table.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import type { JsonObject } from '@byok-sdk/wire';
import {
  type SealedBinding,
  SealedContentHeaderV2Schema,
  openSealedContent,
  sealContent,
} from '@byok-sdk/wire/sealed-payload';
import {
  SEALED_CATEGORIES,
  SEALED_CONTENT_SUITE,
  SEALED_CONTENT_VERSION,
} from '../../../../wire/src/sealed-payload/sealed-content.js';
import { type Envelope, type MessageType, createEnvelope, requiredReceiverCapabilities } from '@byok-sdk/wire';
import {
  SEALED_SPLIT_TABLE,
  isSealableMessageType,
  isSealedPayload,
  isServerToDaemonType,
  sealedPayloadPaddedLength,
} from '@byok-sdk/wire/internal';
import { TaskOfferSealedPayloadSchema } from '../../../../wire/src/messages-task-offer.js';
import {
  SEALED_DECLINE_CODES,
  SEALED_PAYLOAD_CATEGORIES,
  SEALED_PAYLOAD_SUITE,
  SEALED_PAYLOAD_VERSION,
  SealedPayloadSchema,
  TaskSealingSchema,
} from '../../../../wire/src/sealed-payload.js';

import { SealedAgentExecutionInputSchema } from '../../agent-execution';
import type { SealedAgentExecutionInput } from '../../agent-execution';
import { handleInboundEnvelope } from '../../inbound';
import { tenantStoresFor } from '@byok-sdk/store';
import { TEST_HARNESSES, corpusOfferInventory, PRODUCT_ID, TENANT_A, TEST_AGENT_REF, createHarness, grantAgentHome, offerPayload } from './support/harness';
import { goldenSigningKey, sealSigner } from '../../../../wire/src/__tests__/support/seal-signer';

const SIGNER = await sealSigner();

type Json = { [key: string]: unknown };

/** The fixed inputs the golden sealed lines were sealed with. Test data only. */
const GOLDEN_SCOPE_KEY = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const GOLDEN_TENANT = 'tenant-golden';
const GOLDEN_DEVICE = 'device-golden-1';
const GOLDEN_SCOPE = { scopeId: 'scope-golden-device-1', epoch: 2 };

const PI_EXECUTOR = { id: 'pi' } as const;

const corpus = readFileSync(new URL('../../../../wire/src/__tests__/golden/v9.envelopes.ndjson', import.meta.url), 'utf8')
  .trimEnd()
  .split('\n')
  .map((raw) => JSON.parse(raw) as { type: MessageType; task_id: string; ts: string; payload: Json })
  // Version 1 sealed contents are release evidence that no decoder reads.
  .filter((line) => (line.payload.sealed as Json | undefined)?.v !== 1);

const isSealedLine = (line: (typeof corpus)[number]) => isSealedPayload(line.type, line.payload);

function bindingOf(line: (typeof corpus)[number]): SealedBinding {
  if (!isSealableMessageType(line.type) || !isSealedLine(line)) throw new Error(`${line.type} is not sealed`);
  const identity: Record<string, string | number> = { taskId: line.task_id };
  for (const field of SEALED_SPLIT_TABLE[line.type].identity) identity[field] = line.payload[field] as string | number;
  // The receiver binds the Agent from the task it knows: the offer itself, or
  // for a later message the task's offer, never that message's payload.
  const offer = line.payload.sealing !== undefined
    ? line
    : corpus.find((candidate) => candidate.task_id === line.task_id && candidate.payload.sealing !== undefined);
  if (offer === undefined) throw new Error(`no sealed offer for ${line.task_id}`);
  const agentRef = offer.payload.agentRef as SealedBinding['agentRef'] | undefined;
  const routineRef = line.payload.routineRef as RoutineRef | undefined;
  if (routineRef !== undefined) return templateBinding(line);
  return {
    tenantId: GOLDEN_TENANT,
    family: line.type,
    direction: isServerToDaemonType(line.type) ? 'server-to-daemon' : 'daemon-to-server',
    identity,
    deviceId: GOLDEN_DEVICE,
    agentRef: agentRef == null ? null : { agentId: agentRef.agentId, profileRevision: agentRef.profileRevision },
    categories: [...(offer.payload.sealing as { categories: SealedBinding['categories'] }).categories],
    notAfter: null,
  };
}

type RoutineRef = { routineId: string; definitionVersion: number; notAfter: string };

/**
 * The binding of a routine template (#654 E3d), rebuilt from the offer line's
 * plaintext `routineRef`, `agentRef` and `sealing.categories`. It names no
 * task and no device, so one template opens for every occurrence.
 */
function templateBinding(line: (typeof corpus)[number]): SealedBinding {
  const routineRef = line.payload.routineRef as RoutineRef;
  const agentRef = line.payload.agentRef as NonNullable<SealedBinding['agentRef']>;
  const sealing = line.payload.sealing as { categories: SealedBinding['categories'] };
  return {
    tenantId: GOLDEN_TENANT,
    family: 'routine.template',
    direction: 'server-to-daemon',
    identity: { routineId: routineRef.routineId, definitionVersion: routineRef.definitionVersion },
    deviceId: null,
    agentRef: { agentId: agentRef.agentId, profileRevision: agentRef.profileRevision },
    categories: [...sealing.categories],
    notAfter: routineRef.notAfter,
  };
}

function headerOf(member: Json): Json {
  const { ciphertext: _inline, ciphertextRef: _ref, ...header } = member;
  return header;
}

async function sealed(plaintext: JsonObject) {
  return sealContent({
    scopeKey: GOLDEN_SCOPE_KEY,
    scope: { id: GOLDEN_SCOPE.scopeId, epoch: GOLDEN_SCOPE.epoch },
    chainHead: { seq: 1, hash: `sha256:${'a'.repeat(64)}` },
    sender: SIGNER,
    category: 'task-output',
    binding: { ...bindingOf(corpus.find((line) => line.type === 'task.complete' && isSealedLine(line))!) },
    plaintext,
    maxContentLength: 2 * 1024 * 1024,
  });
}

describe('sealed payload: protocol and core agree', () => {
  it('share the version, suite, categories and padded length', () => {
    expect(SEALED_PAYLOAD_VERSION).toBe(SEALED_CONTENT_VERSION);
    expect(SEALED_PAYLOAD_SUITE).toBe(SEALED_CONTENT_SUITE);
    expect(SEALED_PAYLOAD_CATEGORIES).toEqual(SEALED_CATEGORIES);
  });

  it('accept what core seals, inline and by reference, at every padding step', async () => {
    for (const length of [0, 1, 200, 16 * 1024, 16 * 1024 + 1, 256 * 1024 - 64, 256 * 1024 + 1]) {
      const content = await sealed({ summary: 'x'.repeat(length) });
      expect(content.header.paddedLength).toBe(sealedPayloadPaddedLength(4 + `{"summary":"${'x'.repeat(length)}"}`.length));
      const inline = content.header.paddedLength <= 256 * 1024;
      const member = inline
        ? { ...content.header, ciphertext: Buffer.from(content.ciphertext).toString('base64url') }
        : {
            ...content.header,
            ciphertextRef: { blobId: 'blob-1', contentHash: `sha256:${'0'.repeat(64)}`, size: content.ciphertext.byteLength, contentType: 'application/octet-stream' },
          };
      expect(SealedPayloadSchema.safeParse(member).success, `content ${length}`).toBe(true);
    }
  });

  it('accept the long scope id that core seals', async () => {
    const id = 's'.repeat(1024);
    const content = await sealContent({
      scopeKey: GOLDEN_SCOPE_KEY,
      scope: { id, epoch: GOLDEN_SCOPE.epoch },
      chainHead: { seq: 1, hash: `sha256:${'a'.repeat(64)}` },
      sender: SIGNER,
      category: 'task-output',
      binding: { ...bindingOf(corpus.find((line) => line.type === 'task.complete' && isSealedLine(line))!) },
      plaintext: { summary: 'short' },
      maxContentLength: 2 * 1024 * 1024,
    });
    const member = { ...content.header, ciphertext: Buffer.from(content.ciphertext).toString('base64url') };
    expect(SealedContentHeaderV2Schema.safeParse(headerOf(member)).success).toBe(true);
    expect(SealedPayloadSchema.safeParse(member).success).toBe(true);
    expect(TaskSealingSchema.safeParse({ scopeId: id, epoch: GOLDEN_SCOPE.epoch, categories: ['task-output'] }).success).toBe(true);
  });

  it('reject the same malformed header fields', async () => {
    const content = await sealed({ summary: 'short' });
    const member = { ...content.header, ciphertext: Buffer.from(content.ciphertext).toString('base64url') };
    expect(SealedContentHeaderV2Schema.safeParse(headerOf(member)).success).toBe(true);
    const mutations: [string, Json][] = [
      ['v', { v: 1 }],
      ['suite', { suite: 'x' }],
      ['category', { category: 'task' }],
      ['scope.epoch', { scope: { ...content.header.scope, epoch: 0 } }],
      ['scope.keyId', { scope: { ...content.header.scope, keyId: 'x' } }],
      ['chainHead.hash', { chainHead: { ...content.header.chainHead, hash: 'sha256:00' } }],
      ['sender', { sender: 'x' }],
      ['salt', { salt: 'AA' }],
      ['nonce', { nonce: `${content.header.nonce}AA` }],
      ['paddedLength', { paddedLength: 257 }],
      ['contentMac', { contentMac: 'hmac-sha256:00' }],
      ['sig', { sig: content.header.sig.slice(0, -2) }],
    ];
    for (const [field, change] of mutations) {
      expect(SealedPayloadSchema.safeParse({ ...member, ...change }).success, `protocol ${field}`).toBe(false);
      expect(SealedContentHeaderV2Schema.safeParse(headerOf({ ...member, ...change })).success, `core ${field}`).toBe(false);
    }
  });
});

describe('sealed payload: the golden corpus lines are real ciphertext', () => {
  const inline = corpus.filter((line) => (line.payload.sealed as Json | undefined)?.ciphertext !== undefined);

  it('covers every sealed message type', () => {
    expect(new Set(inline.map((line) => line.type))).toEqual(new Set(Object.keys(SEALED_SPLIT_TABLE)));
  });

  // A routine template is bound by its routineRef, not by the split table.
  // The routine describe below opens those lines.
  const splitTableLines = inline.filter((line) => line.payload.routineRef === undefined);

  it.each(splitTableLines.map((line, index) => [index, line.type, line] as const))(
    'line %i (%s) opens under the binding the split table names',
    async (_index, _type, line) => {
      const member = line.payload.sealed as Json;
      const ciphertext = new Uint8Array(Buffer.from(member.ciphertext as string, 'base64url'));
      const opened = await openSealedContent({
        header: headerOf(member),
        ciphertext,
        senderSigningPublicJwk: goldenSigningKey(member.sender)!,
        scopeKey: async () => GOLDEN_SCOPE_KEY,
        binding: bindingOf(line),
        sealing: GOLDEN_SCOPE,
        maxContentLength: 2 * 1024 * 1024,
      });
      expect(opened.ok).toBe(true);
      const type = line.type;
      if (!opened.ok || !isSealableMessageType(type)) return;
      const moved: readonly string[] = SEALED_SPLIT_TABLE[type].moved;
      expect(Object.keys(opened.plaintext).filter((field) => !moved.includes(field)), 'only moved fields are sealed').toEqual([]);

      const elsewhere = await openSealedContent({
        header: headerOf(member),
        ciphertext,
        senderSigningPublicJwk: goldenSigningKey(member.sender)!,
        scopeKey: async () => GOLDEN_SCOPE_KEY,
        binding: { ...bindingOf(line), identity: { taskId: `${line.task_id}-other` } },
        sealing: GOLDEN_SCOPE,
        maxContentLength: 2 * 1024 * 1024,
      });
      expect(elsewhere, 'the Host cannot move a sealed member to another task').toEqual({ ok: false, reason: 'sealed_open_failed' });

      const underOtherFamily = await openSealedContent({
        header: headerOf(member),
        ciphertext,
        senderSigningPublicJwk: goldenSigningKey(member.sender)!,
        scopeKey: async () => GOLDEN_SCOPE_KEY,
        binding: { ...bindingOf(line), family: line.type === 'task.steer' ? 'task.offer' : 'task.steer' },
        sealing: GOLDEN_SCOPE,
        maxContentLength: 2 * 1024 * 1024,
      });
      expect(underOtherFamily, 'the family is the wire type of the sealed message').toEqual({ ok: false, reason: 'sealed_open_failed' });
    },
  );

  // Each identity field after the task id binds the write on its own: a Host
  // that changes only that field, in the same task, cannot open the member.
  const identityCases = inline.flatMap((line) => (isSealableMessageType(line.type) ? SEALED_SPLIT_TABLE[line.type].identity : [])
    .map((field) => [line.type, field, line] as const));

  it('covers every identity field of the split table', () => {
    expect([...new Set(identityCases.map(([, field]) => field))].sort()).toEqual(['approvalId', 'artifactId', 'cursor', 'messageId', 'seq', 'steerId']);
  });

  it.each(identityCases.map(([type, field, line], index) => [index, type, field, line] as const))(
    'case %i (%s) does not open when only %s changes',
    async (_index, _type, field, line) => {
      const member = line.payload.sealed as Json;
      const binding = bindingOf(line);
      const value = binding.identity[field];
      expect(value, `the binding names ${field}`).toBeDefined();
      const changed = typeof value === 'number' ? value + 1 : `${String(value).slice(0, -1)}${String(value).endsWith('9') ? '8' : '9'}`;
      const opened = await openSealedContent({
        header: headerOf(member),
        ciphertext: new Uint8Array(Buffer.from(member.ciphertext as string, 'base64url')),
        senderSigningPublicJwk: goldenSigningKey(member.sender)!,
        scopeKey: async () => GOLDEN_SCOPE_KEY,
        binding: { ...binding, identity: { ...binding.identity, [field]: changed } },
        sealing: GOLDEN_SCOPE,
        maxContentLength: 2 * 1024 * 1024,
      });
      expect(opened).toEqual({ ok: false, reason: 'sealed_open_failed' });
    },
  );
});

describe('sealed payload: a routine template opens under the binding its routineRef names (#654 E3d)', () => {
  const routineLines = corpus.filter((line) => line.payload.routineRef !== undefined);
  const open = (line: (typeof corpus)[number], binding: SealedBinding) => {
    const member = line.payload.sealed as Json;
    return openSealedContent({
      header: headerOf(member),
      ciphertext: new Uint8Array(Buffer.from(member.ciphertext as string, 'base64url')),
      senderSigningPublicJwk: goldenSigningKey(member.sender)!,
      scopeKey: async () => GOLDEN_SCOPE_KEY,
      binding,
      sealing: GOLDEN_SCOPE,
      maxContentLength: 2 * 1024 * 1024,
    });
  };

  // Protocol restates core's canonical instant for `notAfter`. The two rules
  // must accept the same values, or a member and a device disagree on the AAD.
  it.each([
    ['2026-12-31T00:00:00.000Z', true],
    ['2028-02-29T23:59:59.999Z', true],
    ['0000-01-01T00:00:00.000Z', true],
    ['2026-12-31T00:00:00Z', false],
    ['2026-12-31T00:00:00.0000Z', false],
    ['2026-12-31T00:00:00.000+00:00', false],
    ['2026-12-31t00:00:00.000z', false],
    ['2026-12-31 00:00:00.000Z', false],
    ['2027-02-29T00:00:00.000Z', false],
    ['2026-02-30T00:00:00.000Z', false],
    ['2026-12-31T24:00:00.000Z', false],
    ['2026-12-31T00:60:00.000Z', false],
    ['+012026-12-31T00:00:00.000Z', false],
    ['', false],
  ] as const)('notAfter %j: protocol accepts it exactly when core seals with it (%s)', async (notAfter, accepted) => {
    const line = routineLines[0]!;
    const wire = TaskOfferSealedPayloadSchema
      .safeParse({ ...line.payload, routineRef: { ...(line.payload.routineRef as RoutineRef), notAfter } }).success;
    const core = await sealContent({
      scopeKey: GOLDEN_SCOPE_KEY,
      scope: { id: GOLDEN_SCOPE.scopeId, epoch: GOLDEN_SCOPE.epoch },
      chainHead: { seq: 1, hash: `sha256:${'a'.repeat(64)}` },
      sender: SIGNER,
      category: 'task-input',
      binding: { ...bindingOf(line), notAfter },
      plaintext: { instruction: 'Write the daily digest.' },
      maxContentLength: 2 * 1024 * 1024,
    }).then(() => true, () => false);
    expect({ wire, core }).toEqual({ wire: accepted, core: accepted });
  });

  it('has two occurrences of one template, and an expired template', () => {
    const [first, second, expired] = routineLines;
    expect(routineLines).toHaveLength(3);
    expect(second!.task_id).not.toBe(first!.task_id);
    expect(second!.payload.sealed, 'the next occurrence carries the same template bytes').toEqual(first!.payload.sealed);
    expect(second!.payload.routineRef).toEqual(first!.payload.routineRef);
    const { notAfter } = expired!.payload.routineRef as RoutineRef;
    expect(Date.parse(notAfter)).toBeLessThan(Date.parse(expired!.ts));
  });

  it.each(routineLines.map((line) => [line.task_id, line] as const))('%s opens with its instruction only', async (_taskId, line) => {
    const opened = await open(line, bindingOf(line));
    expect(opened).toMatchObject({ ok: true, plaintext: { instruction: 'Write the daily digest.' } });
    if (opened.ok) expect(Object.keys(opened.plaintext)).toEqual(['instruction']);
  });

  it.each(routineLines.map((line) => [line.task_id, line] as const))('%s does not open when one bound field changes', async (_taskId, line) => {
    const binding = bindingOf(line);
    const routineRef = line.payload.routineRef as RoutineRef;
    const changed: Record<string, SealedBinding> = {
      'the task binding of the offer': {
        ...binding, family: 'task.offer',
        identity: { taskId: line.task_id }, deviceId: GOLDEN_DEVICE, notAfter: null,
      },
      'a string definitionVersion': { ...binding, identity: { ...binding.identity, definitionVersion: String(routineRef.definitionVersion) } },
      'another definitionVersion': { ...binding, identity: { ...binding.identity, definitionVersion: routineRef.definitionVersion + 1 } },
      'another routine': { ...binding, identity: { ...binding.identity, routineId: `${routineRef.routineId}-other` } },
      'another notAfter': { ...binding, notAfter: new Date(Date.parse(routineRef.notAfter) + 1).toISOString() },
      'another Agent': { ...binding, agentRef: { ...binding.agentRef!, profileRevision: 'profile-other' } },
      'fewer categories': { ...binding, categories: ['task-input'] },
    };
    for (const [name, other] of Object.entries(changed)) {
      expect(await open(line, other), name).toEqual({ ok: false, reason: 'sealed_open_failed' });
    }
  });
});

describe('sealed payload: a task without output sealing refuses sealed output (#654)', () => {
  const sealedInbound = corpus.filter((line) => !isServerToDaemonType(line.type)
    && (isSealedLine(line) || (line.type === 'task.decline' && (SEALED_DECLINE_CODES as readonly unknown[]).includes(line.payload.code))));

  it('covers every daemon-to-server sealed type and every sealed decline code', () => {
    expect(new Set(sealedInbound.filter(isSealedLine).map((line) => line.type))).toEqual(
      new Set(Object.keys(SEALED_SPLIT_TABLE).filter((type) => !isServerToDaemonType(type as MessageType))),
    );
    // The plaintext branch of task.decline carries the sealed failure codes.
    expect(sealedInbound.filter((line) => line.type === 'task.decline' && !isSealedLine(line)).map((line) => line.payload.code).sort())
      .toEqual(['native_sessions_unsupported', 'sealed_content_mac_mismatch', 'sealed_key_unavailable', 'sealed_open_failed', 'sealing_policy_mismatch']);
  });

  /** A plaintext task offered to this device, claimed unless the line is a decline. */
  async function plainTask(type: string) {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const stores = tenantStoresFor(
      { kind: 'device', tenantId: TENANT_A, productId: PRODUCT_ID, deviceId: device.deviceId },
      { core: harness.core, cloud: harness.stores, mailboxWake: harness.mailboxWake },
    );
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload('plain') });
    const send = (envelopeType: string, payload: unknown) =>
      handleInboundEnvelope(stores, device.deviceId, createEnvelope(envelopeType as Envelope['type'], payload as never, { taskId }) as Envelope);
    if (type !== 'task.decline') {
      expect(await send('task.claim', { deviceId: device.deviceId, executor: PI_EXECUTOR, agentRef: TEST_AGENT_REF })).toEqual({ outcome: 'accepted' });
    }
    return { harness, taskId, send };
  }

  /**
   * The line without the executor and recovery bindings of its own task, and
   * with this task's Agent and claimed executor where the type echoes one: a
   * claim, terminal or message must echo the attempt's Agent exactly, and a
   * terminal after the claim its executor.
   */
  function unbound(type: MessageType, payload: Json): Json {
    const { agentRef: _agentRef, executor: _executor, recovery: _recovery, ...rest } = payload;
    return {
      ...rest,
      ...(ECHOES_AGENT.includes(type) ? { agentRef: TEST_AGENT_REF } : {}),
      ...(ECHOES_EXECUTOR.includes(type) ? { executor: PI_EXECUTOR } : {}),
    };
  }
  const ECHOES_AGENT: readonly MessageType[] = ['task.decline', 'task.complete', 'task.fail', 'task.cancelled', 'agent.message.publish'];
  const ECHOES_EXECUTOR: readonly MessageType[] = ['task.complete', 'task.fail', 'task.cancelled'];

  it.each(sealedInbound.filter(isSealedLine).map((line, index) => [index, line.type, line] as const))(
    'line %i (%s) is rejected before the envelope identity is reserved',
    async (_index, type, line) => {
      const { send } = await plainTask(type);
      const refused = { outcome: 'rejected', reason: 'sealed_payload_unsupported' };
      expect(await send(type, unbound(type, line.payload))).toEqual(refused);
      // The refusal reserved no envelope identity: the same envelope is refused again, not deduplicated.
      expect(await send(type, unbound(type, line.payload))).toEqual(refused);
    },
  );

  it.each(sealedInbound.filter((line) => line.type === 'task.decline' && !isSealedLine(line)).map((line) => [line.payload.code, line] as const))(
    'a plaintext decline with the sealed code %s is accepted, and keeps the code as the terminal cause',
    async (code, line) => {
      const { harness, taskId, send } = await plainTask('task.decline');
      expect(await send('task.decline', { ...line.payload, agentRef: TEST_AGENT_REF })).toEqual({ outcome: 'accepted' });
      expect(await harness.cloud.readTaskAttempt(TENANT_A, taskId)).toMatchObject({ status: 'failed', terminalCause: code });
    },
  );
});

describe('sealed payload: the sealed execution lane and the plaintext lanes (#654)', () => {
  type Lane = (harness: ReturnType<typeof createHarness>, deviceId: string, payload: never) => Promise<{ envelope: Envelope }>;
  const CONTEXT = { destinationBinding: 'conversation/654/turn/1' };
  const withContext = (payload: { messageEgress?: unknown }) => (payload.messageEgress === undefined ? {} : { agentMessageContext: CONTEXT });
  type Variant = 'sealed resume' | 'sealed egress' | 'sealed execution';
  const variantOf = (payload: Json): Variant => (
    (payload.session as { mode?: unknown } | undefined)?.mode === 'fresh' ? 'sealed execution'
      : payload.egressPolicy === undefined ? 'sealed resume' : 'sealed egress');
  /** The one sealed offer entry: a fresh execution. A sealed resume offer has no hosted entry. */
  const sealedLane: Lane = (h, d, payload) =>
    h.cloud.submitSealedAgentExecution(TENANT_A, { taskId: 'sealed-lane', deviceId: d, payload, ...withContext(payload) });
  /** The plaintext lane each sealed offer variant would take, which refuses its sealed fields. */
  const plainLanes: Record<Variant, Lane> = {
    'sealed resume': (h, d, payload) => h.cloud.enqueueAgentOffer(TENANT_A, d, { taskId: 'sealed-lane', payload }),
    'sealed egress': (h, d, payload) => h.cloud.enqueueAgentEgressOffer(TENANT_A, d, { taskId: 'sealed-lane', payload, ...withContext(payload) }),
    'sealed execution': (h, d, payload) =>
      h.cloud.submitAgentExecution(TENANT_A, { taskId: 'sealed-lane', deviceId: d, payload, ...withContext(payload) }),
  };
  const laneLines = corpus.flatMap((line) => (line.type === 'task.offer' && line.payload.sealing !== undefined
    && (variantOf(line.payload) !== 'sealed execution' || line.payload.terminalProjection !== undefined)
    ? [{ ...line, variant: variantOf(line.payload), payload: { ...line.payload,
      // Host fixtures keep the corpus sealing bytes, with valid selections (#1671).
      agentMemory: line.payload.homeAccess === 'memory-reader' && line.payload.agentMemory === 'read-write' ? 'read' : line.payload.agentMemory,
    } as Json }] : []));
  const executionLines = laneLines.filter((line) => line.variant === 'sealed execution');
  // A task that seals only its output keeps a plaintext instruction.
  const outputOnly = executionLines.filter((line) => line.payload.sealed === undefined);

  it('has an output-only line and a sealed-input line for every variant', () => {
    expect(new Set(laneLines.filter((line) => line.payload.sealed === undefined).map((line) => line.variant))).toEqual(new Set(Object.keys(plainLanes)));
    expect(new Set(laneLines.filter((line) => line.payload.sealed !== undefined).map((line) => line.variant))).toEqual(new Set(Object.keys(plainLanes)));
  });

  it('exports the sealed execution input and schema from the package root', () => {
    const fresh = laneLines.find((line) => line.variant === 'sealed execution')!;
    const input: SealedAgentExecutionInput = SealedAgentExecutionInputSchema.parse({
      taskId: 'sealed-root', deviceId: 'device-root', payload: fresh.payload, ...withContext(fresh.payload as never),
    });
    expect(input.payload.sealing).toEqual(fresh.payload.sealing);
  });

  it.each(outputOnly.map((line, index) => [index, line] as const))(
    'sealed execution line %i is enqueued as a task.offer with its sealing, and only to a device with every flag',
    async (_index, line) => {
      const harness = createHarness({ agentMessage: { consume: async () => ({ outcome: 'accepted' }), consumeSealed: async () => ({ outcome: 'accepted' }) } });
      const device = await harness.pairDevice(TENANT_A);
      const flags = requiredReceiverCapabilities('task.offer', line.payload);
      await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: corpusOfferInventory(line.payload), capabilities: flags.filter((flag) => flag !== 'sealed-content-v2') });
      await expect(sealedLane(harness, device.deviceId, line.payload as never)).rejects.toMatchObject({ code: 'agent_capability_missing' });

      await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: corpusOfferInventory(line.payload), capabilities: flags });
      const enqueued = await sealedLane(harness, device.deviceId, line.payload as never);
      expect(enqueued.envelope).toMatchObject({ type: 'task.offer', payload: { sealing: line.payload.sealing, instruction: line.payload.instruction } });
    },
  );

  it.each(laneLines.map((line, index) => [index, line.variant, line] as const))(
    'the plaintext sibling of line %i (%s) refuses its sealed fields before any device read or state',
    async (_index, variant, line) => {
      const harness = createHarness({ agentMessage: { consume: async () => ({ outcome: 'accepted' }), consumeSealed: async () => ({ outcome: 'accepted' }) } });
      const device = await harness.pairDevice(TENANT_A);
      await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: TEST_HARNESSES, capabilities: requiredReceiverCapabilities('task.offer', line.payload) });
      const reads = vi.spyOn(harness.stores.devices, 'get');

      await expect(plainLanes[variant](harness, device.deviceId, line.payload as never)).rejects.toMatchObject({ code: 'coordination_input_invalid' });
      expect(reads).toHaveBeenCalledTimes(0);
      expect(await harness.cloud.readTaskAttempt(TENANT_A, 'sealed-lane')).toBeUndefined();
      const page = await harness.core.mailbox.readAfter(TENANT_A, { deviceId: device.deviceId, afterSeq: 0, limit: 10 });
      expect(page.messages).toEqual([]);
    },
  );

  it('checks and enqueues one parsed copy, so a payload that the caller changes during the device read has no effect', async () => {
    const line = executionLines.find((candidate) => candidate.payload.sealed !== undefined)!;
    const harness = createHarness({ agentMessage: { consume: async () => ({ outcome: 'accepted' }), consumeSealed: async () => ({ outcome: 'accepted' }) } });
    const device = await harness.pairDevice(TENANT_A);
    await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: TEST_HARNESSES, capabilities: requiredReceiverCapabilities('task.offer', line.payload) });
    const payload: Json = structuredClone(line.payload);
    const read = harness.stores.devices.get.bind(harness.stores.devices);
    vi.spyOn(harness.stores.devices, 'get').mockImplementation(async (...args) => {
      // A resume offer is not this lane's, and a selection would need dispatch-selection, which this device lacks.
      payload.session = { mode: 'resume', sessionRef: 'changed-session' };
      payload.target = { lane: 'harness', harnessId: 'codex', selection: { mode: 'subscription', modelId: 'test-model' } };
      return read(...args);
    });

    const enqueued = await sealedLane(harness, device.deviceId, payload as never);

    expect(enqueued.envelope.payload).toEqual(line.payload);
  });

  // A ciphertextRef must name a committed blob of this tenant (E3b). The corpus blob ids name no
  // uploaded blob, so the lane refuses them. `sealed-offer-host.test.ts` covers the accepted path.
  // A sealed-input execution line, with the ciphertextRef member of the large corpus execution line.
  const byReference = (() => {
    const line = executionLines.find((candidate) => candidate.payload.sealed !== undefined)!;
    const large = corpus.find((candidate) => candidate.type === 'task.offer' && candidate.payload.sealing !== undefined
      && variantOf(candidate.payload) === 'sealed execution' && (candidate.payload.sealed as Json | undefined)?.ciphertextRef !== undefined)!;
    return { ...line, payload: { ...line.payload, sealed: large.payload.sealed } };
  })();

  it('a sealed execution by ciphertextRef to a blob that is not uploaded is refused on a device with every flag, before any task or mailbox state',
    async () => {
      const line = byReference;
      const harness = createHarness({ agentMessage: { consume: async () => ({ outcome: 'accepted' }), consumeSealed: async () => ({ outcome: 'accepted' }) } });
      const device = await harness.pairDevice(TENANT_A);
      await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: TEST_HARNESSES, capabilities: requiredReceiverCapabilities('task.offer', line.payload) });

      await expect(sealedLane(harness, device.deviceId, line.payload as never)).rejects.toMatchObject({ code: 'coordination_input_invalid' });
      expect(await harness.cloud.readTaskAttempt(TENANT_A, 'sealed-lane')).toBeUndefined();
      const page = await harness.core.mailbox.readAfter(TENANT_A, { deviceId: device.deviceId, afterSeq: 0, limit: 10 });
      expect(page.messages).toEqual([]);
    },
  );
});
