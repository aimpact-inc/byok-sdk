/**
 * Host orchestration for E2EE member keys, member chain, scope key packages,
 * and pairing MAC relays (#654 design §7.2–§7.4, §11.2).
 *
 * Parses wire shapes into canonical JSON once and passes plain rows/digests to
 * {@link E2eeMemberStore}.
 */
import type { TenantId } from '@byok-sdk/kernel';
import { type JsonValue, E2eeScopeKeyPackageSchema } from '@byok-sdk/wire';
import { canonicalizeJson } from '@byok-sdk/wire/internal';
import {
  type E2eeClientPairingMac,
  type E2eeKeyPackageAvailablePayload,
  type E2eeMemberChainEntry,
  type E2eeMemberKeyBundle,
  type E2eeScopeKeyPackage,
  MAX_APPENDED_ENTRIES,
  MAX_CHAIN_ENTRY_BYTES,
  requiredReceiverCapabilities,
} from '@byok-sdk/wire';
import { E2EE_MEMBER_CHAIN_READ_MAX_ENTRIES, E2EE_SCOPE_ID_MAX_LENGTH, E2EE_SCOPE_KEY_PACKAGE_PAGE_MAX, E2EE_SCOPE_KEY_PACKAGE_PUT_MAX, E2eeClientPairingMacSchema, E2eeMemberChainEntrySchema, E2eeMemberKeyBundleSchema, E2eeMemberKeyRegisterRequestSchema } from '@byok-sdk/wire/internal';
import { z } from 'zod';
import { PAIRING_CODE_TTL_MS } from '../auth/plane.js';
import {
  type E2eeMemberStore,
  type E2eeProvenWrite,
  type E2eeScopeKeyPackageRow,
  type E2eeScopeShred,
} from '@byok-sdk/store';
import { E2EE_SCOPE_SHRED_RECEIPT_PREFIX, type E2eeMemberWriter } from '@byok-sdk/store/internal';
import { ByokCloudError, DeviceRetiredError, StoreNotRegisteredError } from '@byok-sdk/store';
import type { DeviceDirectory } from '@byok-sdk/store';

export type { E2eeProvenWrite } from '@byok-sdk/store';
export type { E2eeMemberWriter } from '@byok-sdk/store/internal';

function invalid(message: string): ByokCloudError {
  return new ByokCloudError('coordination_input_invalid', message);
}

function requestConflict(): ByokCloudError {
  return new ByokCloudError('proof_request_conflict', 'This device already used the proof requestId with another request.');
}

function proofOf(writer: E2eeMemberWriter): { readonly proof?: E2eeProvenWrite } {
  return writer.kind === 'host' ? {} : { proof: writer.proof };
}

/** A stored row must still be the value its schema requires; only the store writes it. */
function storedValue<S extends z.ZodType>(schema: S, text: string, what: string): z.infer<S> {
  let parsed: z.ZodSafeParseResult<z.infer<S>> | undefined;
  try {
    parsed = schema.safeParse(JSON.parse(text));
  } catch {}
  if (parsed?.success !== true) {
    throw new ByokCloudError('e2ee_member_state_unreadable', `A stored ${what} is not valid. The store contract is broken.`);
  }
  return parsed.data;
}

function scopeIdValid(scopeId: unknown): scopeId is string {
  return typeof scopeId === 'string' && scopeId.length > 0 && scopeId.length <= E2EE_SCOPE_ID_MAX_LENGTH;
}

/** Read caller data once into canonical JSON, then check it against the wire shape. */
function canonicalParse<S extends z.ZodType>(schema: S, value: unknown, what: string): { readonly text: string; readonly value: z.infer<S> } {
  let text: string;
  try {
    text = canonicalizeJson(value as JsonValue);
  } catch {
    throw invalid(`${what} is not canonical JSON`);
  }
  const parsed = schema.safeParse(JSON.parse(text));
  if (!parsed.success) throw invalid(`${what} is invalid`);
  return { text, value: parsed.data };
}

/** Read a list field once: the field, the list and every item become one plain JSON snapshot. */
function boundedList(read: () => unknown, max: number, what: string): readonly unknown[] {
  let list: unknown;
  try {
    list = JSON.parse(canonicalizeJson(read() as JsonValue));
  } catch {
    throw invalid(`${what} must be a canonical JSON list`);
  }
  if (!Array.isArray(list) || list.length === 0 || list.length > max) {
    throw invalid(`${what} must hold 1 to ${max} items`);
  }
  return list;
}

/** Read the named fields of a small input object once each. */
function readFields<T extends object>(input: T | undefined): Partial<T> {
  try {
    return input === undefined ? {} : { ...input };
  } catch {
    throw invalid('Input could not be read');
  }
}

export interface E2eeMemberContext {
  readonly store: E2eeMemberStore;
  readonly tenant: TenantId;
  readonly devices: DeviceDirectory;
  readonly now: () => Date;
  /** Enqueue `e2ee.key_package.available` for one device; it refuses a device without the gate capability. */
  readonly enqueueKeyPackageNotice: (deviceId: string, payload: E2eeKeyPackageAvailablePayload) => Promise<unknown>;
}

export async function appendMemberChainEntries(
  ctx: E2eeMemberContext,
  input: { readonly entries: readonly E2eeMemberChainEntry[] },
  writer: E2eeMemberWriter,
): Promise<{ readonly appended: number; readonly replayed: number }> {
  const list = boundedList(() => input.entries, MAX_APPENDED_ENTRIES, 'Member chain entries');
  const shreds: E2eeScopeShred[] = [];
  const rotations: { seq: number; memberId: string; kemEpoch: number }[] = [];
  const shreddedAt = ctx.now().toISOString();
  const rows = list.map((item, index) => {
    const { text, value } = canonicalParse(E2eeMemberChainEntrySchema, item, `Member chain entry ${index}`);
    if (new TextEncoder().encode(text).byteLength > MAX_CHAIN_ENTRY_BYTES) {
      throw invalid(`Member chain entry ${index} exceeds ${MAX_CHAIN_ENTRY_BYTES} bytes`);
    }
    if (value.tenantId !== ctx.tenant) throw invalid(`Member chain entry ${index} names another tenant`);
    // The entry schema has checked the exact subject of a shred and a rotate.
    if (value.op === 'rotate') {
      const { memberId, kemEpoch } = value.subject as { readonly memberId: string; readonly kemEpoch: number };
      rotations.push({ seq: value.seq, memberId, kemEpoch });
    }
    const scopeId = value.op === 'shred' ? (value.subject as { readonly scopeId: string }).scopeId : undefined;
    // A scope id over the Host limit gets no shred record: every put and read
    // refuses that id, so it has no packages or epochs. It would also not fit
    // a Postgres index entry.
    if (scopeId !== undefined && scopeIdValid(scopeId)) {
      shreds.push({
        seq: value.seq,
        scopeId,
        receipt: {
          key: `${E2EE_SCOPE_SHRED_RECEIPT_PREFIX}${scopeId}`,
          body: canonicalizeJson({
            chainSeq: value.seq,
            shreddedAt,
            writer: writer.kind === 'host' ? writer : { kind: 'device', deviceId: writer.proof.deviceId },
          }),
        },
      });
    }
    return { seq: value.seq, entry: text };
  });
  if (rows.some((row, index) => row.seq !== rows[0]!.seq + index)) {
    throw invalid('Member chain entries must have contiguous ascending seqs');
  }
  const result = await ctx.store.appendChainEntries(ctx.tenant, { rows, shreds, rotations, ...proofOf(writer) });
  if (result.outcome === 'request_conflict') throw requestConflict();
  if (result.outcome === 'conflict') {
    throw new ByokCloudError('e2ee_member_chain_conflict', `A different member chain entry is stored at seq ${result.seq}.`);
  }
  if (result.outcome === 'gap') {
    throw new ByokCloudError(
      'e2ee_member_chain_conflict',
      `Member chain entry seq ${result.seq} does not follow the stored head seq ${result.headSeq}.`,
    );
  }
  return { appended: result.appended, replayed: result.replayed };
}

export async function readMemberChain(
  ctx: E2eeMemberContext,
  input: { readonly afterSeq?: number; readonly limit?: number } = {},
): Promise<{ readonly entries: readonly E2eeMemberChainEntry[] }> {
  const { afterSeq = 0, limit = E2EE_MEMBER_CHAIN_READ_MAX_ENTRIES } = readFields(input);
  if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw invalid('afterSeq must be a nonnegative safe integer');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > E2EE_MEMBER_CHAIN_READ_MAX_ENTRIES) {
    throw invalid(`limit must be 1 to ${E2EE_MEMBER_CHAIN_READ_MAX_ENTRIES}`);
  }
  const rows = await ctx.store.readChainEntries(ctx.tenant, { afterSeq, limit });
  return { entries: rows.map(row => storedValue(E2eeMemberChainEntrySchema, row.entry, 'member chain entry')) };
}

export async function putScopeKeyPackages(
  ctx: E2eeMemberContext,
  input: { readonly packages: readonly z.infer<typeof E2eeScopeKeyPackageSchema>[] },
  writer: E2eeMemberWriter,
): Promise<{ readonly stored: number; readonly skippedDeviceIds: readonly string[] }> {
  const list = boundedList(() => input.packages, E2EE_SCOPE_KEY_PACKAGE_PUT_MAX, 'Scope key packages');
  const rows = list.map((item, index) => {
    const { text, value } = canonicalParse(E2eeScopeKeyPackageSchema, item, `Scope key package ${index}`);
    if (value.tenantId !== ctx.tenant) throw invalid(`Scope key package ${index} names another tenant`);
    if (!scopeIdValid(value.scopeId)) throw invalid(`Scope key package ${index} has a scopeId over ${E2EE_SCOPE_ID_MAX_LENGTH} characters`);
    return {
      scopeId: value.scopeId,
      epoch: value.epoch,
      recipient: value.recipient,
      keyId: value.keyId,
      sender: value.sender,
      package: text,
      recipientKemEpoch: value.recipientKemEpoch,
    };
  });
  // One lock order for every writer: Postgres puts and device cleanup both
  // lock rows by (scopeId, epoch, recipient) in code point order, so two
  // writers that share rows cannot deadlock. Sorted, the rows of one scope
  // epoch are adjacent, so neighbours show a second keyId or a repeated recipient.
  rows.sort((a, b) => compareCodePoints(a.scopeId, b.scopeId) || a.epoch - b.epoch || compareCodePoints(a.recipient, b.recipient));
  for (let index = 1; index < rows.length; index += 1) {
    const previous = rows[index - 1]!;
    const row = rows[index]!;
    if (previous.scopeId !== row.scopeId || previous.epoch !== row.epoch) continue;
    if (previous.keyId !== row.keyId) throw invalid(`Scope key packages name two keyIds for scope ${row.scopeId} epoch ${row.epoch}`);
    if (previous.recipient === row.recipient) throw invalid(`Scope key packages repeat a recipient of scope ${row.scopeId} epoch ${row.epoch}`);
  }
  const result = await ctx.store.putScopeKeyPackages(ctx.tenant, { rows, ...proofOf(writer) });
  if (result.outcome === 'request_conflict') throw requestConflict();
  if (result.outcome === 'scope_shredded') {
    throw new ByokCloudError('e2ee_scope_shredded', `Scope ${result.scopeId} was shredded on the member chain.`);
  }
  if (result.outcome === 'kem_epoch_stale') {
    throw new ByokCloudError(
      'e2ee_scope_key_package_stale',
      `A package to ${result.recipient} is wrapped to KEM epoch ${result.kemEpoch}, below its floor ${result.floor}.`,
    );
  }
  if (result.outcome === 'key_id_conflict') {
    throw new ByokCloudError(
      'e2ee_scope_key_conflict',
      `Scope ${result.scopeId} epoch ${result.epoch} already has keyId ${result.keyId}.`,
    );
  }
  return { stored: result.stored, skippedDeviceIds: await notifyRecipientDevices(ctx, rows) };
}

/**
 * After the commit, notify each recipient that is a registered device (§7.4,
 * notice-and-fetch). A replayed put notifies again, because a crash between
 * the commit and the notice must not lose it; the derived mailbox message id
 * makes a repeat return the same row. A device without the gate capability
 * gets no notice and is returned, so the Host can show it; it fetches the
 * package after an upgrade. A recipient with no device registration, such as
 * a browser member, has no mailbox. `rows` holds one row per scope epoch and
 * recipient, so each device gets one notice per scope epoch.
 */
async function notifyRecipientDevices(ctx: E2eeMemberContext, rows: readonly E2eeScopeKeyPackageRow[]): Promise<string[]> {
  const required = requiredReceiverCapabilities('e2ee.key_package.available', {});
  const now = ctx.now().toISOString();
  const skipped: string[] = [];
  for (const device of await ctx.devices.list(ctx.tenant)) {
    const registration = await ctx.store.readMemberRegistration(ctx.tenant, { deviceId: device.deviceId, now });
    const notices = rows.filter(row => row.recipient === registration?.memberId);
    if (notices.length === 0) continue;
    if (!required.every(capability => device.capabilities?.includes(capability) === true)) {
      skipped.push(device.deviceId);
      continue;
    }
    try {
      for (const row of notices) await ctx.enqueueKeyPackageNotice(device.deviceId, { scopeId: row.scopeId, epoch: row.epoch });
    } catch (refusal) {
      // Retired after the list was read: a device that no longer exists needs no notice.
      if (!(refusal instanceof DeviceRetiredError || refusal instanceof StoreNotRegisteredError)) throw refusal;
    }
  }
  return skipped.sort(compareCodePoints);
}

function scopeQuery(fields: { readonly scopeId?: unknown; readonly epoch?: unknown }): { readonly scopeId: string; readonly epoch?: number } {
  const { scopeId, epoch } = fields;
  if (!scopeIdValid(scopeId)) throw invalid(`scopeId must have 1 to ${E2EE_SCOPE_ID_MAX_LENGTH} characters`);
  if (epoch !== undefined && (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1)) {
    throw invalid('epoch must be a positive safe integer');
  }
  return epoch === undefined ? { scopeId } : { scopeId, epoch };
}

export async function readScopeKeyPackages(
  ctx: E2eeMemberContext,
  input: { readonly scopeId: string; readonly epoch?: number; readonly recipient?: string },
): Promise<{ readonly packages: readonly E2eeScopeKeyPackage[] }> {
  const fields = readFields(input);
  const { recipient } = fields;
  if (recipient !== undefined && (typeof recipient !== 'string' || recipient.length === 0)) {
    throw invalid('recipient must be a nonempty string');
  }
  const rows = await ctx.store.readScopeKeyPackages(ctx.tenant, {
    ...scopeQuery(fields),
    ...(recipient === undefined ? {} : { recipient }),
  });
  return { packages: rows.map(row => storedValue(E2eeScopeKeyPackageSchema, row.package, 'scope key package')) };
}

/** Code point order, which is UTF-8 byte order and Postgres `COLLATE "C"` order. */
function compareCodePoints(a: string, b: string): number {
  for (let index = 0; index < a.length && index < b.length;) {
    const left = a.codePointAt(index)!;
    const right = b.codePointAt(index)!;
    if (left !== right) return left - right;
    index += left > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

async function activeDevice(ctx: E2eeMemberContext, deviceId: string): Promise<boolean> {
  if (typeof deviceId !== 'string' || deviceId.length === 0) throw invalid('deviceId is required');
  const device = await ctx.devices.get(ctx.tenant, deviceId);
  return device !== undefined && !device.revoked;
}

/**
 * The bundle a device registered, and its pairing MAC while the pairing
 * window is open. A missing or revoked device has none, even if a cleanup
 * missed its rows.
 */
export async function readMemberKeyRegistration(
  ctx: E2eeMemberContext,
  deviceId: string,
): Promise<{ readonly member: E2eeMemberKeyBundle; readonly deviceMac?: string } | undefined> {
  if (!(await activeDevice(ctx, deviceId))) return undefined;
  const row = await ctx.store.readMemberRegistration(ctx.tenant, { deviceId, now: ctx.now().toISOString() });
  if (row === undefined) return undefined;
  const member = storedValue(E2eeMemberKeyBundleSchema, row.bundle, 'member key bundle');
  return row.deviceMac === undefined ? { member } : { member, deviceMac: row.deviceMac };
}

/** Relay the client pairing MAC to a registered device for one pairing window. */
export async function relayClientPairingMac(
  ctx: E2eeMemberContext,
  deviceId: string,
  input: E2eeClientPairingMac,
): Promise<void> {
  if (!(await activeDevice(ctx, deviceId))) {
    throw new ByokCloudError('device_not_found', `Device ${deviceId} is unknown or revoked in this tenant.`);
  }
  const { text } = canonicalParse(E2eeClientPairingMacSchema, input, 'Client pairing MAC');
  const expiresAt = new Date(ctx.now().getTime() + PAIRING_CODE_TTL_MS).toISOString();
  const result = await ctx.store.putClientPairingMac(ctx.tenant, { deviceId, body: text, expiresAt });
  if (result === 'not_registered') {
    throw new ByokCloudError('e2ee_member_not_registered', `Device ${deviceId} has not registered a member key bundle.`);
  }
}

/**
 * A device registers its own member key bundle with the device pairing MAC
 * (§7.2 step 3). The bundle must name the proven device. The MAC is kept for
 * one pairing window; a retry with the same bundle replaces the MAC and its expiry.
 */
export async function registerDeviceMemberKey(
  ctx: E2eeMemberContext,
  proof: E2eeProvenWrite,
  input: unknown,
): Promise<{ readonly memberId: string }> {
  const { deviceId } = proof;
  const { value } = canonicalParse(E2eeMemberKeyRegisterRequestSchema, input, 'Member key registration');
  if (value.member.deviceId !== deviceId) throw invalid('The member key bundle names another device');
  const result = await ctx.store.registerMember(ctx.tenant, {
    deviceId,
    memberId: value.member.memberId,
    bundle: canonicalizeJson(value.member as unknown as JsonValue),
    deviceMac: value.mac,
    macExpiresAt: new Date(ctx.now().getTime() + PAIRING_CODE_TTL_MS).toISOString(),
    request: proof.request,
  });
  if (result === 'request_conflict') throw requestConflict();
  if (result === 'device_conflict' || result === 'member_conflict') {
    throw new ByokCloudError(
      'e2ee_member_key_conflict',
      result === 'device_conflict'
        ? `Device ${deviceId} registered another member key bundle.`
        : `Member ${value.member.memberId} is registered to another device.`,
    );
  }
  return { memberId: value.member.memberId };
}

/**
 * The scope key packages addressed to the device's own registered member,
 * with exactly one of `epoch` (that epoch) or `afterEpoch` (one page after
 * it, by epoch, and the scope's newest epoch or `null`).
 */
export async function readDeviceScopeKeyPackages(
  ctx: E2eeMemberContext,
  deviceId: string,
  input: { readonly scopeId: string; readonly epoch?: number; readonly afterEpoch?: number },
): Promise<{ readonly packages: readonly E2eeScopeKeyPackage[]; readonly scopeHeadEpoch?: number | null }> {
  const fields = readFields(input);
  const { afterEpoch } = fields;
  if ((fields.epoch === undefined) === (afterEpoch === undefined)) throw invalid('Exactly one of epoch and afterEpoch is required');
  if (afterEpoch !== undefined && (typeof afterEpoch !== 'number' || !Number.isSafeInteger(afterEpoch) || afterEpoch < 0)) {
    throw invalid('afterEpoch must be a nonnegative safe integer');
  }
  const query = scopeQuery(fields);
  const registration = await ctx.store.readMemberRegistration(ctx.tenant, { deviceId, now: ctx.now().toISOString() });
  if (registration === undefined) {
    throw new ByokCloudError('e2ee_member_not_registered', `Device ${deviceId} has not registered a member key bundle.`);
  }
  const recipient = registration.memberId;
  if (afterEpoch === undefined) return readScopeKeyPackages(ctx, { ...query, recipient });
  const page = await ctx.store.readOwnScopeKeyPackages(ctx.tenant, {
    scopeId: query.scopeId,
    recipient,
    afterEpoch,
    limit: E2EE_SCOPE_KEY_PACKAGE_PAGE_MAX,
  });
  return {
    packages: page.rows.map(row => storedValue(E2eeScopeKeyPackageSchema, row.package, 'scope key package')),
    scopeHeadEpoch: page.scopeHeadEpoch ?? null,
  };
}

/** The client pairing MAC relayed to the device, while its pairing window is open. */
export async function readDeviceClientPairingMac(
  ctx: E2eeMemberContext,
  deviceId: string,
): Promise<E2eeClientPairingMac | undefined> {
  const body = await ctx.store.readClientPairingMac(ctx.tenant, { deviceId, now: ctx.now().toISOString() });
  return body === undefined ? undefined : storedValue(E2eeClientPairingMacSchema, body, 'client pairing MAC');
}
