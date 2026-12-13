# Repo Agent Context

This is the root routing contract for Claude Code, Codex, Gemini, and Pi. Load this before task-local artifacts.

## Workflow Contract

- Use first principles, one source of truth, and no steady-state compatibility paths.
- Treat `docs/spec.md` as product truth. Record deferred goals in the parent GitHub issue; at closeout, open a follow-up issue.
- Put pre-implementation design in the issue body. Record a one-time decision as a decision comment on its issue or PR, a durable decision as an ADR in `docs/adr/` that links its issue or PR (only decided rulings enter `docs/adr/`, with no `status` state machine; a PR that supersedes or revises an ADR removes or back-links the old ADR in the same commit), and research and runtime evidence in `docs/researches/`. A restriction an ADR places on downstream use states the invariant it protects and how a downstream does the same job within it; a restriction without one is removed.
- `docs/architecture/archimap.html` is the single architecture entry when the architecture projection writes it. Change boundaries only through `repo-harness-architecture`; do not hand-write other architecture docs.
- Read `.archcontext/model/nodes` and `.ai/context/context-map.json` before adding scoped agent context.
- Keep `_ref/` ignored external reference material and `_ops/` ignored local operations state.
- Put temporary branch worktrees under the system temp directory (`/tmp`) rather than inside the repo, and clean them up when the task finishes.

## Required Checks

PR and main push CI run targeted checks selected from changed paths. Nightly CI on main runs the complete matrix, including the full macOS client suite, without uploading release tarballs. Release validation runs the same complete matrix only for an explicitly approved commit on main or release/*; only that mode uploads accepted release artifacts.

- `bun run build`
- `bun run typecheck`
- `bun run test`
- `bun run check:api-surface`
- `bun run check:version-authority`

## Cursor Cloud

- The image Node is 22. Environment install puts Node 24.22.3 and Bun 1.4.5 on `PATH` ahead of it, then runs `bun ci` and `bun run build`. Package `exports` point at `dist/`, so typecheck and tests need that build.
- Dataplane suites skip unless `docker compose -f docker-compose.test.yml up -d --wait` is up. That substrate is optional for the baseline checks.
- `byok-agent pair` stores the device credential in the Secret Service. Each boot starts gnome-keyring and writes `~/.byok-keyring-session.sh`. Source that file in the shell that runs `byok-agent`.

<!-- BEGIN ARCHITECTURE CONTRACT -->
## Architecture Contract

- Functional block: `packages`
- Capability ID: `root`
- Matched prefix: `packages`
- Architecture domain: `sdk`
- Architecture capability: `sdk-root`
- Architecture module: `docs/architecture/sdk-architecture.md`
- Module responsibility: Keep this block aligned with the local boundary described by surrounding human-owned context.
- Entrypoints: `packages`
- Allowed dependencies: Follow root `AGENTS.md` / `CLAUDE.md` and this local contract.
- Forbidden dependencies: Do not cross sibling app/service/package boundaries without an architecture snapshot or explicit plan.
- Runtime path: `packages`
- LSP/tooling profile: `typescript-lsp`
- Verification: Use root required checks plus local commands recorded in this capability contract.
- Semantic diagram source: `docs/architecture/sdk-architecture.md`

## Active Workstreams

- (none yet)

<!-- END ARCHITECTURE CONTRACT -->
