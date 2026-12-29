/**
 * Member chain walk (#654 design §7.3, §7.4, §7.5, §11.2, E2b; owner
 * decisions 11a and 11b).
 *
 * `MemberChain.apply` checks entries forward from a chain and returns the new
 * chain. Each entry must:
 *
 * - be the next entry: same tenant, `seq = head.seq + 1`, `prev = head.hash`
 *   (from the empty chain: `seq = 1`, `prev = null`);
 * - be signed by a current member (an `add`ed member that is not removed), or
 *   be the genesis entry (11a, below);
 * - have the subject shape and the rule of its op (below);
 * - for `scope-policy` and `shred`, after the subject rules, be signed by a
 *   member of the scope (below).
 *
 * One bad entry rejects the whole batch. The caller's chain does not change.
 *
 * Genesis (11a): from the empty chain only, the first entry is a self-signed
 * `add`: `subject.member.memberId === signer`, verified with the subject's
 * own signing key. Self-signing proves only that the member holds the key.
 * Trust comes from the anchor (11b, `MemberChain.fromAnchor`). An active
 * Host can write a false first entry first; that only denies service.
 *
 * Precondition (D10, #655 D-I2): one tenant is one user. v1 has no per-user
 * permissions, so any current member may sign `add` and `remove`. A Host
 * that maps two users to one tenant breaks this: one user's client could
 * change the other user's devices.
 *
 * Scope signers (owner batch §50f A): a `scope-policy` or `shred` of an
 * existing scope must be signed by a member in that scope's current policy.
 * The first `scope-policy` of a new scope must be signed by a member in its
 * own member list. Another signer fails with `member_chain_signer_invalid`.
 * So a member cannot change or shred, on the chain, a scope it is not in.
 * The rule does not cover two cases (design §7.9):
 *
 * - The Host deletes a scope's key packages on any well-shaped `shred` and
 *   does not check the signature (owner batch §50g). That deletion still
 *   depends on the other members being honest.
 * - The first member that creates a scope id takes it. E2d confirms a
 *   scope's current policy before it seals to the scope.
 *
 * When every member of a scope's current policy has been removed, nobody can
 * update or shred that scope again (design §7.9).
 *
 * Op rules:
 *
 * - `add` `{ member }`: a valid bundle (`parseMemberBundle`) of a member
 *   that is not current and was never removed. A removed member id is final;
 *   a re-paired device is a new member (§7.5).
 * - `remove` `{ memberId }`: a current member. A member may remove itself,
 *   but the last member may not: the member set never becomes empty after
 *   genesis (owner decision 14A).
 * - `rotate` `{ memberId, kemPublicJwk, kemEpoch, kemSig }`: signed by that
 *   member itself; `kemEpoch` is its current KEM epoch + 1; the KEM key is
 *   not the current one; `kemSig` is the member's signature over the new KEM
 *   key (10a).
 * - `scope-policy` `{ scopeId, categories, members }`: categories in the
 *   order of `SEALED_CATEGORIES`, no repeats; members sorted, no repeats,
 *   each a current member (§7.4); the scope is not shredded.
 * - `shred` `{ scopeId }`: a scope with a policy that is not shredded. After
 *   it, no `scope-policy` for that scope is valid (§11.2).
 */
import { z } from 'zod';

import { canonicalizeJson, type JsonObject } from '../attestation.js';
import { safeParseTotal } from '../total-parse.js';
import {
  KemEpochSchema,
  KemSigSchema,
  parseMemberBundle,
  signMemberKem,
  verifyMemberKem,
  type MemberBundle,
} from './member-bundle.js';
import { MEMBER_CHAIN_VERSION, MEMBER_ID_PATTERN, deriveMemberId, signMemberChainEntry, verifyMemberChainEntry, type MemberChainEntryV1 } from './member-chain.js';
import { P256PublicJwkSchema, type P256PublicJwk } from './primitives.js';
import type { MemberSigner } from './scope-key.js';
import { SEALED_CATEGORIES, type SealedCategory } from './sealed-content.js';

/** One policy of a scope. */
export interface ScopePolicy {
  readonly categories: readonly SealedCategory[];
  /** Sorted. A member may have been removed since, so wrap to {@link MemberChain.recipients}. */
  readonly members: readonly string[];
  /** The chain position of the entry. */
  readonly seq: number;
}

export interface MemberChainHead {
  readonly seq: number;
  readonly hash: string;
}

/** The change of a new entry. */
export type MemberChange =
  | { readonly op: 'add'; readonly member: MemberBundle }
  | { readonly op: 'remove'; readonly memberId: string }
  /** The signer's own next KEM key. */
  | { readonly op: 'rotate'; readonly kemPublicJwk: P256PublicJwk; readonly kemEpoch: number }
  /** Categories in canonical order, members sorted, both without repetition. */
  | { readonly op: 'scope-policy'; readonly scopeId: string; readonly categories: readonly SealedCategory[]; readonly members: readonly string[] }
  /** Ends a scope for good. */
  | { readonly op: 'shred'; readonly scopeId: string };

export type MemberChainWalkFailure =
  | 'member_chain_entry_invalid'
  | 'member_chain_link_invalid'
  | 'member_chain_signer_invalid'
  | 'member_chain_signature_invalid'
  | 'member_chain_subject_invalid';

export type MemberChainWalkResult =
  | { readonly ok: true; readonly chain: MemberChain }
  | { readonly ok: false; readonly reason: MemberChainWalkFailure; readonly index: number };

export type MemberChainAppendResult =
  | { readonly ok: true; readonly entry: MemberChainEntryV1; readonly chain: MemberChain }
  | Extract<MemberChainWalkResult, { readonly ok: false }>;

const MemberIdSchema = z.string().regex(MEMBER_ID_PATTERN);
const ScopeIdSchema = z.string().min(1);

const AddSubjectSchema = z.strictObject({ member: z.unknown() });
const RemoveSubjectSchema = z.strictObject({ memberId: MemberIdSchema });
const RotateSubjectSchema = z.strictObject({
  memberId: MemberIdSchema,
  kemPublicJwk: P256PublicJwkSchema,
  kemEpoch: KemEpochSchema,
  kemSig: KemSigSchema,
});
const ScopePolicySubjectSchema = z.strictObject({
  scopeId: ScopeIdSchema,
  categories: z.array(z.enum(SEALED_CATEGORIES)).min(1),
  members: z.array(MemberIdSchema).min(1),
});
const ShredSubjectSchema = z.strictObject({ scopeId: ScopeIdSchema });
const SignerSchema = z.object({ signer: MemberIdSchema });
const GenesisSchema = z.object({ op: z.literal('add'), subject: AddSubjectSchema });
const HeadSchema = z.object({ seq: z.number(), hash: z.string() });
const EntriesSchema = z.array(z.unknown());
/** The caller data of the anchor check, read once. `self` and `authenticatedHead` are parsed after this read. */
const AnchorInputSchema = z.object({
  tenantId: z.string(),
  entries: EntriesSchema,
  self: z.unknown(),
  approverSigningPublicJwk: P256PublicJwkSchema,
  authenticatedHead: z.unknown().optional(),
});

/** The verified facts of a chain. A walk copies them, so a published value never changes. */
interface WalkState {
  readonly tenantId: string;
  /** The entry hash of each `seq`, so the one of `seq` 1 is first. */
  readonly hashes: string[];
  readonly members: Map<string, MemberBundle>;
  /** The position of each removal. */
  readonly removed: Map<string, number>;
  /** Every policy that a scope had, oldest first. A shred keeps them. */
  readonly scopes: Map<string, readonly ScopePolicy[]>;
  readonly shredded: Set<string>;
}

function headOf(state: WalkState): MemberChainHead | null {
  const seq = state.hashes.length;
  return seq === 0 ? null : { seq, hash: state.hashes[seq - 1]! };
}

function scopeOf(state: WalkState, scopeId: string): ScopePolicy | undefined {
  return state.shredded.has(scopeId) ? undefined : state.scopes.get(scopeId)?.at(-1);
}

/**
 * A verified chain. A value only moves forward: {@link MemberChain.apply}
 * returns a new one and leaves the old as it was. One tenant is one user, so
 * every current member may add and remove members.
 */
export class MemberChain {
  readonly #state: WalkState;

  private constructor(state: WalkState) {
    this.#state = state;
  }

  /**
   * The chain of a tenant before its first entry. That entry is a member that
   * adds itself, which proves nothing but the key: trust comes from
   * {@link MemberChain.fromAnchor}.
   */
  static empty(tenantId: string): MemberChain {
    return new MemberChain({ tenantId, hashes: [], members: new Map(), removed: new Map(), scopes: new Map(), shredded: new Set() });
  }

  /**
   * Verify the whole chain of a member that joined after the genesis entry
   * (11b):
   *
   * 1. The member pins the approver's signing key K out of band.
   * 2. Entry E is an `add` whose `member` is byte-identical to `self` (KEM key
   *    included) and whose signer is `memberId(K)`, verified with K.
   * 3. The walk from genesis reaches E, so E is on the chain path.
   * 4. The entries after E verify forward by signature.
   *
   * The first E counts; `self` can be added only once. Never throws for
   * hostile entries.
   */
  static async fromAnchor(input: MemberChainAnchorInput): Promise<MemberChainAnchorResult> {
    const parsed = safeParseTotal(AnchorInputSchema, input);
    if (!parsed.success) return { ok: false, reason: 'member_chain_anchor_missing' };
    const { tenantId, entries, self, approverSigningPublicJwk: approver, authenticatedHead } = parsed.data;
    let approverId: string;
    let selfText: string;
    try {
      approverId = await deriveMemberId(approver);
      selfText = canonicalizeJson(self as JsonObject);
    } catch {
      return { ok: false, reason: 'member_chain_anchor_missing' };
    }
    // The walk verified each entry with `signerKey`, so an entry that matches here verifies with the approver's key.
    const isAnchor = (entry: MemberChainEntryV1, signerKey: P256PublicJwk): boolean => {
      if (entry.op !== 'add' || entry.signer !== approverId || signerKey.x !== approver.x || signerKey.y !== approver.y) return false;
      try {
        return canonicalizeJson((entry.subject as { member?: unknown }).member as JsonObject) === selfText;
      } catch {
        return false;
      }
    };
    const outcome = await walk(MemberChain.empty(tenantId).#state, entries, isAnchor);
    if (!outcome.ok) return outcome;
    const anchor = outcome.marked;
    if (anchor === undefined) return { ok: false, reason: 'member_chain_anchor_missing' };
    if (authenticatedHead !== undefined) {
      const head = safeParseTotal(HeadSchema, authenticatedHead);
      if (!head.success || head.data.seq !== anchor.seq || head.data.hash !== anchor.hash) {
        return { ok: false, reason: 'member_chain_head_mismatch', index: anchor.index };
      }
    }
    return { ok: true, chain: new MemberChain(outcome.state), anchorSeq: anchor.seq };
  }

  /** Verify the entries that follow the head, in order. Never throws for hostile entries. */
  async apply(entries: readonly unknown[]): Promise<MemberChainWalkResult> {
    const list = safeParseTotal(EntriesSchema, entries);
    if (!list.success) return { ok: false, reason: 'member_chain_entry_invalid', index: 0 };
    const result = await walk(this.#state, list.data, () => false);
    return result.ok ? { ok: true, chain: new MemberChain(result.state) } : result;
  }

  /** Sign the next entry, and return it with the chain that has it. A change that breaks a rule of the chain is refused. */
  async append(change: MemberChange, signer: MemberSigner): Promise<MemberChainAppendResult> {
    const signerId = await deriveMemberId(signer.signingPublicJwk);
    const head = this.head;
    const entry = await signMemberChainEntry({
      v: MEMBER_CHAIN_VERSION,
      tenantId: this.tenantId,
      seq: (head?.seq ?? 0) + 1,
      prev: head?.hash ?? null,
      op: change.op,
      subject: await subjectOf(change, signerId, signer),
      signer: signerId,
    }, { publicJwk: signer.signingPublicJwk, privateKey: signer.signingPrivateKey });
    const applied = await this.apply([entry]);
    return applied.ok ? { ok: true, entry, chain: applied.chain } : applied;
  }

  get tenantId(): string {
    return this.#state.tenantId;
  }

  /** `null` before the first entry. */
  get head(): MemberChainHead | null {
    return headOf(this.#state);
  }

  /** The hash of the entry at `seq`, or `undefined` after the head. */
  hashAt(seq: number): string | undefined {
    return this.#state.hashes[seq - 1];
  }

  /** A current member with its current KEM key. */
  member(memberId: string): MemberBundle | undefined {
    return this.#state.members.get(memberId);
  }

  /** The current members in the order of their ids. */
  members(): readonly MemberBundle[] {
    return [...this.#state.members.keys()].sort().map((memberId) => this.#state.members.get(memberId)!);
  }

  /** The scopes that have a policy and are not shredded. */
  scopeIds(): readonly string[] {
    return [...this.#state.scopes.keys()].filter((scopeId) => !this.#state.shredded.has(scopeId));
  }

  /** The policy of a scope. A scope that was shredded has none. */
  scope(scopeId: string): ScopePolicy | undefined {
    return scopeOf(this.#state, scopeId);
  }

  /** Every policy that a scope had, oldest first, also after its shred. */
  scopeHistory(scopeId: string): readonly ScopePolicy[] {
    return this.#state.scopes.get(scopeId) ?? [];
  }

  /**
   * The policy that a scope had at the entry `seq`, or `undefined` before its
   * first one and after the head. A scope that was shredded keeps the policies
   * that it had: what was written under one is still judged by it.
   */
  scopeAt(scopeId: string, seq: number): ScopePolicy | undefined {
    return this.hashAt(seq) === undefined ? undefined : this.scopeHistory(scopeId).filter((policy) => policy.seq <= seq).at(-1);
  }

  /**
   * Whether an entry after `seq` took a scope away from a member: a removal of
   * one that any policy of the scope named, or a policy without a member of the
   * one before. That member may hold every key that was made up to `seq`, so
   * nothing new is sealed with such a key.
   */
  lostReaderSince(scopeId: string, seq: number): boolean {
    const versions = this.scopeHistory(scopeId);
    return versions.some((policy) => policy.members.some((memberId) => (this.#state.removed.get(memberId) ?? 0) > seq))
      || versions.some((policy, index) => index > 0 && policy.seq > seq
        && versions[index - 1]!.members.some((memberId) => !policy.members.includes(memberId)));
  }

  /** The members that get the key of a scope: those of its policy that are still current. */
  recipients(scopeId: string): readonly MemberBundle[] {
    return (this.scope(scopeId)?.members ?? []).flatMap((memberId) => this.member(memberId) ?? []);
  }
}

async function subjectOf(change: MemberChange, signerId: string, signer: MemberSigner): Promise<JsonObject> {
  switch (change.op) {
    case 'add':
      return { member: change.member as unknown as JsonObject };
    case 'remove':
      return { memberId: change.memberId };
    case 'rotate': {
      const { kemPublicJwk, kemEpoch } = change;
      const kemSig = await signMemberKem(signerId, signer, kemPublicJwk, kemEpoch);
      return { memberId: signerId, kemPublicJwk: { ...kemPublicJwk }, kemEpoch, kemSig };
    }
    case 'scope-policy':
      return { scopeId: change.scopeId, categories: [...change.categories], members: [...change.members] };
    case 'shred':
      return { scopeId: change.scopeId };
  }
}

/** The genesis signer: the subject of a self-signed `add`, only from the empty chain (11a). */
async function genesisSigner(state: WalkState, raw: unknown, signer: string): Promise<MemberBundle | undefined> {
  if (state.hashes.length > 0) return undefined;
  const entry = safeParseTotal(GenesisSchema, raw);
  const member = entry.success ? await parseMemberBundle(entry.data.subject.member) : undefined;
  return member !== undefined && member.memberId === signer ? member : undefined;
}

/** The first entry that `mark` accepted: its index in the batch, its `seq` and its entry hash. */
interface MarkedEntry {
  readonly index: number;
  readonly seq: number;
  readonly hash: string;
}

type WalkOutcome =
  | { readonly ok: true; readonly state: WalkState; readonly marked: MarkedEntry | undefined }
  | { readonly ok: false; readonly reason: MemberChainWalkFailure; readonly index: number };

/**
 * The walk. `mark` sees each verified entry before it applies, with the
 * signer's key; the outcome reports the first index it marked.
 */
async function walk(
  state: WalkState,
  entries: readonly unknown[],
  mark: (entry: MemberChainEntryV1, signerKey: P256PublicJwk) => boolean,
): Promise<WalkOutcome> {
  const next: WalkState = {
    tenantId: state.tenantId,
    hashes: [...state.hashes],
    members: new Map(state.members),
    removed: new Map(state.removed),
    scopes: new Map(state.scopes),
    shredded: new Set(state.shredded),
  };
  let marked: MarkedEntry | undefined;
  for (const [index, raw] of entries.entries()) {
    const signer = safeParseTotal(SignerSchema, raw);
    if (!signer.success) return { ok: false, reason: 'member_chain_entry_invalid', index };
    const signerBundle = next.members.get(signer.data.signer) ?? (await genesisSigner(next, raw, signer.data.signer));
    if (signerBundle === undefined) return { ok: false, reason: 'member_chain_signer_invalid', index };
    const verified = await verifyMemberChainEntry(raw, signerBundle.signingPublicJwk);
    if (!verified.ok) return { ok: false, reason: verified.reason, index };
    const entry = verified.entry;
    const head = headOf(next);
    const expected = head === null ? { seq: 1, prev: null } : { seq: head.seq + 1, prev: head.hash };
    if (entry.tenantId !== next.tenantId || entry.seq !== expected.seq || entry.prev !== expected.prev) {
      return { ok: false, reason: 'member_chain_link_invalid', index };
    }
    if (marked === undefined && mark(entry, signerBundle.signingPublicJwk)) marked = { index, seq: entry.seq, hash: verified.hash };
    const applied = await applySubject(next, entry);
    if (applied !== true) return { ok: false, reason: applied === false ? 'member_chain_subject_invalid' : applied, index };
    next.hashes.push(verified.hash);
  }
  return { ok: true, state: next, marked };
}

/**
 * `true` when the entry applied, `false` when its subject breaks the op rule.
 * A scope change with a valid subject from a member outside the scope (§50f
 * A) is `member_chain_signer_invalid`; the subject rules are checked first.
 */
async function applySubject(state: WalkState, entry: MemberChainEntryV1): Promise<boolean | 'member_chain_signer_invalid'> {
  switch (entry.op) {
    case 'add': {
      const subject = safeParseTotal(AddSubjectSchema, entry.subject);
      const member = subject.success ? await parseMemberBundle(subject.data.member) : undefined;
      if (member === undefined || state.members.has(member.memberId) || state.removed.has(member.memberId)) return false;
      state.members.set(member.memberId, member);
      return true;
    }
    case 'remove': {
      const subject = safeParseTotal(RemoveSubjectSchema, entry.subject);
      if (!subject.success || !state.members.has(subject.data.memberId) || state.members.size === 1) return false;
      state.members.delete(subject.data.memberId);
      state.removed.set(subject.data.memberId, entry.seq);
      return true;
    }
    case 'rotate': {
      const subject = safeParseTotal(RotateSubjectSchema, entry.subject);
      if (!subject.success || subject.data.memberId !== entry.signer) return false;
      const member = state.members.get(subject.data.memberId);
      if (member === undefined || subject.data.kemEpoch !== member.kemEpoch + 1) return false;
      // A rotation to the current key keeps the old private key valid for new packages.
      const { kemPublicJwk } = subject.data;
      if (kemPublicJwk.x === member.kemPublicJwk.x && kemPublicJwk.y === member.kemPublicJwk.y) return false;
      if (!(await verifyMemberKem(member, subject.data))) return false;
      state.members.set(member.memberId, {
        ...member,
        kemPublicJwk: subject.data.kemPublicJwk,
        kemEpoch: subject.data.kemEpoch,
        kemSig: subject.data.kemSig,
      });
      return true;
    }
    case 'scope-policy': {
      const subject = safeParseTotal(ScopePolicySubjectSchema, entry.subject);
      if (!subject.success || state.shredded.has(subject.data.scopeId)) return false;
      const { categories, members } = subject.data;
      if (!strictlyIncreasing(categories.map((category) => SEALED_CATEGORIES.indexOf(category)))) return false;
      if (!strictlyIncreasing(members) || !members.every((memberId) => state.members.has(memberId))) return false;
      // An existing scope's current policy names who may change it; a new scope's own list names who may create it.
      if (!(scopeOf(state, subject.data.scopeId)?.members ?? members).includes(entry.signer)) return 'member_chain_signer_invalid';
      state.scopes.set(subject.data.scopeId, [...state.scopes.get(subject.data.scopeId) ?? [], { categories, members, seq: entry.seq }]);
      return true;
    }
    case 'shred': {
      const subject = safeParseTotal(ShredSubjectSchema, entry.subject);
      if (!subject.success) return false;
      const scope = scopeOf(state, subject.data.scopeId);
      if (scope === undefined) return false;
      if (!scope.members.includes(entry.signer)) return 'member_chain_signer_invalid';
      state.shredded.add(subject.data.scopeId);
      return true;
    }
  }
}

/** Sorted with no repeats. Member ids are ASCII, so `<` is code-point order. */
function strictlyIncreasing<T extends number | string>(values: readonly T[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1]! < value);
}

export type MemberChainAnchorFailure = MemberChainWalkFailure | 'member_chain_anchor_missing' | 'member_chain_head_mismatch';

export type MemberChainAnchorResult =
  | {
    readonly ok: true;
    readonly chain: MemberChain;
    /** `seq` of the anchor entry: the `add` of this member, signed by the pinned approver. */
    readonly anchorSeq: number;
  }
  | { readonly ok: false; readonly reason: MemberChainAnchorFailure; readonly index?: number };

export interface MemberChainAnchorInput {
  readonly tenantId: string;
  /** The whole chain, from the genesis entry (seq 1). */
  readonly entries: readonly unknown[];
  /** This member's own bundle, exactly as it was approved. */
  readonly self: MemberBundle;
  /** The approver's signing key, pinned out of band: by the pv MAC or by the two-way fingerprint (10a). */
  readonly approverSigningPublicJwk: P256PublicJwk;
  /**
   * A chain head the approver authenticated out of band, for example the
   * head in the client pairing MAC. When given, it must be the anchor entry.
   */
  readonly authenticatedHead?: MemberChainHead;
}
