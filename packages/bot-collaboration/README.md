# Bot collaboration

`@byok-sdk/bot-collaboration` implements K8a and K8b in the Bot PRD. A Host
installs it with the other SDK packages of the same version. It uses the K4
Host execution core (`@byok-sdk/server/execution-core`) and the K8-S public
schema and calendar APIs. It has no paid runtime call. Tests use a synthetic
adapter with the real SDK, daemon, HTTP transport, SQLite stores, and
`submit_result` helper.

## Entries

Each symbol has one entry (#1845). K4 needs Node 24.22.3 or later, because its ledger uses `node:sqlite`.

| Entry | Contents | Loads where |
| --- | --- | --- |
| `.` | `BotCollaboration` and its option types, `botLedgerOptions`, `botCompactVeto`, `createBotPersonaProjection`, `teamSnapshot` and its errors | Node only. It loads the L Host and `@byok-sdk/client`. |
| `./host-kit` | The L modules a Host adapter composes: model, channel, delivery, routines, team, migration, retention, dreaming, adapter steps | Node or a Worker. It loads the K4 root entry, but not the L Host or `@byok-sdk/client`. The hosted Worker example bundles it. |
| `./rules` | The pure rules that the two entries above do not export | Anywhere. It loads only `@byok-sdk/protocol` and `@byok-sdk/server/execution-core/canonical`, so no `node:sqlite`. |
| `./testing` | The shared vectors, the L test Host, and the K4 test data `policy` and `template` | Tests on Node. It needs the optional peer `@hono/node-server`. Pass the test runner API to the vectors. |

`openLTestHost` requires a `deviceCredentials` backend from the caller. In tests,
import `InMemoryDeviceCredentialBackend` from `@byok-sdk/client/testing` and pass
`deviceCredentials: new InMemoryDeviceCredentialBackend()` along with `consume`.
The fixture passes that backend to its daemon; it supplies no default.

## Run

Use Node 24.22.3 or later and Bun. From the repository root:

```sh
bun install --frozen-lockfile
bun run build
bun run --cwd packages/bot-collaboration typecheck
bun run --cwd packages/bot-collaboration test
```

`src/host.test.ts` shows the embedded setup. Create one `BotCollaboration`
per tenant and ledger. Open that ledger with the K8 ledger options:
`new HostLedger(file, tenant, botLedgerOptions)`, or
`{ ...botLedgerOptions, projectionOutboxLimits }` to add options. They register
the K8 compact veto ([Compaction](#compaction)) and the ledger's `k8` format row.
The constructor refuses a ledger opened without them. Give it a valid Agent execution template and a Host
connector. Route the embedded server's `wake.consume` to `bot.consume`.
Route its `agentMessage.consume` to `bot.consumeMessage`.
Call `bot.recover()` after startup. Call `bot.close()` before closing the SDK
server or the ledger. Do not call the K4 core's mutation methods directly.
Use `input`, `answer`, `decide`, `cancelCard`, `cancelTurn`, `enqueueHostIntent`, `cancelHostIntent`, `updateRoutine`, `setRoutineLifecycle`, and `endRoutine`.
Use `receive` for IM messages ([IM channel input](#im-channel-input)).
Use `autonomy`, `wouldDoRecords` and `setBotAutonomy` for the owner's observe/auto switch
([Bot autonomy](#bot-autonomy-observe-and-auto-1229)).
Read `inboundDispositions` for the destination of every inbound human message
([Inbound disposition](#inbound-disposition-1229)).
Read `snapshot` or upload K4 projections with `core.flushProjections`.
Read `inputRoot` to learn whether an `input` committed ([Input root](#input-root-1407)).
Every input names its thread; see [Threads](#threads-2712).

The execution template selects this Bot's Agent. It must use a runtime profile
without external-effect connector tools or ambient credentials. Required MCP
toolsets are refused by default. A Host may explicitly declare logical IDs with
`readOnlyToolsets: ['market.read']` when it controls the local tool server and
enforces read-only behavior there. The execution's `requiredToolsets` still
selects those IDs through the ordinary daemon admission path. This declaration
is not inferred from model output or MCP annotations and is not proof that a
tool has no effects. The Host connector stays outside the Agent. This example does not
provide a runtime sandbox. The deployment owns that boundary.

The constructor owns copies of execution/model templates and the allowlist;
mutating the caller's configuration later cannot widen admission. Every model, restored non-archived Bot execution and outstanding frozen intent/execution
must satisfy the policy, as must Bot creation,
updates and turn enqueue. A restart with a narrower policy fails closed when
persisted Bot templates or pending execution inputs require removed IDs. The
check covers the current Bot template, so it skips archived Bots. An archived
Bot never runs a new Turn. Its outstanding frozen work still must satisfy the
policy. Settled historical execution records remain readable. Change those
templates through an authorized Host migration before reopening; this slice adds
no migration API.
Effectful actions still use `confirmable_action` and owner confirmation.
This is the same-device read-only toolset slice of #606; external-authority
storage and two-process relay remain separate.

`bot.core` is public, but the rule to avoid direct K4 mutation calls still
holds. To run the Host's own work on this tenant's core, register a handler in
`hostIntents` and call `enqueueHostIntent(input, handler)` (#882). One ledger
transaction enqueues the K4 intent and stores the handler name, so the owner of
the intent survives a restart. A restart refuses an open Host intent whose
handler is not registered. At a `task.complete` terminal, the handler runs
synchronously in the terminal transaction with the result document. Bot output
never reaches it. The call uses the Host's own authority and bypasses Bot
policy. Its execution still passes the read-only toolset admission, because a
restart admits every open intent. A Host intent shares the FIFO of its Agent: on
a Bot's agentRef, that Bot's later Turns wait until it settles. An exact replay
returns the same intent while K4 keeps it.

An Agent message of a Host intent goes to the message handler of the same name
in `hostIntentMessages` (#1356). The handler runs synchronously in the K4
message transaction and returns the `MessageDisposition` that K4 records:
`{ outcome: 'accepted' }` or `{ outcome: 'refused', reasonCode }`. K8 does not
deliver the body; the handler delivers it with `tx.publish` or the Host's own
channel. A handler that throws rolls the transaction back, so neither K8 nor K4
writes anything, and a handler that returns a promise or another shape throws
too. An accepted message is recorded in `replies` under its task id, with the
intent key as `turnId` and no body, so a replay is accepted without the
handler. A refused message keeps its command record, so a replay gets the same
refusal without the handler and other content for the same message id gets
`message_conflict`. A Host intent whose name has no message handler refuses its
messages with `binding_mismatch`. A name in `hostIntentMessages` needs a
`hostIntents` handler. `enqueueHostIntent` refuses an execution with
`messageEgress` whose name has no message handler, and a restart refuses an
open such intent whose message handler is not registered. The pass that removes
a compacted Host intent's record also removes its replies.

Cancel a Host intent with the owner call `cancelHostIntent(key)` (#1320), not
with `bot.core.cancel`. K4 records the cancel on the intent row, so a restart
reads the same fact. For an intent that was not submitted, `{ result: 'cancelled' }`
confirms that the cancel committed. Its `conclusion` is optional: if `drainError`
or `wakePending` accompanies an unfinished settlement, the field is absent until
a later successful drain settles it as `cancelled`. Its handler does not run,
and settlement advances its FIFO. A submitted or running intent gets an SDK cancel, and
the call returns `{ result: 'cancel_pending' }` at once. K4 then settles it: a
cancelled terminal runs no handler, but a `task.complete` that arrived before the
cancel still runs the handler once. Read the final conclusion with
`bot.core.intent(key)`. A settled intent returns `{ result: 'already_settled' }`
with its conclusion and sends nothing, so a replay does not fail. After retrying
pending work with `drain()` or recovery, replay `cancelHostIntent(key)` to obtain
`already_settled` with the conclusion, or `cancel_pending` while a submitted
intent awaits its terminal. A queued intent whose settlement still fails can
again return `cancelled` without a conclusion. Check `'drainError' in result`
for post-commit failures; the coalesced drain may have failed on other Host work.
The call throws
`HostIntentError` with `unknown_intent` for a key that is not a Host intent and
`not_host_intent` for a Bot Turn key; cancel a Bot Turn with `cancelTurn`. A
cancel does not release a `handler_failed` intent, because K4 applies its
terminal again; `failStuckIntent` below is the way out.

`cancelHostIntents(keys)` cancels a chosen set atomically without a pass (#2003).
It refuses the entire set if any key is unknown, a Bot Turn or in flight;
`HostIntentError.rejected` lists every refused key and code in input order.
Settled keys return their earlier conclusion. After K4 compacts an intent, a
replay of that key returns `unknown_intent` instead of `already_settled`.
No handler runs for cancelled keys.
Successors wait for a later pass; call `drain()` to start them immediately.
A frozen device accepts this call. Duplicate keys and non-owner calls are refused.

A K4 terminal that K8 cannot apply leaves its intent open: a key that is neither
a Bot Turn nor a Host intent, for example from a direct `bot.core.enqueue`
(`unknown_intent`), a Host handler that throws or returns a promise
(`handler_failed`), or a Bot Turn whose outcome commit throws, for example a
document outside its frozen schema (`outcome_failed`). After the owner call, the
next sync settles such a Bot Turn as `failed` and reports it. Then `drain()` rejects with
`IntentOutcomeError`, and so does every API that runs a pass, including `input`
and the `wake.consume` hook. The audit gets one row for each key and reason. The
intent stays at the head of its FIFO until its outcome applies, for example
after a restart with a fixed handler, or until the owner calls
`failStuckIntent(key)`. That call runs a K4 drain first, so it also works right
after a restart. If that drain refuses the intent's terminal again, one
transaction settles the intent as `failed` with the K4 `settle` transition and
adds the audit row `Intent failed by owner <code>: <key> <reason>`. The settle
runs no handler, and the intent records no terminal; the server task keeps it.
The drain before the settle applies the terminal once more, so a `handler_failed`
handler runs once inside the call. If that drain applies the outcome, the call
refuses with `already_settled`. If that drain rejects and the intent has
no refusal of its own, the call throws the drain error. Later drains move past
the intent. The call settles the key first. Its closing pass, like every API
that runs a pass, rejects if another intent is stuck, and a retry for this key
then refuses with `already_settled`. A Host intent keeps its `hostIntents` record until K4 compacts it,
so an exact replay of `enqueueHostIntent` returns the failed intent. The call
refuses with `HostIntentError`: `unknown_intent` for a key with no K4 intent,
`already_settled` for a settled intent, and `not_stuck` for an intent whose
terminal K8 did not refuse, such as one still running. The settle of a Bot Turn
also writes the refusal code to the Turn as `settleCode: 'outcome_failed'`, in
the ledger and in its `bot-turn:<id>` projection, so a reader does not match the
audit row (#1405). A Host intent and a key that K8 did not write keep the code
only in the audit row. `BotOptions` passes `reconcileMs` (default 100) and
`onOutbox` to the K4 core.

### Idempotent owner cancels (#1405)

`cancelTurn(id)` returns a result in the shape of
`cancelHostIntent`, read from the ledger, so a replay and a restart give the
same answer: `TurnCancelResult` `{ turnId, result, conclusion? }`.

- `cancelled`: this call committed the cancel.
- `cancel_pending`: an earlier cancel has no terminal yet: the Turn's K4 intent
  has a `cancelReason`. The call writes nothing and does not call `core.cancel`.
- `already_settled`: the target had ended, and the call writes nothing. A Turn
  gives its earlier `conclusion` (its K4 intent's when it has one).

An input batch id or a member input id names the batch Turn, and an open batch
commits its seal, so it gives `cancelled`. A Turn id that is not in the state
still throws `Turn not found`.

### Input images

Pass a string for text-only input, or pass `{ request, images }` with refs
returned by the same Server's `blobs.uploadInputImage`.

```ts
const image = await server.blobs.uploadInputImage({ bytes, contentType: 'image/png' });
const turnId = await bot.input(messageId, { request: 'Describe this image.', images: [image] }, { threadId: bot.mainThreadId(botId) });
```

When present, `images` must contain 1–16 refs. Replaying the same input key
must preserve the request and the ordered images. Coalescing appends refs in
input arrival order and starts a new batch before the merged list would
exceed 16 images. The target device and runtime must support `input-images`.

Submit the images to K4 within the blob's orphan grace period (24 hours by
default). Uploading the same bytes again refreshes the grace period. If K8
is down or the Turn waits past grace and maintenance collects an image before
submission, the Turn's conclusion depends on what happens first. If submission
finds the missing image, the conclusion is `failed` with
`settleCode: 'coordination_input_invalid'`. If the K4 intent reaches its wait
deadline first, the conclusion is `expired`. Both are terminal and visible in
`snapshot().turns[turnId]` or the `bot-turn:<id>` projection. In either case, the
Host needs to ask the user to resend the message so it can upload the images
and admit a new input with a new key.

### Input root (#1407)

`input` commits first and then runs a pass, so it can reject with a drain error
after the input committed, and the Turn still runs. `inputRoot(key, { threadId })` is
read-only: it returns the id that `input` returns for that key and thread, from the
input's command record, or `undefined` when no input with that key committed.
It runs no pass, writes nothing and does not change the K8 revision, so it
gives the same answer after a restart. A record that retention moved still
answers until its row expires; the key then reads as not committed. The call
checks no principal or input identity. A replay of `input` checks the principal,
request text and images.

## Threads (#2712)

[ADR-057](../../docs/adr/ADR-0057-bot-threads.md) gives each Bot many threads.
They share the Bot's Agent, home, memory and one writer queue, so a Bot runs
one Turn at a time across its threads; cross-Bot coordination lives in the Host
group/BBS layer ([ADR-0080](../../docs/adr/ADR-0080-remove-rooms.md),
[ADR-0083](../../docs/adr/ADR-0083-remove-cross-bot-delegate.md)). The spec
chapter is [K8 Bot threads](../../docs/spec.md#k8-bot-threads-2712).

```ts
const main = bot.mainThreadId(botId);
await bot.input(messageId, 'Summarise the market', { threadId: main });
const trip = await bot.openThread(botId, { requestId: clientRequestId, title: 'Trip' });
await bot.input(firstKey, 'Book the flights', { threadId: trip });
bot.threadStatus(trip, viewer); // { threadId, status, reason?, note? }
await bot.markThreadViewed(trip);
await bot.closeThread(trip);
```

- `threads(botId)` lists a Bot's threads. `origin` is `main` (one per Bot,
  never closed), `owner` (`openThread`), `bot` (the `open_thread` action),
  `routine` (one per routine) or `watch` (one per watch).
- `openThread` creates the thread only and returns its id; the same
  `requestId` returns the same thread. The first message is an ordinary
  `input`.
- `threadProviders(botId)` lists the provider keys `openThread(botId, { provider })`
  accepts now, in binding order: an unpinned thread takes the first. It reads
  the same list `open_thread` checks a pin against, so a key from it is refused
  (`provider_unavailable`) only if quota, exhaustion or sign-in changed between
  the read and the call. An unknown Bot has none.
- Each thread is a mailbox. Inputs coalesce per thread. A Turn's ContextPack,
  refused actions, questions and cards come from its own thread. An `answer`
  stays in its question's thread.
- `closeThread` refuses `main` (`main_thread`), an active routine's thread
  (`routine_open`) and a watch's thread until the watch is removed
  (`watch_open`). Queued Turns are cancelled, the running Turn finishes but
  its new Turns, threads and forwards are refused with `thread_closed`, cards
  expire, questions close, and its open batch is dropped. `reopenThread`
  restores only the thread. An input to a closed thread throws `ThreadError`
  with `thread_closed`.
- `forward(ref, { botId, threadId, note?, body? })` quotes one message, an
  owner input or a Bot reply, into a thread as a new root, once per
  `(ref, thread)`. A forward never raises authority: a forwarded Bot reply
  runs with bot authority and gets no management actions. Its `body` must match
  the reply's `contentHash`.
- The Bot can `open_thread` (at most 4 per root and 8 open `bot` threads per
  Bot), `forward_to_thread` its current owner input to one of its 8 most
  recently active open threads, and `react` (at most 3 items per Turn) to live
  human (owner `user`) input messages of the Turn's own thread (up to 16 most
  recent `messageRef`s offered by the Host). `thread_open` and forwarded Turns
  queue behind owner input.
- `threadStatus` is the only status: `resolved`, `needs_you`, `working`,
  `waiting` (the reason names the queue item ahead), `ready_for_review` (a
  Turn ended after `markThreadViewed`) or `idle`, with the Bot's `status_note`
  when no structural reason applies. `./rules` exports the same pure
  `threadStatus(thread, facts)` and the host-kit `threadFacts`.
- Bot reactions are applied at Turn end with the other outcome actions (never
  mid-Turn) and stored in `ThreadsState.reactions[reactionMessageKey(ref)]` as
  the Bot's emoji list in insertion order (one RGI emoji grapheme of at most 32
  UTF-8 bytes each, idempotent add, at most 8 per message). Earlier human
  messages in `ContextPack.history` show the Bot's past reactions briefly on
  the message line (`[reacted: …]`). Retention drops reactions when their Turn
  leaves live state.
- IM carries only `main`. Pass `threadLink` in `ChannelOptions` to send a
  notice with the thread's title and link for the other threads.

## Watches (ADR-059)

A watch tells the owner when one number meets one condition. The checks run on
a Worker in the owner's Cloudflare account (`@byok-sdk/watch-worker`); K8 keeps
the watch rows, the hit Turns and the cards. The spec chapter is
[K8 watches](../../docs/spec.md#k8-watches-adr-059).

```ts
const bot = new BotCollaboration(server, ledger, {
  ...options,
  watches: {
    catalog,                       // the template's WatchCatalog
    facts: () => ({ connection, secrets, status }), // kept in memory by the Host
    dryRun: config => reader.dryRun(config),
  },
});
// @byok-sdk/watch-worker/inbox acknowledges a page only after commit resolves.
const reader = createWatchInboxReader({ binding, inboxKey, commit: async hits => { await bot.recordWatchHits(binding.bindingId, hits); } });
```

- While `facts().connection` is `connected`, the Bot can propose
  `watch_create`, `watch_update`, `watch_pause`, `watch_resume` and
  `watch_remove`. A create or update is dry-run on the Worker before the owner
  sees its card, and the card shows the preview and the usage estimate. A
  confirmed card writes the watch row; the Host makes the Worker admin write
  through its custody role.
- A Bot has at most 8 watches. Each has its own `watch` thread named by its
  title. `setWatchState(watchId, state)` pauses, resumes or removes one
  without a Turn; removing it closes its thread.
- `recordWatchHits` is the only entry for hits and is idempotent per
  `(bindingId, generation, seq)`. Each watch has at most one open hit Turn,
  which can only reply, ask the owner and set a status note.
- A Turn's ContextPack carries a `watches` section with the connection, the
  sources and the Bot's watches. A Topology H switch export is refused with
  `watch_topology_unsupported` while a watch is live.

## Reply visibility

A Bot reply is visible iff its Turn's intent concluded `succeeded` with that
reply's task id (#1762). The SDK accepts the reply while the Turn still runs, so
an accepted reply is not yet a Turn that happened: the Turn can still fail, for
example when the daemon stops before its outcome commits.

- K8's channel outbox follows this itself. An accepted reply's delivery is
  `staged`, and no sender takes it. The outcome transaction that concludes the
  intent `succeeded` promotes it to `pending`. A staged delivery whose intent
  concludes otherwise becomes `rejected` with code `outcome_not_applied` at the
  next sync, and its reply stays only as an audit fact.
- `replies` records every accepted reply, including withheld ones. A Host that
  shows or uploads replies from `replies` checks the conclusion first: skip a
  reply unless `core.intent(turnId)` has `conclusion === 'succeeded'` and
  `taskId` equal to the reply's task id. For example, AiphaBee adds this check
  to its `k8RootUploads` before it returns a body. A failed Turn then shows its
  failure, never its reply.
- The conclusion check covers replies that K8 accepted while the Turn was
  running. K4 `consumeMessage` has no conclusion check, so a message that
  arrives after its intent concluded is still accepted and recorded in
  `replies`, and the check passes it when the intent concluded `succeeded`.
  K8 stages any delivery it queues for that message, and the next sync
  withholds it as `outcome_not_applied`. The SDK daemon is not expected to
  publish such a message, but a Host with a channel takes K8's delivery state
  as the authority: it shows a reply only when its delivery was promoted, not
  `staged` and not rejected `outcome_not_applied`. A Host without a channel has
  only the conclusion check.
- A Turn that outlives its reply route token cannot answer on that route. If
  the token has expired at acceptance, K8 queues the reply on the conversation's
  active push route, or records `reply_route_expired` and queues nothing. If it
  expires after acceptance, the promoted delivery is rejected
  `reply_route_expired`, and an active push route gets a new delivery with its
  own id.
- A send is at-least-once from the durable outbox. The receiver deduplicates by
  the delivery id, which stays the same across resends of one row; a Host
  upload deduplicates by task id, and only the task that concluded the intent
  can pass the check above.

## Ledger compatibility

The K8 ledger is format 11 (`K8_FORMAT`). #3021 removes Main Bot's direct `create_bot`, `update_bot` and `delete_bot` outcome actions (`bot-turn-outcome.v4`). Every Bot has its `main` thread and
every Turn its `threadId` (#2712), collaboration state holds Bot message
reactions (#2751, ADR-057 §7) and may hold pull or signed-push numeric watches
(ADR-059, ADR-063), and a confirmed card holds its connector run (ADR-058 D4). A ledger of an earlier format is refused at open with
`HostStoreFormatError` and left unchanged; there is no migrator. Open a new
ledger file at a new path.
Each threaded Turn has a write-once, 1-based `ordinal`, and its thread keeps
the counter through retention (#2847).

`inspectLedger` reads a private snapshot and refuses a potentially hot rollback
journal instead of recovering it on that copy. Stop the ledger owner and recover
the database before inspecting it again; preserve the original during recovery.

## Would-do rows

Each would-do row names the Turn whose outcome proposed it, in `turnId`
(#1756). Retention moves the row with that Turn's root into the `wouldDo`
application rows, so `wouldDoRecords` lists only the rows of roots that are
still in the state. A Host that keeps the would-do feed longer copies the rows
before it acknowledges the root.

A ledger with would-do rows that lack `turnId` is refused with
`would_do_unsupported_old`; the SDK does not modify it.

## Actions and context

The Host applies management actions, routine actions, confirmation cards,
questions, thread actions, then `continue_thread`. Each turn freezes
the ordinary Bot schema and its ContextPack
when its K4 intent is enqueued. Waiting turns and retries reuse that frozen
input. The wait limit is five minutes before execution starts. For a routine
Turn, it counts from the occurrence record. A started
execution waits for canonical device terminal evidence.
The schema offers `continue_thread` (on non-`main`, non-`watch` executor thread
Turns), `ask_user`, `confirmable_action`, and the
three routine actions. It offers all current routine ids, up to eight.
It never offers a `target` field. A user input starts one
root budget (duration and optional cost, default 2 hours). `continue_thread`
permits up to four continuations per thread and sixteen per root within that
root budget. A continuation keeps the authority of its parent and counts
against the root's cumulative duration and cost budget. A refused action
enters only its originating Bot's `ContextPack.rejectedActions`. Other accepted actions still apply.
A Bot in `observe` records `create_routine` instead of applying it
([Bot autonomy](#bot-autonomy-observe-and-auto-1229)).

`BotOptions.outcome` narrows that offer (#881). `actions.turn` lists the
actions of a Bot Turn, from `continue_thread`, `ask_user`,
`confirmable_action` and the three routine actions. `actions.main` lists
`team_note`. A list only removes actions, and
an empty list removes all of that kind. `timeZones` holds 1 to 8 IANA zones for
`create_routine` and `update_routine`, checked by the `@byok-sdk/protocol` routine
calendar. The default is `UTC` and `America/New_York`. `confirmable` holds 0 to
16 `confirmable_action` branches, each an action name, its draft schema and its
`runDeadlineMs` (1 second to 15 minutes, required; ADR-058 D4). The run deadline
is Host policy and never enters the frozen schema. The default is `send_message`
with a 30-second deadline, and the connector receives only the offered names.
An empty list offers no Host branch: `confirmable_action` is offered only when
K8's own `watch_*` branches are (ADR-059 D9).
Sixteen branches with the `send_message` draft and 64-byte names fit both
bounds with eight long time zones at the eight-routine limit, with room for
heavier drafts (`CONFIRMABLE_MAX`).
The constructor checks the offer and composes one schema with it.
`bot.setOffer(offer)` replaces the offer at run time with the same checks, and
refuses a bad offer with no change (#2714): a desktop Host offers `browser_run`
and `desktop_run` only while their backends are registered. Turns that froze
before keep their schema. A card claims its run deadline from the current
offer, so a confirmed card whose action the offer no longer has fails with no
start. A schema
that is over budget blocks its Turn. The H
sync takes the same offer as `SyncOptions.offer`, a value from `outcomeOffer`.

`BotOptions.draftChoices(botId)` gives per-Bot values of draft enums
(ADR-058 D2, #2714). A browser or desktop draft's `basedOn` is the Bot
session's latest observation id or `fresh`, which differs by Bot, so the offer
declares `basedOn: { enum: ['fresh'] }` and the callback returns, for example,
`{ browser_run: { basedOn: ['obs-12', 'fresh'] } }`. When a Turn freezes, the
sync calls it with the Turn's Bot, synchronously inside the pass's write, and
each named top-level property takes those values in that frozen schema only;
actions and properties it does not name keep their static enum.
`applyDraftChoices` checks the result: each action is offered, each property
is a top-level string `enum` or a top-level `type: 'array'` whose `items` is a
string `enum` (choices replace `items.enum`, or an empty list narrows an
optional-empty array to `maxItems: 0`), and each list has 1 to
`DRAFT_CHOICE_VALUES_MAX` (16) distinct strings of 1 to
`DRAFT_CHOICE_MAX_LENGTH` (64) characters (0 to 16 for an optional-empty array). Anything else, or a throw, fails the
pass and `drain()` rejects. The frozen schema is composed with the choices, so
a draft that they put over its cap fails the pass too, and a schema over budget
blocks its Turn as usual. The H sync takes the callback as
`SyncOptions.draftChoices`; the hosted example passes none.
An offer with `actions.turn` also narrows the system
prompt of a Bot Turn: it keeps only the sentences for every Bot Turn and for the
actions in that Turn's frozen schema (`systemPrompt`, `promptActions`). With only
`continue_thread`, the prompt names no `ask_user`, `confirmable_action` or routine.
An offer without `actions.turn` keeps
`SYSTEM_PROMPT`. A narrowed prompt is shorter, so the
`minimumInstructionBytes(SYSTEM_PROMPT)` check still bounds it.

Questions support text and single choice. An answer creates an `answer` turn.
It is a new user input with its own stable budget root. Replaying the same
answer does not reset that budget. The rules that read only the outcome are
`bot-turn-outcome.v4` contract rules (#1374, #1375, #3021): blank model text after
`trim()`, a repeated option id, `open_thread`
localId, `forward_to_thread` item, or `react` item or invalid emoji,
an update that changes nothing, and an invalid schedule. The device refuses
such an outcome on `submit_result`, and the Host refuses it whole.
An expired card can appear in the recent ContextPack window. It creates no model turn.
A confirmation card starts as `pending`. The owner can choose `confirmed` or
`rejected`. A card becomes `expired` after 24 hours. Only a committed
`confirmed` card calls the Host connector. Confirmation results and explicit
rejection return as an `action_result` turn. Passive expiry creates no turn.
Connector success, error, and external id enter that turn.
Late and conflicting decisions return an error. Replaying the same completed
decision is idempotent. Decision projections are committed once, so uploading
them does not cause later syncs to publish them again.

The connector has two steps (ADR-058 D4), because an external effect can run
for minutes and the Host pass must not wait for it:

- `connector.start(card, signal)` takes a confirmed card over. `card` holds the
  card id, the branch name, the confirmed draft and `deadlineAt`. `start` must
  return within `connectorStartTimeoutMs` (default 5 seconds). A throw means the
  connector did not take the card over, and the card fails with that error.
- `bot.settleCard(cardId, { result } | { error })` reports the end of the
  effect. One write transaction commits the result or error, and the pass adds
  the `action_result` Turn. A short action such as `send_message` calls it right
  after its work, from `start` or after it.
- `bot.cancelCard(cardId)` is the owner's cancel. It ends a running card and
  aborts its signal. A confirmed card that has not started fails with no start.

The Host claims each card's one `start` in the ledger before it calls it, and
calls it outside the Host queue, so other Bots' input, drain and delivery go on
while the effect runs. Each branch's `runDeadlineMs` counts from the claim. A
running card ends with `CONNECTOR_OUTCOME_UNKNOWN` and a `runEnd` reason when its
deadline passes (`deadline`), the owner cancels it (`cancelled`), `start`
outlasts its timeout (`start_timeout`), or the Host restarted while it ran
(`restart`: the effects process ended with the Host, and the first pass of the
new Host ends every running card it did not start). `signal` aborts at each of
these and when the Host closes. A settle after any of them is refused with
`card_not_running`, so a late result cannot overwrite the outcome. The Host
starts a card at most once; no exactly-once external effect is claimed.

The system rules are in `src/rules/schema.ts`. K4 carries them in the instruction.
The instruction of the Bot's execution template is the Host's base instruction:
K8 puts it after the role prompt of every frozen Bot Turn, before `Request:` and
`ContextPack:` (`withHostInstruction`), so a Host can say how its product
presents answers on every runtime. It must be text, and construction and
`setModels` refuse one that leaves a Bot Turn over `instructionMaxBytes`.
A sealed routine passes the same text to `host-kit` `botTurnInstruction` as
`hostInstruction`.
They require an acknowledgement and `continue_thread` for multi-turn executor work. Final text
uses messageEgress. Progress uses messageDraft or typed activity. A failed,
cancelled, or missing-outcome continuation has a failed owner projection.
The Host publishes final turns with `owner`, source, status, and conclusion.
It does not turn an outcome document into a second chat message. K8 stores no
reply text that the user saw. In history mode the external authority gives it
as a row's `reply` (see External history authority).

`src/rules/` holds the collaboration rules as pure functions (#606, #739 D1):
input coalescing, Turns, the result schema, the
ContextPack and the order of outcome actions. They take rows and K4 intent
facts, do no I/O and import no ledger type. The ContextPack functions take the
Bot's history as an argument. This example reads that history from the device
ledger. The other `src/` files are the K8 adapter around these rules.

From K4, the rules import only `hash` and `canonical`, from the
`@byok-sdk/server/execution-core/canonical` entry (#884). That entry
imports only `node:crypto`. The K4 root entry also loads `node:sqlite` and
`node:async_hooks`, so the rules never import it. `src/rules-boundary.test.ts`
holds both rules. The rules still need `node:crypto` and the global `Buffer`.
Workers with `nodejs_compat` have both.

## Bot autonomy: observe and auto (#1229)

A Bot's autonomous actions start in `observe`. The owner sees what the
Bot would do, then switches the Bot to `auto` per Bot. This is the
owner ruling of 2026-10-31 on #1229. It is Host policy over the same
frozen schema. K4, K8-S, the SDK wire and the protocol do not change.

| Action | observe | auto |
| --- | --- | --- |
| `create_routine` | Recorded as would-do. No K4 routine, occurrence or wake. | Applied. |
| `continue_thread` (self-continuation) | Applied, as in auto. | Applied. |
| `messageEgress`, `confirmable_action`, `ask_user` | Applied, as in auto. | Applied. |

An outcome is still checked against its frozen schema in observe, and a
would-do row is keyed by `hash([taskId, 'would-do', action, index])`. So
applying the same outcome twice records one row. The row holds the frozen
action itself, never a model summary. Rows live in
`snapshot().wouldDo` and are published once as `would-do:<id>`, so a
Host UI reads either the ledger or that projection. They are Host UI
history: never in a ContextPack and never on the wire. Each row names its
Turn in `turnId`, and retention moves it with that Turn's root (#1756), so
`wouldDoRecords` lists only the rows of roots still in the state.

The default of a new Bot is `observe`. A Bot profile without the field
(an older ledger) reads as `observe` too. Only the owner principal
switches it:

```ts
// The Host UI: the would-do feed and one switch per Bot.
const records = bot.wouldDoRecords(reviewerId); // oldest first; omit the id for every Bot
const current = bot.autonomy(reviewerId);        // 'observe' | 'auto'
await bot.setBotAutonomy(reviewerId, 'auto', principal); // owner only
```

`setBotAutonomy` writes `bot-autonomy:<botId>:<revision>` for the Host
UI. It applies to outcomes recorded after the switch. It does not replay
a would-do row. A non-owner fails with `not_owner`; an unverified caller
fails with `unverified_sender`. Both write an audit row first. The team
authority's profile does not own this field, so a team snapshot cannot
change it.

Coalesced input is a policy before enqueue: see
[User input priority](#user-input-priority-1229) for how it interacts
with queued autonomous work.

## Routine invariants

Bot routines are K4 routines. Each one is a `hostOccurrence` definition with
the `bot-routine` hook. The K4 ledger stores the definition, the pending
version, the reserved slot, the occurrences and the wake outbox. K8 keeps no
routine state. The Host core uses `nextRoutineOccurrence` as its calendar: a
routine rule is a `RoutineSchedule` whose `tz` is the definition time zone.
K4, K8-S and the SDK all use the 368-day wake horizon.

K8 keeps the Bot policy. A Bot creates routines only for itself. Each owner
has at most eight routines that are not completed. The routine id is
`hash([taskId, 'create_routine', index])`. The hook input holds `owner`,
`authority` and `prompt`, and a new version keeps the owner and the authority.
An update must change the schedule or the prompt, and a schedule repeats no
weekday. The contract checks an outcome's routine actions; the owner
`updateRoutine` and the sealed create and reseal check the same at their entry.
The routine actions run as K4 routine commands in the outcome
commit. A refused action changes no routine.

The hook writes the routine Turn in the occurrence commit. The Turn id is the
K4 intent key `occurrence:<occurrence key>`. The next sync promotes the Turn
with `promoteOccurrence` and its frozen schema and ContextPack. Its wait limit
is five minutes from the occurrence record, not from the promotion. A routine
Turn that ends before promotion, for example on cancel or for an archived
owner, concludes its occurrence as `cancelled`. Redelivery reads the stored
occurrence and does not call the hook again.

K4 keeps a running occurrence and only the latest queued one. A new slot
settles an older queued routine Turn as `superseded`. On update, the new
version stays `pending` while an occurrence is unsettled or an old slot is
due. The old chain gets no new slot, and the version switches when that work
settles. K4 stores only the current and the pending definition; the Host
service keeps the version history. Pause cancels the reserved slot. Resume
keeps the current version while work is unsettled. Cancel marks the routine
completed and stops new occurrences. Accepted work finishes with its old
version. To stop an execution too, use K4 cancellation explicitly. Routine
results are owner turns with source `routine`.

`routines(botId?)` is the owner view of the Bot routines: the ContextPack view
of each, its `routine` thread (`threadId`) and `nextRunAt`, the epoch ms of its
next reserved occurrence (absent while paused, completed or between versions).
`updateRoutine(botId, action)` and `setRoutineLifecycle(botId, id, value)` are
owner APIs for the routines of Bot `botId`; a routine of another Bot is refused
as unavailable. `endRoutine(id)` runs the keyless `end_routine` command (§55c): the
Main Bot completes any open Bot routine, an archived owner's too, as cancel
does. Without it, the routine of an archived Bot would fire at every slot. The
command needs the Main Bot role and gets the K4 rows through the
`CommandPorts.routines` port.

### Sealed Bot routines

A sealed Bot routine (#953, #654 E3d-4) is a `bot-routine` whose Turn
instruction only a member and the device can read. The owner's member endpoint
seals the whole instruction once per routine version under K4's
`routineTemplateBinding`. The instruction contains the K8 Turn frame with every
action, `Request:` and the prompt, and no
ContextPack, because v1 has no plaintext field for Host content next to a
sealed instruction. The Turn's frozen outcome schema stays the authority on
which actions the Bot may take.

- `sealedDefinition` makes version 1. The member picks the routine id, a fresh
  UUID, because the template binds it, and an id that any routine row already
  has is refused. `resealDefinition` stages the next version of a sealed
  routine only. A template sealed for another version throws
  `SealedRoutineVersionError`, and nothing is written. Both check that
  `sealing.categories` is exactly `['task-input']`, that the template is
  sealed for the Bot's current Agent revision, and that the occurrence offer
  parses. A sealed routine counts toward the limit of eight.
- The authority is `owner`, and a routine stays sealed. `update_routine`, from
  a Bot or the owner, is refused on a sealed routine, and the outcome schema
  offers no sealed id for it. Cancel and `end_routine` complete it as any
  routine.
- The view in each ContextPack shows `sealed: true` and nothing of the
  template.
- The hook writes the occurrence Turn with an empty `request` and
  `sealedRoutine: { routineId, definitionVersion }`. The sync freezes it from
  the Host's `sealedTemplate` lookup: the Bot's execution template with
  `sealing`, the template byte for byte as `sealed`, and `routineRef`, with no
  `instruction`, no history and the plaintext `bot-turn-outcome.v4` contract.
  K4 then promotes it as a sealed occurrence intent.
- A Turn whose template is missing (`sealed_routine_template_missing`), or
  whose Bot Agent revision differs from the one the template is sealed for
  (`sealed_routine_agent_changed`), ends `failed` with the projection
  `sealed-routine-failed:<turnId>`. It never blocks: a blocked routine Turn
  keeps its occurrence open, and that stops the version switch a reseal needs.
  An outcome schema over budget depends on the state, not on the version, so
  it blocks a sealed Turn as a plain one until the state shrinks.
- The outcome and every projection stay plaintext, even when they carry
  content derived from the sealed instruction.

L has no sealed dispatch. Its embedded server declares no `e2ee.member`, so
no daemon paired to it advertises `sealed-content-v2`, and its K4 port has no
`submitSealed`: L has no command that creates a sealed routine, and a sealed
intent would fail with `sealed_dispatch_unavailable` before any submit. H
runs sealed routines on a cloud tenant.

`compact` removes settled routine rows: a promoted
occurrence through its intent key, and a concluded occurrence through its
occurrence key. `botRoutines` reads the Bot routine views from the K4 rows.
Other K4 routines of the Host, for example Host jobs from `BotOptions.hostJobs`,
are not Bot routines. A Host job may return only a summary: L sets K4
`hostJobExecution: 'fail'`, so a result with `execution` concludes its
occurrence `failed` and promotes nothing, as H does, because no K8 Turn could
settle that intent. K4 alone promotes it by default.

K8 owns only Turn intents, Host intents (#882) and dream intents (#1475), so L
also sets K4 `executionRoutines: 'refuse'`; H refuses them too (#954). An
`execution` routine is refused at creation, from `bot.core.addRoutine`,
`bot.core.updateRoutine` or a Host intent handler's `tx.routines`, and no routine
row is written. The constructor refuses a ledger that still holds one that is
not completed. Only K8's own hooks promote an occurrence: the routine Turn and
`bot-dream`. Host code that needs Agent work for an occurrence calls
`enqueueHostIntent` itself, outside a Host job handler, with its own key.
`enqueueHostIntent` refuses `occurrence:<key>`.

### Dreaming (#1475)

Each unarchived Bot with a usable model template has a dream routine, unless it
opted out: a daily task that checks and tidies its memory against the Host's
history, built with `buildDreamInstruction`. Dreaming is on by default.

**Cost.** The default is one run per Bot per day that had a new completed Turn,
on the Bot's own model. Set `dreaming.models` to cheap templates, or pass
`dreaming: false` to turn it off for the whole Host. A team snapshot Bot with
`dreaming: false` opts out alone (#2549). Absent, it follows the Host; no Bot can
turn dreaming on against the Host.

```ts
new BotCollaboration(server, ledger, { ...options,
  dreaming: { timeZone: 'Asia/Hong_Kong', models: ['cheap', 'fast'], maxDurationMs: 900_000 } });
```

- **Lifecycle.** Every sync adds the routine of a new Bot, ends the routine of an
  archived or opted-out Bot, and with `dreaming: false` ends them all. `recover()` is a sync,
  so it does both. A routine whose template goes away later stays and records
  `model_unavailable`. `dreaming: false` and an opt-out end routines for good, so turning it
  back on creates a new routine id with the same record. Default-on needs
  `wake.consume` routed to `bot.consume` even with no Bot routines, and a Host clock
  outside the years 2000 to 2200 throws in sync unless `dreaming: false`.
- **Time.** 03:00 daily, in `dreaming.timeZone`. Without it, the routine takes this
  process's local zone when it is created and stores it in its definition, so a
  later restart in another zone does not move it. A Host on a server should set
  `dreaming.timeZone`: server clocks are usually UTC, and 03:00 UTC may be the
  middle of the user's day.
- **Model.** A dream always runs on the Bot's own device, because its memory home
  is there. It takes the first name in `dreaming.models` that exists in the current
  `models` and is on that device. Otherwise it falls back to the Bot's own template,
  with or without a list. Only the list decides what is cheap: K8 infers nothing
  from a runtime name.
- **Task.** A fresh writer with `agentMemory: 'none'` and no `agentMemoryCommit`, on
  every platform, and `terminalProjection: { mode: 'none' }`. The offer always sets
  `agentMemory: 'none'`: with it unset, a daemon could attach the memory MCP, and a
  `MEMORY.md` over its limit would then fail the dream before it starts, though the
  dream is what repairs it. There is no rollback, so the instruction orders every
  step to leave usable memory. It carries no message egress and no toolsets, and
  drops the template's `homeAccess`, `preparation` and `agentMemoryCommit`.
- **Memory paths.** The task is not `homeAccess`, so its cwd is the Bot's home. In
  `none` mode the device injects no `MEMORY.md` and no memory guidance.
  `MEMORY.md` and `notes/` in the instruction resolve from the cwd, and the runtime
  uses its own file tools.
- **Input.** The Bot's completed Turns after the last successful dream's mark, up
  to the first Turn that is still queued or processing, so a Turn that user input
  overtook is covered by a later dream. A blocked Turn does not stop the run; if it
  later completes, no dream covers it. With `BotOptions.history`, K8 reads the rows
  there with `turnId` set to the dream's intent key. The mark advances only through
  the settled rows that history returned. A failed read skips that day; no completed
  row read after the mark skips it with `no_new_turns`, leaving the mark unchanged,
  just as in K8-state mode. A Bot whose history authority never returns completed
  rows never dreams. The pack fills what `instructionMaxBytes` leaves after the fixed text
  with whole Turns, oldest first, as many as fit. The mark advances only through those
  Turns, and the rest wait for the next dream, which keeps the same window start. Only an
  oldest Turn that is over the room by itself is cut, so every dream moves the mark.
  Each Turn of the pack carries `meta.endedAt`, an ISO time from the Turn's `endedAt`,
  so the dream can date facts across a window of several days. A row without
  `endedAt` stays undated, and the instruction tells the dream not to infer its day.
  The first dream window starts when dreaming was set up for the Bot; older Turns
  of an upgraded ledger still go into its pack.
- **Native sessions.** `dreaming.nativeSessions` defaults to `true` and requests
  native session input for the same window when the device advertises support.
  Only a template whose `target` names Pi gets the request; any other template
  dreams without it. Set it to `false` to omit the request. The device switch is off by default;
  see [Native session input](../../docs/security.md#native-session-input) for
  what it sends to the configured model provider.
- **Queue.** A dream joins the Bot's FIFO behind the Turns of its sync, and user
  input goes ahead of a dream that has not started (#1229). A running dream is not
  interrupted, so user input waits for it, at most `maxDurationMs` (default 15
  minutes). A queued dream waits at most an hour, and a newer slot supersedes it.
- **Record.** `snapshot().dreams.bots[botId]` holds `since`, `throughTurn` and `last`:
  the occurrence's outcome, its reason, the template and whether it was a fallback,
  and `deferredTurns`, the completed Turns that did not fit and wait for the next dream.
  A Bot whose `deferredTurns` stays above 0 makes more history each day than one dream
  reads: raise `instructionMaxBytes` or use a model with a larger context.
  A dream that does not succeed leaves `since` and `throughTurn`, so the next one
  covers the same Turns. A skip concludes its occurrence `cancelled`, with one of
  `no_new_turns`, `model_unavailable`, `history_unavailable`, `bot_not_ready`,
  `bot_archived`, `bot_suspended`, `device_unavailable`, `dreaming_off` or
  `superseded` (concluded `superseded`).
- **Next.** `nextDream(botId)` is when the Bot's next occurrence is due, the reserved
  slot of its open dream routine, or `undefined` while it has none. That occurrence
  dreams only if the Bot finished a Turn since its last dream (#2704).
- **Owner.** `dreams.open` owns each dream intent, so its terminal never reaches a
  Host intent handler. `cancelHostIntent` and `failStuckIntent` refuse it.
- **On H.** H does not run dreams yet. An owner switch moves the routines and the
  record, and H concludes each `bot-dream` occurrence `cancelled` with no task,
  recording `H does not support dreaming yet`. A dream queued or running at export
  blocks it like other open work, until it settles.

### Compaction

A Turn id is its K4 intent key. K8 reads the intent of a Turn after K4 settles
it: the next pass copies the conclusion into the Turn. So `botCompactVeto`
refuses an acknowledged key while one of these holds:

- its Turn is not concluded, or the Turn still has its K4 intent and its
  conclusion is not reported;
- one of its reply receipts is not settled: K4 does not hold the receipt for
  message replay;
- it is the intent of a dream that the sync has not closed (`dreams.open`), so
  the dream's result is not in K8 yet.

K4 runs the veto inside `compact`'s own transaction. A refusal throws
`CompactVetoError` and changes nothing. Retry the key after a later pass.
Any other key without a Turn, for example a Host job, is not a K8 key.

The veto guards each `HostLedger` instance that has it. Another instance on
the same file without the veto can still compact a Turn intent early. Then the
next pass fails that Turn with conclusion `failed`, because K8 did not see the
K4 result. It writes an audit line and reports the Turn once, with
`reason: 'result_retired'`. The Turn fails even when K4 already applied its
outcome, because K8 does not read the K4 application tombstone. A routine
Turn's intent tombstone expires with its slot. K4 removes the occurrence with
the intent, so the pass also fails a routine Turn whose occurrence is gone,
after its tombstone expired. The check runs before the archived Bot check, so a
retired Turn of an archived Bot also fails with `result_retired`. The archived
Bot check cancels only a Turn that has no conclusion.
At Host start, a business reply receipt of a compacted Turn stays,
also for a routine Turn after its tombstone expired. The Host keeps processing other work.

### Retention

Every transaction reads and rewrites the collaboration state, so settled
history must leave it. `bot.retain({ acknowledgedRoots, now, retentionMs })`
does that on the Host's explicit acknowledgement. It never runs on its own.

- A root is the `root` field of a Turn projection. One root holds its Turns,
  budget, replies, schemas, cards,
  questions, the rejections that its Turns consumed, its input batch and
  inputs, its inbounds, and the deliveries that its Turns queued (each delivery stores
  its `turnId`).
- One ledger transaction moves every row of each acknowledged root into K4
  application rows by map name and id (the K4 row port). It retires the
  root's Turn and input ids for good.
- `RetentionRefused` with code `protected_root` rolls back the whole call while a
  root is still in use: a Turn that is not concluded, or that still has its
  K4 intent and is not reported; an open card, question, or input batch; an
  open delivery or a live reply route; an open routine
  occurrence; or a Turn, card or question in the ContextPack window of its
  Bot (the Turns from the oldest turn of its handoff pack to its newest, and
  the last 12 cards and questions, bounded by `contextTurnLimit`).
  Unconsumed rejections stay in the state.
- An unknown root throws. A root that is already archived counts as
  `alreadyArchivedRoots`.
- Each call also moves the command records of archived roots and the records
  with no root. A record's root is the root of the command's own Turn, not of
  an input batch Turn that the command sealed ahead of it (#2254). They answer replays for at least `retentionMs`, which must be
  seven days or more; a later call removes them after that. A retry after the
  window decides again, and an archived Turn, input or round id makes the
  commit throw `RetiredIdentityError` and change nothing. A store makes that
  check itself: `commitCommand` hands the ids that `decide` added to
  `CommandStore.admitted`, and the store calls `refuseRetired` before it
  commits. Sync fails a Turn with a retired id instead of running it. A Turn
  id and an input id are one identity space (`retiredIdentity`): an input
  that does not coalesce becomes a Turn with its own id, and the coalescing
  policy can change between retention and a retry.
- The handoff pack of the window leaves out the Bot's Turns that can still
  freeze (queued or blocked), and its total is at least `recentBytes +
  earlyBytes` plus the pack frame, so `earlier` always gets all of `earlyBytes`.
  A freeze has no more than that, and the Turns it
  adds only start `earlier` at a newer turn, so no freeze reads a turn older
  than the window. `Host.retain` uses the `handoff` budgets of a freeze, and
  `RetentionLimits.handoff` is required, so a store that calls `retainRoots`
  passes the budgets it freezes with. Rejections still go by
  `contextTurnLimit`.
- Each call moves the audit lines, revoked push routes that no delivery uses,
  and settled persona deliveries: applied ones except the newest of each Bot,
  and failures of an older profile revision. These archived rows stay.
- `historyWindow.omitted*` counts only rows still in the state.

After retention, a late message for an archived Turn gets `binding_mismatch`,
and an echo can no longer match an archived delivery. Back up the whole SQLite
database: a JSON-only restore loses the archived rows and tombstones.

During store recovery, the WAL-aware SQLite snapshot check (#2420) opens a
private copy under `os.tmpdir()`. SQLite can create sidecars for that copy.
The check makes no writes to the original database or files beside it.

The Host drains application commands until all new turns have a K4 intent.
An immediate terminal cannot leave a continuation without a wake.
K4 also settles intents in drains that the Host did not start: a terminal
event, a cancel probe or a retry timer (#2244). Through `HostOptions.onSettled`,
each such settlement queues one coalesced pass behind the Host's serial calls,
so the Turn, its successors and its deliveries advance with no Host call.
A settlement that commits while the Host closes waits for `recover()`.
K4 schedules and cancels routine wakes through its outbox. A resume of the
same key replaces a pending cancel with the schedule, so the SDK holds one
wake. A failed SDK wake call rejects the K4 drain, and the Host call that
started it rejects after its commit. The K4 outbox keeps the row with
`lastError`. The K4 retry timer retries it with backoff from 1 s to 60 s, for
at most about 5 min, and each later drain, wake delivery or `recover()` also
retries it. A failed K4 drain does
not stop the rest of its process pass, and the pass arms the timer, so card
expiry, delivery retries, reply checks, input batch seals
keep their times. The pass then rethrows the drain error. Startup schedules a reserved wake that the SDK
no longer holds. K4 rejects a wake whose time differs from its reservation,
and the SDK delivers it again. K4 records an unknown, inactive or superseded
wake in `ignoredWakes`. Calendar errors stop the chain, record an audit, and
let the accepted occurrence finish. Pause and resume retry the calendar.

## Boundaries

The ledger's `k8` row of `host_store_format` is the format of the collaboration
state, 11 in this build. `HostLedger` refuses an existing ledger whose `k8` row
differs or is missing with `HostStoreFormatError` before any write, and it does
not reset or migrate that state. Keep that file and open a new ledger.

This example has one team and one owner per ledger. Paid Pi success-rate
measurement belongs to [WO-10b](../../docs/submit-result-measurement.md); the method defines per-runtime/model/platform cells and does not supply live data. Retention of the
collaboration history is explicit ([Retention](#retention)). K4 routine
versions have no retention policy in this small example.

## Commit contract

Each collaboration command goes through one commit (#739 D1,
`src/rules/commit.ts`). A commit takes a scope, a command id, an optional
expected revision and the command. It returns the new revision, the
disposition and the outbox rows that it wrote. One store transaction holds
the state change, the command record and the outbox rows.

- A replay of a command id with the same evidence returns the first result
  and changes nothing. The evidence is the hash of the fields that decide the
  command's effect.
- The same command id with other evidence is an `identity_conflict`. The Host
  keeps the existing error text, for example `Input identity conflict`.
- Without an expected revision, the commit decides on the head. An explicit
  revision that is not the head is a `stale_revision` conflict. A replay is
  checked first, so a retry with its original revision gets its first result.
- The revision counts committed commands only (#739 6b). Each new commit adds
  1, also for a refused disposition. A command that throws commits nothing.
  Host passes that only apply evidence (sync, reconcile,
  deliveries) do not change the revision.
- A keyless command has no record (#739 6a). Each call applies and adds 1 to
  the revision, so its command id is not a dedup key. Only an explicit expected
  revision protects a retry: the first commit moved the head, so the retry is a
  `stale_revision` conflict.

The keyed commands are owner input, received IM input, answers,
card decisions, team snapshots, and three K4 callbacks: a terminal outcome, an Agent message
and a Bot routine occurrence. The keyless commands are `setMainBot`,
`retryPersona`, `personaReady`, `enablePushRoute`, `revokePushRoute`,
`resendDelivery`, `cancelTurn` and `endRoutine`.
A `cancelTurn` that answers `cancel_pending` or
`already_settled` commits nothing ([idempotent owner cancels](#idempotent-owner-cancels-1405)).
`src/rules/commands.ts` decides all of them. The Host checks the principal
and the channel before the commit, and it calls K4 cancel
after the commit. `updateRoutine` and `setRoutineLifecycle` are K4
commands on K4 rows and do not commit here; `endRoutine` commits `end_routine`,
whose port runs K4 `setLifecycle`.

In this L example the scope is the ledger tenant. Owner APIs pass no expected
revision. K4 already deduplicates terminals (`applied`) and accepted messages (the
message receipt), so L stores no record for those callbacks. K4 writes no
receipt for a refused message, so L keeps a record for it: a retry gets the
same refusal and does not change the revision. When retention moves that
record, the message hook reads it from the K4 rows of its own transaction. Other content for the same
message id is refused with `message_conflict`. The D1 vectors in
`src/commit-vectors.test-support.ts` run against a pure in-memory store and
against the L ledger; the D2 H adapter runs the same vectors.

### Sync step

A sync step freezes the offer of a Turn without an intent, and settles the
Turn of a concluded intent (#793 D2b). `syncTurn` in `src/rules/sync.ts`
decides it for one Turn. `src/rules/commands.ts` exports it with the
commands. The rule changes the state, publishes projections and returns the
write for the store:

- `freeze`: store this intent input (`key`, `source`, `waitUntil`,
  `execution`). The rule sets `waitUntil` to `now` plus 5 minutes.
- `routine`: a routine Turn joins the FIFO as its occurrence intent.
- `cancel`: the Bot is archived. Cancel the intent, which has not started.
- `ended`: the Turn has no intent and is concluded. A routine Turn concludes
  its open occurrence.

A Host that binds devices gives the step the optional fact
`deviceRefusal(botId)` (#956, §55a): `unbound`, `revoked`, `mode` or
`switching` for the device of the Bot's current execution template, which a
freeze would use. The step then holds that Bot's Turns that have no intent: it
returns no write, sets `held` on the Turn, publishes the hold once, and adds an
audit row with the reason. `unbound`, `revoked` and `mode` hold with
`device_not_bound` and publish `held:<turnId>`; `switching` (#957) holds with
`device_switching` and publishes `held-switching:<turnId>`. Each body is
`{ owner, turnId, code }`. The rest of the scope syncs. The hold comes before
the profile check, since a refused device may never apply a profile. The next
sync with no refusal (the device is bound, or a `team_snapshot` moved the Bot)
clears `held` and freezes the Turn with the current template. Each
hold code has its own projection id with one body, so a changed reason never
conflicts. L sets the fact from its topology records (see "Topology switch").
`DEVICE_NOT_BOUND` is H's `DeviceBindingError` code.

A store runs the step for each stored Turn, in insertion order, in one
transaction under the same scope lock as a commit. It reads the facts inside
that transaction. The projections that the step publishes reach the store's
outbox in the same transaction. A projection with the same id and the same
body adds nothing. Another body for that id throws `Projection identity
conflict`. The step is a Host pass that only applies evidence, so it writes
no command record and keeps the revision. A client's expected revision does
not go stale because of a sync. If one Turn throws, the store writes nothing.
L runs the step in its sync transaction through `syncTurnInLedger`
(`src/commit.ts`), which keeps the K4 writes: `enqueue`, `promoteOccurrence`,
the intent cancel and the occurrence conclusion. The L sync transaction also
runs other Host steps before and after the per-Turn steps. Before them, it
seals due input batches and expires pending cards. After
them, it reports card decisions and adds their action
result Turns, cleans reply tokens and projects input batches. The card steps
are the K8 rule `src/rules/cards.ts` (`expireCards`, `reportCardDecisions`),
which the `cardVectors` hold for L and H. This contract
defines only the per-Turn step. The `syncVectors` in
`src/commit-vectors.test-support.ts` hold these rules for the in-memory store
and for L. The `coalesceVectors` there hold the batch seal before the
per-Turn steps and the batch projection after them, for L and H.

`collaborationDue(state, statusOf?, canDispatch?)` in `src/rules/due.ts` lists the
times when a sync has collaboration work to do: each open input batch's seal,
each pending card's expiry, each running card's deadline, debounced
`thread_report` syncs, and idle thread auto-close.
`src/rules/commands.ts` exports it. L arms its timer with
these times and its own L-only ones. H stores their minimum as the scope's due
time (#793 S4). Routine slots are K4's, so they are not in the list.

Known L limit: K4 stores the whole Host ledger, with the collaboration state,
in one JSON row per tenant. Turns, replies, audit rows and command records
make that row grow. Command records are dedup evidence; retention must not
delete a record while a retry of its command can still arrive. Per-entity L
storage and K8 retention are #798.

## External history authority

With the `history` option, the ContextPack history of a Bot Turn comes from an
external authority, not from this ledger (#739 D1, #606). Before a Bot Turn
freezes its offer, the Host calls `history({ botId, threadId, turnId })` and
reads the thread's earlier history outside the ledger
transaction. Then one transaction freezes the offer with those rows. The
transaction freezes only a Turn that still has no offer.

- The authority returns rows in the ContextPack row shape: `id`, `threadId`, `root`,
  `source`, `request`, `status`, optional `conclusion`,
  `outcomeSummary`, optional `reply`, the reply text that the user saw for
  that Turn (#1318), and optional `endedAt`, the epoch milliseconds when the Turn
  concluded, by which a dream dates the Turn. Rows in another shape are refused,
  as is a `reply` that is not a string or an `endedAt` that is not epoch
  milliseconds, and so is the whole history when one row names another
  thread (#2712). A dream reads with `threadId: null` and gets every thread.
- `historyRowFromTurn` builds one row from a `bot-turn:<id>` projection value
  and the caller's `reply`, so the authority does not derive `outcomeSummary`
  itself. `contextTurns` checks rows in this shape and returns them as
  `ContextTurn[]`. The K8 entry exports both and the `ContextTurn` type
  (#1356).
- A row's `request` and `reply` become the lines of its turn in `history`, and
  the handoff budgets bound them as for stored Turns (see
  [Main Bot](#main-bot)).
- The rows replace the stored Turns in that ContextPack. The current Turn
  always comes from this ledger.
- The collaboration state does not store the rows. The Turn keeps their hash
  in `historyDigest`, which covers `reply`. K4 keeps the frozen instruction
  of the offer, as for every offer.
- Cards, questions and rejected actions stay Host state.
- A read that throws or returns another shape leaves the Turn queued. The
  timer reads again after about one second.
- A read still open after `historyTimeoutMs` (default 10 seconds) counts as
  failed, so a stalled authority cannot hold the Host queue. The Host does
  not abort the read. Reads run one after another, so a pass waits at most
  `historyTimeoutMs` for each Turn that reads.

The team comes from this ledger, unless the `team: 'external'` option is set.

## External team authority

With `team: 'external'`, an external authority owns the Bots (#739 Q4c). The
constructor creates no Main Bot. The authority sends team snapshots with
`applyTeam({ revision, bots })`. Each Bot has `id`, `name`, `role`,
`persona`, `model` and `mainBot`. The Host maps `model` to its own execution
template.

- The team revision is the authority's revision. It is not the collaboration
  commit revision. It must be a safe integer of 1 or more, and each new
  snapshot must have a higher revision.
- A newer snapshot archives each Bot that it does not list. A new Bot gets its
  first persona projection. A changed name, role, persona or model queues a
  persona projection. A change of the Main Bot flag only sets the flag.
- An archived Bot cannot come back. A snapshot that lists one is refused, and
  nothing changes.
- The command id is the team revision. The same revision with the same Bots
  replays, in any Bot order. The same revision with other Bots is an
  `identity_conflict`. The replay check comes first, so an exact retry of an
  applied older snapshot gets its first result.
- A revision that is not newer and was not applied before refuses with
  `stale_team`. The refusal is a commit, so it adds 1 to the collaboration
  revision.
- The snapshot covers the Bots only. `setMainBot` refuses with `external_team`.
  Team notes and persona retries stay local.
- The ledger stores the mode. A ledger with a local team cannot open in
  external mode, and an external ledger cannot open without the option.

A snapshot Bot can carry `participation: 'suspended'` (#1319). The Bot stays in
the team and its routines, but takes no new K8 work. `participation`
is `'suspended'` or absent; any other value refuses the whole snapshot as
`Invalid team snapshot Bot`, and nothing changes. A suspended Bot:

- ends its open work as an archived Bot's does: a Turn that has not frozen
  concludes `cancelled`, a frozen intent that has not started is cancelled, and
  work that started runs on with its outcome kept as audit only;
- refuses `input`, an owner `receive`, `answer` of its question and `decide` of
  its card with `TeamModeError` code `bot_suspended`
  (`bot_suspended: Bot <id> is not participating`), and the commit writes
  nothing. `setAutonomy`, `persona_ready` and push routes stay available.

A later snapshot without the field restores the Bot as it was: its profile
revision, `readyRevision`, autonomy and routines are kept.
Work cancelled or refused while it was suspended, and routine slots that it
missed, do not come back. Archive stays for a deleted Bot: a suspended Bot that
a snapshot no longer lists is archived.

With `persona: 'external'` as well, the Host owns the persona projection of
each Bot (#879). The Host projects the Agent home with its own daemon hook, so
there is one projection writer and one revision for each agentRef.

- Each snapshot Bot carries the Host's `profileRevision`, a decimal string.
  K8 uses it as the Bot revision and as the agentRef `profileRevision` of its
  execution. K8 queues no projection and counts no revision of its own.
- The revision never goes back. A changed name, role, persona or model needs a
  newer revision. A snapshot that breaks either rule is refused, and nothing
  changes. Without the option, a snapshot with `profileRevision` is refused.
- `personaReady(botId, revision)` reports that the Host applied this revision.
  The current revision readies the Bot, an older one changes nothing, and a
  newer one refuses. A Bot's Turns freeze their offers only when it is ready,
  as before. After a newer revision, the Bot keeps its last ready revision
  while its new Turns wait for readiness. The Host reports
  `personaReady` only after the snapshot that introduces that revision
  resolves: an earlier report is refused, not stored.
- `retryPersona` refuses with `external_persona`.
- The ledger stores this mode too, so a restart cannot change it. The mode is
  fixed once stored, with no migration. The option needs `team: 'external'`.

With `history` and `team: 'external'` together, the device ledger holds
neither the history nor the team authority.

## Main Bot

The supplied Agent template is the initial Main Bot. A team can have multiple
Main Bots. `setMainBot(botId, value)` is an owner API. The Host must authenticate
its owner APIs before calling them, unless it passes a verified principal
([IM channel input](#im-channel-input)). `input(key, request, { threadId })` selects a
Bot by its thread; there is no default. Ordinary turns keep the K8a actions.

Give the Host the real server home projection API. Install
`createBotPersonaProjection()` as the daemon's `agentHome.projection` consumer.
It validates the opaque profile digest. It writes persona text to the Bot's
own `AGENTS.md` with the SDK `writeHomeFile`, under the SDK writer lease. New
profiles and updates wait for an exact `applied` or `idempotent` readback.
The readback must match device,
AgentRef, request id, and digest. New execution input then uses that revision.
Already frozen executions keep their old input. A pending projection does not
permit dispatch. All management actions participate in the K4 outcome commit.

An owner-authority Main Bot `main` Turn may propose a `team_note`. The Host checks the authority and current role when applying
each action. Model ids come from `BotOptions.models`.
The default model id is `default`. Each model
has a Host-owned execution template. A Bot update cannot move its device.
The Host can replace the templates at run time with `setModels(models)`, for
example after a device key changed (#1357). Construction and `setModels` apply
each template by model name to every unarchived Bot, a suspended one too. The
Bot keeps its device and its profile; its agentRef follows its profile
revision. No profile revision, readiness or persona projection changes. A Turn
that froze before keeps the execution it froze with, also while it waits in
the K4 FIFO. A template outside `readOnlyToolsets` refuses the call, which then
changes nothing. A Bot whose model has no template keeps its stored template,
and each of its Turns, a sealed routine Turn too, blocks with
`Unavailable model: <name>` before it freezes (a `blocked:` projection with
code `unavailable_model`). It freezes
once a later `setModels` or restart provides the template. No write entry
refuses a missing template of an existing Bot: a snapshot or Host `updateBot`
call that names such a model stores the profile and keeps the stored template.
A new Bot still needs a template, since its device comes from it. A sealed
routine's template is the sealed copy and is not re-projected.
Profiles cap the active team at 24 Bots. Team notes cap at 20 entries of 300
characters. Every team Bot receives these notes. Other Bots' private turns and
persona text do not enter its ContextPack. No cross-home memory read occurs.
Archiving a Bot archives its profile and cancels unstarted work. Running results
become audit only. It does not delete the Agent home.

Profile deliveries share the Host serial consumer. The consumer waits for known
old intents to settle. Device terminal readback can precede writer cleanup.
A projection can therefore stay pending after it hits that lease. The Host
reads every prior delivery before retry. It stores a new delivery id before
sending the same revision and digest. Delay starts at one second and caps at
60 seconds. Recovery reuses stored ids. Old duplicate controls cannot replace
a newer revision. Each revision remains gated on an exact accepted readback.

The ledger retains its full audit history. No Summary is generated. Authority
enums and required control metadata are not silently truncated. If non-history
metadata plus the accepted Request exceeds the budget after history is removed,
the notice reports that separate condition. That condition does not block.
A Bot Turn carries its history in `history`, the
`@byok-sdk/protocol` `buildHandoffPack` result (#1446). A row becomes a turn:
`lines` is `{ speaker: source, text: request }`, then
`{ speaker: 'bot', text: reply }` when the row has a reply, and `meta` is
`{ id, root, status, conclusion?, outcomeSummary }`. `history.recent`
holds the newest whole turns, `history.earlier` holds excerpts of the turns
before them, and `history.omittedTurns` counts the rest. The `handoff` option
sets `recentBytes`, `earlyBytes` and `totalBytes`, by default 40 KiB, 6 KiB and
46 KiB (`DEFAULT_HANDOFF_BUDGETS`), and construction refuses a value that
`buildHandoffPack` refuses. A snapshot view from `contextPack` has the
candidate as the newest turn of `recent`, which may be cut; an empty `recent`
with turns in the input means the candidate did not fit, and the last turn of
`earlier` is not the candidate. `contextMaxBytes` covers the Request and the
ContextPack without `history`. `contextTurnLimit` selects no history; it still
bounds refusals, cards and questions.

Cards and questions each retain at most 12 items. Pending work takes priority.
The Host removes old refusals and settled items before pending items.
`historyWindow.turnLimit` names the item count limit. It also reports `omittedCards`,
`omittedQuestions`, `omittedPendingCards`, `omittedPendingQuestions`, and
`omittedRejections`. Zero counts remain
explicit. `historyWindow.notice` also reports turns that `history` omits. Full
outcomes stay in the ledger. Context includes action names and the current
routine definition.

Rejected feedback is private to its Bot. The next frozen input reserves it.
An execution that fails before it starts releases that reservation.
A turn that cannot pass Request or schema admission has status `blocked` and
`blockedReason`. It creates no intent. `cancelTurn` can cancel it before admission.

Each blocked reason publishes
`blocked:<turnId>:<code>:<fingerprint>` with `{ owner, turnId, code, reason }`
when the Turn's reason changes (#2245). `code` is `unavailable_model`,
`schema_over_budget` or `current_request_too_large`; `reason` has the details,
such as the model name or byte counts. The fingerprint is the first 12 hex
digits of the SHA-256 of the canonical JSON of `{ code, reason }`, so a
projection id never changes value. A Turn whose reason changes while it stays
blocked gets one more `blocked:` id per reason, and a reason that comes back
republishes the same id and value, which a receiver deduplicates by id. The
byte count of `schema_over_budget` follows the team, so each team change can
publish one more row while the Turn stays blocked. A Host routes these rows by
the `blocked:` prefix and reads the turn id from the value.
Other schema composition errors propagate as Host defects.

## Shared vector migration

Each `./testing` vector now takes the test runner as its first argument. Hosts
must pass `describe`, `it`, and `expect`, including `it.each` and the
`expect.any` and `expect.objectContaining` asymmetric matchers. For Vitest:

```ts
import { describe, it, expect } from 'vitest';
import { commitVectors } from '@byok-sdk/bot-collaboration/testing';

commitVectors({ describe, it, expect }, 'my store', openMyStore);
```

Apply the same change to every shared vector call. The package no longer
imports Vitest or declares it as a peer; the Host chooses its test runner.
The local L test Host helpers (`openLTestHost`, `ResultStubAdapter`, `ResultStubSession`, and `type LTestHost`) live on `@byok-sdk/bot-collaboration/testing/host`, keeping `@byok-sdk/bot-collaboration/testing` pure-vector and Worker-loadable.

## Persona delivery failures

A stale or conflicting persona completion stays in the owner ledger. It emits
an owner projection with the Bot id, revision, reason, and recoverable status.
Waiting turns expose `profileFailure`. They remain queued and cannot execute
with an unconfirmed persona. The authenticated owner can call
`retryPersona(botId)` after resolving the device-side problem. This creates
the same desired persona at the next profile revision. It retains the failed
operation for audit. An exact accepted readback still gates dispatch. Retry
also survives a Host restart. It does not bypass schema or persona admission.
A stale device may need profile-state reconciliation before retry can succeed.
Transient delivery errors remain pending and use the existing automatic retry.

The supplied `createBotPersonaProjection` consumer writes `AGENTS.md` with
the SDK `writeHomeFile` (#738). It runs on Windows, Linux and macOS. After a
process crash, `AGENTS.md` has its old or its new persona. On POSIX, an
`applied` readback means that the file and its directory are flushed. On
Windows, it means that the file only is flushed. There, an OS crash or a power
loss after the readback can bring back the old persona while the SDK record
keeps the new revision. This Host does not deliver an acknowledged revision
again, so the old file stays until the next persona update writes it. A process
crash can leave an `AGENTS.md.<pid>-<n>.tmp` file in the home. The next
`writeHomeFile` call for `AGENTS.md` removes it when that process has ended.
The Host failure and retry API does not change these limits.

A Host can pass `renderAdditionalFiles` to return more root files, and
`afterWrite` for side effects outside the home after all writes complete.
Both callbacks receive the validated `bot-profile.v1` persona, agent reference,
canonical home, request id and projection hash while the SDK writer lease is
held. `AGENTS.md` is reserved for the persona. All home files must be returned
by `renderAdditionalFiles` and written with the SDK `writeHomeFile`; `afterWrite`
must not write to `canonicalHome`. If a later rendering omits a file, the SDK
leaves the previous file in the home; it does not delete it. Each file is
replaced atomically, but the files and the hook are not a transaction. Exact
revision/hash replays invoke both callbacks again, so `afterWrite` must be
idempotent. Hook errors fail the projection before its state is recorded.


## Deferred Main Bot routine target

Main Bot `create_routine.target` for another Bot is not implemented. Routine
creation remains self-only in this example. Aimpact did not approve that
extension for this PR.

## Self-continuation (`continue_thread`) and root budget

Cross-Bot `delegate` and `cancel_delegation` were removed in
[ADR-0083](../../docs/adr/ADR-0083-remove-cross-bot-delegate.md); cross-Bot
coordination belongs in the Host's group/BBS layer. Within a single Bot, an
executor thread Turn (any non-`main` thread, excluding `watch` hit Turns) can
propose `continue_thread: { request }` to schedule a `continuation` Turn in the
same thread and root.

- Continuation caps: at most `THREAD_CONTINUATION_LIMIT` (4) continuations per
  thread and `ROOT_CONTINUATION_LIMIT` (16) continuations per root, plus the
  root duration/cost budget (default `DEFAULT_ROOT_MAX_DURATION_MS` = 2 hours,
  optional `maxCost`, configurable via `BotOptions.rootBudget` and
  `setRootBudget`).
- Refusals (`continuation_limit`, `budget_exhausted`, `thread_closed`, or
  `not_allowed` on `main` / `watch` Turns) enter the Bot's
  `ContextPack.rejectedActions`.
- Each Turn stores `authority`: `owner` for user input and answers, `bot` for
  forwarded Bot replies. Continuations, `action_result`, `thread_open`,
  `thread_report`, and routine Turns inherit it. Management actions require a
  Main Bot with `owner` authority both in the schema and at apply time.
- `instructionMaxBytes` (default 65 536) bounds the whole frozen instruction.
  Construction refuses a value below `minimumInstructionBytes(SYSTEM_PROMPT)`.
  See the [acceptance matrix](VALIDATION.md) for evidence and open rows.


### Topology switch (§4.1)

L is the old owner when a device moves from L to H (#957). L keeps one owner
record per device in its ledger, as §4.1 records the mode per device: one L
Host can own Bots on two devices (see "Second-device placement"). A device with
no record is `{ mode: 'L', revision: 0 }`. `topology(deviceId)` reads it.
The product runs the switch with these calls, each on the revision it expects.
A stale revision throws `CommitConflict` with `stale_revision`, and each step
except the export raises the revision:

1. `freezeForSwitch(deviceId, revision)` writes `{ mode: 'L', switching: 'H' }`
   and returns the record read back from the ledger.
2. `drainForSwitch(deviceId, { cancel })` returns the device's open work:
   - open K4 intents whose execution names the device;
   - Turns of its Bots with no conclusion and no intent;
   - open input batches;
   - Agent home writes that were sent and have no terminal readback. A write
     is marked sent in the transaction before the send, so a crash or a
     failed send still counts it.

   With `cancel`, it cancels the intents, Turns and batches first, then runs a
   pass. A tried intent concludes only from its SDK terminal, so it stays
   listed until the reconciler reads one. The drain waits for nothing: no
   timeout counts as stop evidence.
3. `exportForSwitch(devices, exportedAt?)` seals the whole domain into a
   switch export once every device in `devices` is frozen at its revision and
   drained (see "Owner switch on L" below).
4. After the new owner imported and verified the export,
   `commitSwitch(deviceId, revision, receipt)` writes `{ mode: 'H' }` for every
   device of the export in one transaction, when `receipt` is the export's
   digest and `deviceId` at `revision` is one of its devices. It refuses while
   the same transaction finds open work. `abortSwitch(deviceId, revision)`
   instead writes `{ mode: 'L' }`, so L owns the device again and its held
   Turns run.

While the device is frozen, each entry that can create execution for it throws
`DeviceSwitchingError` (`code: 'device_switching'`) and writes nothing:

- `input`, and `receive` owner input, for a Bot on the device;
- `answer`, when the question's Bot is on the device, and `decide` (either
  decision), when the card's Bot is on the device, since each adds a Turn for
  that Bot;
- `enqueueHostIntent` on the device.

The check runs after the replay lookup (the new `CommandPorts.admit` port), so
an exact replay of a command or Host intent that L accepted before the freeze
still returns its first result.

The Bots each command reaches are a pure rule, `commandBots(state, command)` from
`./rules/commands` (#975). L refuses a command when one of those Bots' devices
refuses work. H passes the same rule to its `CommandPorts.admit`, so both Hosts
refuse the same commands during a freeze. A frozen domain then starts no new
Turn and no new card connector call.

After the commit these entries throw `DeviceModeError` (`code:
'device_not_bound'`, `reason: 'mode'`, as H's refusal of a device in the other
mode), for good.

Other refusals and holds:

- **Routine slot:** a slot of a routine whose Bot is on the device throws from
  the routine hook. K4 then records neither the slot nor a Turn, and the SDK
  delivers the wake again later, so a slot is never dropped. It runs after an
  abort. From the export on every slot refuses, also after the commit, and the
  new owner schedules the routine's wakes on its own SDK.
- **Sync:** any other path that adds a Turn for a Bot on the device is held.
  This covers a Bot outcome that opens or continues a thread and a batch that
  seals.
- **Agent home:** a home write for the device's Bots is not sent, so one Agent
  home never has two writers. A sent write is still read back. A write that
  was never sent is not read back and arms no timer, so after a commit nothing
  polls it.
- **K4 submit:** L gives K4 `admitSubmit`, which reads the same record. K4 then
  sends nothing to the device, in the transaction that begins a submit and in
  the readback right before the SDK call. That holds for a queued intent from
  before the freeze, a `backoff` intent (it keeps its generation), the K4 timer
  drain and an intent added through `bot.core` directly. A held intent is sent
  after an abort; the drain with `cancel` settles it.

Commands that add no execution still run, since the drain needs some of them:
cancels, team and routine lifecycle changes, `consumeMessage` and retention.

Each check reads the record in the transaction that would write the work. The
constructor reads every record first and refuses a malformed one, so a restart
admits nothing before it knows the freeze.

Once a device is in mode H, every step on this ledger refuses. A domain moves
back to L by an import into a new L tenant (below).

### Owner switch on L (#975)

`src/switch.ts` reads an L ledger into the switch format. `switchContent`
checks the old owner’s export. The whole coordination domain moves together.

**Old owner (L → H).** `exportForSwitch(devices, exportedAt?)` runs in one
synchronous step: it dumps the ledger (K4 `dumpForSwitch`), checks it, seals it
(`sealSwitchExport`) and records the export mark. It refuses:

- a device that is not switching at its revision, or still has open work;
- a live Bot on a device it does not name, and every other state the format
  refuses (`SwitchExportError`);
- Agent memory state, which binds the tenant inside its digests;
- a pending projection: upload them with `core.flushProjections` first;
- a pending submit or Host job, which K4 would run while the export waits;
- a stored copy that differs from the value it is derived from, with
  `reference`: an intent's `agent` (K4 `agentKey`), task id (K4 `taskId`) and
  frozen input of each generation, K4 `applied` (the current task of each
  succeeded intent), each occurrence's wake key (K4 `parseRoutineWakeKey`), its
  slot, intent id and conclusion, a routine's next wake key, and the
  `attempts` of intents and occurrences;
- a K4 or K8 record with a field the format does not name, which would be
  dropped.

From the mark on, also after a restart, this Host writes nothing to the
ledger. Each K8 write refuses with `SwitchExportedError` (`code:
'switch_exported'`) after the write runs, so a new command on a frozen or
H-owned device still gets its device refusal. A refusal the write raises first
also comes before the export's: a replayed command id (also on a frozen
device), an id conflict, `stale_revision` and `RetentionRefused`. Each refusal
writes nothing. That holds for the root entries a product calls directly too: `commitInLedger`, `retainInLedger`,
and `syncTurnInLedger`; the card claim refuses before the connector starts. The
passes and the timer run nothing, the K4 hooks and the routine lifecycle and
update entries refuse, and the compact veto (`botCompactVeto`) refuses every
intent with `switch_exported`. The mark stays after the commit, so the old
ledger keeps the exported state.

Do not compact an exported ledger. `ledger.compact` with no acknowledged
intent still deletes expired tombstones, which the veto does not see. Before
the commit that makes the commit refuse, so the switch is aborted and exported
again; after the commit it does no harm.

`commitSwitch` checks the receipt against the mark, then seals the ledger
again under the export's header and refuses a different digest. That check
covers the K4 core, which writes on its own timers: a routine that is pacing a
schedule retry, or that switches to a pending version, can change between the
export and the commit. The commit then refuses, and the switch is aborted and
exported again. The commit moves every device of the export at once, so a
domain is never split between the owners. An abort of a device of the export
ends the export, and the new owner discards its import; after the commit no
device of it aborts.

**New owner (H → L).** The local Host does not provide switch import.
Existing uncommitted import records remain fenced from normal work.

**Ordering.** The receipt is the export's digest, and nothing between the two
Hosts proves that the target imported it: there is no authentication between
them. The product runs the steps in order and keeps the document:

- The old owner commits away only after the target reported its import
  verified.
- The export document is kept until the target committed toward its owner.
- If an import is lost after the old owner committed away, the kept document
  is imported into a new tenant.
- Only one import of a digest is committed; every other one is discarded. The
  receipt names no tenant, so one document can be imported into two tenants.
- From the export on the old owner refuses all work, so two owners never run
  the domain at the same time.

Not moved: the source SDK's wakes, that is the `schedule` and `cancel-wake`
rows and the scan wake. The new owner's `recover()` schedules each routine's
next wake on its own SDK. K4 `ignoredWakes` does not move either. It is an
optional audit of wake deliveries that the source SDK made and K4 ignored, at
most `IGNORED_WAKE_AUDIT_LIMIT` rows, and no rule reads it. A target starts
without it, as a new ledger does, and an export is not refused for it.

### Owner switch export format (#975)

The `./migration` entry (`src/migration.ts`) is the one form in which a whole
coordination domain moves between owners: an L ledger tenant or an H scope.
Neither Host's storage is the format. The old owner builds a `SwitchContent`
once every device of the domain is frozen and drained, and
`sealSwitchExport` checks it, orders each section by its identity and adds a
manifest. The manifest has the count and the `hash(canonical(section))` of
each list section, and one digest over them and the header (source, domain,
frozen device revisions, export time). The collaboration digest is the hash
of its JSON text, because the insertion order of its maps is state: K8 reads
Turns in that order for context and retention, so a target must keep it. The new owner runs `verifySwitchExport` on
the document before it writes anything, and again on its own rows read back
into this form, so the digest it records in its receipt is the source's. The
digest covers the header, and `domain` is the source's tenant or scope id (a
switch back to L opens a new tenant). So the read-back copies the document's
header as it is and rebuilds only the sections from the target's rows. Devices
are in JS string order of their id, and each section in JS string order of
`canonical(identity)`, so a read-back sorts that way in JS or reseals; a
database `ORDER BY` may give `unsorted`.

A record holds what a target needs to rebuild the row, with values the source
stores, never a default. Routines and occurrences carry their ordinal, which is
their position in their section, exactly 0 to n - 1: what moves is their order,
which is all K4 stores, and H stores the position in its column. An intent
carries K4 `sequence` or H `ordinal` as it is, gaps included, and its frozen
input (a sealed one stays sealed). H stores only part of this
today: the K4-only fields get H columns in the H slice that imports them.
Every object has an exact set of keys.

A value that a Host derives from others is not in a record, and the target
derives its own. The format never sees the source's stored copies, so each
Host's export builder checks them against these rules and refuses to build an
export where one differs:
- an intent's FIFO key, K4 `agentKey(domain, execution)`, from the target's
  own tenant or scope and the device and Agent of the frozen input;
- the execution input of each earlier generation (`input` with that
  generation's task id), and K4 `intent.execution` (`input` without
  `taskId`), which hold while K4 runs without its memory option, as K8 does;
- K4 `applied`: the current task id exactly when the intent `succeeded`;
- a K4 occurrence's wake key and slot (K4 `routineWakeKey`). Each occurrence
  has exactly one slot on both Hosts, so the format has no slot section;
- an occurrence's intent id (K4 `occurrenceIntentKey`), and K4 `attempts`,
  which `switchAttempts` derives for both Hosts.

An intent carries the K4 execution of each earlier generation (submission,
start, attempt, terminal and message receipt), because K4 compacts an intent
only with the execution of every generation. A message for an earlier task is
answered from its execution: by its receipt, or else `stale_generation`.
Nothing relies on a replay after the switch getting `accepted`: the target's
SDK passes an Agent message to the Host only when its own stores hold the
device's task and offer binding, which this export does not carry.

The format refuses, with `SwitchExportError` and a `reason`:
- the source's owner records (L `topology`, and L `hostIntents`, whose handler
  each intent carries);
- a K4 message receipt, of the current generation or an earlier one, that is
  not the K8 accepted reply of the same task id, or a reply with no receipt
  (`receipt_mismatch`);
- a record that names one the export does not hold (`reference`): an
  occurrence intent (K4's `occurrence:<sha-256>` key) or Host job outbox row
  without its occurrence, an occurrence without its routine, an occurrence key
  that is not K4's hash of its routine slot and trigger, or a task id that is
  not `hash([key, generation])`;
- state that K4 cannot produce (`invalid`): a retry policy outside K4's
  `validateRetry` bounds, on an intent or a routine definition; a generation at
  or past `maxAttempts`; a `reserved` intent past generation 0 or with
  anything from a submission; an earlier generation without its terminal and
  attempt, or that was not begun; an occurrence that does not match its
  routine's run kind (a Host job routine's occurrence has a job, is never
  promoted, since L runs K4 with `hostJobExecution: 'fail'` and H concludes a
  job result with an execution `failed`, and has a pending job exactly while it
  is open; a hook routine's has no job); a routine
  or occurrence ordinal that is not its position; and two occurrences of one
  slot (`duplicate`);
- an execution routine (`execution_routine`): a K8 domain holds only Turn and
  Host intents (#954), L refuses execution routines and H refuses them at
  create, and K8 Bot routines are occurrence hooks;
- a live Bot on a device the export does not move;
- open work: an open Turn or input batch, an intent with no conclusion, or a
  card call in flight;
- a pending Agent home write that is `sent` or has a `retryAt`, because it may
  have reached the device. An unsent one moves and is sent by the new owner;
- a pending projection (`projection_pending`): H's receiver deduplicates by
  `(scope, id)`, and L does not record whether it was sent (H raises `tries`
  before the send), so the source flushes its projections first;
- rows out of identity order, a repeated identity or ordinal, a key outside the
  format, malformed fields, a value that is not JSON by K4's `validateJson`
  (`NaN`, `undefined`, a class instance, checked before the seal clones the
  content), and a manifest that does not match the content.

A channel delivery moves under its id,
`hash([taskId, messageId, routeKey, nonce?])`, which names no Host domain, so
the target's readback or resend of a `sending` or `unknown` delivery uses the
source's idempotency key. Whether a platform honors that key is its adapter's
concern (`docs/host-im-adapter.md`); the switch does not change it.

This entry has no I/O. L's export, import and commit are in "Owner switch on L";
H's are in the hosted example README, "Owner switch export (#975)" and "Owner switch
import (#975)".

### Second-device placement

One embedded server and one Host ledger can serve Bots on two enrolled
devices. Supply `BotOptions.models` with Host-owned templates for each device:

```ts
const models = {
  local: localExecution,
  remote: { ...remoteExecution, deviceId: enrolledSecondDeviceId },
};
```

A new Bot selects `model: 'remote'` (for example via an external team snapshot
or Host profile write). The Host copies that
execution template's device into the Bot profile. A model update keeps the
Bot's device. This is creation placement, not home migration. A changed
`remote` template, passed to `setModels` or at a restart, is re-projected onto
each Bot of that model on its own device; it does not move a Bot either.
Install `createBotPersonaProjection()` on both daemons. Wait for exact persona
readback before dispatch. Device B needs SDK daemon and runtime code, with
its own credential store and Agent homes. It needs no collaboration Host.

## Input coalescing

This section covers slice I1 of the Octop plan for issue #551.
Input coalescing is an optional Host policy. It runs before K4 enqueue.
K4, the SDK, and the wire do not change.

`BotOptions.coalesce` turns it on. Without it, `input` makes the same state
change as before: one Turn, one K4 intent, and one execution for each input.
A field that you do not give takes its default. Construction refuses a value
that is not an integer or is out of range.

| Field | Default | Range |
| --- | --- | --- |
| `windowMs` | 10 000 | 1 000 to 60 000 |
| `maxItems` | 8 | 2 to 16 |
| `maxBytes` | 8 192 | 1 024 to `contextMaxBytes / 4` |

A Bot is busy when it has a Turn that is not concluded and not blocked.
An input to an idle Bot seals at once as a one-input batch. Its Turn id,
Request, intent key, and frozen instruction are the same as without the policy.
An input to a busy Bot opens a batch or joins the open batch of that Bot.
A Bot has at most one open batch. Inputs join one batch only when the Bot,
conversation, sender principal id, authority, Bot revision, and Bot model are
the same. In this example, each Bot has one 1:1 conversation, so the Bot id
also identifies the conversation.

A sealed batch becomes one `user` Turn. Its id is the id of the first input.
`input` returns this id for each member. The K4 intent key is this Turn id, so
task identity, FIFO order, generation, and cancel readback do not change. The
batch Turn is the budget root. Continuation and root budgets count once
for the whole batch, not once for each input. Neither the batch nor its Turn
changes after the seal. The Host never changes an enqueued intent.

A one-input batch keeps the raw text as its Request. A batch with more inputs
has one notice line, then each input in arrival order. Each input is framed
once as raw UTF-8 in a length-framed block. The metadata line holds
`inputId` and `receivedAt`. The Host renders the merged Request before each
join. If it is larger than `maxBytes`, the Host seals the batch and opens a new
batch for the input. So a merged Request always fits the ContextPack budget.
A long single input stays alone and unframed. An input over the ContextPack
budget blocks with a visible reason, as before.

| Seal reason | Condition |
| --- | --- |
| `idle` | The Bot is idle. |
| `window` | `windowMs` passed after the first input. Later inputs do not extend it. |
| `items` | The batch has `maxItems` inputs. |
| `bytes` | The next input makes the merged Request larger than `maxBytes`. |
| `images` | The next input would bring the batch above 16 images. |
| `boundary` | Another new Turn of this Bot arrives. |
| `key_changed` | The sender, authority, or Bot configuration changed. |
| `cancel` | `cancelTurn` names the batch or a member input. |
| `policy_off` | The Host restarted without `coalesce`. |
| `archived` | The Bot is archived. |

Every other new Turn of the Bot seals its open batch first: `answer`,
`action_result`, `routine`, `thread_open`, `thread_report`, and
`continuation`. So the queue keeps arrival order. A replayed Turn does not
seal. The seal check runs at the start of each Host sync and before each new
input. `recover()` runs a sync first, so a due batch seals after a restart.

`cancelTurn` takes a batch id or a member input id. It cancels the whole batch.
A replay of `input` with the same key, text and images returns the batch Turn
id without joining again. Changing the text or the ordered images throws
`Input identity conflict`. Each input has a durable record in
`snapshot().inputs` with its `batchId`. `snapshot().inputBatches` holds the
batches. The `bot-turn:<id>` projection carries `inputIds` in arrival order.
Show the one reply once, and mark each member message from `inputIds`.

A batch Turn freezes its ContextPack at enqueue. A reply can also wait for
work already in the execution queue or for the Host to recover after downtime.
The Host does not read message text for meaning, so a later input such as
"never mind" does not withdraw an earlier input. The model reads all inputs
in order and answers them together.

The embedded Host arms a timer at the window end for open batches and
publishes `input-batch` projections when a batch opens or seals.

## User input priority (#1229)

The K4 FIFO stays one queue per `(tenant, deviceId, agentId)`, ordered by
the ledger's `sequence` (`docs/host-execution-core.md` §3). The reference Host
adds one explicit rule on top of it. A **user-source** intent goes ahead of
the queued, never-submitted `routine` intents of the same
Agent FIFO. "User-source" is the K4 `source: 'user'`: an owner input, and
an `answer` Turn. The rule runs in the same ledger transaction that enqueues
the user intent, so it is durable and survives a restart.

- Only intents with `phase: 'queued'` and `attempts: 0` move. A submitted or
  in-flight execution keeps its `sequence`, its `taskId` and its generation,
  and a cancel is not issued to make room.
- The user intents and the autonomous intents keep their own arrival order.
  A self continuation, an `action_result` or a `thread_report` keeps its position.
- `setBotAutonomy` and the observe mode never reorder anything.
- A standalone K4 reader sees a plain ledger: the order is just `sequence`
  values. No memory state and no second queue.

The Host also reserves **one slot per device** for user work. The limit is
`BotOptions.deviceConcurrency` (default 8, the SDK daemon's
`maxConcurrentTasks` default). An intent occupies a slot once it is submitted
or has attempt evidence. Autonomous work may fill `limit - 1` slots;
user-source work may fill all of them. A limit of 1 has no spare slot, so the
reservation is off there. A refused begin stays queued and is retried when a
slot frees; a submitted execution is never cancelled.

```ts
const bot = new BotCollaboration(server, ledger, { ...options, deviceConcurrency: 8 });
```

The rule has no effect on the SDK wire, the protocol or the K4 FIFO contract.
It changes only the `sequence` of intents that never reached the SDK.

`coalesce` is a policy before enqueue, so an open batch has no intent yet.
A batch seals when its Bot is idle (`idle`) or at its other seal reasons. A
queued `routine` or `thread_open` Turn keeps the Bot busy, so with coalescing on, an open batch
waits behind that work and its Turn joins the FIFO after the seal. Without
coalescing, the user input becomes the next submitted intent. A Host that
needs the strict order with coalescing must seal its batch sooner or leave
coalescing off. This is the remaining interaction of #1229 item 1.

## Inbound disposition (#1229)

Every inbound human message gets one deterministic destination, derived from
the rows the Host already writes. There is no second disposition table:
`inboundDispositions()` reads the inbound, input-batch and Turn rows.
An admitted redelivery replaces an earlier filtered row for the same message,
binding its root and reply route. Redelivery of an already admitted message
keeps its original reply credential and expiry. The earlier refusal stays in audit.

| Destination | Meaning |
| --- | --- |
| `filtered(code)` | Refused before a Turn: `unverified_sender` or `not_owner`. The audit row stays. |
| `coalesced(turnId)` | In the Turn `turnId`, including a merged input whose batch is still open. |
| `answered(turnId)` | The Turn succeeded. |
| `failed(turnId)` | The Turn failed, expired or was superseded. |
| `cancelled(turnId)` | The root Turn or its batch was cancelled. |

A direct input names the Turn or batch that answers it. A recorded message whose Turn
was retained away reads `failed`, never nothing, so the Host UI cannot show a
message with no destination.

```ts
const rows = bot.inboundDispositions(); // oldest first, from the ledger
```

Each transition is published once as
`inbound:<id>:<destination>:<turnId>` (or `inbound:<id>:filtered:<code>`).
The id names the destination, so a projection value never changes. The rows
are Host UI history: never in a ContextPack and never on the wire.

The projection covers direct human input. Echoes reconcile deliveries. Direct bot
messages and unsupported group messages are recorded in the audit.

## IM channel input

This section covers slices M2 and M3 of the Octop plan for issue #552.
The rules are in the [Host IM adapter guide](../../docs/host-im-adapter.md).
A channel adapter takes the sender from authenticated platform data and gives
a `Principal` with an `id` and the `kind` `human` or `bot`. Give principal ids
a namespace that no Bot id uses, for example `im:<platform user id>`. Use a
Bot id for direct conversations and a platform conversation id for group audit.

`receive(message)` classifies one `InboundMessage` with `classifyInbound`, in
the order of the guide's §3. The first match wins.

| Sender and conversation | Result |
| --- | --- |
| No verified principal | `unverified_sender`. Audit only. |
| Verified human or bot, group | `group_unsupported`. Audit only. |
| Own bot account in a direct conversation, listed in `channel.self` | `echo`. Exact delivery reconciliation only. No Turn. |
| Bot, 1:1 | `bot_audit`. Audit only. No Turn. |
| Owner, 1:1 | `owner_input`. `input` with the principal. |
| Other human, 1:1 | `not_owner`. Audit only. |

The input key is `inboundKey(message)`, the hash of channel, conversation kind,
conversation id and platform message id. A direct chat and a group with the
same id have separate keys. A redelivered event returns the same id. The Host
never scans text for mentions. Upgrading from the previous key format loses
deduplication once for events already in flight; drain inbound delivery before
upgrading or allow for those events to be admitted again.

`BotOptions.owner` is the owner principal id. The default is `owner`. Only the
human principal with this id passes the owner check. These owner APIs take an
optional last `principal`: `input`, `answer`, `decide`, and `cancelTurn`.
The check runs first. Without a
principal argument, the call acts as the owner, so the Host must authenticate
the caller. A given `undefined`, `null`, or malformed principal is refused with
`unverified_sender`. Any other principal that is not the owner is refused with
`not_owner`. Each refusal writes an audit row before the call rejects. For an
IM action, pass the principal that the adapter verified. Accept an approval
only from a verified button callback, never from a text command.

### Delivery outbox

Set `BotOptions.channel` to enable the Host outbox:

```ts
channel: {
  port: channelPort,
  self: { slack: ['im:our-bot-account'] },
  sendTimeoutMs: 15_000,
}
```

`ChannelPort` sends final text and can read back a delivery id. Its `send`
result is `accepted` with a platform message id, or an explicit `rejected`
result with a code, retryability and optional `retryAfterMs`. The port owns
platform authentication and keeps bot tokens in the Host credential broker.
The Host never puts the port or a channel secret in a Bot toolset.

Add a `replyRoute` to an authenticated `InboundMessage`. Its channel must
match the message, and its `inboundId` must equal `platformMessageId`.
The Host saves it with input admission, before it can process a reply.
An input batch uses its newest member's route. The route reference in a
Delivery is the Host's `inboundKey`; the port receives the original platform
inbound id and credential. Reply tokens stay in Host-only ledger state.
Do not publish or log the raw ledger or `snapshot()` as an IM view.

Push is off by default. These owner APIs operate on a direct Bot conversation.

```ts
const routeId = await bot.enablePushRoute(
  { kind: 'direct', id: 'main' }, 'slack', 'platform-conversation-id', principal,
);
await bot.revokePushRoute(routeId, principal);
const newDeliveryId = await bot.resendDelivery(unknownDeliveryId, principal);
```

Enabling a replacement revokes the old push route of that conversation.
A push target is a non-secret platform target, never a reply credential.
Only the owner can enable, revoke or resend. As with the other owner APIs,
an omitted principal means that the Host already authenticated the owner.
A manual resend requires a usable reply route or an active push route. It
creates a new id and preserves the old row in `unknown` as history. That row
cannot be resent again or read back, and does not reserve a reply token or
block retention. Consumers counting unknown deliveries must use `resendOf`
on the replacement rows to exclude their predecessors. A new unknown
replacement can itself be resent. A resend can show a duplicate message if
the original send arrived.

`consumeMessage` records first acceptance and its pending Delivery in the
same SQLite transaction. Exact redelivery creates no second row. Applied
confirmation summaries and questions also create deliveries in
their acceptance transaction. Drafts and typed activity create no delivery.
Routine output uses only its own conversation's opted-in push route.
Without a route, the Host keeps the content in its UI and audits
`no_push_route` or `reply_route_expired`.

Each process pass calls `flushDeliveries`. It commits `sending` and an
attempt increment before calling the port. The default business deadline is
15 seconds. A timeout, exception or lost connection gives `unknown` and no
automatic resend. An explicit retryable rejection waits for the larger of
Retry-After and exponential backoff. At most three sends run. A required
wait above 60 seconds is final rejection; it is never shortened.

Call `recover()` before serving work after restart. It maps persisted
`sending` to `unknown`. A port's optional readback can confirm `accepted`,
prove `absent`, or return `unsupported`. Only proven absence permits a
bounded retry. Readback must complete within the adapter's own I/O budget.
Unknown rows have no automatic retry timer. A Host drain can check readback;
an authenticated echo can reconcile them without a drain.

An echo must come from a verified bot principal listed in `channel.self`
for that channel. Match its conversation and either `deliveryId` from native
platform data or an already-known `platformMessageId`. Never take an echo id
from message text. A different bot, human, channel or conversation cannot
confirm a delivery. Echoes can arrive while `send` is pending; they do not
wait behind the send operation.

Reply tokens are removed at expiry. A blocked Turn remains open
because it can resume. Tokens are also removed after the root has no open
Turn and no staged/pending/sending/unknown delivery on that route.
Metadata and delivery audit remain. All delivery state is Host state; it
does not change K4, K7, the SDK message disposition or wire messages.

The ledger is a single-owner reference. Use one Host instance per tenant.
The reusable fake-channel test factory is `channelContract` in
`src/channel-contract.ts`. Its harness lets downstream adapters run the same
Host delivery cases with controlled platform results. A real platform adapter
still needs the downstream acceptance in M4.
