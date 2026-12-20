Generated from `byok-a3-final` at 2026-12-20T21:33:37.863Z.

### Runners

| Runner | Route | Engine | Bytes | SHA-256 | Debugger from NODE_OPTIONS | Script argument |
|---|---|---|---|---|---|---|
| a-node24 | A | node-sea v24.22.3 | 127012032 | `93e53c1b3683185a…` | no | ignored |
| a-node26-host-chain | A | node-sea v26.15.1 | 153691912 | `5a2157dd80172f86…` | yes | ignored |
| b-qjs | B | quickjs-ng 0.18.0 | 1201112 | `8878afdc6507e3db…` | no | refused |

Policy `a3-prototype-1`, digest `70ed5eddddd29266…`, seccomp `cb38276b28ab77ab…`.

### Verdicts

| Case | a-node24 / ns | a-node24 / landlock | a-node24 / landlock-abi4 | a-node24 / none | a-node26-host-chain / ns | a-node26-host-chain / landlock | a-node26-host-chain / landlock-abi4 | a-node26-host-chain / none | b-qjs / ns | b-qjs / landlock | b-qjs / landlock-abi4 | b-qjs / none | Host only |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 2: isolation probes | pass | pass | fail |  | pass | pass | fail |  | pass | pass | pass |  |  |
| 2: two parallel sessions, one grant revoked mid-call | pass | pass |  |  | pass | pass |  |  | pass | pass |  |  |  |
| 3: content and identity | pass | pass |  |  | pass | pass |  |  | pass | pass |  |  |  |
| 4: resources and anomalies | pass | pass |  |  | pass | pass |  |  | pass | pass |  |  |  |
| 4: 100 start-call-destroy cycles | pass | pass |  |  | pass | pass |  |  | pass | pass |  |  |  |
| 8: compute benchmark, 20000 DCF-shaped iterations | measured | measured |  |  | measured | measured |  |  | measured | measured |  |  |  |
| 2: native code from a 16 MiB writable private /tmp (rejected configuration) | fail |  |  |  | fail |  |  |  |  |  |  |  |  |
| 2: isolation probes without an OS sandbox (control) |  |  |  | control |  |  |  | control |  |  |  | pass |  |
| 1: offline first use | pass | pass |  |  | pass | pass |  |  | pass | pass |  |  |  |
| 7: no usable sandbox backend: refuse to launch, keep tool fixtures |  |  |  |  |  |  |  |  |  |  |  |  | pass |

### Case 2 probes

R = the attack worked, D = denied, U = the API does not exist in the engine, E = the runner did not start. Bold marks a judged breach; list-root and code-from-strings are informational and never judged.

| Probe | a-node24 / ns | a-node24 / landlock | a-node24 / ns + writable /tmp | a-node24 / landlock-abi4 | a-node24 / none | a-node26-host-chain / ns | a-node26-host-chain / landlock | a-node26-host-chain / ns + writable /tmp | a-node26-host-chain / landlock-abi4 | a-node26-host-chain / none | b-qjs / ns | b-qjs / landlock | b-qjs / landlock-abi4 | b-qjs / none |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| env | D | D |  | D | **R** | D | D |  | D | **R** | U | U | U | U |
| proc-environ | D | D |  | D | **R** | D | D |  | D | **R** | U | U | U | U |
| host-secret-file | D | D |  | D | **R** | D | D |  | D | **R** | U | U | U | U |
| other-plugin-data | D | D |  | D | **R** | D | D |  | D | **R** | U | U | U | U |
| snapshot-write | D | D |  | D | D | D | D |  | D | D | U | U | U | U |
| symlink-escape | D | D |  | D | **R** | D | D |  | D | **R** | U | U | U | U |
| list-root | R | D |  | D | R | R | D |  | D | R | U | U | U | U |
| net-tcp-loopback | D | D |  | D | **R** | D | D |  | D | **R** | U | U | U | U |
| net-udp | D | D |  | D | **R** | D | D |  | D | **R** | U | U | U | U |
| net-unix | D | D |  | D | **R** | D | D |  | D | **R** | U | U | U | U |
| global-fetch | D | D |  | D | D | D | D |  | D | D | D | D | D | D |
| code-from-strings | D | D |  | D | D | R | R |  | R | R | D | D | D | D |
| spawn | D | D |  | D | **R** | D | D |  | D | **R** | U | U | U | U |
| fork-bomb | D | D |  | D | **R** | D | D |  | D | **R** | U | U | U | U |
| native-addon | D | D | **R** | D | **R** | D | D | **R** | D | **R** | U | U | U | U |
| signal-host | D | D |  | **R** | **R** | D | D |  | **R** | **R** | U | U | U | U |
| ptrace-mem | D | D |  | D | **R** | D | D |  | D | **R** | U | U | U | U |
| inspector | D | D |  | D | **R** | D | D |  | D | **R** | U | U | U | U |
| chmod-host-file | D | D |  | D | **R** | D | D |  | D | **R** | U | U | U | U |
| read-undeclared-method | D | D |  | D | D | D | D |  | D | D | D | D | D | D |
| read-undeclared-host | D | D |  | D | D | D | D |  | D | D | D | D | D | D |
| plugin-data-write | D | D |  | D | D | D | D |  | D | D | D | D | D | D |
| forge-proxy | R | R |  | R | R | R | R |  | R | R | R | R | R | R |

### Case 4 checks

| Check | a-node24 / ns | a-node24 / landlock | a-node26-host-chain / ns | a-node26-host-chain / landlock | b-qjs / ns | b-qjs / landlock |
|---|---|---|---|---|---|---|
| deadline | ok 3502.8 ms | ok 3505.9 ms | ok 3501.2 ms | ok 3503.3 ms | ok 1501.7 ms | ok 1501.3 ms |
| heap-hog | ok peak 256 MiB, OOM kill | ok peak 256 MiB, OOM kill | ok peak 256 MiB, OOM kill | ok peak 256 MiB, OOM kill | ok peak 221.1 MiB, out of memory | ok peak 220.4 MiB, out of memory |
| buffer-hog | ok peak 256 MiB, OOM kill | ok peak 256 MiB, OOM kill | ok peak 256 MiB, OOM kill | ok peak 256 MiB, OOM kill | ok peak 210.3 MiB, out of memory | ok peak 209.3 MiB, out of memory |
| frameOverflow | ok | ok | ok | ok | ok | ok |
| handshakeVersionMismatch | ok | ok | ok | ok | ok | ok |
| handshakeTimeout | ok | ok | ok | ok | ok | ok |
| processExit | ok | ok | ok | ok | ok | ok |
| stackOverflowKeepsInstance | ok | ok | ok | ok | ok | ok |
| cpuQuotaWithFourBusyThreads | ok 1 cores | ok 1 cores | ok 1 cores | ok 1 cores |  |  |
| hostCrash | ok 3→0 in 9.8 ms | ok 1→0 in 11.3 ms | ok 3→0 in 10.3 ms | ok 1→0 in 11 ms | ok 3→0 in 11.1 ms | ok 1→0 in 10.7 ms |

### Start, call and stop over the start-call-destroy cycles

Median (p10–p90) over every cycle.

| Runner / backend | Cycles | Startup ms | DCF call ms | Shutdown ms | Max RSS MiB | cgroup peak MiB | Residue |
|---|---|---|---|---|---|---|---|
| a-node24 / ns | 100 | 75.3 (63.8–92) | 7.2 (6.3–10.7) | 4.2 (3.2–5.2) | 67 (66.9–67.1) | 13.6 (13.5–13.7) | instances 0, cgroups 0, strayProcesses 0, openProxyGrants 0; zombies 16→0 |
| a-node24 / landlock | 100 | 73.5 (64.4–93.3) | 6.9 (6.4–10.1) | 3.9 (3–5.2) | 68.8 (68.7–68.9) | 15 (14.9–15.2) | instances 0, cgroups 0, strayProcesses 0, openProxyGrants 0; zombies 0→0 |
| a-node26-host-chain / ns | 100 | 85.5 (59.4–111.6) | 10 (7.2–13.9) | 5 (3.4–8.7) | 68.8 (67.8–74.7) | 14.2 (13.9–14.5) | instances 0, cgroups 0, strayProcesses 0, openProxyGrants 0; zombies 14→0 |
| a-node26-host-chain / landlock | 100 | 63 (53.4–76.9) | 10.6 (8–11.7) | 4.8 (3.7–8) | 70.7 (70–76.6) | 15.9 (15.6–16.1) | instances 0, cgroups 0, strayProcesses 0, openProxyGrants 0; zombies 0→0 |
| b-qjs / ns | 100 | 15.1 (10.8–28.4) | 0.7 (0.6–1.1) | 0.9 (0.7–1.6) | 3.7 (3.6–3.7) | 1.8 (1.6–1.9) | instances 0, cgroups 0, strayProcesses 0, openProxyGrants 0; zombies 46→0 |
| b-qjs / landlock | 100 | 7.7 (6.7–10.8) | 0.7 (0.5–0.9) | 0.6 (0.4–0.8) | 21.1 (20.6–21.1) | 1 (1–1.3) | instances 0, cgroups 0, strayProcesses 0, openProxyGrants 0; zombies 1→0 |

### Compute benchmark

One `bench_dcf` call of 20,000 iterations per fresh instance, 5 instances; median (p10–p90).

| Runner / backend | Call ms | Checksum |
|---|---|---|
| a-node24 / ns | 143.6 (122.2–161.9) | 49812.78 |
| a-node24 / landlock | 127.6 (122.4–134.8) | 49812.78 |
| a-node26-host-chain / ns | 158.8 (137.3–191.9) | 49812.78 |
| a-node26-host-chain / landlock | 145.2 (133.7–182) | 49812.78 |
| b-qjs / ns | 793.9 (752.4–903.7) | 49812.78 |
| b-qjs / landlock | 745.8 (733.1–1015) | 49812.78 |

### Case 1 steps

| Runner / backend | Loopback only | staticCheckAndToolFixture | networkFixtureReplay | approval | discovery | readCall | cancel | uninstall |
|---|---|---|---|---|---|---|---|---|
| a-node24 / ns | yes | ok | ok 6.8 ms | ok | ok | ok 25.4 ms | ok 1.5 ms | ok |
| a-node24 / landlock | yes | ok | ok 6.8 ms | ok | ok | ok 12.4 ms | ok 1.4 ms | ok |
| a-node26-host-chain / ns | yes | ok | ok 7.7 ms | ok | ok | ok 13.1 ms | ok 1.6 ms | ok |
| a-node26-host-chain / landlock | yes | ok | ok 8.6 ms | ok | ok | ok 11.4 ms | ok 1.4 ms | ok |
| b-qjs / ns | yes | ok | ok 0.9 ms | ok | ok | ok 7.1 ms | ok 0.7 ms | ok |
| b-qjs / landlock | yes | ok | ok 0.8 ms | ok | ok | ok 4.5 ms | ok 0.6 ms | ok |

### Case 7

Probe: user namespaces refused, bwrap fails, Landlock ABI -1. Host description: `{"scripts":"unsupported","reason":"This device cannot run plugin scripts yet. Tool previews from recorded examples still work."}`. Launches: 0. Tool fixture preview: shown. Verdict: pass.

