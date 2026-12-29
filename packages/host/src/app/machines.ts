import type { DeviceRecord, TenantReadinessPresence } from '@byok-sdk/store';
import type { CapabilityFlag, HarnessInfo } from '@byok-sdk/wire';
import { CAPABILITY_FLAGS } from '@byok-sdk/wire/internal';

/** A paired device, and what it said about itself lately. */
export interface MachineInfo {
  readonly deviceId: string;
  readonly deviceName: string;
  /** Whether the device was heard of lately. It says nothing about what the device may do. */
  readonly connected: boolean;
  /** Only while the device is connected. */
  readonly lastSeen?: string;
  readonly clientVersion?: string;
  readonly harnesses?: readonly HarnessInfo[];
  readonly configuredToolsets?: readonly string[];
  /** What the program of the device can do, as its last hello said. Without a hello there is none. */
  readonly capabilities?: readonly CapabilityFlag[];
}

const KNOWN: ReadonlySet<string> = new Set(CAPABILITY_FLAGS);

export function machineOf(
  { deviceId, deviceName, harnesses, capabilities }: Pick<DeviceRecord, 'deviceId' | 'deviceName' | 'harnesses' | 'capabilities'>,
  presence: TenantReadinessPresence | undefined,
): MachineInfo {
  return {
    deviceId,
    deviceName,
    connected: presence !== undefined,
    ...(presence === undefined ? {} : { lastSeen: presence.observedAt }),
    ...(presence?.clientVersion === undefined ? {} : { clientVersion: presence.clientVersion }),
    ...(harnesses === undefined ? {} : { harnesses }),
    ...(presence?.configuredToolsets === undefined ? {} : { configuredToolsets: presence.configuredToolsets }),
    ...(capabilities === undefined ? {} : { capabilities: capabilities.filter((flag): flag is CapabilityFlag => KNOWN.has(flag)) }),
  };
}
