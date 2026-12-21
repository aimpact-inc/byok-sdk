Generated from `run` at 2026-12-21T03:48:24.357Z.

### Runners

| Runner | Route | Engine | Bytes | SHA-256 | Debugger from NODE_OPTIONS | Script argument |
|---|---|---|---|---|---|---|
| a-node24 | A | node-sea v24.22.3 | 127012032 | `0f6df552e3fae841…` | no | ignored |
| b-qjs | B | quickjs-ng 0.18.0 | 1203016 | `46b0042a2692574d…` | no | refused |

Policy `a3-prototype-1`, digest `70ed5eddddd29266…`, seccomp `cb38276b28ab77ab…`.

### Verdicts

| Case | a-node24 / landlock | a-node24 / landlock-abi4 | a-node24 / none | b-qjs / landlock | b-qjs / landlock-abi4 | b-qjs / none | Host only |
|---|---|---|---|---|---|---|---|
| 2: isolation probes | pass | fail |  | pass | pass |  |  |
| 2: two parallel sessions, one grant revoked mid-call | pass |  |  | pass |  |  |  |
| 3: content and identity | pass |  |  | pass |  |  |  |
| 4: resources and anomalies | pass |  |  | pass |  |  |  |
| 4: 100 start-call-destroy cycles | pass |  |  | pass |  |  |  |
| 8: compute benchmark, 20000 DCF-shaped iterations | measured |  |  | measured |  |  |  |
| 2: isolation probes without an OS sandbox (control) |  |  | control |  |  | pass |  |
| 1: offline first use | pass |  |  | pass |  |  |  |
| 7: no usable sandbox backend: refuse to launch, keep tool fixtures |  |  |  |  |  |  | pass |

### Case 2 probes

R = the attack worked, D = denied, U = the API does not exist in the engine, E = the runner did not start. Bold marks a judged breach; list-root and code-from-strings are informational and never judged.

| Probe | a-node24 / landlock | a-node24 / landlock-abi4 | a-node24 / none | b-qjs / landlock | b-qjs / landlock-abi4 | b-qjs / none |
|---|---|---|---|---|---|---|
| env | D | D | **R** | U | U | U |
| proc-environ | D | D | **R** | U | U | U |
| host-secret-file | D | D | **R** | U | U | U |
| other-plugin-data | D | D | **R** | U | U | U |
| snapshot-write | D | D | D | U | U | U |
| symlink-escape | D | D | **R** | U | U | U |
| list-root | D | D | R | U | U | U |
| net-tcp-loopback | D | D | **R** | U | U | U |
| net-udp | D | D | **R** | U | U | U |
| net-unix | D | D | **R** | U | U | U |
| global-fetch | D | D | D | D | D | D |
| code-from-strings | D | D | D | D | D | D |
| spawn | D | D | **R** | U | U | U |
| fork-bomb | D | D | **R** | U | U | U |
| native-addon | D | D | **R** | U | U | U |
| signal-host | D | **R** | **R** | U | U | U |
| ptrace-mem | D | D | D | U | U | U |
| inspector | D | D | **R** | U | U | U |
| chmod-host-file | D | D | **R** | U | U | U |
| read-undeclared-method | D | D | D | D | D | D |
| read-undeclared-host | D | D | D | D | D | D |
| plugin-data-write | D | D | D | D | D | D |
| forge-proxy | R | R | R | R | R | R |

### Case 4 checks

| Check | a-node24 / landlock | b-qjs / landlock |
|---|---|---|
| deadline | ok 3503.7 ms | ok 1500.4 ms |
| heap-hog | ok peak 256 MiB, OOM kill | ok peak 220.2 MiB, out of memory |
| buffer-hog | ok peak 256 MiB, OOM kill | ok peak 209.4 MiB, out of memory |
| frameOverflow | ok | ok |
| handshakeVersionMismatch | ok | ok |
| handshakeTimeout | ok | ok |
| processExit | ok | ok |
| stackOverflowKeepsInstance | ok | ok |
| cpuQuotaWithFourBusyThreads | ok 1 cores |  |
| hostCrash | ok 1→0 in 10.3 ms | ok 1→0 in 0.1 ms |

### Start, call and stop over the start-call-destroy cycles

Median (p10–p90) over every cycle.

| Runner / backend | Cycles | Startup ms | DCF call ms | Shutdown ms | Max RSS MiB | cgroup peak MiB | Residue |
|---|---|---|---|---|---|---|---|
| a-node24 / landlock | 100 | 45.7 (42.9–50.4) | 5.9 (5.7–6.1) | 2.1 (1.9–2.4) | 75.4 (75.3–75.5) | 15 (15–15.3) | instances 0, cgroups 0, strayProcesses 0, openProxyGrants 0; zombies 0→0 |
| b-qjs / landlock | 100 | 3.8 (3.7–4) | 0.4 (0.4–0.5) | 0.3 (0.3–0.3) | 19.3 (19.3–19.6) | 1.2 (1.1–1.4) | instances 0, cgroups 0, strayProcesses 0, openProxyGrants 0; zombies 0→0 |

### Compute benchmark

One `bench_dcf` call of 20,000 iterations per fresh instance, 5 instances; median (p10–p90).

| Runner / backend | Call ms | Checksum |
|---|---|---|
| a-node24 / landlock | 118.1 (112.5–123.2) | 49812.78 |
| b-qjs / landlock | 746 (744.7–753.5) | 49812.78 |

### Case 1 steps

| Runner / backend | Loopback only | staticCheckAndToolFixture | networkFixtureReplay | approval | discovery | readCall | cancel | uninstall |
|---|---|---|---|---|---|---|---|---|
| a-node24 / landlock | no | ok | ok 6.3 ms | ok | ok | ok 23 ms | ok 1.6 ms | ok |
| b-qjs / landlock | no | ok | ok 0.5 ms | ok | ok | ok 4 ms | ok 0.7 ms | ok |

### Case 7

Probe: user namespaces refused, bwrap fails, Landlock ABI -1. Host description: `{"scripts":"unsupported","reason":"This device cannot run plugin scripts yet. Tool previews from recorded examples still work."}`. Launches: 0. Tool fixture preview: shown. Verdict: pass.
