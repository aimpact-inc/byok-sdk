import type { HostLayout } from './daemon/host-layout.js';
import type { SdkHelperHostConfig } from './sdk-reserved-helper-host.js';
import type { HostMcpToolRule } from './tool-authorization.js';
import type { HostReservedToolsetConfig } from './types.js';

export interface ProductReservedToolsetSpec {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly config: HostReservedToolsetConfig;
  readonly attachment: 'all_bots' | 'selectable';
  readonly defaultSelected?: boolean;
  readonly allowWithoutAsking?: boolean;
}

/** Declared by the embedding Host, independently of the permission to invoke a tool. */
export interface SnapshotSource {
  readonly toolsetId: string;
  readonly server: string;
  readonly tool: string;
}

/** SDK-owned Host composition extension fields that a standalone product extension can supply. */
export interface HostCompositionExtensions {
  readonly productToolsets?: readonly ProductReservedToolsetSpec[];
  readonly snapshotSources?: readonly SnapshotSource[];
  readonly mcpToolRules?: readonly HostMcpToolRule[];
}

export interface HostExtensionContext {
  readonly productId: string;
  readonly productName: string;
  readonly releaseVersion: string;
  readonly layout: HostLayout;
  readonly helperHost: SdkHelperHostConfig & { readonly executable: string };
  readonly assetRoot: string;
  readonly nativeAssetRoot: string | undefined;
}

export interface HostArgvRoleContext extends HostExtensionContext {
  readonly args: readonly string[];
}

export type DesktopHostExtensions<
  TComposition extends HostCompositionExtensions = HostCompositionExtensions,
> = TComposition & {
  /** Handles custom re-entered argv commands after built-in Host roles; return an exit code to claim the command, or `undefined` to decline. */
  readonly runArgvRole?: (context: HostArgvRoleContext) => number | undefined | Promise<number | undefined>;
  /** Builds Host composition extensions from the resolved runtime context; mutually exclusive with static composition fields. */
  readonly createExtensions?: (context: HostExtensionContext) => TComposition | Promise<TComposition>;
};
