/**
 * Pure cross-Bot ContextPack resource & capability pruning rules.
 *
 * A Bot's local `fileScope` paths and connector/plugin secret states are Host-private and must never cross
 * into another Bot's ContextPack. Only two explicit cross-Bot projection policies exist:
 * - `'omit'` (default): omit peer resources and confirmable actions entirely.
 * - `'name-only'`: emit only `{ name, kind }` for peer resources and action names for confirmable actions,
 *   unconditionally stripping `id`, `path`, `access`, `available`, and all `secrets` / secret states.
 */
export const CROSS_BOT_RESOURCE_POLICIES = Object.freeze(['omit', 'name-only'] as const);
export type CrossBotResourcePolicy = (typeof CROSS_BOT_RESOURCE_POLICIES)[number];
export const DEFAULT_CROSS_BOT_RESOURCE_POLICY: CrossBotResourcePolicy = 'omit';

/**
 * Validates a cross-Bot resource policy. Fails closed on any value outside `'omit' | 'name-only'`
 * (no `'include'` escape hatch and no compatibility aliases).
 */
export function assertCrossBotResourcePolicy(value: unknown): CrossBotResourcePolicy {
  if (value === 'omit' || value === 'name-only') return value;
  throw new Error(`Invalid cross-Bot resource policy: ${String(value)}. Expected 'omit' or 'name-only'.`);
}

/** One Host-described resource attached to a Bot's workspace. */
export interface ContextBotResource {
  readonly id: string;
  readonly name: string;
  readonly kind: 'folder' | 'file';
  /** Host-local canonical path; never projected into ContextPack roster entries. */
  readonly path?: string;
  readonly access?: 'read' | 'write';
  readonly available?: boolean;
}

/** Optional workspace capability descriptor carried on a `ContextBot`. */
export interface ContextBotWorkspace {
  readonly resources?: readonly ContextBotResource[];
  readonly confirmableActions?: readonly string[];
  /** Connector/plugin secret presence states; never projected into ContextPack roster entries. */
  readonly secrets?: Readonly<Record<string, string>>;
}

/** Peer resource projection under `'name-only'`: strictly name and kind, no paths or status metadata. */
export interface PeerResourceSummary {
  readonly name: string;
  readonly kind: 'folder' | 'file';
}

/** Own resource projection in the roster: strips Host-local `path` while keeping safe metadata. */
export interface SelfResourceSummary {
  readonly id: string;
  readonly name: string;
  readonly kind: 'folder' | 'file';
  readonly access?: 'read' | 'write';
  readonly available?: boolean;
}

/** The Bot fields `projectRosterEntry` reads. */
export interface RosterBotInput {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly mainBot: boolean;
  readonly workspace?: ContextBotWorkspace;
}

/** One ContextPack `roster` entry projected for a specific Turn's `selfBotId`. */
export interface RosterEntry {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly mainBot: boolean;
  readonly resources?: readonly (PeerResourceSummary | SelfResourceSummary)[];
  readonly confirmableActions?: readonly string[];
}

/**
 * Projects a peer Bot's resources under an explicit `CrossBotResourcePolicy`.
 * - `'omit'`: returns `undefined`.
 * - `'name-only'`: returns `{ name, kind }` entries (or `undefined` when empty), stripping `id`, `path`,
 *   `access`, and `available`.
 */
export function projectPeerResources(
  resources: readonly ContextBotResource[] | undefined,
  policy: CrossBotResourcePolicy = DEFAULT_CROSS_BOT_RESOURCE_POLICY,
): readonly PeerResourceSummary[] | undefined {
  const checked = assertCrossBotResourcePolicy(policy);
  if (checked === 'omit' || !resources || resources.length === 0) return undefined;
  return resources.map(resource => ({ name: resource.name, kind: resource.kind }));
}

function projectOwnResources(resources: readonly ContextBotResource[] | undefined): readonly SelfResourceSummary[] | undefined {
  if (!resources || resources.length === 0) return undefined;
  return resources.map(resource => ({
    id: resource.id,
    name: resource.name,
    kind: resource.kind,
    ...(resource.access === undefined ? {} : { access: resource.access }),
    ...(resource.available === undefined ? {} : { available: resource.available }),
  }));
}

/**
 * Single-source pure projector for one ContextPack `roster` entry.
 * Preserves the exact `{ id, name, role, mainBot }` shape when `bot.workspace` is absent.
 * Never emits `path` or `secrets` for any Bot, and enforces `policy` (`'omit' | 'name-only'`) for non-self Bots.
 */
export function projectRosterEntry(
  bot: RosterBotInput,
  selfBotId: string,
  policy: CrossBotResourcePolicy = DEFAULT_CROSS_BOT_RESOURCE_POLICY,
): RosterEntry {
  const checked = assertCrossBotResourcePolicy(policy);
  const base: RosterEntry = { id: bot.id, name: bot.name, role: bot.role, mainBot: bot.mainBot };
  const workspace = bot.workspace;
  if (!workspace) return base;
  if (bot.id === selfBotId) {
    const resources = projectOwnResources(workspace.resources);
    const confirmableActions = workspace.confirmableActions?.length ? [...workspace.confirmableActions] : undefined;
    return {
      ...base,
      ...(resources ? { resources } : {}),
      ...(confirmableActions ? { confirmableActions } : {}),
    };
  }
  if (checked === 'omit') return base;
  const resources = projectPeerResources(workspace.resources, checked);
  const confirmableActions = workspace.confirmableActions?.length ? [...workspace.confirmableActions] : undefined;
  return {
    ...base,
    ...(resources ? { resources } : {}),
    ...(confirmableActions ? { confirmableActions } : {}),
  };
}
