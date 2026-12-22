/**
 * The installed-plugin record (#3411): what the person approved for each plugin, kept beside the snapshot store. Each
 * plugin keeps three separate records (PRD §6.2 step 4): the install approval, the Bot selection and the write
 * confirmations. The file also keeps every write whose outcome is not known yet, so a restart never forgets one, and
 * the Creator drafts whose first install the metrics counted.
 *
 * Writes go through a temporary file and a rename. A file that does not match the schema is refused as damaged: the
 * caller logs it and runs without plugins, and nothing here ever replaces it with an empty record.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PLUGIN_TRUST_DOMAINS } from '@byok-sdk/protocol/plugin-manifest';
import { z } from 'zod';
import { writeJsonAtomically } from '../settings/atomic-json.ts';

export const installedPluginsFile = (hostStorageRoot: string): string => path.join(hostStorageRoot, 'host', 'plugins', 'installed.json');

export class InstalledPluginsDamagedError extends Error {
  constructor(file: string, detail: string, cause?: unknown) {
    super(`Installed plugins file ${file} is damaged: ${detail}`, { cause });
    this.name = 'InstalledPluginsDamagedError';
  }
}

const id = z.string().min(1).max(256);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const ids = z.array(id).max(256);
const time = z.number().int().nonnegative();

const source = z.discriminatedUnion('kind', [
  /** A folder the person chose: installed as `local-creator`. */
  z.strictObject({ kind: z.literal('folder'), path: z.string().min(1).max(4096).refine(value => path.isAbsolute(value)) }),
  /** One of the plugins this app ships, by its folder name. */
  z.strictObject({ kind: z.literal('bundled'), name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u) }),
  /**
   * A Creator draft (#3412), installed as `local-creator`, by the lineage the Host gave it. Only a later draft of the
   * same lineage updates it; its files come from that draft's offer, not from a folder.
   */
  z.strictObject({ kind: z.literal('creator'), lineageId: z.uuid() }),
]);

const installed = z.strictObject({
  source,
  trustDomain: z.enum(PLUGIN_TRUST_DOMAINS),
  /** The Profile order: a higher number wins a slot trigger. */
  priority: z.number().int().min(0),
  /** The snapshot the person approved, and the access it asks for. `name` lists it when its files cannot be read. */
  snapshot: z.strictObject({
    name: z.string().min(1).max(256),
    contentDigest: digest,
    capabilityDigest: digest,
    version: z.string().min(1).max(64),
    authorKey: z.string().min(1).max(256).optional(),
  }),
  /** The install approval. Absent once the person revoked it: the plugin stays listed, off, until approved again. */
  approval: z.strictObject({
    /** Changes on every approval, so a revoked connection never opens again. */
    revision: z.string().min(1).max(128),
    approvedAt: time,
    networkHosts: z.array(z.string().min(1).max(253)).max(64),
    secretRefsByToolset: z.record(id, ids),
    slotIds: ids,
  }).optional(),
  /** The Bot selection: which Bots may call each of the plugin's toolsets, by its local toolset ID. */
  bots: z.record(id, ids),
  /**
   * The OS store entries of every key this install has used (`pluginSecretName`), names only. Not part of the approval:
   * they outlive a revocation, damaged files and an update to another origin, so removing the plugin's data finds them all.
   */
  keyEntries: z.array(digest).max(1024),
  /** The write confirmations, by `pluginOperationReviewKey`: the person accepted that this write asks each time. */
  writeConfirmations: z.record(digest, z.strictObject({ operationId: id, confirmedAt: time })),
});

/** How many Creator drafts keep their first install; a draft past it installs as usual but is not counted. */
export const CREATOR_INSTALLS_MAX = 10_000;

const write = z.strictObject({
  action: id,
  pluginId: id,
  connectionId: digest,
  toolsetId: id,
  tool: id,
  recovery: z.enum(['confirm', 'read-back']),
  idempotencyKeyField: id.optional(),
  readback: z.strictObject({ operationId: id, tool: id }).optional(),
});

const attempt = z.strictObject({
  id: z.uuid(),
  pluginId: id,
  /** The write's title as its card showed it. */
  title: z.string().min(1).max(256),
  write,
  /** Only the idempotency key of the write's arguments: enough to read it back, nothing more is kept. */
  key: z.record(id, z.union([z.string(), z.number(), z.boolean()])).optional(),
  startedAt: time,
  /**
   * `sent`: on its way, recorded before dispatch. `unknown`: it ended without an answer. `answered`: the service's
   * read-back answered, in `answer`, for the person to read. A write is never sent again from here.
   */
  state: z.enum(['sent', 'unknown', 'answered']),
  answer: z.string().max(4000).optional(),
  checkedAt: time.optional(),
});

const file = z.strictObject({
  schemaVersion: z.literal(1),
  plugins: z.record(id, installed),
  writes: z.array(attempt).max(1000),
  /**
   * The Creator drafts whose first install was counted (#3412), by lineage: when the person first installed each, and
   * whether the 7-day check of the counts-only metrics has run. Kept when the plugin is removed, so the same draft
   * installed again is not another first install.
   */
  creatorInstalls: z.record(z.uuid(), z.strictObject({ installedAt: time, checked: z.boolean() }))
    .refine(installs => Object.keys(installs).length <= CREATOR_INSTALLS_MAX, `at most ${CREATOR_INSTALLS_MAX} Creator installs`),
});

export type InstalledPluginsFile = z.infer<typeof file>;
export type InstalledPlugin = z.infer<typeof installed>;
export type InstalledPluginSource = z.infer<typeof source>;
export type PluginInstallApproval = NonNullable<InstalledPlugin['approval']>;
export type PluginWriteAttempt = z.infer<typeof attempt>;

export const EMPTY_INSTALLED_PLUGINS: InstalledPluginsFile = Object.freeze({ schemaVersion: 1, plugins: {}, writes: [], creatorInstalls: {} });

function parse(target: string, text: string): InstalledPluginsFile {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new InstalledPluginsDamagedError(target, 'not JSON', error);
  }
  const parsed = file.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new InstalledPluginsDamagedError(target, `${issue?.path.join('/') || '/'}: ${issue?.message ?? 'invalid'}`, parsed.error);
  }
  return parsed.data;
}

export function installedPluginsStore(target: string) {
  return {
    file: target,
    /** The saved record, or an empty one when none was saved yet. Throws {@link InstalledPluginsDamagedError}. */
    async read(): Promise<InstalledPluginsFile> {
      let text: string;
      try {
        text = await readFile(target, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY_INSTALLED_PLUGINS;
        throw error;
      }
      return parse(target, text);
    },
    /** Checks the record against the schema before it replaces the file, so a bad write never damages it. */
    async write(next: InstalledPluginsFile): Promise<void> {
      await writeJsonAtomically(target, file.parse(next));
    },
  };
}

export type InstalledPluginsStore = ReturnType<typeof installedPluginsStore>;
