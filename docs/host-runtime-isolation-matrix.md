# Host Runtime Isolation Matrix

**This document DESCRIBES the current enforcement reality; it does not add
enforcement.** Every cell below is a restatement of something
[`docs/security.md`](security.md) already establishes (which in turn traces to
`docs/protocol.md` §11.2's capability matrix and
[ADR-037](adr/ADR-0037-minimal-guardrails.md)). Nothing
here is a new capability, a new guarantee, or a promise about a future one.

**A mechanism-level OS-sandbox wrapper is a roadmap item, not a shipped
capability.** This SDK does not wrap a spawned runtime in `sandbox-exec`,
Landlock, bwrap, a container, or any other kernel-level confinement, and no
configuration flag turns one on. Host-side options are listed in the checklist
below precisely because the host, not this SDK, is the only party currently in
a position to provide them.

The audience is a host product deciding how to run local agents — especially
on instruction sources it does not fully control (prompt injection through
issue text, customer email, scraped pages, third-party tool output).

## 1. Per-runtime isolation reality

Source of truth for every cell: `docs/security.md`, sections named inline.

Each agent runs under the user's own rules in the user-specified workspace, and
what it would ask is refused at once (ADR-037). The SDK sends no permission
policy. Any restriction comes from the user's own agent configuration or from an
OS boundary the Host supplies. "On" below means that the user lets agents run
without asking (`DaemonConfig.runWithoutAsking`, off by default).

| Runtime | Workspace confinement | SDK launch permission | Restrictions that apply | Real OS-level sandbox |
|---|---|---|---|---|
| pi | `ctx.workspaceDir` (or the Agent home) as cwd only — a convention, not a chroot/container/seccomp boundary (*Workspace confinement is a convention, not a sandbox*). | Pre-trusts the session cwd, so project `.pi/extensions` load. | The user's own Pi agentDir, extensions and skills. | None. |
| claude | Same convention-only confinement as above. | `--permission-mode acceptEdits --permission-prompts none`, with allow rules for what the device already gives. On: `--dangerously-skip-permissions`, which Claude refuses as root unless the environment marks a sandbox. | The user's own `~/.claude` settings, allow, ask and deny rules, sandbox, MCP servers and hooks. No `.claude/` settings or `.mcp.json` of the Agent home. Under `ClaudeAdapterOptions.agentUserContext: 'excluded'` an Agent task drops the user's MCP servers, the instruction files outside the Agent home and auto memory, and keeps the rest. | Only what the user's own Claude configuration sets up. |
| codex | Same convention-only confinement as above. | `workspace-write` on the working folder, without the system `/tmp`, only if the user chose no sandbox. On: `approvalPolicy: never` and `danger-full-access`. | The approval policy and sandbox of the user's `config.toml`. No `.codex/` of the Agent home. `DaemonConfig.codexSandbox` selects `read-only` or `workspace-write`, or `inherit` to add no sandbox. | Codex's own sandbox, unless the setting is on; this SDK does not verify it. On Windows only with `windows.sandbox` in the user's configuration. |

### Cross-cutting facts that apply to all three

- **The user's login-shell environment is inherited** (#1095).
  `buildRuntimeEnvironment` removes only `CLAUDECODE` and `BYOK_*`; provider
  keys and other secrets the user's shell exports reach every agent child,
  while a variable the Host sets reaches it only through `pass` (*Runtime
  environment*). A spawned agent can read anything its OS identity allows.
- **Proxy variables pass through by default**, including any credential
  embedded in a proxy URL — a deliberate, explicitly-costed trade-off
  (*Proxy variables pass through, deliberately*).
- **Resource limits are daemon-side, not kernel-side.** `maxDurationMs` and
  `maxTaskOutputBytes` are a `setTimeout` and an in-process byte counter; a
  runtime that ignores `interrupt()`/`close()` keeps consuming for as long as
  the OS process lives (*Resource limits: daemon-enforced, not kernel-enforced*).
- **An offer field a runtime cannot honor is refused, not dropped.**
  `docs/protocol.md` §11.1's rule applies to fields such as
  `limits.maxTokens`; there is no permission policy to map any more
  (*Positioning*).

## 2. Host decision checklist

A host running local agents over untrusted input must decide each of the
following. There is no default that decides them for you, and this SDK does
not enforce any of them at the mechanism level today.

**Runtime posture**

- [ ] **Do you require OS confinement for untrusted-input tasks?** Every
      agent refuses what it would ask, but the SDK provides no sandbox. Host must
      supply an OS boundary, or rely on the user's own agent sandbox
      configuration, before routing such tasks.
- [ ] **Who decides that agents run without asking?** Only the user of the
      device. `runWithoutAsking` is off by default. A product that offers it
      passes a function that reads the user's own setting. Without a
      `toolAuthorization` gate, Pi refuses commands and writes only in the
      working folder and writable shared folders, outside `.git` and `.agents`, while it is off. agy, Grok and
      OpenCode are not used while it is off.
- [ ] **Which `codexSandbox` value do you set?** Unset, the user's sandbox
      applies, or `workspace-write` if they chose none. `inherit` never adds one.
- [ ] **Does the daemon run as root?** With `runWithoutAsking` on, Claude refuses
      `--dangerously-skip-permissions` as root unless the environment marks a
      sandbox. Verify on the daemon's real OS user.
- [ ] **Have you pinned `runtimePreference` deliberately?** The default is
      `['claude', 'codex', 'pi']`; a host that wants codex-first for
      untrusted work must say so.

**Network posture**

- [ ] **What is the network stance for an untrusted task?** The offer has no
      network field. Network restriction comes from the agent's own sandbox
      configuration or from the Host.
- [ ] **Who provides egress control if the runtime cannot?** Host-side
      options include a network namespace, an egress proxy/firewall, or
      denying the device the task. None of these ship here. A network
      namespace also bounds the path-mutation gates: every process that uses
      one store's protected targets (the daemon, the adapters, the actual Pi
      writer, the sweeper and relocation) must run as the same UID, in the
      same Linux network namespace, through a consistent canonical path; the
      pathless Pi rebinding barrier is shared per UID and network namespace.
      Processes in different network namespaces do not exclude each other, so
      each namespace must use disjoint stores and disjoint protected targets:
      no Agent home root or Pi session directory shared
      across namespaces, even between separate stores
      (`docs/host-local-storage-layout.md`).
- [ ] **Are the secrets in the daemon's environment safe to forward?**
      Every variable except `CLAUDECODE` and `BYOK_*` is forwarded, proxy
      credentials and provider keys included.

**OS-level confinement (host-side only, roadmap for this SDK)**

- [ ] **Do you wrap the daemon (or its spawned runtimes) in an OS sandbox?**
      Host-side options: macOS `sandbox-exec` profiles; Linux Landlock,
      `bubblewrap`/`bwrap`, seccomp, or a container/VM boundary. **This SDK
      provides no wrapper — an optional daemon-side OS-sandbox wrapper
      profile is a roadmap item only**. Treat any assumption of SDK-provided kernel confinement as false.
- [ ] **What OS identity does the daemon run as?** A WinSW-installed service
      commonly runs as a distinct account such as `SYSTEM`, which is a
      deployment choice the operator makes and this SDK cannot constrain
      (*4. Service lifecycle*). The control socket is a **same-user** trust
      boundary: any process running as the daemon's user can read
      `control.token`, resolve approvals, and read device credentials
      (*Residual risks*).

**Workspace scoping**

- [ ] **What lives under `agentHome.hostStorageRoot`, and what else can the
      daemon's OS user read?** Confinement is cwd-by-convention; scoping must
      come from the OS identity and filesystem layout you give the daemon,
      not from `ctx.workspaceDir`.

**Approval and blast radius**

- [ ] **Does your task require an interactive approval round-trip?** Bundled
      adapters never request approval. A local Host can opt in to
      Claude or Codex native interactions; the remote approval channel
      requires a custom adapter that declares `approvalInteractive: true`.
- [ ] **Who can approve?** Both a wire `task.approve` from the SaaS and a
      local `approvals.resolve` resolve the same registry, first resolution
      wins, with a narrowed-but-nonzero race (*3. Approval path*).
- [ ] **What is the recovery story if an agent misbehaves inside the
      workspace?** Resource-limit teardown is cooperative; assume a
      compromised runtime can outlive it.

## 3. What this document is not

- Not a claim that any configuration here makes local agent execution safe
  against a hostile instruction source. `docs/security.md` states the bound
  directly: "A SaaS embedder with a genuinely hostile or untrusted instruction
  source should not treat the workspace directory alone as sufficient
  isolation."
- Not a commitment to ship OS-level enforcement. If mechanism-level
  confinement lands, the matrix above changes and this document changes with
  it; until then the checklist is the host's own work.
- Not a substitute for `docs/security.md` (threat model) or
  `docs/protocol.md` §11.1–§11.2 (normative capability contract). Where this
  document and either of those disagree, they win.
