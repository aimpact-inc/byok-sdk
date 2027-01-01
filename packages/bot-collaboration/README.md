# Bot collaboration

`@byok-sdk/bot-collaboration` runs Bots over a Host of this SDK. A Bot has a main thread, which talks with its owner, and
other threads, which do the work. The package decides what happens next, stores it and gives the work to a device. Your
product decides where a Bot works, with which model, and what it can do outside of the conversation.

The rules are those of `byok-bot-collaboration` in byok-rust ([ADR-0094](../../docs/adr/ADR-0094-align-with-rust.md)).

## Install

```sh
npm install @byok-sdk/bot-collaboration @byok-sdk/host @byok-sdk/kernel @byok-sdk/store @byok-sdk/wire
```

All packages of the SDK need the same version. This one uses nothing of Node, so it also runs in a Cloudflare Worker.

| Entry | What is in it |
| --- | --- |
| `.` | `Ear`, `Turns`, `Routines`, `Dreaming`, `Views`, `Messaging`, `Bots`, `Reader`, their types, and the functions that make an id |
| `./rules` | The types of what is stored, and the rules over them as pure functions: no store, no clock, no network |
| `./testing` | `platformContract`: the cases that the adapter of a chat platform has to pass |

## The words

- A **Bot** belongs to one person, its owner. It has a profile (name, instructions), a standing (`active`, `suspended`,
  `archived`) and a mode (`auto`, or `observe`: it does what the owner asks, and only suggests its own ideas).
- A **thread** is one conversation with its own session of the agent. The **main** thread directs the others.
- A **turn** is one message, or several that joined, and the answer to it. A thread works on one turn at a time. The Host
  gives a turn as a **run** to a device.
- A **root** is the first turn of a request. All work that follows from it shares one budget.
- A **card** is an action that a Bot proposes. Nothing happens before the owner, or a rule of the owner, agrees.
- A **question** asks the owner. The turn ends with it, and the answer starts the next one.
- A **rule** allows an action on one account for good.
- A **routine** asks the same at set times, in a thread of its own.
- A **night** is the turn in which a Bot tidies its memory files.

## Put it together

```ts
import { Dreaming, Ear, type Product, Routines, Turns, Views, botId, personId, threadId, turnId } from '@byok-sdk/bot-collaboration';
import { Registry } from '@byok-sdk/host/extensions';

const registry = new Registry(); // registry.addAction(...) for what a Bot can propose
const follower = new Ear({ product, registry }); // product: Product, see below

// Open the Host with this follower: openPersonalHostDevice, openEmbeddedHost, or an App over Postgres.
const turns = new Turns({ runs: host.runs, clock: { now: () => new Date() }, keepMs });
const routines = new Routines(turns.bots);
const dreaming = new Dreaming(turns.bots);
const views = new Views(host.runs.store);
for (const source of [turns.waking(onError), turns.actions, routines, dreaming]) host.wake(source);

const owner = personId('person-1');
await turns.create(tenant, { bot: botId('ada'), owner, name: 'Ada', instructions: 'Be short.' }, threadId('ada-main'), 'Main', now);
await turns.say(tenant, owner, {
  thread: threadId('ada-main'),
  new: turnId(crypto.randomUUID()),
  message, // the text and the images
  request: { key: messageId, digest }, // the same key again changes nothing
  coalesce: DEFAULT_COALESCE, // from ./rules; null: every message has its own turn
}, now);
```

Complete Hosts to read and to copy:

- [Headless Personal Host](../../docs/headless-personal-host.md): one person, one computer, SQLite.
- [Hosted Worker example](../../examples/hosted-bot-collaboration-worker/README.md): many tenants, Postgres.
- [Desktop Bot app](../../examples/desktop-bot-app/README.md): an app with a window.

Every time (`now`, `keepMs`) is in milliseconds, as a `bigint`. `keepMs` says for how long a repeated request gets its first
answer, at least 7 days.

### Who may do what

`Turns.say`, `Turns.command`, `Routines`, `Dreaming`, `Views` and `Messaging` take the person who asks. The Host must have
verified who it is. For the Bot of somebody else they all answer `BotError` `not_found`, so nobody learns that it exists.
`Turns.bots` is for the Host itself and checks no person.

### What your product decides

`Product` answers before each start:

- `place`: the device, the model, the account, the tools and the limits of the next turn, or `nowhere` with a reason for the
  owner. After the reason is gone, call `turns.retry`.
- `choice`: the models and accounts from which the Bot chooses when it opens a thread.
- `outcomeOffer`, `messageEgress`, `dreamPlacement` and `mainUsesTaskTools` are optional.

`Place.basis` and `Choice.basis` name the rows that the answer came from. When one of them changes before the commit, the
product is asked again, so a setting that the owner just switched off never starts a run.

The device needs the memory of the agent. Without it, it refuses every turn of a Bot with `agent_memory_unavailable`.

### What happens without a request

The Host has one timer. It asks each source for `nextWake` and calls `advance` when the time comes. Everything that waits is a
row with a time, so a new process goes on where another one died, and two Hosts over one database do not do a thing twice.

Give the sources to `host.wake`, or call them yourself: `turns.advance(now)` gives the approved cards back, and each one needs
a `turns.act`.

## The rules in short

Exact rules and their reasons are in the doc comments of [`src/rules`](src/rules/index.ts). The numbers are constants of
`./rules`.

**Threads**

- One turn at a time for each thread, up to 64 that wait. Messages that come within 10 seconds join one turn, up to 8 of
  them. Messages of the owner go before the work that a Bot gave itself.
- 8 other threads of a Bot work at the same time. Each device has a limit too (`Place.deviceLimit`), and keeps one place for
  main threads.
- For one root the main thread opens at most 4 threads and sends them 8 messages. A thread goes on by itself 4 times, and all
  threads of the root together 16 times.
- One root may work for 2 hours, with any number of tokens. `Place.limits` and the command `set_limits` change that.
- What a thread did reaches the main thread within 3 seconds, several results together.
- A thread closes after 7 idle days. A thread of a routine closes only when the routine has ended.

**Who asked for it**

Each turn has an authority: `owner`, `bot` or `outside`. Work that follows never gets more than the turn that it came from.
`outside` is for content of other systems, and for a message with only quoted words. Such a turn can answer and ask the owner.
It opens no thread, proposes no action and saves nothing to the memory. In every thread it runs like the main thread: without
tools that change something, in a session of its own, and with the home of the Bot for itself, so the two wait for each other.
A brain that cannot work like that declines it, and the turn fails: Grok, OpenCode, dsh, durable Pi, and agy on Linux and
Windows. When the owner writes something beside quoted words, the turn is his, and the Bot reads the quoted words as data. An answer of a Bot that he forwards weighs at most as `bot`.

**Pause and stop**

A Bot that stops (`set_standing`) ends the work that waits and runs. Its questions and cards stay, and the owner can still
answer them. What it only wanted to do before the stop does not happen later. `archived` is final.

**Cards**

- An action is `check`, `run` and `find` of `@byok-sdk/host/extensions`. `run` is called at most once for each card.
- When the answer got lost, `find` looks for up to a day. Until then the card says that nobody knows. A result that comes
  late, after a restart or after a cancel, is kept as the later result of the card.
- A card that nobody decides ends after 24 hours, and an approved one starts within 24 hours or not at all. A question waits
  as long as it takes, unless it names the answer that counts after some time.
- `repeatable: false` on an action keeps the owner from allowing it for good.

**Routines**

- At most 8 open routines for each Bot. Of several starts that the Host missed, only the latest one runs, when it is not older
  than 7 days. When the Bot is busy, the turn waits.
- A routine that a Bot changes has the lower authority of both.

**Nights**

- Off until the owner turns them on (`Dreaming.enable`), for each Bot with its own hour and time zone.
- A Bot changes its memory files in the night and writes a short report, which `Dreaming.lastRecord` gives.
- A night without new turns is left out. A night that no device has taken yet makes room for a message of the owner.

## Read

`Views` reads rows for a person: `bots`, `threads` (`all`, `needs_you`, `unseen`), `thread`, `turns`, `unclear` (cards whose
end nobody knows), `undelivered`, `rules`, `routines`, `observed`. Lists have pages of at most 50.

To follow changes, call `host.runs.store.listenTenant(tenant)` first, then read, then wait for it. In this order nothing gets
lost.

Turns, questions and cards stay for good. A receipt of a repeated request goes after `keepMs`.

## Chat platforms

`Messaging` connects a Bot with a chat platform. You write the adapter, a `Platform` with `send` and `find`.

```ts
const messaging = new Messaging({ turns, platform, clock }); // before host.wake
host.wake(messaging.waking());
await messaging.receive(tenant, incoming, coalesce);
```

- `receive` starts a turn only for a message of the owner. The adapter has to verify who sent it, and puts what the sender
  forwarded or quoted into `quoted`, never into `text`.
- An answer goes back to the message. A Bot writes by itself only after the owner called `allow`.
- `send` says `taken`, `refused` or `unknown`. After `unknown` the Host asks `find`, and sends again only after `not_there`. A
  wrong `not_there` can send a message twice, so say `unknown` when the platform cannot tell.
- `again` sends once more what did not arrive.

`platformContract` of `./testing` has the cases for your adapter.

## Tests

```sh
bun run --filter @byok-sdk/bot-collaboration test
```

- The rules run over the 813 cases that byok-rust recorded
  ([`tests/rule-cases/rule-cases.ndjson`](tests/rule-cases/rule-cases.ndjson)). The file is a copy, and its digest is pinned.
  `src/__tests__/rule-cases.test.ts` lists each case that answers differently, with the reason.
- `src/store/__tests__/store-rules.ts` runs here on SQLite, and in `packages/store` on Postgres.

## From 0.57

The versions up to 0.57 have another API, and their ledger file is not read. The Host steps are in the release notes of the
version after 0.57, in [`docs/releases`](../../docs/releases/README.md).

## License

AGPL-3.0-only.

[Commercial licensing](https://github.com/aimpact-inc/byok-sdk/blob/main/COMMERCIAL.md)
