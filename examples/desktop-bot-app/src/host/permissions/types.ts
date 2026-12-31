import type { ProductReservedToolsetSpec } from '@byok-sdk/device';
export type { ProductReservedToolsetSpec } from '@byok-sdk/device';

/** The owner's per-tool decision (ADR-058 D1 as revised by #2856): run, ask each time, or never. */
export type ToolDecision = 'allow' | 'ask' | 'deny';

/** One Host-known MCP tool on Settings › Permissions: what it touches, its default, and the decision in force. */
export interface HostToolView {
  readonly server: string;
  readonly tool: string;
  /** `browser` / `desktop` are the effects drivers; `product` a product toolset, `connected` one from the Tools library. */
  readonly family: 'browser' | 'desktop' | 'product' | 'connected';
  readonly toolsetId: string;
  /** Absent for a `connected` tool: the Host does not know what it touches. */
  readonly access?: 'read' | 'write' | 'high-risk';
  /** From the tool's classification: effects tools run (their runner owns first-use grants), product reads per spec. */
  readonly defaultDecision: ToolDecision;
  readonly decision: ToolDecision;
}


export interface LockedToolsetView {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly source: 'product';
  readonly locked: true;
  readonly readOnly: true;
  readonly attachment: ProductReservedToolsetSpec['attachment'];
  readonly servers: readonly { name: string; transport: 'stdio' | 'http'; approveTools: readonly string[] }[];
}

/** Whether the owner lets the Bots' agents run without asking (`DeviceEngineOptions.runWithoutAsking`). `unasked` counts as off. */
export type RunWithoutAsking = 'unasked' | 'off' | 'on';

export interface PermissionRulesView {
  readonly revision: number;
  readonly productToolsets: readonly LockedToolsetView[];
  /** Every Host-known MCP tool with its default and the owner's decision. */
  readonly tools: readonly HostToolView[];
}

/** Sets one tool's decision; `null` puts it back to its default. */
export interface SetToolDecisionParams {
  readonly expectedRevision: number;
  readonly server: string;
  readonly tool: string;
  readonly decision: ToolDecision | null;
}

export type PermissionMutationResult =
  | { readonly ok: true; readonly view: PermissionRulesView }
  | { readonly ok: false; readonly code: 'permission_revision_conflict' | 'permission_store_failed' | 'permission_tool_unknown';
    readonly message: string };
