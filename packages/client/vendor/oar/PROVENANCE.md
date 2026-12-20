# Vendored OAR Source Provenance

Full-source projection of `@botiverse/oar@0.155.2` from the BYOK fork branch `byok/0.155.2`, rooted at fixed path `packages/client/vendor/oar/`. OAR is not an npm dependency of `@byok-sdk/client`; `tsup` bundles only the reachable bridged runtime closure into `dist/`.

`source-manifest.json` lists every synced file (743 entries, including `LICENSE` and `.github/runtime-versions.json`) with its upstream and vendored SHA-256 hashes. Files carrying BYOK changes (66 deltas, including `shared/byok-host.ts`) carry an explicit `delta` reason; `scripts/ci/oar-sync.mjs` fails closed on any unlisted modification or addition.

## Authoritative release binding

- Upstream repository: `https://github.com/botiverse/oar`
- Upstream tag & peeled commit: `v0.155.2` -> `5322142ab4e51a7ea11bbd2514370d81f2e600da`
- npm package & version: `@botiverse/oar@0.155.2`
- npm registry integrity (SHA-512): `sha512-3pC1IGzbqOC+RGeBR6Rqgcpb5Pbg126IvDw0bUIUXCiPp0r3399j3X/IZWhzNUi35ZJodp4DPvW2X96UTabBKA==`
- npm SLSA provenance attestation: `https://registry.npmjs.org/-/npm/v1/attestations/@botiverse%2foar@0.155.2` (names commit `5322142ab4e51a7ea11bbd2514370d81f2e600da`)
- Fork repository & branch: `https://github.com/Ancienttwo/oar` (`byok/0.155.2`)
- Fork commit: `d42e872203fbd5f1e5826e06cf8cd080297a9f12`
- License: Apache-2.0 (`LICENSE` retained verbatim)

## BYOK thin-seam architecture (`ADR-0051`)

All BYOK process-tree ownership (Win32 Job Object + POSIX process groups), strict explicit environment isolation (zero ambient `process.env` inheritance), fail-closed permissions, and host observation route through one fail-closed seam at `shared/byok-host.ts` (`runWithByokOarHost`):

- **Execution funnel**: `shared/executable/{process,run,isolated,version,resolve,windows-shim}.ts`, `shared/environment.ts`, `shared/login.ts`, and `shared/acp/terminal.ts` fail closed outside `runWithByokOarHost(...)` with zero `cross-spawn`, `which`, or `jsonc-parser` runtime dependencies.
- **Helpers shared with the SDK**: `shared/executable/{process-tree,windows-process-table,query}.ts`, `shared/acp/terminal.ts`, `shared/credential-redactor.ts` and `shared/redact-text.ts` forward to the SDK's modules in `packages/client/src/runtime/`, so every runtime uses one process table, terminal host, deadline and redactor. They import from outside this tree: from commit `93aee210` on, the fork branch compiles only as this projection. Change the SDK module, not the forward.
- **Permission fail-closed**: `shared/acp/client-app.ts` and `shared/stream-json/permission.ts` never auto-allow runtime requests; every permission/app request cancels or stays unanswered unless an explicit host hook answers it.
- **Protocol-aware credential custody & redaction**: `shared/credential-redactor.ts`, `shared/redact-text.ts`, `shared/acp/*`, `shared/stream-json/session.ts`, `runtimes/codex/session.ts`, and `runtimes/dsh/{projection,session}.ts` scrub explicit credentials and secret answers before retention.
- **Runtime behavior invariants**: `fromText` failure marking, 16 MiB separate text retention budget, Codex `beforeOpen`/`afterOpen`/`onServerRequest`/`approvalPolicy` & isolated turn-process cleanup, Claude acknowledged interrupt barrier, Grok `_meta.rules`, OpenCode retryable prompt cleanup & pure-JSON inline prompt config, and DSH CJS/SEA-safe `process.getBuiltinModule("node:sqlite")`.

## Upgrade workflow

1. Verify the target npm release (`npm view @botiverse/oar@<ver> dist.integrity` and the SLSA attestation at `https://registry.npmjs.org/-/npm/v1/attestations/@botiverse%2foar@<ver>`) and match its `gitCommit` against `git rev-parse v<ver>^{commit}` in the fork clone.
2. Cut a new branch `byok/<ver>` from `v<ver>` in `Ancienttwo/oar` (never force-push a published `byok/*` branch) and cherry-pick/rebase the thin-seam commits onto it. Compare upstream's changes to the forwarded files with the SDK's modules, and take over what the SDK needs.
3. Update `release` and any changed `delta` reasons in `packages/client/vendor/oar/source-manifest.json`, then run:
   ```sh
   node scripts/ci/oar-sync.mjs --repo <oar clone> --fork byok/<ver> --base v<ver>
   ```
4. Update `PROVENANCE.md` and run `bun run build`, `bun run typecheck`, `bun run test`, `bun run check:api-surface`, `bun run check:version-authority`, `bun run check:release-graph`, and `bun run --filter @byok-sdk/example-desktop-bot-app build:host`.
