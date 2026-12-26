import type { LedgerState } from '@byok-sdk/host';
import { type ApplicationRows, type HostLedger, WakeDispatchError } from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { stateOf, type CollaborationState } from './model.js';
import { CommitConflict } from './commit.js';
import {
  DeviceModeError,
  deviceTopology,
  switchDrained,
  switchStep,
  switchWork,
  type DeviceTopology,
  type SwitchWork,
} from './topology.js';
import { refuseExported, sealLedger, switchContent } from './switch.js';
import { sealSwitchExport, SwitchExportError, type SwitchExport, type SwitchHeader } from './migration.js';

export interface HostSwitchContext {
  readonly ledger: HostLedger;
  readonly snapshot: () => CollaborationState;
  readonly write: <T>(apply: (state: LedgerState, rows: ApplicationRows) => T) => T;
  readonly topology: (deviceId: string) => DeviceTopology;
  readonly cancelOneTurn: (id: string) => Promise<unknown>;
  readonly process: () => Promise<void>;
  /** Optional plugin-neutral admission check called before sealing a switch export (`R4`). */
  readonly checkExportForSwitch?: () => string | undefined;
}

export function freezeDeviceForSwitch(
  ctx: HostSwitchContext,
  deviceId: string,
  expectedRevision: number,
): DeviceTopology {
  ctx.write(s => switchStep(s, deviceId, expectedRevision, 'freeze'));
  return ctx.topology(deviceId);
}

export async function drainDeviceForSwitch(
  ctx: HostSwitchContext,
  deviceId: string,
  cancel: boolean,
): Promise<SwitchWork> {
  const work = ctx.write(s => {
    if (!deviceTopology(stateOf(s.application), deviceId).switching) throw new Error(`Device ${deviceId} is not switching`);
    const open = switchWork(s, deviceId);
    if (cancel) for (const key of open.intents) s.intents[hash(key)]!.cancelReason ??= 'cancelled';
    return open;
  });
  if (cancel) {
    for (const id of [...work.batches, ...work.turns]) await ctx.cancelOneTurn(id);
    await ctx.process();
  }
  return switchWork(ctx.ledger.snapshot(), deviceId);
}

export function exportDomainForSwitch(
  ctx: HostSwitchContext,
  devices: { deviceId: string; expectedRevision: number }[],
  exportedAt: number,
): SwitchExport {
  const state = ctx.snapshot();
  refuseExported(state);
  for (const { deviceId, expectedRevision } of devices) {
    const row = deviceTopology(state, deviceId);
    if (row.revision !== expectedRevision) {
      throw new CommitConflict('stale_revision', `Device ${deviceId} is at topology revision ${row.revision}, not ${expectedRevision}`);
    }
    if (row.mode !== 'L') throw new DeviceModeError(deviceId, row.mode, row.revision);
    if (!row.switching) throw new Error(`Device ${deviceId} is not switching`);
    if (!switchDrained(switchWork(ctx.ledger.snapshot(), deviceId))) throw new Error(`Device ${deviceId} still has open work`);
  }
  const header: SwitchHeader = {
    source: 'L',
    domain: ctx.ledger.tenant,
    exportedAt,
    devices: devices.map(({ deviceId, expectedRevision }) => ({ deviceId, frozenRevision: expectedRevision })),
  };
  // The dump, the seal and the mark run with no await between them, so no other write of this process comes between.
  const dump = ctx.ledger.dumpForSwitch();
  const job = Object.values(dump.body.outbox).find(row => row.kind === 'host-job');
  if (job) throw new SwitchExportError('open_work', `Switch export source: Host job ${job.occurrenceKey} is pending; let it run first`);
  const externalRefusal = ctx.checkExportForSwitch?.();
  if (externalRefusal !== undefined) {
    throw new SwitchExportError('open_work', `Switch export source: ${externalRefusal}`);
  }
  const document = sealSwitchExport(switchContent(dump, ctx.ledger.tenant, header));
  ctx.ledger.transaction(s => {
    stateOf(s.application).switchExport = { digest: document.manifest.digest, exportedAt, devices: document.devices.map(device => ({ ...device })) };
  });
  return document;
}

export function commitDomainSwitch(
  ctx: HostSwitchContext,
  deviceId: string,
  expectedRevision: number,
  receipt: string,
): DeviceTopology {
  // The device checks first, on a copy, so a device that is not ready refuses the same way with or without an export.
  switchStep(structuredClone(ctx.ledger.snapshot()), deviceId, expectedRevision, 'commit');
  const mark = ctx.snapshot().switchExport;
  if (!mark) throw new Error('This Host has not exported its domain for a switch');
  if (mark.digest !== receipt) throw new Error(`The receipt ${receipt} is not this Host's export ${mark.digest}`);
  if (!mark.devices.some(device => device.deviceId === deviceId && device.frozenRevision === expectedRevision)) {
    throw new Error(`Device ${deviceId} at revision ${expectedRevision} is not a device of the export`);
  }
  // The fence covers this Host's writes; the K4 core also writes on its own timers. A change to what moves refuses.
  const now = sealLedger(ctx.ledger, { source: 'L', domain: ctx.ledger.tenant, devices: mark.devices, exportedAt: mark.exportedAt });
  if (now.manifest.digest !== mark.digest) throw new Error(`The ledger changed after its export: ${now.manifest.digest}, not ${mark.digest}`);
  ctx.ledger.transaction(s => { for (const device of mark.devices) switchStep(s, device.deviceId, device.frozenRevision, 'commit'); });
  return ctx.topology(deviceId);
}

export async function abortDomainSwitch(
  ctx: HostSwitchContext,
  deviceId: string,
  expectedRevision: number,
): Promise<DeviceTopology & { wakePending?: true; drainError?: unknown }> {
  ctx.ledger.transaction(s => {
    const state = stateOf(s.application), step = switchStep(s, deviceId, expectedRevision, 'abort');
    if (state.switchExport?.devices.some(device => device.deviceId === deviceId)) delete state.switchExport;
    return step;
  });
  try { await ctx.process(); }
  catch (error) { return { ...ctx.topology(deviceId), ...(error instanceof WakeDispatchError ? { wakePending: true as const } : { drainError: error }) }; }
  return ctx.topology(deviceId);
}
