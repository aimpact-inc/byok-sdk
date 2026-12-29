## Skill packs from the Host removed (#3503)

A Host can no longer publish skills to a device. An Agent's skills come only from the local library, `DaemonConfig.skills`, whose entries are `{ path }`. There is no compatibility alias.

The packages below are the ones of 0.57.

- **Removed configuration:** the `{ pack }` form of a `DaemonConfig.skills` entry, `storage.skillPackDataDirs` and the retention class `skill-pack-old` in `storage.retention.ttlMs`. The status class `skill-pack-current` is gone too.
- **Removed from `@byok-sdk/client`:** `installSkillPacks`, `skillPacksRoot`, `SkillPackInstallError`, their types and `SKILL_PACK*` constants, `SkillRegistryOptions` (the second argument of `new SkillRegistry`), `SkillRegistry.pinnedPackDirectories()`, `packVersion`, `packStoreRoot`, the `sourceKind` value `pack`, and the `SkillRegistryError` codes `pack_not_installed` and `pack_corrupt`.
- **Removed from the Host packages:** the capability `skills.pack`, the routes `GET /byok/skill-packs` and `GET /byok/skill-packs/:name/files/:path`, the `skillPacks` and `skillPackPageLimit` options, `includeSkillPacks`, `CoreStores.skillPacks`, `SkillPackStore`, `InMemorySkillPackStore`, `PostgresSkillPackStore`, and the manifest checks of `@byok-sdk/core`. The rules for a local skill folder stay in the device. `isSkillPackPathSafe` and the limits `SKILL_PACK_FILE_MAX_BYTES`, `SKILL_PACK_MAX_BYTES` and `SKILL_PACK_MAX_FILES` are in `@byok-sdk/device`; `checkSkillPackFileContent` and `skillPackContentHashInput` are not public any more. An unchanged local skill keeps its `contentHash`.
- **Host steps:**
  1. Copy each skill you still need into a folder on the device and register it as `{ path }`. While `skills.<id>.pack`, `storage.skillPackDataDirs` or `storage.retention.ttlMs.skill-pack-old` is in the configuration, the config file and `createDaemon` are refused with the issue `unknown_field` at that path.
  2. If your Host stores its own skill library, move a stored `{ pack }` entry before the new version reads it. `new SkillRegistry({ <id>: { pack } })` throws `SkillRegistryError` with code `invalid_config`.
  3. Delete calls of `installSkillPacks` and the code that publishes skills. Remove `skills.pack` from a capability declaration that you write by hand: nothing refuses the name now, but no route serves it.
  4. Delete branches on `pack_not_installed` and `pack_corrupt`.
  5. Delete `<storeDir>/skill-packs` and the `skill-packs` folder in each directory of your old `storage.skillPackDataDirs` if you want the space back. The SDK does not read, clean or delete them. The bytes below `<storeDir>` count as `store-authority` in the storage status; the other folders are no longer measured.
  6. The packs in the database of the Host stay there. The new Host has a new database without these tables, see "New databases for a Host". Export a pack that you still need first.
  7. It works when `byok-agent config check` takes the configuration and a task of the Agent can use the skill.
