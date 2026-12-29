import { createMutableClock } from '@byok-sdk/store/internal';
import type { CapabilityDeclaration } from '@byok-sdk/wire';
import { describe, expect, it } from 'vitest';
import { createHmacTokenSigner } from '../../auth/tokens';
import { CLOUD_CAPABILITIES, capabilityDeclarationForPorts, fullCapabilityDeclaration, type CapabilityPorts } from '../../capabilities';
import { App } from '../../app/app';
import { Runs } from '../../runs/runs';
import { createWebCrypto } from '../../auth/web-crypto';
import { createSqliteStores } from './support/sqlite-cloud';

/** Every capability port, each with the capability it is bound to. Presence is all the check reads. */
const PORTS = [
  { capability: CLOUD_CAPABILITIES.blobsContentProxy, names: ['blobContentProxy'] },
  { capability: CLOUD_CAPABILITIES.truthRecords, names: ['truthCommitter', 'truthObjectDownloads'] },
  // A store of the composition, so it travels in `stores` (#2267).
  { capability: CLOUD_CAPABILITIES.e2eeMember, names: ['stores.e2eeMember'] },
].map((row) => ({ ...row, ports: supply(row.names) }));

/** Placeholder ports for `names`, where `stores.e2eeMember` goes into the stores. */
function supply(names: readonly string[]): CapabilityPorts {
  return Object.fromEntries(names.map((name) => (name === 'stores.e2eeMember' ? ['stores', { e2eeMember: {} }] : [name, {}]))) as CapabilityPorts;
}

const clock = createMutableClock();
const crypto = createWebCrypto();
const composition = createSqliteStores(clock, crypto);

function cloudWith(capabilities: CapabilityDeclaration, ports: CapabilityPorts) {
  return new App({
    runs: new Runs(composition.runs, { devices: composition.cloud.devices, drafts: composition.cloud.agentMessageDraft, board: composition.core.board }),
    core: composition.core,
    proofReceiptRetention: { authority: composition.proofReceiptAuthority },
    crypto,
    tokenSigner: createHmacTokenSigner(new Uint8Array(32), clock),
    clock,
    capabilities,
    ...ports,
    stores: { ...composition.cloud, ...ports.stores },
  });
}

const without = (declaration: CapabilityDeclaration, capability: string): CapabilityDeclaration => ({
  ...declaration,
  capabilities: declaration.capabilities.filter((name) => name !== capability && !name.startsWith(`${capability}.`)),
});
const all = fullCapabilityDeclaration(1, {
  includeTruthRecords: true, includeE2eeMember: true,
});
const allPorts = Object.assign({}, ...PORTS.map((row) => row.ports)) as CapabilityPorts;

describe('capability declaration ⇄ ports, both directions (#1096)', () => {
  it('constructs when every port-bound capability is declared with its ports, or neither is present', () => {
    expect(() => cloudWith(all, allPorts)).not.toThrow();
    expect(() => cloudWith(PORTS.reduce((declaration, row) => without(declaration, row.capability), all), {})).not.toThrow();
  });

  for (const row of PORTS) {
    it(`refuses ${row.capability} declared without its ports`, () => {
      const ports = supply(PORTS.flatMap((other) => other.names).filter((name) => !row.names.includes(name)));
      expect(() => cloudWith(all, ports)).toThrowError(expect.objectContaining({ code: 'capability_over_declared' }));
    });

    for (const name of row.names) {
      it(`refuses ${name} passed without declaring ${row.capability}, naming the port and the capability`, () => {
        const ports = supply([...PORTS.filter((other) => other !== row).flatMap((other) => other.names), name]);
        expect(() => cloudWith(without(all, row.capability), ports)).toThrowError(expect.objectContaining({
          code: 'capability_port_undeclared',
          message: expect.stringContaining(`${name} (${row.capability})`),
        }));
      });
    }
  }

  it('lists every extra port in one error', () => {
    expect(() => cloudWith(without(without(all, CLOUD_CAPABILITIES.blobsContentProxy), CLOUD_CAPABILITIES.e2eeMember), allPorts))
      .toThrowError(expect.objectContaining({
        code: 'capability_port_undeclared',
        message: expect.stringMatching(/blobContentProxy \(blobs\.contentproxy\).*stores\.e2eeMember \(e2ee\.member\)/),
      }));
  });

  it('derives a declaration that names exactly the capabilities whose ports are all present', () => {
    expect(capabilityDeclarationForPorts(allPorts)).toEqual(all);
    const none = capabilityDeclarationForPorts({});
    for (const row of PORTS) expect(none.capabilities).not.toContain(row.capability);
    expect(none.capabilities).not.toContain(CLOUD_CAPABILITIES.e2eeMemberKemEpoch);
    expect(none.capabilities).not.toContain(CLOUD_CAPABILITIES.hostMcpTaskContext);
    // A half-supplied pair backs nothing, so the construction check names the half that was passed.
    const half = { truthCommitter: {} } as CapabilityPorts;
    expect(capabilityDeclarationForPorts(half).capabilities).not.toContain(CLOUD_CAPABILITIES.truthRecords);
    expect(() => cloudWith(capabilityDeclarationForPorts(half), half))
      .toThrowError(expect.objectContaining({ code: 'capability_port_undeclared', message: expect.stringContaining('truthCommitter (truth.records)') }));
    for (const row of PORTS) {
      expect(() => cloudWith(capabilityDeclarationForPorts(row.ports), row.ports)).not.toThrow();
      expect(capabilityDeclarationForPorts(row.ports).capabilities).toContain(row.capability);
    }
  });

  it('derives host-mcp-task-context only when includeHostMcpTaskContext is explicitly true', () => {
    expect(capabilityDeclarationForPorts({}, 1, { includeHostMcpTaskContext: false }).capabilities)
      .not.toContain(CLOUD_CAPABILITIES.hostMcpTaskContext);
    const enabled = capabilityDeclarationForPorts({}, 1, { includeHostMcpTaskContext: true });
    expect(enabled.capabilities).toContain(CLOUD_CAPABILITIES.hostMcpTaskContext);
    expect(() => cloudWith(enabled, {})).not.toThrow();
  });
});
