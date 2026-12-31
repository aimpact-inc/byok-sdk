import type { Descriptor } from '@byok-sdk/runtime';

export interface DesktopRuntimeCapabilities {
  readonly steer: boolean;
  readonly resume: boolean;
  readonly mcpToolsets: boolean;
  readonly toolAuthorizationAuto: boolean;
  readonly images: boolean;
  readonly skills: boolean;
  readonly preparedLane: boolean;
  readonly approvalInteractive: boolean;
}

export type DesktopCoordinatorMode = 'tools-off' | 'prompt-only' | undefined;

export interface DesktopRuntimeInfo {
  readonly id: string;
  readonly coordinator: DesktopCoordinatorMode;
  readonly readerResourceFolders: boolean;
  readonly supportsEffort: boolean;
  readonly onlyWithoutAsking: boolean;
  readonly selectionModes: readonly ('device-default' | 'adapter-model' | 'subscription' | 'byok' | 'byok-profile')[];
  readonly capabilities: DesktopRuntimeCapabilities;
}

const descriptorCoordinators = new WeakMap<Descriptor, DesktopCoordinatorMode>();

export function withDesktopCoordinator(descriptor: Descriptor, coordinator: DesktopCoordinatorMode): Descriptor {
  const projected = Object.freeze({ ...descriptor });
  descriptorCoordinators.set(projected, coordinator);
  return projected;
}

/** Projects a public `@byok-sdk/runtime` `Descriptor` onto the metadata fields `desktop-bot-app` displays. */
export function desktopRuntimeInfo(descriptor: Descriptor): DesktopRuntimeInfo {
  const selectionModes: ('device-default' | 'adapter-model' | 'subscription' | 'byok' | 'byok-profile')[] = [];
  if (descriptor.id !== 'opencode') selectionModes.push('device-default');
  if (descriptor.id === 'pi' || descriptor.id === 'opencode') selectionModes.push('adapter-model');
  if (descriptor.subscription) selectionModes.push('subscription');
  if (descriptor.providerKey && descriptor.id !== 'pi') selectionModes.push('byok');
  if (descriptor.provider) selectionModes.push('byok-profile');
  const coordinator = descriptorCoordinators.has(descriptor)
    ? descriptorCoordinators.get(descriptor)
    : descriptor.readOnly || descriptor.id === 'claude' || descriptor.id === 'codex' || descriptor.id === 'pi'
      ? 'tools-off'
      : descriptor.id === 'agy'
        ? 'prompt-only'
        : undefined;
  return {
    id: descriptor.id,
    coordinator,
    readerResourceFolders: descriptor.fileScope,
    supportsEffort: descriptor.effort,
    onlyWithoutAsking: descriptor.onlyWithoutAsking,
    selectionModes,
    capabilities: {
      steer: descriptor.steer,
      resume: descriptor.resume,
      mcpToolsets: descriptor.mcpServers,
      toolAuthorizationAuto: descriptor.toolGate,
      images: descriptor.images,
      skills: descriptor.skills,
      preparedLane: descriptor.prepareInput,
      approvalInteractive: descriptor.toolGate,
    },
  };
}
