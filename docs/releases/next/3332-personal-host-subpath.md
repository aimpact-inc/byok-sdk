## Personal Host subpath export

`@byok-sdk/bot-collaboration` publishes `@byok-sdk/bot-collaboration/personal-host` for headless Personal Host composition:

- `openPersonalHost`, `PersonalHost`, `PersonalHostOptions`, `PersonalHostBotContext`, `PersonalHostPaths`, `PersonalHostPairingError`, `personalHostPaths`, `personalHostLedgerTenant`
- `filePortStore(file, damaged?)` with atomic temp-file + `sync` + hard-link + directory-sync publishing and an optional custom error factory (`PersonalHostOptions.portFileError`)
- `daemonRuntimeAccess` and `lateServerConsumers`

No Host action is required. Existing `@byok-sdk/bot-collaboration` entries are unchanged. Hosts that previously duplicated `filePortStore`, `daemonRuntimeAccess`, `lateServerConsumers`, or the `product:<productId>` K8 ledger tenant helper can import them directly from `@byok-sdk/bot-collaboration/personal-host`.
