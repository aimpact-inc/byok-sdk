/** Core-signed E2EE members, chain entries and key packages for the cloud E2EE tests. */
import type { TenantId } from '@byok-sdk/kernel';
import type { JsonValue } from '@byok-sdk/wire';
import {
  type MemberChainEntryV1,
  type MemberBundle,
  MemberKeys,
  ScopeKey,
} from '@byok-sdk/wire/sealed-payload';
// Tests sign entries that break a rule of the chain, which `MemberChain.append` refuses to sign.
import { memberChainEntryHash, signMemberChainEntry } from '../../../../wire/src/sealed-payload/member-chain.js';

export interface Member {
  readonly bundle: MemberBundle;
  readonly keys: MemberKeys;
}

export async function newMember(deviceId?: string): Promise<Member> {
  const keys = await MemberKeys.generate({ tenantId: 'tenant', ...(deviceId === undefined ? {} : { deviceId }) });
  return { bundle: await keys.bundle(), keys };
}

export async function chain(tenant: TenantId, signer: Member, length: number): Promise<MemberChainEntryV1[]> {
  const entries: MemberChainEntryV1[] = [];
  let prev: string | null = null;
  for (let seq = 1; seq <= length; seq += 1) {
    const unsigned = { v: 1 as const, tenantId: tenant, seq, prev, op: 'add' as const, subject: { member: signer.bundle as unknown as JsonValue, seq }, signer: signer.bundle.memberId };
    entries.push(await signMemberChainEntry(unsigned, signer.keys.signing));
    prev = await memberChainEntryHash(unsigned);
  }
  return entries;
}

/** Signed entries from seq 1, all by `signer`. The first must add `signer`. */
export async function signedChain(
  tenant: TenantId,
  signer: Member,
  ops: readonly Pick<MemberChainEntryV1, 'op' | 'subject'>[],
): Promise<MemberChainEntryV1[]> {
  const entries: MemberChainEntryV1[] = [];
  let prev: string | null = null;
  for (const [index, { op, subject }] of ops.entries()) {
    const unsigned = { v: 1 as const, tenantId: tenant, seq: index + 1, prev, op, subject, signer: signer.bundle.memberId };
    entries.push(await signMemberChainEntry(unsigned, signer.keys.signing));
    prev = await memberChainEntryHash(unsigned);
  }
  return entries;
}

export async function keyPackage(
  tenant: TenantId,
  sender: Member,
  recipient: Member,
  epoch: number,
  scopeKey: ScopeKey = ScopeKey.generate(),
) {
  return scopeKey.wrap(
    { tenantId: tenant, scopeId: 'scope-1', epoch },
    recipient.bundle,
    sender.keys.signer,
  );
}
