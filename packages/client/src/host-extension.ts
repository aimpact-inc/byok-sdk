import type { HostLayout } from './daemon/host-layout.js';
import type { SdkHelperHostConfig } from './sdk-reserved-helper-host.js';
import type { HostReservedToolsetConfig } from './types.js';

/** Runtime facts a Host passes to its product extension once its layout and SDK hosting are resolved. */
export interface HostExtensionContext {
  readonly productId: string;
  readonly productName: string;
  readonly releaseVersion: string;
  /** `resolveHostLayout` output for this product. */
  readonly layout: HostLayout;
  /** `bundledSdkHelperHost` output: re-enter `executable` (with `entry`, when set) to run a product argv role. */
  readonly helperHost: SdkHelperHostConfig & { readonly executable: string };
  readonly assetRoot: string;
  readonly nativeAssetRoot: string | undefined;
}

/** {@link HostExtensionContext} for a re-entered process, with the argv after the executable and entry. */
export interface HostArgvRoleContext extends HostExtensionContext {
  readonly args: readonly string[];
}

/** A product-owned Host-reserved toolset that the owner can see but not edit. */
export interface ProductReservedToolsetSpec {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly config: HostReservedToolsetConfig;
  /** `all_bots` attaches to every Bot; `selectable` lets the owner pick it per Bot. */
  readonly attachment: 'all_bots' | 'selectable';
  /** Selects a `selectable` toolset by default. */
  readonly defaultSelected?: boolean;
  /** Defaults each `approveTools` read to `allow` instead of `ask`; the owner can still change it. */
  readonly allowWithoutAsking?: boolean;
}

/** One MCP tool whose results may back a verified card; declared by the Host, independently of permission to call it. */
export interface SnapshotSource {
  readonly toolsetId: string;
  readonly server: string;
  readonly tool: string;
}
