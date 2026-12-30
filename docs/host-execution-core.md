# Host guide

How a Host gives work to the devices of its users: one process beside the daemon, or a service on Postgres.
The Host is `App` and `Runs` of `@byok-sdk/host`. The rules of a run and of an attempt are pure functions in
`@byok-sdk/kernel`, the same as in byok-rust. The API is in the [README](../packages/host/README.md) and in the types.

The Bots of [`@byok-sdk/bot-collaboration`](../packages/bot-collaboration/README.md) work on the same `Runs`.
Releases up to 0.57 had an execution core with a ledger here. It is gone; see
[#3611](https://github.com/aimpact-inc/byok-sdk/issues/3611).

## 1. Ownership and topology

| Record | Meaning | Who owns it |
| --- | --- | --- |
| Run | One request of a user for one Agent on one device, with its conclusion | Host |
| Attempt | One offer of the run to the device, `<run id>.<number>`. The device calls it the task | Host, and the device from the claim to the terminal |
| Request | The content of the run: the offer that every attempt has, and the context of its message | Host, until `clean` |
| Row | State of the product or of a package beside the runs, for example a routine or a card | the code that owns the area |

**Topology L** has the Host and the daemon on the same device. `openEmbeddedHost` of `@byok-sdk/host/node` opens the Host on
one SQLite file, and `listenLoopback` serves it. Keep the port the same after a restart, so that the daemon finds it.
`openPersonalHostDevice` of `@byok-sdk/cli` puts both together.

**Topology H** has the Host as a service on Postgres and R2, on Node or on Cloudflare Workers. The daemon stays on the device.
Such a Host also follows the [hosted Host contract](hosted-host-contract.md).

Neither topology runs work of an Agent in the cloud or keeps the model keys of a user there.
A chat platform is an adapter of the Host, see the [adapter guide](host-im-adapter.md).

## 2. Composition

```ts
import { openEmbeddedHost } from '@byok-sdk/host/node';

const host = await openEmbeddedHost({
  productId: 'my-product',
  path: './host.sqlite',
  keepMs: 90n * 86_400_000n,
  onError: console.error,
});
```

- One process at a time can have the file open. A file of another schema version is refused and stays as it is.
- `keepMs` says how long the content of an ended run stays, at least seven days. There is no default.
- The rows of the product are in the same database. Another database cannot be in the same commit.
- `close()` ends the held polls, waits for the timer and closes the file.

`examples/basic/server.ts` is a whole Host on SQLite, `examples/hosted-bot-collaboration-worker` one on Postgres.

## 3. Queue

The device does one piece of work at a time for each home. So the runs of one queue go one after the other, in the order of
their submission. The queue is the device, the Agent and the home of the run:

- `{ access: 'writer' }`: one queue for each Agent, for a user, a routine and a Bot alike.
- `{ access: 'reader', lane }`: one queue for each lane, beside the writer. A reader that needs what a writer wrote is
  submitted after that writer ended.

A new revision of the profile of an Agent does not make a new queue. The device can still decline an offer because it is busy
(`retryable: true`), and the run then waits for its next attempt.

## 4. From a submission to a conclusion

```ts
import { runId } from '@byok-sdk/kernel';
import { DEFAULT_RUN_RETRY } from '@byok-sdk/kernel/run';

await host.runs.submit(host.tenant, {
  run: runId('report-2026-12-30'),
  installation,
  offer,                       // what every attempt offers, see `HostOfferPlainPayload`
  home: { access: 'writer' },
  wait: 3_600_000n,            // how long the run may wait for a claim
  retry: DEFAULT_RUN_RETRY,
}, BigInt(Date.now()));
```

The product chooses the run id. **The same work under the same id is a replay**, also after a lost answer or a restart, so a
product repeats a submission until it has an answer. Other work under that id is `RunIdReusedError`. Everything about a
submission is one commit: the run, its request, the blobs that it names and the message for the device.

A run is `queued`, `offered`, `working`, `stopping`, `waiting` or `ended`, and it ends once:

| Conclusion | When |
| --- | --- |
| `completed` | The device reported `task.complete` |
| `failed` | The device reported `task.fail`, and there is no other attempt. The reason `interrupted` says that the daemon was stopped in the middle |
| `declined` | The device declined, and there is no other attempt |
| `cancelled` | `Runs.cancel`, with the reason of the user, or the work was given up (`retire`, a revoked device) |
| `expired` | Nobody claimed it within `wait` |

- `Runs.get` gives the run, `Runs.terminal` what the device said, word for word, and `Runs.facts` when each step was.
- **Cancel.** Work that no device claimed ends at once, and its offer is not delivered any more. Claimed work is `stopping`
  until the device answers; the conclusion is `cancelled` whatever the answer is. To give up without the device, apply the
  command `retire`.
- **Next attempt.** `retry.delays` has one entry for each further attempt. A decline is tried again when the device says
  `retryable`. A failure is tried again only when also `retry.failures` is set, because the work of the first attempt can have
  had effects. An interruption is never tried again. Decide nothing by the text of a reason.
- **Sealed input** is bound to its first attempt, so such a run has no retry. Submit a new run with input that is sealed again.
  The template of a routine is bound to the routine and its version, and can be offered again.

`wait` ends with the claim. How long claimed work may take is a limit in the offer.

## 5. What else is in the commit

A product writes its own rows together with a step. So there is no second record to compare after a crash.

- A `Join` goes with a step that the product takes (`Runs.apply`). It reads rows, returns checks and changes, and can refuse
  the step. After a lost race it runs again.
- The `Follower` of the Host hears every step, also those of a device or of the timer, and adds rows or new work. It cannot
  refuse. An error writes nothing, and the step comes again, so it throws only for what can pass.
- `agentMessage.consume` takes the message that an offer asks for (`messageEgress`). It is asked again until it answers, so
  one message has one effect only when the product knows its attempt again. `held` says that the product cannot decide yet.
- Work outside of the database, for example a call to a service, is an action (`Actions` of `@byok-sdk/host/extensions`): the
  row says that it starts, and after a crash the Host asks what became of it instead of doing it twice.

**Time.** A run, an action or a row of the product has the time when somebody has to look at it (`due`). `Alarm` waits for the
first one and looks again after each commit. `openEmbeddedHost` has one; add sources with `host.wake(source)`. On a service,
call `Runs.advance` at `Runs.nextWake()`. The time is the wall clock, so what came due during a sleep runs after it.

Watching is not a commit. `App.watch` shows the output of a run while it works, `RunStore.listenTenant` tells that something
was written, and the `observer` hears of messages. All three can miss something; the run is what counts.

## 6. Routines

A routine is a row of the product. `Schedule` computes its next local time, with the time zone and its changes. The step of
one planned time writes the row with the next time and submits the run, with the planned time in the run id. So one planned
time starts one run, however often the timer rings.

What happens to times that were missed, to a routine that is still working and to a changed definition is a rule of the
product. The Bots have such rules (`Routines` in `@byok-sdk/bot-collaboration`).

## 7. Device sleep (optional)

This is a Host feature. The SDK daemon and launcher hold no power assertion.
The Host can prevent idle system sleep while it has work to run. The setting is off by default.

Three mechanisms are independent:

- Idle-sleep prevention keeps the device awake while it has admitted work. This subsection defines it.
- The timer of the Host looks at the wall clock again after sleep (section 5).
- How many missed times of a routine run after sleep is a rule of the product (section 6).

A sleeping or powered-off device runs no routine. This is a BYOK limit in [platform PRD section 15](researches/2026-10-13_bot-platform-prd.md).
This feature does not change that limit. It does not wake the device for a routine.
The setting text must tell the user this.

Rules:

1. Off by default. If the user has not enabled the setting, the Host never requests an assertion.
2. Hold the assertion only when `enabled && onAC && activeCount > 0`.
3. Prevent idle system sleep only. Let the display sleep.
4. Hold one assertion for all active work. Release it immediately when the count becomes zero,
   the device changes to battery power, or the user disables the setting.
   Request it again when the device is on AC power and the count is above zero.
5. Do not block user sleep, lid-close sleep or low-battery sleep.
6. Leave no assertion after the Host process exits, also after a crash.
   Use an OS mechanism that the kernel or OS service releases with the process.
7. Show the state and its cause: off; active with the task count; inactive with no active task;
   inactive on battery power; or inactive because the OS denied the request.

The active count includes these items for this device. Count each run once.

- A run in the phase `offered`, `working` or `stopping`. At most one run of each queue has one (section 3).

Do not count a run that waits for its next attempt (`waiting`) or for its queue (`queued`).
When a run ends, the next one of the queue is offered in the same commit.
Compute the count again after each commit (`RunStore.listenTenant`), each change of the power source or of the setting,
and at the start of the Host.

| Platform | Request | Release | Process exit | Power source | Assertion list |
| --- | --- | --- | --- | --- | --- |
| macOS | `IOPMAssertionCreateWithName` with `kIOPMAssertionTypePreventUserIdleSystemSleep` | `IOPMAssertionRelease` | Released by the OS | IOKit power source; Electron `on-ac` and `on-battery` | `pmset -g assertions` |
| Windows | `PowerCreateRequest`, then `PowerSetRequest(PowerRequestSystemRequired)` | `PowerClearRequest`, then `CloseHandle` | Handle closes with the process (inferred) | `GetSystemPowerStatus`; Electron `on-ac` and `on-battery` | `powercfg /requests` |
| Linux, GNOME | gnome-session `Inhibit` with flag 4 (suspend) | `Uninhibit`, or disconnect from the session bus | Released at bus disconnect | Poll Electron `powerMonitor.isOnBatteryPower()` | `gnome-session-inhibit --list` |
| Linux, other | logind `Inhibit("idle", who, why, "block")` | Close the returned file descriptor | The kernel closes the descriptor | Same as GNOME | `systemd-inhibit --list` |

Sources: [Apple assertion type](https://developer.apple.com/documentation/iokit/kiopmassertiontypepreventuseridlesystemsleep),
[IOKit release notes](https://developer.apple.com/library/archive/releasenotes/Darwin/RN-IOKitPowerManagment/index.html),
[PowerSetRequest](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-powersetrequest),
[modern standby](https://learn.microsoft.com/en-us/windows-hardware/design/device-experiences/prepare-software-for-modern-standby),
[logind inhibitor locks](https://www.freedesktop.org/software/systemd/man/latest/org.freedesktop.login1.html),
[logind.conf](https://www.freedesktop.org/software/systemd/man/latest/logind.conf.html),
[gnome-session Inhibit](https://gnome.pages.gitlab.gnome.org/gnome-session/re04.html),
[Electron powerSaveBlocker](https://www.electronjs.org/docs/latest/api/power-save-blocker) and
[Electron powerMonitor](https://www.electronjs.org/docs/latest/api/power-monitor).

- macOS: this assertion type does not stop lid-close, Apple menu or low-battery sleep. The display can sleep.
  Do not copy `caffeinate -dimsu`. Its `-d` keeps the display awake. Its `-s` creates a system-sleep assertion.
- Electron: use `powerSaveBlocker.start('prevent-app-suspension')`. It allows the display to sleep.
  Do not use `prevent-display-sleep`. It has higher precedence and keeps the display on.
  Electron has no `on-ac` or `on-battery` event on Linux, so poll the power source there.
- Windows: prefer a power request to `SetThreadExecutionState`. That state belongs to the calling thread.
  No Microsoft document says that a power request ends with its process. Test rule 6 on a real device.
- Windows conflict: `PowerSetRequest` says that user sleep ends power requests.
  Examples of user sleep are the power button, lid close and the Start menu.
  The modern standby guide says that a power request on AC power can block one standby phase indefinitely.
  Test lid close and the power button on a Modern Standby device. Use the result in the setting text.
- Linux: do not take a `sleep` lock. Since systemd 257, a `block` lock also stops sleep that its own holder requests.
  The power and sleep keys obey it, so it breaks rule 5. Lid close ignores inhibitors by default (`LidSwitchIgnoreInhibited=yes`).
- Linux, GNOME: a logind `idle` lock is not sufficient. That lock affects only logind `IdleAction`, which defaults to `ignore`.
  GNOME automatic suspend checks gnome-session inhibitors. This comes from gnome-settings-daemon source, not from a document.
  gnome-session documents `Inhibit` as an internal D-Bus API. Record the GNOME version in the checklist.
- Linux, other desktops: the desktop power manager decides automatic suspend. Test each desktop before you claim support.
  A logind `idle` lock is effective only where the desktop power manager or `IdleAction` obeys it.
  Taking a logind lock needs polkit permission. Report a denied request as inactive with its cause.

### Device sleep acceptance

This repository has no Host app, so it records no device result.
The downstream Host runs this checklist on one real device for each platform: macOS, Windows and Linux.
Record the command output for each row. On Linux, record the desktop and its version.
Claim support only for the desktops that you tested.

| Rule | Scenario | Expected result | Evidence |
| --- | --- | --- | --- |
| 1 | Setting off. A task runs. Idle time exceeds the system sleep time. | The system sleeps as configured. | No Host assertion in the list. |
| 2, 3 | Setting on, AC power. A task runs. The user is idle. | The system stays awake. The display sleeps as configured. | Exactly one Host assertion. Its reason includes the Host name. |
| 4 | Setting on. The last task ends. | The assertion is released. | No Host assertion in the list. |
| 4 | Setting on. A task runs. Disconnect AC power. | The assertion is released. Battery sleep settings apply. | No Host assertion in the list. |
| 4 | Setting on, battery power. A task runs. Connect AC power. | The assertion is requested again. | Exactly one Host assertion. |
| 5 | Setting on. Close the lid with no external display. | The system sleeps. | System log after wake. |
| 5 | Setting on. The user selects sleep, or presses the power button. | The system sleeps. | System log after wake. |
| 6 | Setting on. Kill the Host process with `kill -9` or Task Manager. | The assertion is released. | No Host assertion in the list. |
| 4 | Setting on. The user disables the setting. | The assertion is released. | No Host assertion in the list. |
| — | A routine is due while the system sleeps. | It does not run. After wake, it runs as the product decides. | The runs of the Host. |
| 5 | Windows Modern Standby device, AC power. Close the lid. | Record the actual result. Compare it with the Windows conflict above. | `powercfg /requests`, `powercfg /sleepstudy`. |

## 8. Memory and resident files of an Agent

The Host has no command that reads, changes or restores the memory of an Agent (#3503). Only the tasks of the Agent change it.
The Host adds no memory to an instruction: the device carries `MEMORY.md` into a fresh task
([ADR-048](adr/ADR-0048-device-injects-resident-memory.md)). `Runs.giveHome` gives the device the text of the home of an Agent.

## 9. Content

`Runs.clean` removes the request, the result, the texts of messages, steers and reasons, and the hold on blobs of a run that
ended before `keepMs`. `Runs.redact` does the same at once for one run that ended, because a user asked for it. What stays is
the run with its conclusion without texts and the SHA-256 of the request, so that no late report or repeated submission starts something again.

[security.md](security.md#hosted-surface-threat-model) says who can read what until then.
