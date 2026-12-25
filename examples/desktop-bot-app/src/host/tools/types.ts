export interface ToolsConnectParams {
  /** Opaque lookup key and reviewed revision, never a credential. */
  readonly key: string;
  readonly revision: string;
}

/**
 * - `key`: the reviewed local program, whose key custody stores.
 * - `oauth`, `token`, `none`: a server added by address, which signs in through the browser, takes an access token
 *   that custody stores, or needs nothing.
 */
export interface ToolConnection extends ToolsConnectParams {
  readonly kind: 'key' | 'oauth' | 'token' | 'none';
  /** The reviewed local program, or the origin of a server added by address. */
  readonly target: string;
  readonly connected?: boolean;
}

/** Settings › Custom tools: a server's address and a name the person gives it. */
export interface ToolsPrepareAddressParams {
  readonly name: string;
  readonly address: string;
}

/**
 * - `address_invalid`: not https (or http on this computer), or has spaces, a user name, a password or a fragment.
 * - `name_invalid`: not 1–40 letters A to Z, numbers, spaces, dots and hyphens.
 * - `tool_already_added`: this address is already a tool here.
 * - `oauth_unsupported`: the server's OAuth needs a pre-registered client.
 * - `transport_unsupported`: not a Streamable HTTP MCP server (for example SSE only).
 */
export type ToolsPrepareAddressRefusal = 'busy' | 'address_invalid' | 'name_invalid' | 'tool_id_taken' | 'tool_already_added'
  | 'oauth_unsupported' | 'transport_unsupported' | 'unreachable';

export type ToolsPrepareAddressResult =
  | { readonly ok: true; readonly connection: ToolConnection }
  | { readonly ok: false; readonly code: ToolsPrepareAddressRefusal };

/** `token_rejected` and `sign_in_failed` come from a server added by address. */
export type ToolsConnectResult =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly code: string };

/** Where a found tool lives: the person's own Claude or Codex set-up (#2896). */
export type FoundToolSource = 'claude' | 'codex';

/**
 * One skill folder or MCP server found in the person's own AIs.
 * - `importable`: one button adds it to this app.
 * - `added`: this app already has it (same folder, or same id with the same program).
 * - `needs_key`: a local program needing a key. Only a reviewed connection can be added.
 * - `remote`: an HTTP server. One with a plain `address` can be added by that address in Settings › Custom tools.
 * - `needs_program`: a local server whose program (`npx`, `uvx`, …) is not on this computer's `PATH`.
 * - `unsupported`: anything else (no usable name, switched off, unreadable entry).
 */
export interface FoundTool {
  readonly connection?: ToolConnection;
  /** A `remote` server's address, when its entry has no headers or other settings to carry over. */
  readonly address?: string;
  readonly key: string;
  readonly kind: 'skill' | 'mcp';
  readonly source: FoundToolSource;
  readonly name: string;
  readonly description?: string;
  /** The id it would be saved under; absent when the name has no letters or digits to make one from. */
  readonly id?: string;
  readonly status: 'importable' | 'added' | 'needs_key' | 'remote' | 'needs_program' | 'unsupported';
  /** Skill folder (Host-side only use; the renderer never shows it in main views). */
  readonly path?: string;
  readonly server?: { readonly command: string; readonly args: readonly string[] };
}

export interface ToolsScanView {
  readonly found: readonly FoundTool[];
}

export type ImportOutcome =
  | { readonly key: string; readonly ok: true; readonly id: string }
  | { readonly key: string; readonly ok: false; readonly code: string; readonly message: string };

export interface ToolsImportParams {
  /** The `key`s to import, from the last `tools.scan`; at most 128. */
  readonly keys: readonly string[];
}

export interface ToolsImportResult {
  readonly results: readonly ImportOutcome[];
  readonly found: readonly FoundTool[];
}

/** The shelves of the Tools catalog (#2896), shown as category chips. */
export type CatalogCategory = 'docs' | 'data' | 'design' | 'web' | 'finance' | 'writing' | 'calendar' | 'chat' | 'code';

/** Who made a catalog entry: Anthropic's or Google's open skills, or this app's own. */
export type CatalogPublisher = 'anthropic' | 'google' | 'app';

/** A program a catalog skill runs from `PATH`; the renderer names each one. */
export type CatalogProgram = 'python3' | 'node' | 'soffice' | 'pandoc' | 'pdftoppm';

/** Something a catalog skill needs that this computer does not have: a program, or a Python package by install name. */
export type CatalogMissing =
  | { readonly kind: 'program'; readonly name: CatalogProgram }
  | { readonly kind: 'python'; readonly name: string };

export type CatalogInstallKind = 'files' | 'libreoffice';

export interface CatalogInstallItem {
  readonly kind: CatalogInstallKind;
  readonly bytes: number;
}

export interface CatalogInstallPlan {
  readonly items: readonly CatalogInstallItem[];
  readonly supported: boolean;
}

export type CatalogInstallErrorCode = 'network' | 'checksum' | 'disk_full' | 'unsupported_platform' | 'cancelled' | 'install_failed';

export interface CatalogInstallProgress {
  readonly state: 'queued' | 'downloading' | 'installing' | 'failed';
  /** What the running step installs; absent while queued and while the skill itself is being added. */
  readonly kind?: CatalogInstallKind;
  readonly step: number;
  readonly steps: number;
  readonly fraction?: number;
  readonly error?: CatalogInstallErrorCode;
}

/**
 * One entry of the Tools catalog that this repository maintains (`src/host/tools/catalog.ts`). Titles and descriptions
 * live in the renderer's locale files under `tools.catalog.item.<id>.*`.
 * - `added`: this app has the skill from this entry.
 * - `addable`: one button downloads it (checked against the catalog) and adds it.
 * - `needs_program`: this computer lacks something the skill runs (`missing`); `install` describes what the Host can do.
 */
export interface CatalogEntryView {
  /** The previously approved program changed or disappeared. Remove its toolset before installing a replacement. */
  readonly connectionChanged?: boolean;
  readonly connection?: ToolConnection;
  /** A `remote` shortcut's address, which Settings › Custom tools adds like a typed one. */
  readonly address?: string;
  readonly id: string;
  readonly kind: 'skill' | 'mcp';
  readonly category: CatalogCategory;
  readonly publisher: CatalogPublisher;
  /** Its publisher is who it says: an official source this repository pins by content. */
  readonly verified: boolean;
  /** On the 精选 shelf. */
  readonly featured: boolean;
  /** When the catalog took it in (YYYY-MM-DD); 新上架 lists the ones from the last 30 days. */
  readonly addedOn: string;
  readonly status: 'added' | 'addable' | 'needs_program' | 'remote' | 'needs_key';
  /** What this computer still lacks for the skill; empty unless `needs_program`. */
  readonly missing: readonly CatalogMissing[];
  readonly install?: CatalogInstallPlan;
  readonly progress?: CatalogInstallProgress;
}

export interface ToolsCatalogView {
  readonly entries: readonly CatalogEntryView[];
}

export interface ToolsAddParams {
  /** A catalog entry's `id`. */
  readonly id: string;
}

export type ToolsAddResult =
  | { readonly ok: true; readonly id: string; readonly entries: readonly CatalogEntryView[] }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly entries: readonly CatalogEntryView[] };
