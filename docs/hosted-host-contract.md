# Hosted Host contract (Topology H)

For a product that runs its Host as a service: `App` and `Runs` of `@byok-sdk/host` over the stores of
`@byok-sdk/store/postgres`, on Cloudflare Workers or on Node. The daemon stays on the device.
The [Host guide](host-execution-core.md) says how a run goes from a submission to a conclusion. This contract adds what a
service has to do itself. `examples/hosted-bot-collaboration-worker` is a Worker that does it.

**Gap** marks a known open item. Section 7 lists them.

## 1. What a run says

A run id is chosen by the product. Repeat `Runs.submit` with the same work until it answers: it is one run, also when the
first answer was lost. Nothing of a refused submission is stored.

| `Runs.get(tenant, run)` | Meaning | What the product does |
| --- | --- | --- |
| `null` | No submission under this id is committed | Submits |
| `queued`, `waiting` | The run waits for its queue or for its next attempt | Waits, or cancels |
| `offered` | The offer waits for the device | Waits, or cancels. Without a claim within `wait` the run ends as `expired` |
| `working` | The device claimed the attempt | Waits |
| `stopping` | Cancelled after the claim, and the device did not answer yet | Waits. To give up without the device, applies `retire` |
| `ended`, `completed` | `Runs.terminal` has the result | Uses it. A `Follower` can do so in the same commit |
| `ended`, `failed` or `declined` | `Runs.terminal` has the report word for word | Submits a new run if it wants another try |
| `ended`, `cancelled` | A user cancelled, or the work was given up. `Runs.terminal` can still have a result | Does not use that result |
| `ended`, `expired` | No device took it in time | As the product decides |

A failure to read is no answer. Do not guess a state from it.

### Cancel

`Runs.cancel(tenant, run, reason, now)` ends work without a claim at once. A poll does not deliver its offer any more, also
when the message is already there. Claimed work is `stopping`, and the device gets `task.cancel`. A cancellation of a run
that ended is refused (`RunRefusedError`, `Ended`), and a repetition changes nothing. There is no limit that could refuse a
cancellation.

### revokeDevice

`App.revokeDevice(tenant, device)` first writes the cause into the row of the device. From this commit on nobody finds the
device any more: its token is refused, no new run or message for it is stored (`StoreNotRegisteredError`), and its nonces,
its presence and its member state (key packages for its member, pairing MACs, member key) are gone. Then each of its runs is
closed in a commit of its own, and at the end the texts of its Agents' homes, the messages without a run and the row go. A
run ends as `cancelled`; the result of a run that ended before stays.

A crash in between leaves the cause in the row. `App.finishRevocations()` closes the rest, so call it when the service
starts and from its timer. A new pairing of the same device id finishes the old revocation first, and no old work starts again.

A machine that pairs again replaces its former device in the same way. The pairing names the device that it replaces
(`expectedDeviceDigest`); when that changed meanwhile, the answer is `409 pairing_superseded` and nothing is written.

The used ids of device assertions stay until the assertions expire, also after a revocation, so none can be used twice (#2264).

A device that restarts is not lost: it ends what it had claimed with `task.fail` and `daemon_interrupted` (#924), and the run
ends as `failed` with the reason `interrupted`.

## 2. What the service has to do on time

The SDK has no timer for a service. Nothing is lost when a pass comes late, because the times are in the database.

1. Call `Runs.advance(now)` at `Runs.nextWake()`. Do the same for `Actions` and for the rows of the product with a time.
2. On a Worker, one Durable Object with an alarm can do so for all tenants. Set the alarm again after each pass and after each
   request that wrote something. An alarm can ring twice, and `advance` can run twice.
3. Finish revocations, clean and run the maintenance as the [cleanup runbook](../deploy/runbooks/cloud-cleanup.md) says.

The `observer` hears of a message after its commit, within the request. What it hears can get lost with the process, so it can
start a pass earlier, and nothing may depend on it. What must happen with a step is written by the `Follower` in its commit.

## 3. A held poll

`GET /byok/events` waits up to `longPollHoldMs` (50 seconds) for a message. It hears at once of a commit of its own process.
What another process or another invocation wrote, it finds when it reads again, at least every `rereadMs` (5 seconds by
default). There is no hint between processes in the SDK.

So `rereadMs` is the longest delay of a message on a Worker, and it sets the number of reads of an idle device:
`longPollHoldMs / rereadMs` reads for each poll. A shorter time costs reads, not requests.

A poll gives the messages after its cursor. The same message has the same id and the same bytes each time. The cursor of a
device that got its messages lets go of the ones without a run. No message expires, so no cursor is too old. The database
keeps the position that a page gave last, and every process answers a cursor above it with 409 and drops nothing.

## 4. The message of an Agent

An offer with `messageEgress` asks for one message. The Host gives it to `agentMessage.consume`, or to `consumeSealed` when it
is sealed, before it tells the device.

| The consumer | The device hears | What the device does |
| --- | --- | --- |
| returns `accepted` | `accepted` | finishes the task |
| returns `refused` | `refused` | fails the task, and does not try again |
| returns `held` | `held` | waits. The run ends when the Host cancels it |
| throws, or returns an invalid decision | nothing | sends the message again |
| is missing | `held` with `consumer_unavailable` | waits, as above |

1. The payload is stored before the consumer hears of it, and the first decision stays. A repeated message gets the stored
   decision, without the consumer.
2. The consumer can hear of one message twice: when it threw, when its process ended before the decision was stored, or
   when two requests carry it. Find what you did before by the attempt (`taskId`), and give the same answer.
3. Write the effect first, then return. If you do not know whether it is written, throw.
   The error goes to the error log of the Host, and the device gets a 500. An invalid decision is such an error, and it names
   what is wrong. A `reasonCode` has 1 to 160 characters: ASCII letters, digits and `._:-`, with a letter or a digit first.
4. Return `held` only when the product has a way to end the run later.
5. Give the consumers to every process that serves `POST /byok/messages`. An offer whose message is sealed is refused while
   there is no `consumeSealed`.

## 5. Idle cost

| Item | Default | Setting |
| --- | --- | --- |
| Held poll | 50 s | `AppOptions.longPollHoldMs`, at most 90 s: a device gives up after 120 s |
| Read during a held poll | every 5 s | `AppOptions.rereadMs` |
| Pause of the daemon after an empty poll | 250 ms | `longPoll.idleDelayMs` of the daemon |
| Presence | every 30 s, valid for 90 s | `presence.intervalMs` of the daemon, `presenceTtlMs` of the Host; off without the capability `presence.hints` |
| Access token | 1 h | `AppOptions.accessTokenTtlSeconds` |

One idle device makes about 72 polls, 120 presence calls and 2 token calls in an hour with the defaults, and about 720 reads
for messages. With `rereadMs: 1_000` there are about 3,600 reads. These numbers are computed, not measured. Without presence
the first number is 74 calls in total; `App.listPresence` then has nothing to show.

## 6. Data retention

- `keepMs` of `Runs.clean` is a choice of the product, at least seven days. After it, the request, the result, and the texts of
  messages, steers and reasons are gone, and blobs of the run are let go. The run, its conclusion without texts and
  the SHA-256 of its request stay, so that a late report or a repeated submission starts nothing.
- `Runs.redact(tenant, run)` does that at once for one run that ended. It refuses a run that is open: cancel it first.
- The messages for a device are in the table `mailbox` and go with the run, or when the device has them.
- Reliable egress events (`Runs.recordEgress`), answers of a device about a home or a prepared input, and rows of the product
  are not part of a run. Preparations go with `Runs.prunePreparations`; the product removes its own rows.
- Used request ids of device proofs go after `proofReceiptRetentionMs`, 24 hours by default and at least 15 minutes.
- The receipts of pairings and of scope shreds never go on their own.
- A `shred` entry of a member chain deletes the key packages and epochs of one sealed scope. Its limits are in
  [security.md](security.md#scope-shred).
- `PostgresTenantErasure` of `@byok-sdk/store/postgres/migrate` deletes everything of a tenant. It runs in Node, see the
  [runbook](../deploy/runbooks/tenant-erasure.md).

What is stored is plaintext unless the offer has `sealing`. [security.md](security.md#hosted-surface-threat-model) has the
tables of what is where.

**Gap: deletion by another key.** There is no call that deletes by device, Agent or time. A product lists its runs itself and
calls `Runs.redact`. Egress events and truth records go only with the tenant. Nothing here reaches backups, replicas or logs.

## 7. Gaps

| Gap | What happens today | What a product does |
| --- | --- | --- |
| A lost device that stays paired | Its claimed runs stay `working` or `stopping` | Revokes the device, or applies `retire` |
| Hint between processes | A held poll reads again every `rereadMs` | Chooses `rereadMs` |
| A held message | Nothing in the SDK releases it | Returns `held` only with a plan for the run |
| Number of open runs and of messages for a device | No limit | Counts in a row with a `Join` and the `Follower` |
| Egress events and truth records | Go only with the tenant | Does not put content there that must go earlier |
| Scope shred | The Host does not check who signed it, and backups keep the packages | Treats it as complete only in the live database, see [security.md](security.md#scope-shred) |
