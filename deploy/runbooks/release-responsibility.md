# Release, Signing and Updater Responsibility

Status: CURRENT boundary contract.

An earlier registry receipt recorded here is 0.23.0 / keys 0.8.0, read back as
`latest` on 2026-09-28
from the `v0.23.0` tag target (`bcf65a3f`) — see its
[publication record](../../docs/releases/v0.23.0-publication.md) and the
[release notes](../../docs/releases/v0.23.0.md), which define the sealed
provisioning keys store cut and the input-preparation v8 Host upgrade order.
The previous train is 0.22.0 / keys 0.7.0, published on 2026-09-25 from the
`v0.22.0` tag target (`0962f14f`) — see its
[publication record](../../docs/releases/v0.22.0-publication.md).

Current dist-tags and version availability require a fresh registry readback;
the historical receipt is not a live registry snapshot. npm shows 0.24.0 /
keys 0.9.0 published on 2026-10-06 and on `latest` on 2026-10-09. Its registry
integrities equal the push CI `release-pack` artifact of `756eb921`. It has no
`v0.24.0` tag and no publication record here. The 0.25.0-rc.1 / keys
0.10.0-rc.1 train is published on `rc`;
see its [registry readback](../../docs/releases/v0.25.0-rc.1-registry.md).
The 0.25.0-rc.2 / keys 0.10.0-rc.2 train is also published on `rc`, with
GitHub Release `v0.25.0-rc.2` at `09b41511`. On 2026-10-09 the owner separately
authorized stable source preparation and npm execution: 0.25.0 / keys 0.10.0
is now published on `latest` from `v0.25.0` (`3278b834`). Its
[publication record](../../docs/releases/v0.25.0-publication.md) confirms exact
accepted CI bytes, registry metadata and an isolated installed consumer. See
[stable release notes](../../docs/releases/v0.25.0-stable.md); the
[rc.2 notes](../../docs/releases/v0.25.0-rc.2.md) retain their original scope.
The owner approved the prerelease 0.26.0-rc.1 / keys 0.11.0-rc.1 under the
dist-tag `rc` on 2026-10-10, with stable after end-to-end verification. Only
cloud-do, core and protocol 0.26.0-rc.1 reached the registry, so the owner
approved 0.26.0-rc.2 / keys 0.11.0-rc.2 with the same content the same day.
rc.2 also reached only cloud-do, core and protocol. The owner approved
0.26.0-rc.3 / keys 0.11.0-rc.3, with the same content, and npm execution on
2026-10-10. All nine rc.3 packages were published and read back on `rc`, from
`v0.26.0-rc.3` (`b2b1ec3d`). See its
[rc.3 publication record](../../docs/releases/v0.26.0-rc.3-publication.md).
rc.3 is superseded on `rc` by 0.26.0-rc.4 / keys 0.11.0-rc.4, which the owner
approved under the dist-tag `rc` on 2026-10-10. rc.4 adds the pi client fixes
of PR #342 (#340, #341) and is not same-content. All nine rc.4 packages are
published and read back on `rc`, from `v0.26.0-rc.4` (`e3f6d723`). See its
[rc.4 publication record](../../docs/releases/v0.26.0-rc.4-publication.md).
On 2026-10-11 the owner authorized stable preparation of 0.26.0 / keys 0.11.0
for the dist-tag `latest`, before the end-to-end run that the rc route named.
0.26.0 adds #347, #348 and #349, which no RC carried. All nine packages are
published on `latest` from `v0.26.0` (`34c0e504`) and read back; see its
[publication record](../../docs/releases/v0.26.0-publication.md) and the
[0.26.0 release notes](../../docs/releases/v0.26.0.md).
0.26.1 / keys 0.11.1 is published on `latest` from `v0.26.1` (`e7f3edf2`); see
its [publication record](../../docs/releases/v0.26.1-publication.md). The owner
approved the prerelease 0.27.0-rc.2 / keys 0.12.0-rc.2 under the dist-tag `rc`
on 2026-10-16, rc first. It replaces 0.27.0-rc.1, which was prepared but never
published, and adds the fixes of #493 and #496. It is the first wire-v3 train.
All nine rc.2 packages are published and read back on `rc`, from `v0.27.0-rc.2`
(`b8f47f02`); see its
[rc.2 publication record](../../docs/releases/v0.27.0-rc.2-publication.md).
On 2026-10-17 the owner directed stable publication of 0.27.0 / keys 0.12.0
on `latest` while fixed-artifact Host acceptance (#195) remained open.
All nine packages are published from `v0.27.0` (`cd977261`). Complete registry
readback and isolated installation passed. The `rc` channel remains rc.2.
See the [publication record](../../docs/releases/v0.27.0-publication.md) and
[release notes](../../docs/releases/v0.27.0.md). This publication does not
establish Host acceptance, migrate a Host or deploy a product.

The SDK publishes npm libraries, the `byok-agent` CLI and reference packaging/service recipes. The host product owns every binary distribution decision:

- release channel and rollback channel;
- SEA/Bun binary build and platform matrix;
- code signing, notarization and installer signing;
- download hosting and staged rollout;
- updater implementation, scheduling and quarantine;
- independent manifest-signing trust root and key rotation;
- post-install health/readback and rollback trigger.

An artifact SHA-256 only proves that downloaded bytes match a manifest. If the manifest and binary come from the same unauthenticated origin, the hash does not prove publisher identity. A host updater must verify a signature rooted independently from the download origin before executing an artifact; there is no hash-only fallback.

## Version selection

0.57.1 is the published PATCH for all ten public packages, from `release/0.57`.
It keeps wire v9, the public API and every store format, and its upgrade
manifest has zero breaking and zero additive entries. An expired question's
default continues under the root, the budget and the authority of the Turn
that asked.
[Release notes](../../docs/releases/v0.57.1.md)

0.57.0 is the published MINOR for all ten public packages. Confirm the
[Host upgrade checklist](../../docs/releases/host-upgrade-0.57.0.md) and known
issues (including `@experimental` `@byok-sdk/cloud/experimental/saas-host` /
`PostgresSaasHostStore`, `#3166` Feishu `21001` live write-recovery gate,
`#3223` IM robot Stage A physical-device push and Stage B, and `#2874` `agy`
native tool approvals). Wire v9 and all core SDK local and Postgres store
schemas stay unchanged from 0.56.0; `@byok-sdk/protocol` replaces `hydrogen`
with `helium` (`xhigh`) (`#3380`), `@byok-sdk/bot-collaboration` publishes
`./personal-host` (`#3332`), adds compaction and settled `schemas` archival
(`#3359`, `#3369`), and splits `./testing/host` (`#3381`), `@byok-sdk/client`
adds per-runtime adapter subpaths, `0600` file device credential custody
(`#3332`), loopback MCP gateway reuse (`#3374`), the published
`@botiverse/oar` `0.155.4` for OpenCode, Grok and Antigravity, also inside a
compiled Host (`#3399`), and vendored OAR `0.155.2` for the other runtimes, and
desktop moves to **HostStore Schema 20** (`Start fresh`, `#3361`) and **Bridge 35**.
[Release notes](../../docs/releases/v0.57.0.md) ·
[Host upgrade checklist](../../docs/releases/host-upgrade-0.57.0.md)

0.56.0 is the published MINOR for all ten public packages. Confirm the
[Host upgrade checklist](../../docs/releases/host-upgrade-0.56.0.md) and known
issues (including `@experimental` `@byok-sdk/cloud/experimental/saas-host` /
`PostgresSaasHostStore`, remaining IM robot Stage B and Stage A physical-device
evidence, and mobile real-device scope). Wire v9, local core SDK store formats,
and desktop `HostStore` Schema 19 stay unchanged from 0.55.0 while hosted
Postgres adds forward-only migration `0044_saas_host_store.sql` with no schema
reset (`#3273`, `#3287`); desktop moves to **Bridge 34** (Stage A WeCom
enterprise robot Owner push routing and unified 3-vendor `needs_admin` dual
guidance, `#3223`, `#3286`, `#3295`), upgrades pinned NSH CLI and Rust
extensions to stable `v0.10.0` (`138a434`, `#3294`), aligns the desktop and
mobile Rust UI stack (`nsh-extra` `0.10.0`, `nsh-design` `0.5.0`, `nsh-gen-ui`
`0.6.0`, `fin-ui` `0.9.0`, `@aimpact-inc/gen-ui-host` `0.6.0`), and fixes
ADR-0090 figure chip, mobile wire, natural-height, and board pin bugs
(`#3285`).
[Release notes](../../docs/releases/v0.56.0.md) ·
[Host upgrade checklist](../../docs/releases/host-upgrade-0.56.0.md)

0.55.0 is the published MINOR for all ten public packages. It was published on
npm `latest` on 2026-12-16 (UTC) from annotated tag `v0.55.0`
(`6fe74132597363a519c92a43008524b19a0c8273`) using exact-SHA release validation
[run 49772650886](https://github.com/aimpact-inc/byok-sdk/actions/runs/49772650886)
and accepted artifact `16985089972`
(`sha256:dfacb1dff9ca8fb2ae345b34fa0c5d78556d710b0177c8cd2c68c73abd6addf7`).
Wire v9, core SDK store formats, and desktop `HostStore` Schema 19 stay
unchanged from 0.54.0; desktop moves to Bridge 33 (Feishu/DingTalk Stage A
robot push, address-based custom MCP setup, remote thread providers, and
desktop-only report sharing), retires the one-shot `permissions.json` v2 reader
(`#3135`), adds `BYOK_PROFILE` (`#3262`), applies ADR-0090 one-answer-one-object
presentation (`#3275`), and upgrades the Rust UI stack (`nsh-design` `0.4.1`,
`fin-ui` `0.7.0`, `nsh-gen-ui` `0.5.1`, `@aimpact-inc/gen-ui-host` `0.5.0`).
[Release notes](../../docs/releases/v0.55.0.md) ·
[Host upgrade checklist](../../docs/releases/host-upgrade-0.55.0.md)

0.54.0 is the published MINOR for all ten public packages (Dual-Host +
Extension SDK Developer Preview). It was published on npm `latest` on
2026-12-14 (UTC) from annotated tag `v0.54.0`
(`cc690a84fb082841951e5e9a241c74a357a1d33b`) using exact-SHA release
validation
[run 49292207796](https://github.com/aimpact-inc/byok-sdk/actions/runs/49292207796)
and accepted artifact `16754037745`
(`sha256:98a635b89c73f0d5f4fb7fcc268a7d65f8ba3f692dc38996c7c308d2d9601e54`).
Wire v9 and core SDK store formats stay unchanged from 0.53.0; desktop uses
HostStore schema 19 and Bridge 32 (`permissions.json` v2 → v3 retained for
`0.52.0 -> 0.54.0` cutover; `#3135`, Feishu/DingTalk live writes, physical
mobile devices, real product relay, and production SaaS deferred to 0.55).
`@byok-sdk/cloud/experimental/saas-host` is experimental and test-only;
mobile remote control is preview-only (Tailscale simulated, Cloudflare
unavailable).
[Release notes](../../docs/releases/v0.54.0.md) ·
[Host upgrade checklist](../../docs/releases/host-upgrade-0.54.0.md)

0.53.0 is the published MINOR for all ten public packages. It adds
`@byok-sdk/market-data` and folds `@byok-sdk/ui-runtime` into cloud.
Wire v9 stays unchanged. K8 ledger format 11 and hosted store version 10
require fresh stores. Desktop uses schema 18 and bridge 31.
[Release notes](../../docs/releases/v0.53.0.md) ·
[Host upgrade checklist](../../docs/releases/host-upgrade-0.53.0.md)

0.52.0 is the published MINOR for all ten public packages. It keeps wire v9
and all SDK store formats unchanged, moves `@byok-sdk/server` and
`@byok-sdk/cloud` to Hono 5, and moves the desktop example to Host store
schema 15 and bridge 30.
[Release notes](../../docs/releases/v0.52.0.md) ·
[Host upgrade checklist](../../docs/releases/host-upgrade-0.52.0.md)

0.51.0 is the published MINOR for all ten public packages. It keeps wire v9
and moves K8 to ledger format 10, hosted store version 9 and switch export
version 5. Desktop uses bridge 29 and permissions schema 2.
[Release notes](../../docs/releases/v0.51.0.md) ·
[Host upgrade checklist](../../docs/releases/host-upgrade-0.51.0.md)

0.50.0 is the published MINOR for all ten public packages. It keeps wire v9,
makes one K8 format switch and carries 26 breaking and 12 additive manifest
entries.
[Release notes](../../docs/releases/v0.50.0.md) ·
[Host upgrade checklist](../../docs/releases/host-upgrade-0.50.0.md)

0.49.0 is the published MINOR for all ten public packages, including the
first publication of `@byok-sdk/watch-worker`. It was published on npm
`latest` on 2026-12-07 (UTC) and moves the wire to v9.
[Release notes and publication evidence](../../docs/releases/v0.49.0.md) ·
[Host upgrade checklist](../../docs/releases/host-upgrade-0.49.0.md)

0.48.0 is the published MINOR for all nine public packages. It was published on
npm `latest` on 2026-11-29 (UTC) from `v0.48.0` (`772b56b22`) using exact-SHA
release validation
[run 46179009699](https://github.com/aimpact-inc/byok-sdk/actions/runs/46179009699)
and accepted artifact `15276464851`. It keeps wire v8 and carries three breaking
and seven additive manifest entries.
[Release notes and publication evidence](../../docs/releases/v0.48.0.md) ·
[Host upgrade checklist](../../docs/releases/host-upgrade-0.48.0.md)

0.47.1 is the published PATCH for all nine public packages on `release/0.47`.
It was published on 2026-11-26 (UTC) from `v0.47.1`
(`c4a2c39f0`) using exact-SHA release validation
[run 45763232718](https://github.com/aimpact-inc/byok-sdk/actions/runs/45763232718)
and accepted artifact `15091136274`. It keeps wire v8 and the public API; its
upgrade manifest has zero breaking and zero additive entries. It shares one
runtime-detection module across the client package entries (#2505) and makes
`readHostLedger` report a database without a Host ledger as absent (#2504).
[Release notes and publication evidence](../../docs/releases/v0.47.1.md)

0.47.0 is the published MINOR for all nine public packages. It was published on
2026-11-25 (UTC) from `v0.47.0` (`ee4b1b975`) using exact-SHA
release validation
[run 45649376765](https://github.com/aimpact-inc/byok-sdk/actions/runs/45649376765)
and accepted artifact `15038594309`. It keeps wire v8 and carries five
additive manifest entries and zero breaking entries.
[Release notes and publication evidence](../../docs/releases/v0.47.0.md) ·
[Host upgrade checklist](../../docs/releases/host-upgrade-0.47.0.md)

0.46.1 is the published PATCH for all nine public packages on `release/0.46`.
It was published on 2026-11-25 (UTC) from `v0.46.1`
(`4db4ce4e4`) using exact-SHA release validation
[run 45517708731](https://github.com/aimpact-inc/byok-sdk/actions/runs/45517708731)
and accepted artifact `14978792549`. It keeps wire v8 and the public API; its
upgrade manifest has zero breaking and zero additive entries. It fixes Claude
and Codex login probes that timed out under a macOS launchd service (#2468).
[Release notes and publication evidence](../../docs/releases/v0.46.1.md)

0.46.0 is the published MINOR for all nine public packages. It was published on
npm `latest` on 2026-11-23 (UTC) from `v0.46.0` (`b4996b4e7`) using exact-SHA
release validation
[run 45117307603](https://github.com/aimpact-inc/byok-sdk/actions/runs/45117307603)
and accepted artifact `14792088137`. It keeps wire v8; its two breaking
manifest entries are `pi-160-closure` (Pi 1.6.0 closure) and
`dsh-session-log-upload-off` (DSH session-log upload off).
[Release notes and publication evidence](../../docs/releases/v0.46.0.md) ·
[Host upgrade checklist](../../docs/releases/host-upgrade-0.46.0.md)

0.45.1 is the published PATCH for all nine public packages on `release/0.45`.
It was published on npm `latest` on 2026-11-23 (UTC) from `v0.45.1`
(`dfad7e79e`) using exact-SHA release validation
[run 45067420065](https://github.com/aimpact-inc/byok-sdk/actions/runs/45067420065)
and accepted artifact `14772006799`. It keeps wire v8 and the public API; its
upgrade manifest has zero breaking and zero additive entries. It fixes the
Windows user-scope service on non-elevated desktops (#2452).
[Release notes and publication evidence](../../docs/releases/v0.45.1.md)

0.45.0 is the published MINOR for all nine public packages and the first wire
v8 release. It was published on npm `latest` on 2026-11-21 (UTC) from
`v0.45.0` (`02bffc8c8`) using exact-SHA release validation
[run 44876967167](https://github.com/aimpact-inc/byok-sdk/actions/runs/44876967167)
and accepted artifact `14696019785`. Plan the cloud, device and provider-store
cutover together.
[Release notes and publication evidence](../../docs/releases/v0.45.0.md) ·
[Host upgrade checklist](../../docs/releases/host-upgrade-0.45.0.md)

0.44.1 is the published owner-approved PATCH for all nine public packages. See the
[release notes](../../docs/releases/v0.44.1.md).

0.44.0 is the published owner-approved MINOR for all nine public packages and
the first wire v7 cut. Plan the cloud and device upgrade together using the
[release notes](../../docs/releases/v0.44.0.md) and
[Host upgrade checklist](../../docs/releases/host-upgrade-0.44.0.md).

The earlier published release is 0.43.0 for all nine public packages, keys included,
published on 2026-11-14 (UTC). cloud-do left the release train at 0.43.0 (#1959);
its existing npm versions are deprecated and receive no further releases or fixes.
See the [release notes](../../docs/releases/v0.43.0.md)
and [Host upgrade order](../../docs/releases/v0.43.0.md#host-upgrade-order).
The registry read of 2026-12-16 (UTC) reports `latest` 0.55.0 for all ten published
packages.

Use the authoritative [pre-1.0 version policy](../../docs/spec.md#pre-10-package-version-policy).
Historical 0.27.0 preparation named train 0.27.0 and
independent keys 0.12.0. Both are MINOR lines. That train moved the wire to
protocol major 3 (#468), adds `executions.submit` (#470), typed home-busy
decline codes (#471) and the Agent message draft lane (#500), and has pre-1.0 breaking cuts in protocol, client,
server, cloud, cloud-dataplane and core. keys makes `buildPiProviderProjection`
require `runtimeEntry` and moves the pi-rpc key to private IPC (#385). Keep
manifests, lock workspace records, version documents and packed internal
dependencies consistent.

A release set contains all twelve aligned public packages (`kernel`, `wire`,
`platform`, `runtime`, `store`, `worker`, `device`, `host`, `cli`,
`bot-collaboration`, `market-data`, and `watch-worker`). All twelve carry one
version (`packages/kernel/package.json`); `check:release-graph` fails on any
drift. `@byok-sdk/implementation-identity`, `@byok-sdk/cloud-do`, and the seven
Stage E dissolved names (`core`, `protocol`, `keys`, `client`, `cloud`,
`cloud-dataplane`, `server`) are retired public names. Every public package
targets the dist-tag `latest`. The [reviewed registry baseline](../../scripts/release/registry-expectations.json)
records the current publication expectations for every public package. On
2026-12-21 (UTC), the pre-Stage-E ten-package train shipped to npm `latest`
`0.57.0` (`03:32:58Z`–`03:44:48Z`) from frozen CI artifact `17396927709`.
Recheck registry state before the next publication.
The [implemented contract](../../scripts/release/registry-contract.mjs) verifies
package-document absence before a declared first publication, then exact-version
readback and the declared absent `latest` after an RC. Missing tags/versions or
failed registry reads do not establish package absence.

Source preparation and npm execution need separate authorization. The owner
provided both for 0.27.0. The registry lists 0.28.0, 0.28.1, 0.28.2, 0.28.3,
0.29.0, 0.30.0, 0.30.1, 0.30.2, 0.31.0, 0.32.0, 0.33.0, 0.34.0, 0.35.0,
0.36.0, 0.37.0, 0.38.0 and 0.39.0 as published (2026-10-20, 2026-10-21, 2026-10-22,
2026-10-23, 2026-10-24, 2026-10-26, 2026-10-29, 2026-11-01, 2026-11-02,
2026-11-03, 2026-11-04 and 2026-11-06, UTC). This repository has no publication record for most of these versions;
the [0.31.0 notes](../../docs/releases/v0.31.0.md), the
[0.32.0 notes](../../docs/releases/v0.32.0.md), the
[0.33.0 notes](../../docs/releases/v0.33.0.md), the
[0.34.0 notes](../../docs/releases/v0.34.0.md), the
[0.35.0 notes](../../docs/releases/v0.35.0.md), the
[0.36.0 notes](../../docs/releases/v0.36.0.md), the
[0.37.0 notes](../../docs/releases/v0.37.0.md), the
[0.38.0 notes](../../docs/releases/v0.38.0.md) and the
[0.39.0 notes](../../docs/releases/v0.39.0.md) hold the ones for 0.31.0,
0.32.0, 0.33.0, 0.34.0, 0.35.0, 0.36.0, 0.37.0, 0.38.0 and 0.39.0.
Live qualification and production rollout remain separate operations.
The [publication record](../../docs/releases/v0.27.0-publication.md) confirms
the exact source, package order and completed registry readback.

## Pre-publication Host integration

Use verified accepted CI tarballs and their original schema-3 release manifest
from one exact source SHA. The manifest freezes the reviewed registry baseline
and each tarball's runtime dependency maps as well as its hashes. Earlier
schemas are rejected; obtain fresh accepted artifacts after final integration.
Record their hashes and the downstream consumer lock digest, and
exercise the Host's agreed runtime/UI/recovery scope in its authorized test
environment. This does not require a stable npm release first. Fixtures and
installed-package smoke are not live Host/provider acceptance. SDK npm gates,
downstream Host Summary/admission/UI work and Host production rollout have
separate evidence and authorization; see the
[gate split](../../docs/releases/v0.24.0.md#release-gates-and-downstream-acceptance).

## Release checklist

At the 0.43.0 release, the owner deprecated published `@byok-sdk/cloud-do` versions on npm (#1959). Registry readback on 2026-11-14 (UTC) confirms the archived-package message on `0.0.0-stage`, `0.25.0-rc.1` and `0.42.0`; see the [Host guidance](../../docs/releases/host-upgrade-0.43.0.md#cloud-do-archived).

**0.43.0 freeze:** the owner approved preparation on 2026-11-14 and publication of `d2c2b0ee24e8b01d99f924be6bd91b69c8b7f107` in t4 on 2026-11-15 (#1933, owner-local date). npm publication, tag push and the GitHub Release are complete (2026-11-14 UTC). Main stays frozen from prep merge until the publication-record PR merges, overriding the usual immediate reopening below for this release only. That PR archives the cut manifest unchanged and rebaselines to the release snapshot; later work belongs to the next release. Publication does not establish Host acceptance or production rollout.

Before pinning the release candidate, run `bun run build` followed by
`bun run check:api-surface -- --update --calibrate-release-budgets`. This sets
each normalized closure budget to its measured size plus 10%, with the
margin rounded up to a whole byte. Commit the resulting entry budgets and
README table with release preparation. Regular checks and `--update` use
the committed budgets between releases.

1. Pin exact source commit and dependency lockfile; run repository typecheck/test/build, conformance, tenant-isolation I1-I9, credential audit and packageability/service smokes.
2. Build separately for each supported OS/architecture. Sign/notarize with host-controlled keys and retain signer/audit evidence.
3. Publish a signed manifest containing version, channel, platform, artifact digest and minimum compatible host/runtime. Host the verification key/trust metadata independently from the artifact origin.
4. Stage rollout, read back signature verification and agent operational health, then promote. Roll back through the host channel; do not delete quarantine or durable local/cloud truth.
5. npm publication is a separate registry action, driven by `scripts/release/publish.mjs` against the tarballs CI already accepted. Exact package names/versions, tarball contents, local npm session/2FA policy and registry readback are all verified before the release is tagged:

   Publication deliberately uses the owner's local npm session with
   interactive browser web authentication (`npm_config_auth_type=web`,
   `tfa.mode: auth-and-writes`) against CI-frozen tarballs: set
   `npm_config_auth_type=web` and the owner approves each write in the browser
   (since 0.49.0; no OTP is typed or passed). Keeping registry write
   authorization bound to physical human presence rather than unattended
   GitHub Actions OIDC runners is a deliberate security posture —
   intentionally trading off npm's automatic cloud Sigstore provenance badge
   in favor of human-in-the-loop write approval. Follow the local steps below.

   Ordinary pull requests and main pushes use impact-scoped checks. Full validation is a release acceptance action only: dispatch `gh workflow run ci.yml --ref release/<version> -f release_sha=<full-approved-sha>` on the release branch below. The workflow rejects a mismatched SHA and any ref other than `main` or a `release/*` candidate branch; its `CI required` gate must succeed before consuming the release artifact. A feature, fix or diagnosis branch never runs the complete matrix: if its plan fails on an unmapped path, add a reviewed mapping in `scripts/ci/select-impact.mjs`. Do not substitute ordinary main-push success or an earlier candidate's checks for this exact-SHA release evidence.

   **Release branch.** After the release-preparation PR is squashed into main, cut `release/<version>` (for 0.42.0, `release/0.42.0`) from that exact squash commit; main reopens at once. From the cut until publication completes, push nothing to the release branch: the release validation dispatch (`gh workflow run ci.yml --ref release/<version> -f release_sha=<sha>`), the owner-approved SHA, the publisher's local `HEAD` and the tag are the same commit. The dry run, `--execute`, the tag and the GitHub Release run from a checkout of that commit. The published-record PR targets main; the release commit is already in main's history. PATCH releases of that line (for 0.42.0, `0.42.x`) are prepared on the same release branch. That release's Known issues and documentation follow the branch; work for the next MINOR is not written back to it.

   1. Confirm the CI run for the exact release commit is green, including its `npm-release-pack` job. Explicitly dispatch `ci.yml` on the release branch with `release_sha` equal to the approved full SHA, then use its successful `workflow_dispatch` run (`gh run list --branch release/<version> --workflow CI --event workflow_dispatch --commit <sha> --limit 1`), not a routine push or `pull_request` run: on pull-request events `github.sha` is the merge ref, so that run's artifact is named after a commit that is not `HEAD` and the dry run refuses it.
   2. Read that run's accepted artifact: `gh api repos/aimpact-inc/byok-sdk/actions/runs/<run-id>/artifacts` lists `release-pack-<sha>`, where `<sha>` is the full 40-character commit id (`git rev-parse HEAD`); note its `id` and its `digest` (`sha256:<hex>`). Run the publisher from a checkout of exactly that commit. It downloads the artifact itself; do not download it by hand.
   3. After approving the exact package/version/channel plan, dry run `node scripts/release/publish.mjs --ci-run-id <run-id> --ci-artifact-id <artifact-id> --ci-artifact-digest <digest>` for stable; append `--tag rc` for an approved RC. Through `gh api` it verifies that the run is a successful `ci.yml` `workflow_dispatch` for `HEAD` on `main` or `release/*` and that the artifact belongs to that run with that digest, then downloads the ZIP and checks its digest. It refuses unless the frozen schema-3 `release-manifest.json` names the release version, exact complete package set and reviewed registry baseline, and was packed from the current `HEAD`. Every tarball the publish set needs must be present and match its recorded SHA-256, SHA-512, package identity and runtime dependency maps. Older manifests are not defaulted or upgraded in place. It queries registry version availability and, for an RC, the explicit prior-publication baseline, then prints the ordered plan. It does not publish, perform post-publication readback or tag. Only the appropriate clean not-found response can establish version/package absence; authentication, transport, malformed-output and other read errors block. `--artifacts <dir>` (already packed tarballs) and a bare dry run (builds and packs) are local dry-run inputs only: they cannot be combined with the CI evidence flags and cannot authorize publication.
   4. Obtain separate publication authorization for that exact destination, public package/version set and channel. For stable, release with `node scripts/release/publish.mjs --ci-run-id <run-id> --ci-artifact-id <artifact-id> --ci-artifact-digest <digest> --execute`, the same evidence flags as the dry run; append `--tag rc` only for an approved RC. `--execute` without all three flags fails with `RELEASE_CI_EVIDENCE_REQUIRED`. Run interactively in Terminal.app for npm write 2FA. It refuses if the tag already exists, if `npm whoami` reports no account, or if `npm profile get --json` does not report `tfa.mode` `auth-and-writes` — there is no override. Immediately before the first RC write, it rechecks exact-version absence and the entire baseline; this narrows the race window but npm publication remains nontransactional. It then publishes each tarball in dependency order (the local release logs that no attestation is attached), reads the registry back, and only then creates the annotated `v<version>` tag carrying the source commit.

      On a slow uplink, raise npm's request timeout for this run (for example `npm_config_fetch_timeout=3600000`): the 0.47.0 client tarball is 18.1 MB, and its publish request can outlast npm's default `fetch-timeout` of 300000 ms.

      On the release machine, Node's automatic IPv4/IPv6 family selection can time out against `registry.npmjs.org` while `curl` succeeds: `npm view` fails with `ETIMEDOUT`, or after about 79 seconds falls back to stale cache. Before running `publish.mjs`, run `export NODE_OPTIONS="--no-network-family-autoselection --dns-result-order=ipv4first"`.

      After a large tarball is published, registry visibility can lag beyond the `publish.mjs` readback window. The first 0.48.0 run received `E404` for the client for roughly four minutes, and the first 0.49.0 and 0.50.0 runs for roughly eight. The first 0.51.0, 0.52.0 and 0.57.0 runs stopped after seven `E404` probes for the client. Every run exited before tagging. Re-run the same command to resume readback under the rules for uncertain or partial publication and **Partial stable** below.

      npm 12 (`12.2.3+`) changed JSON output shapes for `npm view --json` (single-element array) and `npm pack --json` (single-entry package-keyed object); `scripts/release/registry-contract.mjs` and `scripts/release/pi-runtime-identity.mjs` accept both npm 11 and npm 12 single-package shapes, so putting npm 11 first on `PATH` is no longer required.

      npm `E409` (`Cannot publish over previously staged version`) means the registry holds a staged copy awaiting approval. The owner approves it in npmjs.com under Staged Packages or uses `npx npm@latest stage list` and `npx npm@latest stage approve <id>`. Re-run the same publish command. It skips versions already published with the frozen integrity, reads back the full release and creates the tag.

   5. Push the tag: `git push origin v<version>`. A tag exists only for a train the registry has already confirmed.
   6. Create the GitHub Release from the pushed tag with the release notes: `gh release create v<version> --verify-tag --notes-file docs/releases/v<version>.md`. `--verify-tag` refuses when the tag is not on the remote, so the Release never creates a tag of its own.

   **Uncertain or partial publication:** inspect exact registry versions, digests,
   dependency edges and dist-tags before retrying. Propagation delay or a second
   PUT reporting "cannot publish over" is not proof that the first PUT failed.
   Never repack or overwrite published bytes.

   - **Partial stable:** re-run the same command. The publisher skips each
     version that the registry holds with the frozen integrity, accepts a
     failed upload only when the registry then shows the frozen integrity,
     and continues with only the missing packages. Any other registry bytes
     stop the run, in a dry run too. This is the path exercised by the
     [0.23 publication receipt](../../docs/releases/v0.23.0-publication.md#interruptions-and-resumption).
   - **Partial prerelease:** the publisher refuses automatic continuation and
     requires a new exact prerelease version; the stable retry recipe does not
     apply. Re-enter version preparation, exact-SHA acceptance and approval.
   - **Every package present, tag missing:** re-run the same command. The
     publisher writes nothing to the registry. It waits for every exact
     version on a bounded backoff, runs the complete readback with bounded
     retries, and only then creates the annotated tag with the exact source
     message (`v<version>`, blank line, `sourceGitSha <sha>`). Push it
     separately. Do not treat tag creation as a registry repair.
   - **Tag present:** the release is complete; the publisher refuses to run.

   Artifacts expire after 30 days; past that, re-run CI on the same commit rather than repacking locally.

## Official Pi provenance gate

`check:release-graph` (CI and `scripts/release/pack-and-smoke.mjs`) verifies the
retained Sigstore bundle of every official Pi package in
`packages/worker/src/adapters/pi/official-pi-closure.json` offline, with the
trusted root bundled in the pinned `sigstore` package. It shares
`verifyPiProvenance` (`scripts/release/pi-runtime-identity.mjs`) with
`scripts/release/collect-official-pi-closure.mjs`, so collection and the gate
apply the same signature, certificate identity, repository, commit and subject
checks.

When Sigstore rotates its trusted root, a Pi release signed under the new root
does not verify against the bundled one. Collection and the gate then fail
closed with `provenance signature or certificate identity does not verify`.
Recover by upgrading the pinned `sigstore` dependency to a release that bundles
the new root, then re-run collection. Do not bypass the gate or fetch a trusted
root at gate time.

## Migration and rollback boundary

Follow the [0.24 Host upgrade/rollback order](../../docs/releases/v0.24.0.md#upgrade-order-for-hosts-on-0230)
for runtime/identity replacement, SQLite v4 and queued memory intents. Hosts on
0.22 must also satisfy the 0.23 prepared-v8 and sealed-provisioning cut.
PostgreSQL 0021/0022 are existing deployment prerequisites, not new SQL changes
in 0.24. Database migration, backup restoration, device distribution and
production rollout are separately authorized operations. An npm release performs
none of them; an application downgrade does not downgrade persisted state.
