/**
 * Host storage for member keys, the member chain and scope key packages
 * (#654 design §7.2–§7.4, E2c), and the Host part of crypto-shredding
 * (§11.2, E5b-1).
 *
 * The Host holds no key. It checks shapes, keeps the chain contiguous and
 * first-writer-wins per seq, fixes one `keyId` per scope epoch, and relays
 * the pairing MACs. Members verify everything else (§7.3).
 *
 * A `shred` entry deletes its scope's key packages and epochs in the append
 * that stores it, and later package puts for that scope are refused. The
 * Host verifies no signature, so any paired device of the tenant can append
 * a well-shaped `shred` (owner batch §50g A, `docs/security.md`).
 *
 * Every input is read once into canonical JSON text. The store keeps that
 * text, so a replay compares by bytes and a later read returns the same
 * bytes the writer sent.
 */
import type { TenantId } from '@byok-sdk/kernel';
import { z } from 'zod';
import { ByokCloudError } from './errors.js';

/** One stored chain entry: its seq and its canonical JSON. */
export interface E2eeMemberChainRow {
  readonly seq: number;
  readonly entry: string;
}

/**
 * The binding of a device-proof write (owner batch §41a A). The proof's
 * `requestId` is single-use per device, as on the truth put: a store records
 * it with the write and its result. A later write with the same `requestId`
 * and the same binding gets the stored result and writes nothing; one with
 * another binding is refused.
 */
export interface E2eeProofRequest {
  readonly requestId: string;
  readonly operation: string;
  readonly resource: string;
  readonly bodySha256: string;
  readonly bodySize: number;
}

/** A device write: the proven device and its proof binding. A Host control-plane write has none. */
export interface E2eeProvenWrite {
  readonly deviceId: string;
  readonly request: E2eeProofRequest;
}

/** The audit receipt key prefix of a scope shred. It is an identity receipt and never expires. */
export const E2EE_SCOPE_SHRED_RECEIPT_PREFIX = 'e2ee-scope-shred:';

/** A `shred` entry of an append, read by cloud from the entry's strict subject. */
export interface E2eeScopeShred {
  /** The seq of the `shred` entry. It is one of the appended rows. */
  readonly seq: number;
  readonly scopeId: string;
  /** The audit receipt cloud built. The store writes it in the receipt store, first writer wins. */
  readonly receipt: { readonly key: string; readonly body: string };
}

export interface E2eeMemberChainAppendInput {
  readonly rows: readonly E2eeMemberChainRow[];
  /** The `shred` entries among `rows`, in seq order. */
  readonly shreds: readonly E2eeScopeShred[];
  /** The `rotate` entries among `rows`, in seq order: each raises its member's KEM floor (owner batch §77a). */
  readonly rotations: readonly { readonly seq: number; readonly memberId: string; readonly kemEpoch: number }[];
  /** Set for a device write, absent for a Host control-plane write. */
  readonly proof?: E2eeProvenWrite;
}

/** Who wrote: the Host control plane, or a device through its proof route. A shred receipt records it. */
export type E2eeMemberWriter =
  | { readonly kind: 'host' }
  | { readonly kind: 'device'; readonly proof: E2eeProvenWrite };

export type E2eeMemberChainAppendResult =
  | {
      readonly outcome: 'appended';
      /** New rows written. */
      readonly appended: number;
      /** Rows already stored with the same bytes. */
      readonly replayed: number;
    }
  /** A different entry is stored at `seq`. Nothing was written. */
  | { readonly outcome: 'conflict'; readonly seq: number }
  /** The first new entry does not follow the stored head. Nothing was written. */
  | { readonly outcome: 'gap'; readonly seq: number; readonly headSeq: number }
  /** The device already used this `requestId` with another binding. Nothing was written. */
  | { readonly outcome: 'request_conflict' };

/** One stored scope key package, with the columns the store keys and filters on. */
export interface E2eeScopeKeyPackageRow {
  readonly scopeId: string;
  readonly epoch: number;
  readonly recipient: string;
  readonly keyId: string;
  readonly sender: string;
  /** Canonical JSON of the package. */
  readonly package: string;
}

export interface E2eeScopeKeyPackagePutInput {
  /**
   * Sorted by `(scopeId, epoch, recipient)` in code point order, one row per
   * scope epoch and recipient. `recipientKemEpoch` is the package's own field,
   * for the floor check only; the store keeps it in `package` and nowhere else.
   */
  readonly rows: readonly (E2eeScopeKeyPackageRow & { readonly recipientKemEpoch: number })[];
  /** Set for a device write, absent for a Host control-plane write. */
  readonly proof?: E2eeProvenWrite;
}

export type E2eeScopeKeyPackagePutResult =
  | { readonly outcome: 'stored'; readonly stored: number }
  /** The first package of this scope epoch fixed another `keyId`. Nothing was written. */
  | { readonly outcome: 'key_id_conflict'; readonly scopeId: string; readonly epoch: number; readonly keyId: string }
  /** The member chain shredded this scope. Nothing was written. */
  | { readonly outcome: 'scope_shredded'; readonly scopeId: string }
  /** A package is wrapped to an older KEM epoch than its recipient's floor. Nothing was written. */
  | { readonly outcome: 'kem_epoch_stale'; readonly recipient: string; readonly kemEpoch: number; readonly floor: number }
  /** The device already used this `requestId` with another binding. Nothing was written. */
  | { readonly outcome: 'request_conflict' };

export interface E2eeMemberRegistrationInput {
  readonly deviceId: string;
  readonly memberId: string;
  /** Canonical JSON of the device's member key bundle. */
  readonly bundle: string;
  /** The device pairing MAC (§7.2 step 3). */
  readonly deviceMac: string;
  readonly macExpiresAt: string;
  /** The proof binding of the registration write; its device is `deviceId`. */
  readonly request: E2eeProofRequest;
}

/**
 * - `registered`: the bundle and the MAC were stored.
 * - `replayed`: the same bundle was already stored; the MAC and its expiry were replaced.
 * - `device_conflict`: the device registered another bundle. Nothing changed.
 * - `member_conflict`: another device registered this member id. Nothing changed.
 * - `request_conflict`: the device already used this `requestId` with another binding. Nothing changed.
 */
export type E2eeMemberRegisterResult = 'registered' | 'replayed' | 'device_conflict' | 'member_conflict' | 'request_conflict';

export interface E2eeMemberRegistrationRow {
  readonly memberId: string;
  /** Canonical JSON of the bundle. */
  readonly bundle: string;
  /** Absent once the pairing window has passed. */
  readonly deviceMac?: string;
}

/**
 * Durable E2EE member state. Every method is scoped to `tenant`. Each write
 * is atomic: a refused write leaves nothing behind.
 *
 * A device write carries its proof binding (`proof`, or `request` on a
 * registration). In the same atomic write, the store records the device's
 * `requestId`, its binding and the write's result. If that `requestId` is
 * already recorded for the device, the store writes nothing: with the same
 * binding it returns the recorded result, and with another binding it
 * returns `request_conflict`. A refused write records nothing.
 */
export interface E2eeMemberStore {
  /**
   * Rows have contiguous ascending seqs. A row at a stored seq must hold the
   * same bytes (a replay). The first new row must be the stored head plus one.
   *
   * For each shred whose row this call newly stores, in the same atomic
   * write: delete the scope's key packages, then its epochs, record the scope
   * as shredded with the seq of its first shred, and record the shred's
   * receipt in the deployment's request receipt store unless that key is
   * already there. A replayed row shreds nothing again. A refused append
   * deletes nothing. A store that has concurrent writers serializes each
   * shred with every package put of the same scope.
   *
   * For each rotation whose row this call newly stores, in the same atomic
   * write: raise the member's KEM floor to `kemEpoch`; a floor never falls.
   * A store that has concurrent writers serializes it with every package put
   * to that member.
   */
  appendChainEntries(tenant: TenantId, input: E2eeMemberChainAppendInput): Promise<E2eeMemberChainAppendResult>;
  /** Entries with `seq > afterSeq`, ascending, at most `limit`. */
  readChainEntries(
    tenant: TenantId,
    input: { readonly afterSeq: number; readonly limit: number },
  ): Promise<readonly E2eeMemberChainRow[]>;
  /**
   * A row of a shredded scope refuses the whole put. Then a row whose
   * `recipientKemEpoch` is below its recipient's KEM floor refuses the whole
   * put, naming the first such row. The first package of a
   * `(scopeId, epoch)` fixes its `keyId`, also within this call: a second
   * `keyId` for that scope epoch refuses the whole put. A package with that
   * `keyId` inserts or replaces the row of its recipient.
   */
  putScopeKeyPackages(tenant: TenantId, input: E2eeScopeKeyPackagePutInput): Promise<E2eeScopeKeyPackagePutResult>;
  /** This recipient's packages of one scope with `epoch > afterEpoch`, by epoch, at most `limit`; and the scope's newest epoch. */
  readOwnScopeKeyPackages(
    tenant: TenantId,
    input: { readonly scopeId: string; readonly recipient: string; readonly afterEpoch: number; readonly limit: number },
  ): Promise<{ readonly rows: readonly E2eeScopeKeyPackageRow[]; readonly scopeHeadEpoch: number | undefined }>;
  /** Ordered by epoch, then recipient. */
  readScopeKeyPackages(
    tenant: TenantId,
    input: { readonly scopeId: string; readonly epoch?: number; readonly recipient?: string },
  ): Promise<readonly E2eeScopeKeyPackageRow[]>;
  registerMember(tenant: TenantId, input: E2eeMemberRegistrationInput): Promise<E2eeMemberRegisterResult>;
  /** The MAC is returned only while `now` is before its expiry. */
  readMemberRegistration(
    tenant: TenantId,
    input: { readonly deviceId: string; readonly now: string },
  ): Promise<E2eeMemberRegistrationRow | undefined>;
  /** Store or replace the client pairing MAC (§7.2 step 4) of a registered device. */
  putClientPairingMac(
    tenant: TenantId,
    input: { readonly deviceId: string; readonly body: string; readonly expiresAt: string },
  ): Promise<'stored' | 'not_registered'>;
  /** Canonical JSON of the client MAC, while `now` is before its expiry. */
  readClientPairingMac(
    tenant: TenantId,
    input: { readonly deviceId: string; readonly now: string },
  ): Promise<string | undefined>;
  /**
   * Deletes the device's member state: the scope key packages addressed to the
   * member the device registered, then that registration with its device
   * pairing MAC, then the client pairing MAC relayed to it. The member chain,
   * scope epochs and their `keyId`s, shred records, the member's KEM floor and
   * recorded proof requests stay, so the member id is free for another device
   * and keeps its floor. A device with no state is a no-op.
   *
   * A device directory calls it for the revoked id on every revoke and for
   * each superseded id, once the registration change is durable
   * (`DeviceDirectory`, retirement rule 3). A store that shares the
   * directory's database may run the same deletes in the directory's
   * transaction instead.
   *
   * A Host that assembles `CloudStores` and its directory itself, without a
   * standard factory's `e2eeMember` opt-in, must give the same instance to
   * `CloudStores.e2eeMember` and to the directory. Nothing checks it at run
   * time; a second instance would serve routes that retirement never cleans.
   */
  deleteDevice(tenant: TenantId, deviceId: string): Promise<void>;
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

const CHAIN_APPEND_RESULT = z.strictObject({
  outcome: z.literal('appended'),
  appended: z.number().int().nonnegative(),
  replayed: z.number().int().nonnegative(),
});
const KEY_PACKAGE_PUT_RESULT = z.strictObject({ outcome: z.literal('stored'), stored: z.number().int().nonnegative() });
const MEMBER_KEY_REGISTER_RESULT = z.enum(['registered', 'replayed']);

/**
 * The result a store recorded with a device write, read back for a replay.
 * A store records only a successful result, so any other stored text breaks
 * the store contract and fails closed.
 */
export function parseRecordedWriteResult(write: 'chainAppend', text: string): Extract<E2eeMemberChainAppendResult, { readonly outcome: 'appended' }>;
export function parseRecordedWriteResult(write: 'keyPackagePut', text: string): Extract<E2eeScopeKeyPackagePutResult, { readonly outcome: 'stored' }>;
export function parseRecordedWriteResult(write: 'memberKeyRegister', text: string): Extract<E2eeMemberRegisterResult, 'registered' | 'replayed'>;
export function parseRecordedWriteResult(write: 'chainAppend' | 'keyPackagePut' | 'memberKeyRegister', text: string) {
  switch (write) {
    case 'chainAppend':
      return storedValue(CHAIN_APPEND_RESULT, text, 'recorded request result');
    case 'keyPackagePut':
      return storedValue(KEY_PACKAGE_PUT_RESULT, text, 'recorded request result');
    case 'memberKeyRegister':
      return storedValue(MEMBER_KEY_REGISTER_RESULT, text, 'recorded request result');
  }
}
