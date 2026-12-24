## Skill packs from the Host removed (#3503)

A Host can no longer publish skills to a device. An Agent's skills come only from the local library, `DaemonConfig.skills`, whose entries are `{ path }`. There is no compatibility alias.

- **Removed configuration:** the `{ pack }` form of a `DaemonConfig.skills` entry, `storage.skillPackDataDirs` and the retention class `skill-pack-old` in `storage.retention.ttlMs`. The status class `skill-pack-current` is gone too.
- **Removed from `@byok-sdk/client`:** `installSkillPacks`, `skillPacksRoot`, `SkillPackInstallError`, their types and `SKILL_PACK*` constants, `SkillRegistryOptions` (the second argument of `new SkillRegistry`), `SkillRegistry.pinnedPackDirectories()`, `packVersion`, `packStoreRoot`, the `sourceKind` value `pack`, and the `SkillRegistryError` codes `pack_not_installed` and `pack_corrupt`.
- **Removed from the Host packages:** the capability `skills.pack`, the routes `GET /byok/skill-packs` and `GET /byok/skill-packs/:name/files/:path`, the `skillPacks` and `skillPackPageLimit` options, `includeSkillPacks`, `CoreStores.skillPacks`, `SkillPackStore`, `InMemorySkillPackStore`, `PostgresSkillPackStore`, and the manifest checks of `@byok-sdk/core`. The rules for a local skill folder stay: `parseLocalSkillEntry`, `isSkillPackPathSafe`, `checkSkillPackFileContent`, `skillPackContentHashInput` and the `SKILL_PACK_*` limits. An unchanged local skill keeps its `contentHash`.
- **Host steps:**
  1. Copy each skill you still need into a folder on the device and register it as `{ path }`. While `skills.<id>.pack`, `storage.skillPackDataDirs` or `storage.retention.ttlMs.skill-pack-old` is in the configuration, the config file and `createDaemon` are refused with the issue `unknown_field` at that path.
  2. If your Host stores its own skill library, move a stored `{ pack }` entry before the new version reads it. `new SkillRegistry({ <id>: { pack } })` throws `SkillRegistryError` with code `invalid_config`.
  3. Delete calls of `installSkillPacks`, the `skillPacks` port and `skills.pack` from your capability declaration. An implementation of `CoreStores` has no `skillPacks` member.
  4. Delete branches on `pack_not_installed` and `pack_corrupt`.
  5. Delete `<storeDir>/skill-packs` on a device if you want the space back. The SDK does not read, clean or delete it. Its bytes count as `store-authority` in the storage status.
  6. No SQL is needed. The tables `skill_pack` and `skill_pack_file` stay, and erasing a tenant still clears them.
