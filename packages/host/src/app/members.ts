/** The keys of the members of a tenant: who they are, and which key of a scope each of them can open. */
import { type TenantId, installationId } from '@byok-sdk/kernel';
import { ByokCloudError, type Clock, type CloudStores } from '@byok-sdk/store';
import type { E2eeClientPairingMac, E2eeMemberChainEntry, E2eeScopeKeyPackage } from '@byok-sdk/wire';
import {
  type E2eeMemberContext,
  appendMemberChainEntries,
  putScopeKeyPackages,
  readMemberChain,
  readMemberKeyRegistration,
  readScopeKeyPackages,
  relayClientPairingMac,
} from '../member-ops.js';
import type { Runs } from '../runs/runs.js';

interface MembersOptions {
  readonly runs: Runs;
  readonly stores: Pick<CloudStores, 'devices' | 'e2eeMember'>;
  readonly clock: Clock;
}

/** The Host checks forms and the tenant. Members check signatures and links. */
export class Members {
  readonly #options: MembersOptions;

  /** @internal */
  constructor(options: MembersOptions) {
    this.#options = options;
  }

  /** @internal */
  context(tenant: TenantId): E2eeMemberContext {
    const { runs, stores, clock } = this.#options;
    if (stores.e2eeMember === undefined) {
      throw new ByokCloudError('e2ee_member_store_unavailable', 'E2EE member storage is not configured for this deployment.');
    }
    return {
      store: stores.e2eeMember,
      tenant,
      devices: stores.devices,
      now: () => clock.now(),
      notifyKeyPackage: (device, notice) => runs.notifyKeyPackage(tenant, installationId(device), notice, BigInt(clock.now().getTime())),
    };
  }

  /** Appends signed entries to the chain of members. The first entry with a number stays. A `shred` entry also deletes the keys of its scope. */
  async appendMemberChainEntries(tenant: TenantId, input: { readonly entries: readonly E2eeMemberChainEntry[] }) {
    return appendMemberChainEntries(this.context(tenant), input, { kind: 'host' });
  }

  async readMemberChain(tenant: TenantId, query?: { readonly afterSeq?: number; readonly limit?: number }) {
    return readMemberChain(this.context(tenant), query);
  }

  /** Stores the keys of a scope for its members, all or none, and tells their devices. */
  async putScopeKeyPackages(tenant: TenantId, input: { readonly packages: readonly E2eeScopeKeyPackage[] }) {
    return putScopeKeyPackages(this.context(tenant), input, { kind: 'host' });
  }

  async readScopeKeyPackages(
    tenant: TenantId, query: { readonly scopeId: string; readonly epoch?: number; readonly recipient?: string },
  ) {
    return readScopeKeyPackages(this.context(tenant), query);
  }

  /** The keys that a device registered, with its pairing MAC while it can still be paired. */
  async readMemberKeyRegistration(tenant: TenantId, device: string) {
    return readMemberKeyRegistration(this.context(tenant), device);
  }

  /** Gives a device the pairing MAC of a client. */
  async relayClientPairingMac(tenant: TenantId, device: string, mac: E2eeClientPairingMac): Promise<void> {
    await relayClientPairingMac(this.context(tenant), device, mac);
  }
}
