## Desktop local data profiles (BYOK_PROFILE)

`examples/desktop-bot-app` adds `BYOK_PROFILE=<name>` (#3262). A named profile gives a development or test build its own Host data folder, SDK store, device enrollment and OS credential prefix. Without the variable, every path and credential entry is unchanged, so installed apps keep their data and need no migration.

- **Host steps:** fork code that calls `platformSecretStore` (`src/host/keys/secret-store.ts`) must pass `secretServicePrefix`, now a required option. Pass `hostIdentity(brand).secretServicePrefix` from `src/host/identity.ts`; for the default profile it is `undefined`, which keeps the SDK default prefix.
- Run a test build beside the installed app with `BYOK_PROFILE=<name> bun run dev`, as described in `examples/desktop-bot-app/FORKING.md` ("Test builds beside the installed app").
