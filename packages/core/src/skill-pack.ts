/**
 * Skill packs: declarative content a SaaS deployment distributes to a paired
 * device (plan `skill-pack-delivery-channel`, Phase 1).
 *
 * A pack is an `agentskills.io`-shaped `SKILL.md` plus its static companion
 * files. That is the WHOLE of it, and the narrowness is the design:
 *
 * 1. **No executable surface, by schema.** {@link SkillPackManifestSchema} is a
 *    `strictObject`, so an unknown key is a rejection rather than a field
 *    someone's tooling might later start honoring, and
 *    {@link SKILL_PACK_FORBIDDEN_FIELDS} names the specific ones — `exec`,
 *    `env`, `credential`, `hooks`, `allowed-tools` — that get their own
 *    rejection message. The credential-isolation rule this SDK is built around
 *    (§9.1) cannot be enforced downstream if the manifest can carry a command
 *    to run or an environment to run it in, so it is enforced here, once.
 *    A local skill folder may hold three more fields, which never reach a
 *    runtime: see {@link parseLocalSkillEntry}.
 * 2. **Every declared limit has an evaluation point in this file.** A size cap
 *    that nothing measures, a path rule that nothing checks, and a content hash
 *    that nothing verifies are the same failure: a security claim with no
 *    enforcement behind it. {@link checkSkillPackManifest} evaluates the
 *    manifest-level limits and {@link checkSkillPackFileContent} evaluates the
 *    byte-level ones, both returning a named rejection instead of a boolean, so
 *    a caller can say which limit fired.
 * 3. **Hashing lives outside core.** Core has no `node:` import and no crypto
 *    (the same rule `blob.ts` and `attestation.ts` follow), so this module owns
 *    the canonical bytes a hash is taken over ({@link skillPackContentHashInput})
 *    and the comparison, never the digest itself. The installer supplies what it
 *    observed; core decides whether that is acceptable.
 *
 * Distribution is hosted HTTP (`@byok-sdk/cloud`'s `GET /byok/skill-packs`),
 * declared through ADR-010 as `skills.pack`. Nothing here touches the frozen v1
 * wire envelope, and there is deliberately no new message type: a pack is
 * content a device PULLS after reading a declaration, not a message a server
 * pushes into a task stream.
 */
import { z } from 'zod';
import { CONTENT_HASH_PATTERN, contentHash, type ContentHash } from './blob.js';
import { ByokCoreError } from './errors.js';
import {
  SKILL_PACK_DESCRIPTION_MAX_LENGTH,
  SKILL_PACK_ENTRY_PATH,
  SKILL_PACK_FILE_MAX_BYTES,
  SKILL_PACK_FILE_PATH_MAX_LENGTH,
  SKILL_PACK_FILE_PATH_PATTERN,
  SKILL_PACK_MANIFEST_SCHEMA_ID,
  SKILL_PACK_MAX_BYTES,
  SKILL_PACK_MAX_FILES,
  SKILL_PACK_NAME_MAX_LENGTH,
  SKILL_PACK_NAME_PATTERN,
  isSkillPackPathSafe,
  parseSkillFrontmatter,
  type SkillPackCheck,
} from './local-skill.js';
import type { TenantId } from './tenant.js';

/** `MAJOR.MINOR.PATCH`. A pack version orders two publications of one name; it is not a range language. */
export const SKILL_PACK_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * Manifest keys that must never exist, listed so the prohibition is testable
 * rather than implied.
 *
 * `strictObject` already rejects every unknown key, so this list adds no new
 * authority — it adds a NAMED rejection for the subset that matters: an
 * operator who sees `unrecognized key: "env"` learns nothing about why, and a
 * reviewer reading the schema cannot tell whether the omission was a decision
 * or an oversight. Pinned from both directions by
 * `__tests__/skill-pack.test.ts`.
 */
export const SKILL_PACK_FORBIDDEN_FIELDS = [
  'exec',
  'command',
  'entrypoint',
  'run',
  'script',
  'shell',
  'env',
  'environment',
  'credential',
  'credentials',
  'secret',
  'secrets',
  'token',
  'apiKey',
  'api_key',
  'allowedTools',
  'allowed-tools',
  'hooks',
  'preinstall',
  'postinstall',
] as const;

const ContentHashSchema = z
  .string()
  .regex(CONTENT_HASH_PATTERN)
  .transform((value) => contentHash(value));

/** One file in a pack: where it goes, what it must hash to, and how big it is. */
export const SkillPackFileSchema = z.strictObject({
  path: z.string().min(1).max(SKILL_PACK_FILE_PATH_MAX_LENGTH).regex(SKILL_PACK_FILE_PATH_PATTERN),
  contentHash: ContentHashSchema,
  byteSize: z.number().int().nonnegative().max(SKILL_PACK_FILE_MAX_BYTES),
});

/**
 * The published description of one pack.
 *
 * `contentHash` addresses the manifest AS A WHOLE — see
 * {@link skillPackContentHashInput} — which is what makes an install
 * content-addressed: two publications that differ in any field a device can
 * observe land in two directories, and re-installing an unchanged pack is a
 * no-op rather than a partial overwrite.
 */
export const SkillPackManifestSchema = z.strictObject({
  schema: z.literal(SKILL_PACK_MANIFEST_SCHEMA_ID),
  name: z.string().min(1).max(SKILL_PACK_NAME_MAX_LENGTH).regex(SKILL_PACK_NAME_PATTERN),
  version: z.string().regex(SKILL_PACK_VERSION_PATTERN),
  description: z.string().min(1).max(SKILL_PACK_DESCRIPTION_MAX_LENGTH),
  files: z.array(SkillPackFileSchema).min(1).max(SKILL_PACK_MAX_FILES),
  contentHash: ContentHashSchema,
});

export type SkillPackManifest = z.infer<typeof SkillPackManifestSchema>;

/**
 * Parses a manifest fail-closed.
 *
 * @throws {ByokCoreError} code `skill_pack_manifest_invalid`.
 */
export function parseSkillPackManifest(input: unknown): SkillPackManifest {
  if (typeof input === 'object' && input !== null) {
    const present = SKILL_PACK_FORBIDDEN_FIELDS.filter((field) =>
      Object.prototype.hasOwnProperty.call(input, field),
    );
    if (present.length > 0) {
      throw new ByokCoreError(
        'skill_pack_manifest_invalid',
        `A skill pack manifest carries no executable or credential surface; refusing ${present
          .map((field) => JSON.stringify(field))
          .join(', ')}.`,
      );
    }
  }
  const result = SkillPackManifestSchema.safeParse(input);
  if (!result.success) {
    throw new ByokCoreError(
      'skill_pack_manifest_invalid',
      `Invalid skill pack manifest: ${result.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')}`,
      { cause: result.error },
    );
  }
  return result.data;
}

/**
 * The manifest-level limits, evaluated.
 *
 * Runs over a manifest that has already parsed, so the per-field caps zod owns
 * are not re-litigated here. What is left is everything zod cannot see: the
 * relationships BETWEEN files (a duplicate path, a missing entry file, a total
 * that clears every per-file cap and still blows the pack cap).
 */
export function checkSkillPackManifest(manifest: SkillPackManifest): SkillPackCheck {
  if (manifest.files.length > SKILL_PACK_MAX_FILES) {
    return {
      ok: false,
      reason: 'file-count-over-cap',
      detail: `${manifest.files.length} files exceeds the ${SKILL_PACK_MAX_FILES} file limit.`,
    };
  }

  const seen = new Set<string>();
  let bytes = 0;
  for (const file of manifest.files) {
    if (!isSkillPackPathSafe(file.path)) {
      return { ok: false, reason: 'path-unsafe', detail: `${JSON.stringify(file.path)} is not a safe relative path.` };
    }
    if (seen.has(file.path)) {
      return { ok: false, reason: 'duplicate-path', detail: `${JSON.stringify(file.path)} is declared twice.` };
    }
    seen.add(file.path);
    if (file.byteSize > SKILL_PACK_FILE_MAX_BYTES) {
      return {
        ok: false,
        reason: 'file-over-cap',
        detail: `${JSON.stringify(file.path)} declares ${file.byteSize} bytes, over the ${SKILL_PACK_FILE_MAX_BYTES} byte per-file limit.`,
      };
    }
    bytes += file.byteSize;
  }

  if (!seen.has(SKILL_PACK_ENTRY_PATH)) {
    return {
      ok: false,
      reason: 'entry-missing',
      detail: `A skill pack must carry ${SKILL_PACK_ENTRY_PATH}.`,
    };
  }
  if (bytes > SKILL_PACK_MAX_BYTES) {
    return {
      ok: false,
      reason: 'pack-over-cap',
      detail: `${bytes} declared bytes exceeds the ${SKILL_PACK_MAX_BYTES} byte pack limit.`,
    };
  }
  return { ok: true, bytes };
}

/**
 * The entry file's own declaration must agree with the manifest's.
 *
 * Two authorities naming the same pack is not a redundancy to tolerate — a
 * device that installed under one name and handed the runtime a skill calling
 * itself another would be projecting content nobody asked for.
 */
export function checkSkillPackEntry(manifest: SkillPackManifest, entryText: string): SkillPackCheck {
  const frontmatter = parseSkillFrontmatter(entryText);
  if (frontmatter.name !== manifest.name) {
    return {
      ok: false,
      reason: 'name-mismatch',
      detail: `${SKILL_PACK_ENTRY_PATH} declares ${JSON.stringify(frontmatter.name)} but the manifest declares ${JSON.stringify(manifest.name)}.`,
    };
  }
  return { ok: true, bytes: new TextEncoder().encode(entryText).length };
}

/** One file's bytes, as the distribution surface hands them over. */
export interface SkillPackFileContent {
  readonly path: string;
  readonly contentHash: ContentHash;
  readonly byteSize: number;
  /** UTF-8 text. A pack carries Markdown, YAML and static text assets — never binaries, never archives. */
  readonly content: string;
}

/** What a publisher hands the store: the validated manifest plus the bytes it addresses. */
export interface SkillPackPublishInput {
  readonly manifest: SkillPackManifest;
  readonly files: readonly { readonly path: string; readonly content: string }[];
}

export interface SkillPackListQuery {
  readonly limit?: number;
}

/**
 * Skill pack port. Tenant-first, async, content plus manifest.
 *
 * Registered in `ports-contract.ts` as a core PORT, and deliberately not (yet)
 * a member of `CoreStores`: a composition contract that named it would oblige
 * every existing composition to implement it in the same slice, and the
 * Postgres implementation is Phase 2 of this plan. See `ports-contract.ts` for
 * the full note on that split.
 *
 * Raises: `skill_pack_manifest_invalid` (a publish whose bytes disagree with
 * the manifest it was handed).
 */
export interface SkillPackStore {
  /** Idempotent per (tenant, name, contentHash). Publishing a changed pack under the same name replaces it. */
  publish(tenant: TenantId, input: SkillPackPublishInput): Promise<SkillPackManifest>;
  get(tenant: TenantId, name: string): Promise<SkillPackManifest | undefined>;
  list(tenant: TenantId, query: SkillPackListQuery): Promise<readonly SkillPackManifest[]>;
  readFile(tenant: TenantId, name: string, path: string): Promise<SkillPackFileContent | undefined>;
}
