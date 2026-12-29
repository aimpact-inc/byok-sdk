/** The keys of the members of a tenant: who they are, and which key of a scope each of them can open. */
import { type TenantId, installationId } from '@byok-sdk/kernel';
import { ByokCloudError, type Clock, type CloudStores } from '@byok-sdk/store';
import {
  type E2eeMemberContext,
  appendMemberChainEntries,
  putScopeKeyPackages,
  readMemberChain,
  readMemberKeyRegistration,
  readScopeKeyPackages,
  relayClientPairingMac,
} from '../api/e2ee-member-ops.js';
import type { Runs } from '../runs/runs.js';

type After<F> = F extends (context: E2eeMemberContext, ...rest: infer R) => unknown ? R : never;
type Input<F> = After<F>[0];

/** The Host checks forms and the tenant. Members check signatures and links. */
export class Members {
  constructor(private readonly options: {
    readonly runs: Runs;
    readonly stores: Pick<CloudStores, 'devices' | 'e2eeMember'>;
    readonly clock: Clock;
  }) {}

  context(tenant: TenantId): E2eeMemberContext {
    const { runs, stores, clock } = this.options;
    if (stores.e2eeMember === undefined) {
      throw new ByokCloudError('e2ee_member_store_unavailable', 'E2EE member storage is not configured for this deployment.');
    }
    return {
      store: stores.e2eeMember,
      tenant,
      devices: stores.devices,
      now: () => clock.now(),
      enqueueKeyPackageNotice: (device, notice) => runs.notifyKeyPackage(tenant, installationId(device), notice, BigInt(clock.now().getTime())),
    };
  }

  /** Appends signed entries to the chain of members. The first entry with a number stays. A `shred` entry also deletes the keys of its scope. */
  async appendMemberChainEntries(tenant: TenantId, input: Input<typeof appendMemberChainEntries>) {
    return appendMemberChainEntries(this.context(tenant), input, { kind: 'host' });
  }

  async readMemberChain(tenant: TenantId, query?: Input<typeof readMemberChain>) {
    return readMemberChain(this.context(tenant), query);
  }

  /** Stores the keys of a scope for its members, all or none, and tells their devices. */
  async putScopeKeyPackages(tenant: TenantId, input: Input<typeof putScopeKeyPackages>) {
    return putScopeKeyPackages(this.context(tenant), input, { kind: 'host' });
  }

  async readScopeKeyPackages(tenant: TenantId, query: Input<typeof readScopeKeyPackages>) {
    return readScopeKeyPackages(this.context(tenant), query);
  }

  /** The keys that a device registered, with its pairing MAC while it can still be paired. */
  async readMemberKeyRegistration(tenant: TenantId, device: string) {
    return readMemberKeyRegistration(this.context(tenant), device);
  }

  /** Gives a device the pairing MAC of a client. */
  async relayClientPairingMac(tenant: TenantId, device: string, mac: After<typeof relayClientPairingMac>[1]): Promise<void> {
    await relayClientPairingMac(this.context(tenant), device, mac);
  }
}
