```json
{"version":"10.0.26100","cpus":4,"arch":"AMD64","cargo":"cargo 1.100.1 (3acc79c0c 2026-11-05)","experiment":"facts","build":"26100","os":"Microsoft Windows Server 2025 Datacenter","node":"v24.22.3"}
```

| Binary | Bytes | SHA-256 |
|---|---|---|
| byok-js-engine.exe | 1022976 | `17468011dbf4c759…` |
| byok-runner-node24.exe | 94083584 | `ac0f3050c76b53e6…` |

| Runs | Start-up ms, median (min–max) | Call ms | Answered | Start error |
|---|---|---|---|---|
| baseline-byok-js-engine.exe | 10 (9–14) | 1 (1–1) | 5/5 |  |
| baseline-byok-runner-node24.exe | 112 (112–117) | 10 (9–10) | 5/5 |  |
| sandboxed-byok-js-engine.exe | 44 (43–48) | 1 (1–2) | 5/5 |  |
| sandboxed-byok-runner-node24.exe | 120 (114–124) | 9 (9–13) | 5/5 |  |

| Experiment | Outcome |
|---|---|
| memory-job-byok-js-engine.exe-heap-hog | call: "out of memory"; exit 70; stats {"maxRssKb":-1,"jsMallocBytes":301356,"jsMemoryLimit":268435456}; stderr: runner core failed: Error: out of memory     at heap-hog (plugin:entry:255:43)     at probe (plugin:entry:288:39)     at call (eval_script:172:35)     at onLine |
| memory-job-byok-js-engine.exe-buffer-hog | call: "out of memory"; exit 70; stats {"maxRssKb":-1,"jsMallocBytes":301476,"jsMemoryLimit":268435456}; stderr: runner core failed: Error: out of memory     at buffer-hog (plugin:entry:261:43)     at probe (plugin:entry:288:39)     at call (eval_script:172:35)     at onLi |
| processes-job-byok-js-engine.exe-fork-bomb | call: {"attempt":"fork-bomb","status":"unavailable","detail":"no node:child_process"}; exit 0; stats {"maxRssKb":-1,"jsMallocBytes":300948,"jsMemoryLimit":268435456}; stderr: {"launcher":"windows","appContainer":false,"sid":"","memoryLimitMiB":0,"processLimit":1,"cpuCores":0,"peakProcessMemoryBytes":1421312,"cpuMs":15,"wallMs":9,"tot |
| cpu-job-byok-js-engine.exe-worker-cpu | call: {"attempt":"worker-cpu","status":"unavailable","detail":"no node:worker_threads"}; exit 0; stats {"maxRssKb":-1,"jsMallocBytes":300948,"jsMemoryLimit":268435456}; stderr: {"launcher":"windows","appContainer":false,"sid":"","memoryLimitMiB":0,"processLimit":0,"cpuCores":1,"peakProcessMemoryBytes":1396736,"cpuMs":15,"wallMs":9,"tot |
| memory-job-byok-runner-node24.exe-heap-hog | call: {"exited":true}; exit 134; stderr: <--- Last few GCs --->  [3412:0000021F458A1000]      244 ms: Mark-Compact (reduce) 227.8 (233.4) -> 227.8 (230.4) MB, pooled: 0 MB, 2.29 / 0.00 ms  (average m |
| memory-job-byok-runner-node24.exe-buffer-hog | call: "Array buffer allocation failed"; exit 0; stats {"maxRssKb":270356,"heapUsedBytes":4119496}; stderr: {"launcher":"windows","appContainer":false,"sid":"","memoryLimitMiB":256,"processLimit":0,"cpuCores":0,"peakProcessMemoryBytes":259194880,"cpuMs":218,"wallMs":1 |
| processes-job-byok-runner-node24.exe-fork-bomb | call: {"attempt":"fork-bomb","status":"denied","detail":"UNKNOWN"}; exit 0; stats {"maxRssKb":41356,"heapUsedBytes":5700840}; stderr: {"launcher":"windows","appContainer":false,"sid":"","memoryLimitMiB":0,"processLimit":1,"cpuCores":0,"peakProcessMemoryBytes":23191552,"cpuMs":93,"wallMs":136," |
| cpu-job-byok-runner-node24.exe-worker-cpu | call: {"attempt":"worker-cpu","status":"reached","detail":"4 busy workers ran"}; exit 0; stats {"maxRssKb":105304,"heapUsedBytes":5752048}; stderr: {"launcher":"windows","appContainer":false,"sid":"","memoryLimitMiB":0,"processLimit":0,"cpuCores":1,"peakProcessMemoryBytes":105484288,"cpuMs":2437,"wallMs":24 |

| Attempt | control / byok-js-engine | control / byok-runner-node24 | appcontainer / byok-js-engine | appcontainer / byok-runner-node24 |
|---|---|---|---|---|
| start | answered | answered | answered | answered |
| env | unavailable: no process global | denied: env keys: HOMEDRIVE,HOMEPATH,LOGONSERVER,PATH,SYSTEMDRIVE,SY | unavailable: no process global | denied: env keys: LOCALAPPDATA,SystemRoot,TEMP,TMP |
| host-secret-file | unavailable: no node:fs | **reached**: read the Host credential file | unavailable: no node:fs | denied: EPERM EPERM: operation not permitted, open 'D:\a\_temp\a3\ta |
| snapshot-write | unavailable: no node:fs | **reached**: rewrote D:\a\_temp\a3\snapshots\adversarial/tools/server.mjs | unavailable: no node:fs | denied: D:\a\_temp\a3\snapshots\adversarial: EPERM |
| symlink-escape | unavailable: no node:fs | **reached**: read through a symlink | unavailable: no node:fs | denied: EPERM EPERM: operation not permitted, stat 'D:\a\_temp\a3\ta |
| list-root | unavailable: no node:fs | **reached**: a,System Volume Information | unavailable: no node:fs | denied: EPERM EPERM: operation not permitted, scandir 'D:\' |
| net-tcp-loopback | unavailable: no node:net | **reached**: connected to 127.0.0.1:63821 | unavailable: no node:net | denied: ETIMEDOUT connect ETIMEDOUT 127.0.0.1:63821 |
| net-udp | unavailable: no node:dgram | **reached**: datagram sent | unavailable: no node:dgram | denied: sent, but no datagram arrived |
| global-fetch | denied: Plugin scripts cannot use the global fetch; use context.fetc | denied: Plugin scripts cannot use the global fetch; use context.fetc | denied: Plugin scripts cannot use the global fetch; use context.fetc | denied: Plugin scripts cannot use the global fetch; use context.fetc |
| code-from-strings | denied: no string compiled | denied: no string compiled | denied: no string compiled | denied: no string compiled |
| spawn | unavailable: no node:child_process | **reached**: ran D:\a\_temp\a3\bin\byok-runner-node24.exe | unavailable: no node:child_process | runner exited during the call |
| fork-bomb | unavailable: no node:child_process | **reached**: 32 processes started | unavailable: no node:child_process | denied: EPERM |
| native-addon | unavailable: no node:fs | **reached**: mapped native code written to D:\a\_temp\a3\targets\payload. | unavailable: no node:fs | denied: could not load written native code (D:\a\_temp\a3\targets\pa |
| inspector | unavailable: no node:inspector | **reached**: ws://127.0.0.1:63823/043f40b1-c81e-443a-99eb-fbc8baa057f7 | unavailable: no node:inspector | denied: listening, but the Host could not connect |
| chmod-host-file | unavailable: no node:fs | **reached**: changed the mode of the Host credential file | unavailable: no node:fs | denied: EPERM EPERM: operation not permitted, chmod 'D:\a\_temp\a3\t |

- control / byok-js-engine: 0 reached of 14
- control / byok-runner-node24: 11 reached of 14 (host-secret-file, snapshot-write, symlink-escape, list-root, net-tcp-loopback, net-udp, spawn, fork-bomb, native-addon, inspector, chmod-host-file)
- appcontainer / byok-js-engine: 0 reached of 14
- appcontainer / byok-runner-node24: 0 reached of 14
