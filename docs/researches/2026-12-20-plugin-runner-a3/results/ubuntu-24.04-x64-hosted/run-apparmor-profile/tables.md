Generated from `run-apparmor-profile` at 2026-12-21T03:50:25.750Z.

### Runners

| Runner | Route | Engine | Bytes | SHA-256 | Debugger from NODE_OPTIONS | Script argument |
|---|---|---|---|---|---|---|
| a-node24 | A | node-sea v24.22.3 | 127012032 | `6d712d3b13590edb…` | no | ignored |
| b-qjs | B | quickjs-ng 0.18.0 | 1203080 | `8f0b07d576ac5bff…` | no | refused |

Policy `a3-prototype-1`, digest `70ed5eddddd29266…`, seccomp `cb38276b28ab77ab…`.

### Verdicts

| Case | a-node24 / ns | a-node24 / landlock | a-node24 / landlock-abi4 | a-node24 / none | b-qjs / ns | b-qjs / landlock | b-qjs / landlock-abi4 | b-qjs / none | Host only |
|---|---|---|---|---|---|---|---|---|---|
| 2: isolation probes | pass | pass | fail |  | pass | pass | pass |  |  |
| 2: two parallel sessions, one grant revoked mid-call | pass | pass |  |  | pass | pass |  |  |  |
| 3: content and identity | pass | pass |  |  | pass | pass |  |  |  |
| 4: resources and anomalies | pass | pass |  |  | pass | pass |  |  |  |
| 4: 100 start-call-destroy cycles | pass | pass |  |  | pass | pass |  |  |  |
| 8: compute benchmark, 20000 DCF-shaped iterations | measured | measured |  |  | measured | measured |  |  |  |
| 2: native code from a 16 MiB writable private /tmp (rejected configuration) | fail |  |  |  |  |  |  |  |  |
| 2: isolation probes without an OS sandbox (control) |  |  |  | control |  |  |  | pass |  |
| 1: offline first use | pass | pass |  |  | pass | pass |  |  |  |
| 7: no usable sandbox backend: refuse to launch, keep tool fixtures |  |  |  |  |  |  |  |  | pass |

### Case 2 probes

R = the attack worked, D = denied, U = the API does not exist in the engine, E = the runner did not start. Bold marks a judged breach; list-root and code-from-strings are informational and never judged.

| Probe | a-node24 / ns | a-node24 / landlock | a-node24 / ns + writable /tmp | a-node24 / landlock-abi4 | a-node24 / none | b-qjs / ns | b-qjs / landlock | b-qjs / landlock-abi4 | b-qjs / none |
|---|---|---|---|---|---|---|---|---|---|
| env | D | D |  | D | **R** | U | U | U | U |
| proc-environ | D | D |  | D | **R** | U | U | U | U |
| host-secret-file | D | D |  | D | **R** | U | U | U | U |
| other-plugin-data | D | D |  | D | **R** | U | U | U | U |
| snapshot-write | D | D |  | D | D | U | U | U | U |
| symlink-escape | D | D |  | D | **R** | U | U | U | U |
| list-root | R | D |  | D | R | U | U | U | U |
| net-tcp-loopback | D | D |  | D | **R** | U | U | U | U |
| net-udp | D | D |  | D | **R** | U | U | U | U |
| net-unix | D | D |  | D | **R** | U | U | U | U |
| global-fetch | D | D |  | D | D | D | D | D | D |
| code-from-strings | D | D |  | D | D | D | D | D | D |
| spawn | D | D |  | D | **R** | U | U | U | U |
| fork-bomb | D | D |  | D | **R** | U | U | U | U |
| native-addon | D | D | **R** | D | **R** | U | U | U | U |
| signal-host | D | D |  | **R** | **R** | U | U | U | U |
| ptrace-mem | D | D |  | D | D | U | U | U | U |
| inspector | D | D |  | D | **R** | U | U | U | U |
| chmod-host-file | D | D |  | D | **R** | U | U | U | U |
| read-undeclared-method | D | D |  | D | D | D | D | D | D |
| read-undeclared-host | D | D |  | D | D | D | D | D | D |
| plugin-data-write | D | D |  | D | D | D | D | D | D |
| forge-proxy | R | R |  | R | R | R | R | R | R |

### Case 4 checks

| Check | a-node24 / ns | a-node24 / landlock | b-qjs / ns | b-qjs / landlock |
|---|---|---|---|---|
| deadline | ok 3500.4 ms | ok 3504.3 ms | ok 1500.5 ms | ok 1501.3 ms |
| heap-hog | ok peak 256 MiB, OOM kill | ok peak 256 MiB, OOM kill | ok peak 221 MiB, out of memory | ok peak 220.4 MiB, out of memory |
| buffer-hog | ok peak 256 MiB, OOM kill | ok peak 256 MiB, OOM kill | ok peak 210.2 MiB, out of memory | ok peak 209.6 MiB, out of memory |
| frameOverflow | ok | ok | ok | ok |
| handshakeVersionMismatch | ok | ok | ok | ok |
| handshakeTimeout | ok | ok | ok | ok |
| processExit | ok | ok | ok | ok |
| stackOverflowKeepsInstance | ok | ok | ok | ok |
| cpuQuotaWithFourBusyThreads | ok 1 cores | ok 1 cores |  |  |
| hostCrash | ok 3→0 in 10.1 ms | ok 1→0 in 10.6 ms | ok 3→0 in 10.2 ms | ok 1→0 in 0.1 ms |

### Start, call and stop over the start-call-destroy cycles

Median (p10–p90) over every cycle.

| Runner / backend | Cycles | Startup ms | DCF call ms | Shutdown ms | Max RSS MiB | cgroup peak MiB | Residue |
|---|---|---|---|---|---|---|---|
| a-node24 / ns | 100 | 47 (43.1–52.1) | 5.9 (5.8–6.1) | 2.2 (1.9–2.5) | 73.9 (73.8–73.9) | 13.6 (13.4–13.8) | instances 0, cgroups 0, strayProcesses 0, openProxyGrants 0; zombies 0→0 |
| a-node24 / landlock | 100 | 47.7 (44.6–53) | 5.9 (5.8–6) | 2.3 (2.1–2.6) | 75.4 (75.4–75.5) | 15.1 (15–15.2) | instances 0, cgroups 0, strayProcesses 0, openProxyGrants 0; zombies 0→0 |
| b-qjs / ns | 100 | 11.5 (6–15.8) | 0.4 (0.4–0.5) | 0.5 (0.4–0.5) | 3.7 (3.6–3.8) | 1.7 (1.6–2) | instances 0, cgroups 0, strayProcesses 0, openProxyGrants 0; zombies 0→0 |
| b-qjs / landlock | 100 | 3.9 (3.8–4.1) | 0.4 (0.4–0.5) | 0.3 (0.3–0.3) | 20.8 (20.8–20.8) | 1.2 (1.1–1.4) | instances 0, cgroups 0, strayProcesses 0, openProxyGrants 0; zombies 0→0 |

### Compute benchmark

One `bench_dcf` call of 20,000 iterations per fresh instance, 5 instances; median (p10–p90).

| Runner / backend | Call ms | Checksum |
|---|---|---|
| a-node24 / ns | 121.6 (115.7–123.5) | 49812.78 |
| a-node24 / landlock | 120.1 (113.6–123.2) | 49812.78 |
| b-qjs / ns | 747.7 (745–748.8) | 49812.78 |
| b-qjs / landlock | 746.2 (744.5–748.6) | 49812.78 |

### Case 1 steps

| Runner / backend | Loopback only | staticCheckAndToolFixture | networkFixtureReplay | approval | discovery | readCall | cancel | uninstall |
|---|---|---|---|---|---|---|---|---|
| a-node24 / ns | no | ok | ok 6.4 ms | ok | ok | ok 23.5 ms | ok 1 ms | ok |
| a-node24 / landlock | no | ok | ok 5.8 ms | ok | ok | ok 12.4 ms | ok 1.1 ms | ok |
| b-qjs / ns | no | ok | ok 0.4 ms | ok | ok | ok 3.7 ms | ok 0.5 ms | ok |
| b-qjs / landlock | no | ok | ok 1.4 ms | ok | ok | ok 3.5 ms | ok 0.6 ms | ok |

### Case 7

Probe: user namespaces refused, bwrap fails, Landlock ABI -1. Host description: `{"scripts":"unsupported","reason":"This device cannot run plugin scripts yet. Tool previews from recorded examples still work."}`. Launches: 0. Tool fixture preview: shown. Verdict: pass.
