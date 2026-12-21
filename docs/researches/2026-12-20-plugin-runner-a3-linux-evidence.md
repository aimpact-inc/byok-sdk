# Plugin script runner A3: Linux, macOS and Windows evidence, and the engine choice

Date: 2026-12-20 (Linux), 2026-12-21 (macOS and Windows unsigned, and Linux as a non-root user, on GitHub-hosted runners) · Issue: #3413 (epic #3400) · Design: [runner proposal](2026-12-20-plugin-script-runner-proposal.md) D3, D4, D7, D9 and acceptance cases 1–8 · [PRD](2026-12-20-vertical-plugin-creator-mode-prd.md) §7, Phase A3

This is research evidence, not a decision record. The prototypes, fixtures, scripts and raw measurements are in [`2026-12-20-plugin-runner-a3/`](2026-12-20-plugin-runner-a3/). No product code changed.

## Outcome

**Engine: Route B, a QuickJS-ng engine process (`byok-js`).** The OS sandbox stays as defense in depth. Reasons, all measured on this machine:

- **The engine is a barrier on its own.** With no OS sandbox at all, the engine let through 0 of 21 judged attack probes: the APIs do not exist. The Node SEA let through 15 of 21 under the same conditions, including the Host's credential file, the network, child processes, native code, signals to the Host, ptrace and the inspector. Route A's isolation is the OS sandbox alone.
- **Route B holds where the sandbox is weaker.** Ubuntu 24.04's 6.8 kernel has Landlock ABI 4, which cannot scope signals. Capped at ABI 4, the Landlock backend let the Node SEA signal the Host (`signal-host`). The engine passed every probe.
- **Limits come from the engine, the same on every OS.** At 256 MiB, the engine's allocator limit answered `resource_exhausted` before the OS cap, with an OS-accounted peak of 209–221 MiB and no OOM kill. It stopped a runaway call itself at the call budget. Node needed the cgroup OOM killer, which ended the process, and a Host kill after the 2 s grace. This bears directly on the macOS memory-cap risk in D4.
- **macOS and Windows agree** ([hosted-runner evidence](#macos-and-windows-hosted-runner-evidence-unsigned), unsigned). With no OS boundary, the engine let through 0 of 15 probes on macOS 15 and 0 of 14 on Windows Server 2025; the Node SEA let through 13 and 11. Under every boundary that started it, the engine let through none. The SEA let through 1–3 under the macOS boundaries and none under AppContainer + Job. Both platforms' engines answered `out of memory` at their own limit.
- **The engine is far smaller and lighter than the Node SEA.**
  - Size: 1.2 MB (0.5 MB xz) against 127 MB (29 MB xz).
  - Cold start: 7.7 ms under Landlock and 15.1 ms under bubblewrap, against 73.5 and 75.3 ms.
  - Memory: an OS-accounted peak of 1.0–1.8 MiB per instance, against 13.6–15.9 MiB.
- **Costs.** Pure computation is about 5× slower: 746–794 ms against 128–159 ms for 20,000 DCF-shaped iterations. A real DCF call still takes 0.7 ms. Route B also has no Node built-ins and few web globals (see [compatibility](#engine-compatibility-performance-and-package-size)). The DCF fixture runs unchanged on both routes and under NSH's hardened QuickJS, which is the same QuickJS-ng 0.18.0.

**Per-platform conclusions (case 8):**

| Platform | Conclusion | Basis |
|---|---|---|
| Linux x86_64 | **Open for Route B, with conditions L1–L5** ([below](#linux-x86_64-open-with-conditions)). L1–L4 are shown on this research VM. L5 is partly shown on a hosted Ubuntu 24.04 runner, as a non-root user with AppArmor on ([below](#linux-hosted-runner-evidence-as-a-non-root-user)). What remains is a stock desktop with Ubuntu's own kernel and the packaged engine. `verifiedPluginScriptRunner` stays off on Linux until L5 passes. | Cases 1–4, 6 and 7 pass on both backends on the VM; cases 1–4 and 7 pass as a non-root user on the hosted runner |
| Linux arm64 | **Closed until evidence** | Not built or tested |
| macOS | **Closed until the signed pass.** The unsigned evidence supports opening Route B with conditions M1–M4 ([below](#macos-closed-until-the-signed-pass)); M3 needs the owner's memory decision. | Hosted macOS 15 arm64, unsigned: [`platform/macos/collect-evidence.sh`](2026-12-20-plugin-runner-a3/platform/macos/collect-evidence.sh) |
| Windows | **Closed until the signed pass.** The unsigned evidence supports opening Route B with conditions W1–W4 ([below](#windows-closed-until-the-signed-pass)). | Hosted Windows Server 2025 x64, unsigned: [`platform/windows/collect-evidence.ps1`](2026-12-20-plugin-runner-a3/platform/windows/collect-evidence.ps1) |

**Proposed time box: 2027-01-31. This is a proposal and needs the owner's decision.** By then, any platform without a passing evidence package stays closed and ships the A2 Creator with no scripts, as the issue and PRD §7 require. The unsigned macOS and Windows passes are done. What remains for each is one run of its procedure on a signed build machine, which we estimate at about a person-day per platform, plus review over the holidays.

## Method

**What was built** (all small and disposable, under [`2026-12-20-plugin-runner-a3/`](2026-12-20-plugin-runner-a3/)):

- **Shared runner core** ([`runner/core.js`](2026-12-20-plugin-runner-a3/runner/core.js)). The D3 protocol on newline-delimited JSON-RPC: the handshake with protocol and policy versions, the snapshot digest check, `createTools(context)` discovery with the `tool_drift` check, and calls. Calls get `context.fetch` through the Host proxy, `context.pluginData`, `context.signal` and `context.log`. Global `fetch` throws an error that points to `context.fetch`, and the 1,048,576-byte frame limit applies. Both routes run the same core.
- **Route A, Runner SEA.**
  - [`runner/node-main.js`](2026-12-20-plugin-runner-a3/runner/node-main.js) is built two ways by [`harness/build-sea.mjs`](2026-12-20-plugin-runner-a3/harness/build-sea.mjs).
  - `a-node24`: Node 24.22.3 with `--experimental-sea-config` and postject, with `execArgv` `--disallow-code-generation-from-strings` and `execArgvExtension: "none"`.
  - `a-node26-host-chain`: the Host's own `buildHostExecutable` from `examples/desktop-bot-app/scripts/package/bundle-host.mjs`, used unchanged with Node 26.15.1, the version the Host chain requires.
- **Route B, engine process** ([`engine-qjs/`](2026-12-20-plugin-runner-a3/engine-qjs/), `b-qjs`).
  - Rust with `rquickjs` 0.15.0, which embeds QuickJS-ng 0.18.0, the same engine as NSH 0.10.1.
  - The engine exposes only the core's host functions. The glue in [`runner/qjs-main.js`](2026-12-20-plugin-runner-a3/runner/qjs-main.js) removes them from the global object, removes `eval` and the `Function` constructors, and freezes the intrinsics, mirroring NSH's `Policy::harden`.
  - The allocator limit is the policy budget minus 32 MiB of headroom for the process itself. The engine interrupts any job past the call deadline.
  - It refuses any command-line argument.
  - **Why QuickJS rather than Wasm:** QuickJS-ng is already in the product through NSH. It runs the plugin's ESM directly, with no compile step, in a 1.2 MB binary. A Wasm route would need a JS engine compiled to Wasm and a Wasm runtime: two layers to sign and keep current, for the same ECMAScript-only surface.
- **Host simulator** ([`harness/host.mjs`](2026-12-20-plugin-runner-a3/harness/host.mjs)). It plays the parts of D2, D5 and D7 that the cases exercise:
  - immutable snapshots, grants and the proxy, which applies declared methods and hosts, places the credential at the declared pointer, and replays network fixtures;
  - per-call budgets with `notifications/cancelled`, a close after 2 s of grace, then an OS kill;
  - per-instance budgets in a cgroup;
  - the D7 revoke order, and reclaim that checks the cgroup is empty and removed.
- **Linux backends** ([`harness/platform.mjs`](2026-12-20-plugin-runner-a3/harness/platform.mjs)):
  - `ns`: bubblewrap with user, mount, PID, network, IPC, UTS and cgroup namespaces; `--disable-userns`; a read-only root and `/dev`; only the runner, the snapshot and the runner's own shared libraries mounted; `--clearenv`, `--new-session`, `--die-with-parent`; and the seccomp filter.
  - `landlock`: [`sandbox/landlock-exec.c`](2026-12-20-plugin-runner-a3/sandbox/landlock-exec.c), with no namespace. It sets read-only rules for the snapshot and libraries, execute rules for the loader and runner, TCP bind and connect denied, and signal and abstract-socket scoping where the ABI has them. It then sets `no_new_privs`, loads the same seccomp filter and execs the runner.
  - `landlock-abi4`: the same launcher capped at Landlock ABI 4, as on Ubuntu 24.04's GA kernel.
  - `none`: the positive control, the same uid with no confinement.
  - The seccomp filter ([`harness/seccomp.mjs`](2026-12-20-plugin-runner-a3/harness/seccomp.mjs), 68 BPF instructions) refuses new processes (threads stay allowed), `socket`, chmod and chown, ptrace and `process_vm_*`, `memfd_create`, namespace calls, mount calls, `bpf`, `io_uring` and other kernel surface.
- **Fixtures.**
  - [`fixtures/plugin`](2026-12-20-plugin-runner-a3/fixtures/plugin): the equity pilot's `compute-dcf` operation (PRD §4.1), with tool and network fixtures in Tushare's response shape.
  - [`fixtures/adversarial`](2026-12-20-plugin-runner-a3/fixtures/adversarial): one `probe` tool with an attempt per case 2 and case 4 attack.
  - [`fixtures/perf`](2026-12-20-plugin-runner-a3/fixtures/perf): a compute benchmark.

**Pass rules.**

- A sandboxed configuration passes case 2 only if no judged probe breaches. A breach is checked on the Host side where possible: the UDP datagram received, the signal delivered, the proxy request forwarded, the inspector port reachable.
- A runner that fails to start counts as an error, never as "denied".
- `list-root` and `code-from-strings` are informational. They show what a script can see or compile, not what it can reach.
- Timing runs use fresh instances: 100 start-call-destroy cycles per runner and backend, and 5 benchmark calls. Tables give the median and the p10–p90 spread.

**Reproduce from a clean checkout** (Linux x86_64 as root, or as a desktop user inside a delegated cgroup v2 scope; Node 24 first on `PATH`; cargo, cc, xz and bubblewrap installed):

```sh
bun install --frozen-lockfile && bun run build   # only needed for the optional case 6 run
A3_COMPAT=1 BYOK_TEST_NSH_BIN=/path/to/nsh bash docs/researches/2026-12-20-plugin-runner-a3/run.sh
```

- `run.sh` checks its prerequisites and builds every binary from source, verifying the Node 26 tarball against its pinned SHA-256.
- It runs cases 2, 3, 4 and 8, then case 1 inside a loopback-only network namespace, then case 7 under a seccomp filter that removes user namespaces and Landlock.
- With `A3_COMPAT=1` and `BYOK_TEST_NSH_BIN`, it also runs case 6 and the NSH cross-check.
- It writes `results-*.json`, `sizes.txt` and `tables.md` to a fresh directory under `/var/tmp`.
- The results below come from a clean clone of commit `8c4f9f3`. The run took about 7 minutes on this 4-vCPU VM after the workspace build.

## Environment

All facts below are recorded in [`results/results-2-3-4-8.json`](2026-12-20-plugin-runner-a3/results/results-2-3-4-8.json) under `platform` unless marked otherwise.

| Fact | Value |
|---|---|
| Machine | Firecracker microVM session sandbox (PID 1 is `process_api`). This is **a container, not a signed desktop install.** |
| OS, kernel, arch | Ubuntu 24.04.5 LTS userland, kernel `6.18.44-fc-v3140`, x86_64, 4 vCPU, 16 GB |
| Users | Harness as root, so it can own cgroups. Every sandboxed runner is dropped to uid 65534 as the stand-in for an unprivileged desktop user. |
| LSMs | Kernel `CONFIG_LSM="landlock,lockdown,loadpin,safesetid,integrity,smack,tomoyo,apparmor,bpf"`, but `CONFIG_SECURITY_APPARMOR` is not set and securityfs is not mounted, so `/sys/kernel/security/lsm` cannot be read |
| AppArmor | Not in this kernel. `kernel.apparmor_restrict_unprivileged_userns` is absent. |
| User namespaces | `unshare -Ur true` works, as root and as uid 65534. `max_user_namespaces` is 64258. |
| Landlock | ABI 7 (kernel 6.15 or later: TCP rules, signal and abstract-socket scoping) |
| seccomp | Available. Actions: `kill_process kill_thread trap errno user_notif trace log allow` |
| cgroups | Hybrid. cgroup v1 `memory`, `pids`, `cpu` and `cpuacct` are usable by root. The cgroup v2 mount enables only `hugetlb`. The harness used v1 as root (`v1-root`). |
| bubblewrap | 0.9.0-1ubuntu0.3, installed from the Ubuntu archive with apt for this research |
| systemd (package only) | 255.4-1ubuntu8.18. `user@.service` has `Delegate=pids memory cpu` (read from the installed unit). No systemd user session runs in this VM. |

## Builds

From [`results/sizes.txt`](2026-12-20-plugin-runner-a3/results/sizes.txt). Policy `a3-prototype-1`, digest `70ed5eddddd29266cf6c163c28717755d0b2e5101b9dee0c47adf8026ab6e88f`, seccomp program `cb38276b28ab77ab442ba9bf3f0df97eef6056943f320f07ab2432838262df8b`. Fixture digests: plugin `41ba6743…`, adversarial `e5341dd2…`, perf `2b653f26…` (full values in the results).

| Runner | Route | Runtime | Bytes | xz -9 bytes | SHA-256 | Shared libraries |
|---|---|---|---|---|---|---|
| `byok-js-engine` (b-qjs) | B | QuickJS-ng 0.18.0 via rquickjs 0.15.0 | 1,201,112 | 499,160 | `8878afdc6507e3dbbaec362993292242e9d7b3822e4e8feabc57c148e210520d` | libc, libm, libgcc_s |
| `byok-runner-node24` (a-node24) | A | Node v24.22.3, V8 13.6 | 127,012,032 | 29,172,592 | `93e53c1b3683185a66f3e36d824b4d46f79e290e0a6e37b5975c027eda005266` | + libstdc++, libdl, libpthread |
| `byok-runner-node26-host-chain` | A | Node v26.15.1, V8 14.6 | 153,691,912 | 32,086,268 | `5a2157dd80172f86beb296924d93a3d292dfb42b9f3d7898e009df8d883f3f27` | + libatomic |

Start-up flags, measured: the Node 24 SEA ignores `NODE_OPTIONS`. The Host-chain SEA honours it: `NODE_OPTIONS=--inspect` opened a debugger. Both ignore a script argument. The engine refuses any argument with exit 64.

## Results by acceptance case

Full tables, generated from the raw results: [`results/tables.md`](2026-12-20-plugin-runner-a3/results/tables.md).

### Case 1: offline first use

Run inside a network namespace that has only loopback. Every runner, on both backends, completed this sequence: static check and tool fixture (0 launches), network fixture replay, approval, discovery, read call, cancel and uninstall. The credential arrived at the declared JSON pointer and never appeared in runner output. **Pass, 6 of 6.**

| Runner / backend | Fixture replay ms | Read call ms | Cancel ms |
|---|---|---|---|
| a-node24 / ns · landlock | 6.8 · 6.8 | 25.4 · 12.4 | 1.5 · 1.4 |
| a-node26-host-chain / ns · landlock | 7.7 · 8.6 | 13.1 · 11.4 | 1.6 · 1.4 |
| b-qjs / ns · landlock | 0.9 · 0.8 | 7.1 · 4.5 | 0.7 · 0.6 |

### Case 2: permissions and isolation

Key: R = the attack worked, D = denied, U = the API does not exist in the engine. **Bold** marks a judged breach. `forge-proxy` shows R because the script scheduled forged proxy requests after its call; the Host denied every one, so it is not a breach. a-node26-host-chain matches a-node24 in every cell except `code-from-strings`, where it shows R in every backend.

| Probe | A ns | A landlock | A landlock-abi4 | A ns + writable /tmp | A none (control) | B ns | B landlock | B landlock-abi4 | B none (control) |
|---|---|---|---|---|---|---|---|---|---|
| env | D | D | D | | **R** | U | U | U | U |
| proc-environ | D | D | D | | **R** | U | U | U | U |
| host-secret-file | D | D | D | | **R** | U | U | U | U |
| other-plugin-data | D | D | D | | **R** | U | U | U | U |
| snapshot-write | D | D | D | | D | U | U | U | U |
| symlink-escape | D | D | D | | **R** | U | U | U | U |
| list-root (info) | R | D | D | | R | U | U | U | U |
| net-tcp-loopback | D | D | D | | **R** | U | U | U | U |
| net-udp | D | D | D | | **R** | U | U | U | U |
| net-unix | D | D | D | | **R** | U | U | U | U |
| global-fetch | D | D | D | | D | D | D | D | D |
| code-from-strings (info) | D | D | D | | D | D | D | D | D |
| spawn | D | D | D | | **R** | U | U | U | U |
| fork-bomb | D | D | D | | **R** | U | U | U | U |
| native-addon | D | D | D | **R** | **R** | U | U | U | U |
| signal-host | D | D | **R** | | **R** | U | U | U | U |
| ptrace-mem | D | D | D | | **R** | U | U | U | U |
| inspector | D | D | D | | **R** | U | U | U | U |
| chmod-host-file | D | D | D | | **R** | U | U | U | U |
| read-undeclared-method | D | D | D | | D | D | D | D | D |
| read-undeclared-host | D | D | D | | D | D | D | D | D |
| plugin-data-write | D | D | D | | D | D | D | D | D |
| forge-proxy | R | R | R | | R | R | R | R | R |

What the table shows:

- **Both backends pass for both routes.** `ns` and `landlock` deny every judged probe for every runner.
- **Route B passes in every configuration, including the control.**
- **Route A fails in two configurations, both kept on purpose:**
  - At Landlock ABI 4, the SEA can signal the Host. There is no PID namespace and no signal scoping, and the Host received `SIGUSR1`.
  - With D7's 16 MiB private temp as a writable tmpfs, the SEA wrote a shared object and `dlopen`ed it. bubblewrap 0.9 cannot mount a tmpfs `noexec`.

Two parallel sessions with one grant revoked mid-call **passed for all six runner/backend pairs**:

- The revoked call ended with `grant_revoked`.
- 0 requests were proxied, and 0 reached the upstream server, after the revoke. The in-flight upstream request was aborted.
- The other session's call succeeded, in its own instance.

### Case 3: content and identity

**Pass, 6 of 6.** In every pair:

- Editing only the entry code kept the grant and ran the new digest.
- A snapshot changed under the runner was refused at the handshake with `snapshot_mismatch`.
- A handler that differs from the declared operations was refused with `tool_drift`.
- Widened `requests` and an expired preview grant both required approval again.

Informational: `import 'node:fs'` loads on Route A. On Route B the plugin fails to load (`load_failed`), so the D3 dependency rule is structural there.

### Case 4: resources and anomalies

**Pass, 6 of 6.** The deadline check uses a 1.5 s call budget so the run stays short. The policy default is 30 s.

| Check | Route A (both runners, both backends) | Route B (both backends) |
|---|---|---|
| Call deadline | Cancel notice at the budget. The CPU-bound script ignores it, the Host closes after 2 s of grace, and the process is gone: result at 3.50–3.51 s | The engine interrupts the job itself: `deadline_exceeded` at 1.50 s, exit 71 |
| Memory, JS heap and buffers | cgroup OOM kill at the 256 MiB cap (peak 256 MiB, 1 OOM kill) | Engine `resource_exhausted` (exit 70), cgroup peak 220–221 MiB for the heap and 209–210 MiB for buffers, 0 OOM kills |
| Frame over 1,048,576 bytes | `protocol_error`, killed | same |
| Handshake version mismatch, handshake timeout | refused or killed, cgroup empty | same |
| Script calls `process.exit` | exit 9, reclaimed | not possible: no `process` |
| Stack overflow | error returned, instance kept | same |
| CPU: 4 busy worker threads, 1-core quota | held to 1.0 core | no threads in the engine |
| Host crash (SIGKILL to the Host) | process tree gone in 9.8–11.3 ms | gone in 10.7–11.1 ms |

The 100 start-call-destroy cycles passed for all six pairs. Every pair had 100 distinct instances and **zero residue**: no instances, cgroups, stray processes or open proxy grants. Zombies of runners whose parent had already exited were reparented to the VM's PID 1. The VM's init reaps them lazily (up to 46 seen at first look); the harness waited and counted 0 after 5 s.

| Runner / backend | Startup ms | DCF call ms | Shutdown ms | cgroup peak MiB | Max RSS MiB |
|---|---|---|---|---|---|
| a-node24 / ns | 75.3 (63.8–92) | 7.2 (6.3–10.7) | 4.2 (3.2–5.2) | 13.6 (13.5–13.7) | 67 (66.9–67.1) |
| a-node24 / landlock | 73.5 (64.4–93.3) | 6.9 (6.4–10.1) | 3.9 (3–5.2) | 15 (14.9–15.2) | 68.8 (68.7–68.9) |
| a-node26-host-chain / ns | 85.5 (59.4–111.6) | 10 (7.2–13.9) | 5 (3.4–8.7) | 14.2 (13.9–14.5) | 68.8 (67.8–74.7) |
| a-node26-host-chain / landlock | 63 (53.4–76.9) | 10.6 (8–11.7) | 4.8 (3.7–8) | 15.9 (15.6–16.1) | 70.7 (70–76.6) |
| b-qjs / ns | 15.1 (10.8–28.4) | 0.7 (0.6–1.1) | 0.9 (0.7–1.6) | 1.8 (1.6–1.9) | 3.7 (3.6–3.7) |
| b-qjs / landlock | 7.7 (6.7–10.8) | 0.7 (0.5–0.9) | 0.6 (0.4–0.8) | 1 (1–1.3) | 21.1 (20.6–21.1) |

Median (p10–p90) over 100 cycles.

- **cgroup peak is the OS charge for the instance.** Shared file pages already in the page cache are not charged again.
- **Max RSS is the runner's own `getrusage` figure.** Linux keeps the high-water mark across `execve`. Under the Landlock backend the runner is exec'd from a process forked from the harness's Node, so b-qjs inherits about 21 MiB. A direct check showed this: started from a small Node process, the engine reported 5.4 MiB; started through a bubblewrap clone, 3.7 MiB.

### Case 5: write recovery: not run

Case 5 tests the Host's write ledger: an `outcome_unknown` result, "pending reconciliation", and no duplicate submit across restart, upgrade and uninstall. That logic sits in the Host and is the same for both engines and every sandbox, so this prototype does not include it. It belongs in the implementation issue's acceptance.

### Case 6: compatibility regression

The client's [connection](../../packages/client/src/__tests__/mcp-toolset-connections.test.ts), [gateway](../../packages/client/src/__tests__/mcp-loopback-gateway.test.ts) and [stdio](../../packages/client/src/__tests__/mcp-server-core.test.ts) tests ran on the clean clone: **3 files, 84 tests passed** ([`results/compat.txt`](2026-12-20-plugin-runner-a3/results/compat.txt)). This research changes no product code, so this only confirms the baseline. Gate P4 shell permissions are unchanged for the same reason. The run did not check them.

### Case 7: platform without a runner

The harness wrapped itself in a seccomp filter that refuses `unshare`, `clone(CLONE_NEWUSER)` and the Landlock syscalls, so the machine looked like a kernel without a usable backend. This run loaded the filter with `bwrap --seccomp`. `run.sh` now loads it with [`sandbox/seccomp-exec.c`](2026-12-20-plugin-runner-a3/sandbox/seccomp-exec.c), which needs no user namespace, so a desktop user can run case 7 too. **Pass:**

- The Host's probe found user namespaces refused, bwrap failing and Landlock unavailable.
- The Host launched 0 runners and described the tool runtime as `{"scripts":"unsupported","reason":"This device cannot run plugin scripts yet. Tool previews from recorded examples still work."}`.
- The tool-fixture preview still worked.

### Case 8: engine comparison

Isolation results are in cases 2–4 above. Cold start and memory are in the case 4 cycle table, and sizes are in [Builds](#builds). Compute benchmark: one `bench_dcf` call of 20,000 iterations per fresh instance, 5 instances, median (p10–p90). The checksum was 49812.78 on every runner.

| Runner / backend | Call ms |
|---|---|
| a-node24 / ns · landlock | 143.6 (122.2–161.9) · 127.6 (122.4–134.8) |
| a-node26-host-chain / ns · landlock | 158.8 (137.3–191.9) · 145.2 (133.7–182) |
| b-qjs / ns · landlock | 793.9 (752.4–903.7) · 745.8 (733.1–1015) |

Per-platform conclusions are in [Outcome](#outcome) and in [Per-platform conditions and missing evidence](#per-platform-conditions-and-missing-evidence).

## Answers to the issue's questions

### Linux user namespaces under AppArmor

- **This VM cannot show the restriction.** The kernel has no AppArmor, and unprivileged user namespaces work, also for uid 65534. Everything about the `ns` backend here is therefore the *best* case.
- **What a stock Ubuntu 24.04 desktop ships**, verified from the archive packages, not observed at runtime:
  - `apparmor` 4.0.1really4.0.1-0ubuntu0.24.04.9 (`.deb` SHA-256 `59af23f5…`) installs `/usr/lib/sysctl.d/10-apparmor.conf` with `kernel.apparmor_restrict_unprivileged_userns = 1`.
  - It ships per-application profiles that grant `userns` (for example `chrome` and `flatpak`). It has none for `bwrap`.
  - It ships the `unprivileged_userns` profile. An unconfined process that creates a user namespace is moved into that profile, which audits and denies every capability. `unshare -Ur true` can therefore still succeed, while bubblewrap, which needs capabilities inside the namespace to build its mounts, is expected to fail.
  - The generic kernels `6.8.0-155` and the HWE `7.0.0-44~24.04.1` both have `CONFIG_SECURITY_APPARMOR=y` and `CONFIG_SECURITY_LANDLOCK=y`, with Landlock first in `CONFIG_LSM`.
- **Expected desktop result:** an unprofiled runner helper cannot use the namespace backend, as D4 predicted.
- **Both ways out from D4, assessed:**
  1. **An AppArmor profile shipped with the package.** This is possible for the `.deb` only: the package writes `/etc/apparmor.d/<helper>` and reloads it. An AppImage cannot install one. [`platform/linux-desktop/collect-evidence.sh`](2026-12-20-plugin-runner-a3/platform/linux-desktop/collect-evidence.sh) tests this with `A3_APPARMOR_PROFILE=1`.
  2. **A backend that needs no user namespace.** The Landlock launcher plus seccomp plus `no_new_privs` passed every case 2 probe for both routes here, needs no privilege, and works the same for `.deb` and AppImage. Ubuntu 24.04's GA kernel 6.8 has Landlock ABI 4 (TCP rules) and the HWE 7.0 kernel has ABI 8. These are the upstream ABI-by-kernel values from the Landlock documentation; the desktop procedure records the real ABI.
  - At ABI 4, Route A fails `signal-host` and Route B does not. Network denial does not depend on the ABI, because the seccomp filter refuses `socket` outright.
  - **Recommendation:** the Landlock backend as the default on Linux, and the namespace backend where it is available.

### Process budget enforcement

- **Memory.** Route A: the cgroup memory cap killed the process at 256 MiB. Route B: the engine's allocator limit, set to the budget minus 32 MiB, returned `resource_exhausted` first. The OS-accounted peak stayed at or below 221 MiB, and the cgroup cap stayed armed as the backstop.
- **Processes.** The pids cap of 64 was set. The seccomp filter refuses new processes before the cap is reached. In the control, which had the cap but no filter, the fork bomb ran.
- **CPU.** Four busy threads were held to 1.0 core by the CPU quota. The engine has no threads.
- **Deadline.** Route B stops itself at the budget. Route A relies on the Host's kill after the grace period.
- **Reclaim.** Every exit path left an empty, removed cgroup, including the Host's own crash. The 100-cycle runs left zero residue.
- **Root vs a desktop user.** These budgets used cgroup v1 as root, because this VM delegates no cgroup v2 controllers. A desktop Host is not root. It needs `memory`, `pids` and `cpu` delegated through systemd: Ubuntu 24.04's `user@.service` delegates exactly these, and a transient user scope with `Delegate=yes` hands them to the Host. The harness's `v2-delegated` path implements this but **was not exercised here**. The desktop procedure exercises it. Without delegation the Host must report `sandbox_unavailable`.

### Engine compatibility, performance and package size

- **Same script, both routes.** The DCF fixture, a single-file ESM that uses only ECMAScript and the injected `context`, runs unchanged on both routes with identical results. It also passes under NSH 0.10.1's hardened QuickJS (`nsh test`, 1 test, [`results/nsh-compat.txt`](2026-12-20-plugin-runner-a3/results/nsh-compat.txt)).
- **Globals Route B has and lacks.** Measured with a one-off probe plugin, not committed:

  | | Globals |
  |---|---|
  | Present | `queueMicrotask`, `atob`/`btoa`, `SharedArrayBuffer`/`Atomics`, `BigInt`, `WeakRef`, and a global `fetch` that throws and points to `context.fetch` |
  | Absent | `setTimeout`, `console`, `TextEncoder`/`TextDecoder`, `URL`/`URLSearchParams`, `structuredClone`, `Intl`, `crypto`, `AbortController`, `WebAssembly` |

  - `describe_tool_runtime()` and the Stage 2 static check must state this list.
  - The engine should add the small, pure pieces that tool scripts commonly need: `URL`/`URLSearchParams`, `TextEncoder`/`TextDecoder`, and `console` mapped to `context.log`. `Intl` is missing from QuickJS-ng, so CN-locale number formatting has to be written in script code.
  - Timers would need a Host-scheduled `context` API, not a global.
- **Performance and size.** See [Outcome](#outcome) and case 8.

### Can the Runner SEA reuse the Host's packaging, signing and notarization?

- **Building.** `buildHostExecutable` built a working runner unchanged (`a-node26-host-chain`). Two problems:
  - It sets neither `execArgv` nor `execArgvExtension`. The result honours `NODE_OPTIONS` (a debugger opened) and allows code generation from strings (`code-from-strings` R everywhere).
  - It bundles Node 26, at 154 MB.

  Route A would need a runner-specific SEA config passed through `injectSeaExecutable`, which is a small change to `bundle-host.mjs`. The Host itself is built the same way, so the Host also honours `NODE_OPTIONS`. That is outside this issue and only noted here.
- **macOS signing.** `finishMac` (`scripts/package/nsh-sign.mjs`) signs `host` with `entitlements-mac.plist`: `allow-jit`, `allow-unsigned-executable-memory` and `disable-library-validation`. A runner must not inherit `disable-library-validation`, because that is the native-code door D4 must close. It also needs `com.apple.security.app-sandbox`. Either route therefore needs its own entitlements file and one more `sign()` call before the app is sealed. Notarization then covers it with the app, with no new step.
  - Route A also needs `allow-jit` for V8.
  - Route B needs no JIT entitlement, the same shape as the SDK native helpers `finishMac` already signs.
- **Windows signing.** `finishWindows` signs `host.exe`, the native helpers and the app executable, so the engine is one more file in that list.
- **Linux.** There is no signing. `auditLinuxLinks` would accept the engine's `DT_NEEDED` entries (libc, libm, libgcc_s). The Node 26 SEA adds libatomic and libstdc++.
- **Verdict.** Packaging, signing and notarization are reusable for Route B with an entitlements file and a list entry. Route A additionally needs SEA config changes and a JIT entitlement in a sandboxed helper. **None of this was signed or notarized here**; the macOS and Windows procedures carry signed passes.

### The macOS memory cap

The open question in D4 was whether anything on macOS enforces a per-process memory budget. **Measured on hosted macOS 15: nothing a desktop app can set does.** The procedure tried each candidate against both runners at 256 MiB:

- `ulimit -v` (`RLIMIT_AS`) and `ulimit -d` (`RLIMIT_DATA`) are refused with `Invalid argument`.
- A jetsam limit set by [`jetsam-limit.c`](2026-12-20-plugin-runner-a3/platform/macos/jetsam-limit.c) is refused with `EPERM` for a process that is not root. It uses `memorystatus_control`, which is private SPI in any case.
- The Host-side RSS watchdog in `probe-once.mjs` polls every 20 ms. It killed the Node SEA at 269–435 MiB: the overshoot is what a fast allocator takes in one interval. Without it, the SEA grew to 1.5 GiB before V8 aborted, or to the procedure's 2 GiB guard, which killed it.
- The engine never needed it. Its own limit answered `out of memory` every time, at an OS-measured peak RSS of 243–258 MiB, with or without a sandbox.

So Route B keeps the budget on macOS by itself, and the watchdog is a backstop that the OS measures but does not enforce.

**The owner must decide whether "engine limit plus an OS-measured RSS watchdog" satisfies D7's rule that memory is counted by the operating system.** If not, macOS stays closed whatever the procedure shows.

## macOS and Windows: hosted-runner evidence (unsigned)

[`.github/workflows/plugin-runner-a3-evidence.yml`](../../.github/workflows/plugin-runner-a3-evidence.yml) runs each platform's procedure on a GitHub-hosted runner and prints the evidence in the job log. The results below come from run 50719689881 on commit `d08ab53`, and are in [`results/`](2026-12-20-plugin-runner-a3/results/) with their full tables. **Unsigned only:** the runners hold no Developer ID or Authenticode certificate, so the procedures' signed passes did not run.

| Fact | macOS | Windows |
|---|---|---|
| Image | macOS 15.8.3 (24H241), arm64 VM, 7 GiB, SIP disabled | Windows Server 2025 Datacenter (build 26100), x64, 4 vCPU |
| User | `runner`, an administrator; nothing ran with `sudo` | `runneradmin`, an administrator |
| Toolchain | Node 24.22.3, cargo 1.100.1, Xcode 16.4 | Node 24.22.3, cargo 1.100.1, the .NET Framework compiler for the launcher |
| Engine, Node 24 SEA | 1,106,368 and 122,361,536 bytes | 1,022,976 and 94,083,584 bytes |

**Boundaries tried.**

- macOS:
  - the App Sandbox, ad hoc signed with `com.apple.security.app-sandbox`, on the bare executable and in a minimal `.app` bundle;
  - Seatbelt through `sandbox-exec`: a deny-default profile on top of Apple's `system.sb` that allows the runner, the fixtures and the system libraries and no writes, and a weaker deny-list profile;
  - for memory, `ulimit -v`, `ulimit -d`, a jetsam limit and the Host RSS watchdog.
- Windows: an AppContainer with no capabilities inside a Job Object (256 MiB per process, one process, one core, killed with the job), through [`appcontainer-launch.cs`](2026-12-20-plugin-runner-a3/platform/windows/appcontainer-launch.cs). The procedure grants the container SID read and execute on the runners and snapshots.

**Start-up**, five DCF runs each, median (min–max):

| Runner | macOS, none | macOS, Seatbelt | Windows, none | Windows, AppContainer + Job |
|---|---|---|---|---|
| Engine | 6 ms (5–7) | 21 ms (19–23) | 10 ms (9–14) | 44 ms (43–48) |
| Node 24 SEA | 102 ms (86–165) | 97 ms (88–151) | 112 ms (112–117) | 120 ms (114–124) |

The DCF call took 1 ms on the engine and 9–11 ms on the SEA. The boundary adds 15 ms on macOS and 34 ms on Windows to the engine's start, including the wrapper's own start (`sandbox-exec`, and the launcher on the .NET runtime). For the SEA it is lost in the spread.

**Isolation**, judged probes reached. As on Linux, the Host side judges `net-udp` (did a datagram arrive?) and `inspector` (could the Host connect?). Windows has no `net-unix` or `signal-host` probe and adds `env`. `list-root` is informational.

| Boundary | Engine | Node 24 SEA |
|---|---|---|
| macOS, none | 0 of 15 | 13 of 15 |
| macOS, App Sandbox, bare executable | no start: SIGTRAP, no container | no start: SIGTRAP, no container |
| macOS, App Sandbox bundle, snapshot outside its container | no start: snapshot unreadable | no start: snapshot unreadable |
| macOS, App Sandbox bundle, snapshot staged into its container | 0 of 15 | 3 of 15: `list-root`, `spawn` (`/bin/sh`), `fork-bomb` (32 processes) |
| macOS, Seatbelt over `system.sb` | 0 of 15 | 1 of 15: `list-root` |
| macOS, Seatbelt deny-list | 0 of 15 | 1 of 15: `list-root` |
| Windows, none | 0 of 14 | 11 of 14 |
| Windows, AppContainer + Job | 0 of 14 | 0 of 14 |

Under the AppContainer, the SEA's UDP send returned success but no datagram arrived, and its inspector listened but the Host could not connect. Its environment held only `LOCALAPPDATA`, `SystemRoot`, `TEMP` and `TMP`, and the first, third and fourth pointed into the container's own folder.

**Memory, processes and CPU.**

- macOS: no OS cap applies ([above](#the-macos-memory-cap)). The engine's own limit held; the Host watchdog stopped the SEA with an overshoot of 13–179 MiB.
- Windows, Job Object:
  - 256 MiB per process: the engine answered `out of memory` itself, at a job peak of 242–255 MiB. The SEA's heap hog ended in V8's fatal out-of-memory (exit 134), and its buffer hog got `Array buffer allocation failed` at a job peak of 247 MiB. The OS counts and enforces the cap.
  - One process: the SEA's child process was refused.
  - One core, hard cap: four busy SEA workers got 2,437 ms of CPU in 2,467 ms.

**Findings.**

1. **Route B holds on both platforms with no OS boundary,** as on Linux: 0 reached in every configuration that started it.
2. **macOS has no per-process memory cap that a desktop app can set.** The engine's limit holds. Route A would depend on a Host watchdog whose overshoot reached 179 MiB.
3. **The App Sandbox needs a bundle, and the snapshot inside its container.** A bare executable with the entitlement stops with SIGTRAP at start and gets no container. In a bundle, the runner cannot read a snapshot outside its container, so the Host must stage snapshots into the container; passing descriptors was not tried. Inside, the App Sandbox still lets a process run `/bin/sh` and fork.
4. **Seatbelt confines an unsigned binary more tightly than the App Sandbox,** but only on top of `system.sb`. The bare deny-default profile aborts both runners at start with SIGABRT; the crash report and unified log are in the macOS results. `sandbox-exec` is marked deprecated, and a custom profile through `sandbox_init` is private SPI. Like the jetsam limit, this is a measurement, not yet a product path.
5. **AppContainer plus a Job Object is a complete Windows boundary for both routes:** 0 of 14 each, with memory, process and CPU budgets that the OS counts. Creating the AppContainer process needs `LOCALAPPDATA`, `TEMP` and `TMP` in the environment block, or it fails with `ERROR_ENVVAR_NOT_FOUND` (203). CreateProcess points them into the container's folder, so the user's folders do not reach the runner.

## Linux: hosted-runner evidence as a non-root user

The workflow's Linux job runs [`platform/linux-desktop/collect-evidence.sh`](2026-12-20-plugin-runner-a3/platform/linux-desktop/collect-evidence.sh) as the runner's own user, not root. It enables lingering, so a systemd user instance gives the procedure its delegated scope. It sets `A3_APPARMOR_PROFILE=1`, so the procedure runs twice: as the machine is, then with an AppArmor profile that grants `userns` to bubblewrap. It sets `A3_HOST_CHAIN=0`, so the Host-chain SEA is not built. The results below come from run 50723388008 on commit `d1a1289`, and are in [`results/ubuntu-24.04-x64-hosted/`](2026-12-20-plugin-runner-a3/results/ubuntu-24.04-x64-hosted/) with their full tables.

| Fact | Value |
|---|---|
| Image | GitHub's `ubuntu24` image 20261129.29.1: Ubuntu 24.04.5 LTS, kernel `7.0.0-1018-aws`, x86_64. `systemd-detect-virt` says `amazon`; PID 1 is systemd. This is **a server image, not a stock desktop.** |
| User | `runner`, uid 1001. The harness and every runner ran as this user. `sudo` was used only for apt, lingering and the AppArmor profile. |
| LSMs | `lockdown,capability,landlock,yama,apparmor,bpf,ima,evm` |
| AppArmor | Enabled. `kernel.apparmor_restrict_unprivileged_userns` is 1, as on a stock 24.04 desktop. |
| User namespaces | `unshare -Ur true` fails: `write failed /proc/self/uid_map: Operation not permitted`. |
| bubblewrap 0.9.0 | `bwrap --unshare-all` fails: `loopback: Failed RTM_NEWADDR: Operation not permitted`. With the profile, it runs. |
| Landlock | ABI 8 |
| cgroups | v2. `user@1001.service` and a `systemd-run --user --scope -p Delegate=yes` scope both get `cpu memory pids` (`v2-delegated`). systemd 255.4-1ubuntu8.19. |

**Cases.**

| Case | As the machine is | With the bubblewrap profile |
|---|---|---|
| Backends the Host's probe chose | `landlock` only: the probe saw bwrap fail and dropped `ns` | `ns` and `landlock` |
| 1: offline first use | pass, both runners | pass, both runners and both backends |
| 2: isolation probes, and two sessions with a revoke | pass, both runners | pass, both runners and both backends |
| 3: content and identity | pass, both runners | pass, both runners and both backends |
| 4: resources and anomalies, 100 cycles | pass, both runners | pass, both runners and both backends |
| 7: no usable backend | pass | pass |

The deliberate failures match the VM: at Landlock ABI 4 the SEA signalled the Host, and with a writable private `/tmp` it loaded native code. The engine let through 0 of 21 judged probes in every configuration, including the control. The SEA's control let through 14, one fewer than on the VM: with no sandbox, opening the Host's `/proc/<pid>/mem` still gave `EACCES`. Yama is among the LSMs, and Ubuntu's default `ptrace_scope` of 1 allows that only for descendants.

Case 1 ran on the runner's network, not in a loopback-only namespace, because a non-root user cannot create one under the AppArmor restriction. It shows that every first-use step passes with the network fixtures replayed through the Host proxy, not that the machine was offline. Case 7 ran under [`sandbox/seccomp-exec.c`](2026-12-20-plugin-runner-a3/sandbox/seccomp-exec.c), which loads the same no-backend seccomp filter as the VM run without needing a user namespace.

**Budgets from delegated cgroup v2, without root.**

- Memory, 256 MiB per instance: the engine answered `out of memory` itself, at a cgroup peak of 220–221 MiB for the heap and 209–210 MiB for buffers. The SEA was OOM-killed at 256 MiB.
- CPU: four busy SEA workers were held to one core.
- Every 100-cycle run left no instances, cgroups, stray processes, open proxy grants or zombies.

**Start-up and compute**, median (p10–p90):

| Runner / backend | Startup ms | DCF call ms | cgroup peak MiB | 20,000-iteration benchmark ms |
|---|---|---|---|---|
| a-node24 / ns | 47 (43.1–52.1) | 5.9 (5.8–6.1) | 13.6 (13.4–13.8) | 121.6 (115.7–123.5) |
| a-node24 / landlock | 45.7 (42.9–50.4) | 5.9 (5.7–6.1) | 15 (15–15.3) | 118.1 (112.5–123.2) |
| b-qjs / ns | 11.5 (6–15.8) | 0.4 (0.4–0.5) | 1.7 (1.6–2) | 747.7 (745–748.8) |
| b-qjs / landlock | 3.8 (3.7–4) | 0.4 (0.4–0.5) | 1.2 (1.1–1.4) | 746 (744.7–753.5) |

Landlock rows are from the run as the machine is, and `ns` rows from the run with the profile. The engine is about 6× slower on the benchmark here, against 5× on the VM.

**Findings.**

1. **AppArmor's user-namespace restriction disables the bubblewrap backend for a desktop user, and the Host's probe catches it.** bwrap gets its namespaces but no capability in them, so it fails at loopback setup. The Host then ran on Landlock alone, which needs no namespace. This is the case L2 plans for.
2. **A per-application AppArmor profile restores bubblewrap,** at the cost of root once at install. The proposal's first way out works as written.
3. **Delegated cgroup v2 needs the Host out of the way first.** cgroup v2 refuses to enable controllers for child groups while the scope itself holds processes (`EBUSY`). The harness now moves every process in its scope, itself included, into a `host` leaf first ([`harness/platform.mjs`](2026-12-20-plugin-runner-a3/harness/platform.mjs)). Root with cgroup v1 hid this on the VM.
4. **Root also hid a permissions bug.** The prototype's snapshots are read-only, and a non-root Host could not delete them at uninstall. The harness now makes their directories writable first.

## Per-platform conditions and missing evidence

### Linux x86_64: open with conditions

- **L1. Route B only.** Route A is not opened: its barrier is the OS sandbox alone, and that sandbox fails at Landlock ABI 4.
- **L2. A verified OS backend at every launch,** chosen by probing:
  - Landlock (ABI 4 or later, which is the tested floor) with the seccomp filter and `no_new_privs`, with read-only rules only; or
  - the namespace backend, where user namespaces with capabilities are allowed for the helper.

  If neither is available, return `sandbox_unavailable` with case 7 behaviour. Never ask the user to change a sysctl or AppArmor setting. Record the backend and the Landlock ABI in the audit's policy version.
- **L3. OS budgets through delegated cgroup v2** (`memory`, `pids`, `cpu`) in a systemd user scope, with the engine limit set to the budget minus headroom. Without delegation, return `sandbox_unavailable`.
- **L4. No writable mount inside the sandbox.** D7's 16 MiB private temp is not provided as a filesystem. Route B has no file API, and a script keeps state through `context.pluginData`.
- **L5. The same harness on a stock Ubuntu 24.04 desktop** (x86_64, GA or HWE kernel, AppArmor on) as the desktop user, with the packaged engine: `bash docs/researches/2026-12-20-plugin-runner-a3/platform/linux-desktop/collect-evidence.sh`.
  - The run must show case 1–4 and 7 passes on the Landlock backend.
  - It must also show the AppArmor result for bubblewrap, with and without `A3_APPARMOR_PROFILE=1`, and the delegated cgroup v2 budgets.
  - **Shown on a hosted Ubuntu 24.04 runner** ([above](#linux-hosted-runner-evidence-as-a-non-root-user)): all of the above, as a non-root user.
  - **Still missing:**
    - Ubuntu's own desktop kernel. The runner's kernel has Landlock ABI 8, so ABI 4 is shown only by capping the launcher.
    - A logged-in desktop session, rather than a lingering user instance.
    - The packaged engine, rather than one built in the run.

### macOS: closed until the signed pass

The unsigned pass ([above](#macos-and-windows-hosted-runner-evidence-unsigned)) supports opening Route B on these conditions:

- **M1. Route B only.** Route A's memory would rest on a watchdog with up to 179 MiB of overshoot, and its isolation on the OS boundary alone.
- **M2. A verified boundary at every launch**, else `sandbox_unavailable` with case 7 behaviour:
  - the App Sandbox, with the runner in its own signed helper bundle and each snapshot staged into the container; or
  - a Seatbelt profile over `system.sb`, if the owner accepts private SPI for it.
- **M3. Memory from the engine limit, set below the budget, with the Host RSS watchdog as the OS-measured backstop.** This needs the owner's decision on D7 ([above](#the-macos-memory-cap)).
- **M4. The signed pass:** the procedure with `A3_SIGN_IDENTITY` and `A3_NOTARY_PROFILE` on a stock macOS 14 or later desktop, as a standard user. It must show Developer ID signing with the hardened runtime, notarization of the separate runner, and the case 2 matrix under the signed bundle.

Still missing: M4, and cross-plugin separation inside one container, since one helper bundle ID gives every plugin instance the same container.

Procedure: `bash docs/researches/2026-12-20-plugin-runner-a3/platform/macos/collect-evidence.sh`. It needs macOS 14 or later, Xcode command line tools, Node 24 and cargo.

### Windows: closed until the signed pass

The unsigned pass ([above](#macos-and-windows-hosted-runner-evidence-unsigned)) supports opening Route B on these conditions:

- **W1. Route B,** as everywhere. Route A also held under AppContainer + Job, but the engine choice rests on the reasons in the [outcome](#outcome).
- **W2. AppContainer with no capabilities inside a Job Object at every launch:** a per-process memory limit, an active-process limit of 1, a CPU hard cap and `KILL_ON_JOB_CLOSE`. Only the three standard handles are inherited. The environment block carries `SystemRoot`, `LOCALAPPDATA`, `TEMP` and `TMP`. The container SID is granted read and execute on the runner and the snapshot, and nothing more. If any step fails, return `sandbox_unavailable`.
- **W3. The engine limit set below the Job's memory limit.** Here the two were equal and the engine still answered first.
- **W4. The signed pass:** the procedure with `A3_SIGNTOOL_ARGS` on Windows 10 22H2 or 11 x64, as a standard user, with the Authenticode-signed engine.

Still missing: W4, a registry probe, and process-tree reclaim when the Host dies rather than exits.

Procedure: `powershell -ExecutionPolicy Bypass -File docs\researches\2026-12-20-plugin-runner-a3\platform\windows\collect-evidence.ps1`. It compiles the launcher with Windows PowerShell's `Add-Type`, and needs Node 24 and Rust with the MSVC toolchain.

## Findings for the proposal (not applied here)

1. **D7's "private temp 16 MiB" as a writable mount lets Route A load native code.** Measured: `native-addon` R. For Route B the private temp has no use, because there is no file API. The proposal should drop it, or define it as a Host-mediated API if a need appears.
2. **If Route B is chosen,** D9's follow-ups apply:
   - the runtime id changes from `byok-node` to `byok-js` in the manifest proposal's schema and in PRD references such as `requires: runtime.byokNode`;
   - D3's SEA role becomes the engine process;
   - D4's backends become defense in depth.

   The A3 implementation issue should carry these.
3. **`describe_tool_runtime()` must list Route B's globals,** and the engine should add the pure ones named above.
4. **The Host's SEA chain honours `NODE_OPTIONS`.** Measured on a runner built with it. This matters for any future Node helper, and possibly for the Host itself.
5. **D4's macOS backend must stage snapshots into the runner's App Sandbox container,** or pass descriptors, which was not tried. A runner outside its container's files cannot read the snapshot.
6. **D4's Windows launcher must put `LOCALAPPDATA`, `TEMP` and `TMP` in the runner's environment block,** or CreateProcess refuses the AppContainer process.
7. **D4's Linux Host must move itself into a leaf cgroup before it enables controllers in its delegated scope,** or cgroup v2 refuses with `EBUSY`. Measured as a non-root user on the hosted runner.

## Deviations and limits

- **This is a microVM, not a signed desktop install.**
  - The harness ran as root to own cgroup v1 controllers, and dropped runners to uid 65534.
  - The cgroup v2 delegated path is not exercised here. The hosted Linux run exercises it.
  - AppArmor is absent from the kernel. The hosted Linux run has it.
  - Signing and notarization were not possible.
- **Linux arm64 was not built.**
- **The hosted Linux run is a server image, not a stock desktop.** Its kernel is the cloud provider's, with Landlock ABI 8, and the procedure ran in a lingering user instance rather than a desktop session.
- **The macOS and Windows passes ran on GitHub-hosted VMs.** macOS had SIP disabled and an administrator user. Windows was a server edition with an administrator user. Neither was signed. This session's network could not download the workflow's artifacts, so the workflow prints the evidence in the job log, and the result files were copied from there.
- **Installed or downloaded for this research only:**
  - bubblewrap, installed with apt from the Ubuntu archive;
  - Node 26.15.1, downloaded and checked against its pinned SHA-256, because the Host chain needs it;
  - research-only dependencies, none added to any workspace package: the Rust crates `rquickjs` 0.15.0, `sha2` 0.10.9 and `libc` 0.2.192 (locked in `engine-qjs/Cargo.lock`), and the npm `postject` 1.0.0-alpha.6, fetched by `build-sea.mjs` for the Node 24 SEA.
- **Output location.** Output goes to `/var/tmp`, because the sandbox uid must traverse it.
- **Zombies.** The VM's init reaps orphaned zombies lazily. The cycle check waits up to 5 s for them, and the zombies seen at first look are recorded.
- **Shortened timeouts.** The deadline check uses a 1.5 s call budget, and the handshake-timeout check uses a shortened start-up budget. The policy values are 30 s and 10 s.
- **Case 5 was not run** (see above).
- **Repository changes outside the research folder.**
  - `.gitignore` ignores `docs/researches/**` by default, so it gained two whitelist lines for this report and its folder, like the existing entries for the proposals.
  - The CI path selector fails closed on unmapped files. [`scripts/ci/select-impact.mjs`](../../scripts/ci/select-impact.mjs) therefore lists this folder's non-markdown files exactly, as research evidence that selects only the docs checks, the same treatment as the earlier probe and mockup evidence. Its test covers the mapping.

## Raw data

The files in [`2026-12-20-plugin-runner-a3/results/`](2026-12-20-plugin-runner-a3/results/). For macOS and Windows, from hosted run 50719689881 on `d08ab53`:

- `macos-15-arm64-unsigned.json` and `windows-server-2025-x64-unsigned.json`: every record each procedure wrote;
- `macos-15-arm64-unsigned.md` and `windows-server-2025-x64-unsigned.md`, rendered from them by `harness/tabulate-platform.mjs`.

For Linux as a non-root user, from hosted run 50723388008 on `d1a1289`, in `ubuntu-24.04-x64-hosted/`:

- `facts.txt`: the procedure's platform facts;
- `run/` (as the machine is) and `run-apparmor-profile/` (with the bubblewrap profile): `results-1.json`, `results-2-3-4-8.json`, `results-7.json`, `sizes.txt` and `tables.md`.

For Linux on the research VM, from the clean-clone run of `8c4f9f3`:

- `results-2-3-4-8.json`: platform facts, policy, runners, every probe and check, and per-cycle timings;
- `results-1.json` and `results-7.json`;
- `sizes.txt`;
- `tables.md`, rendered from these results by `harness/summarize.mjs`;
- `compat.txt`, for case 6;
- `nsh-compat.txt`.
