# Hosted Bot collaboration on Cloudflare Workers

A Host for Bots that work together, as one Cloudflare Worker over Postgres. People write to their Bots by HTTP, the Bots
work on the computers of these people, and the Host keeps everything in between. It has a small device too, so you can try
the whole way from a message to its answer on one computer.

Copy it as the start of your own Host. It has not run on Cloudflare itself yet, see
[What the tests show](#what-the-tests-show).

## The idea in one minute

- A **scope** is one tenant of the SDK with one owner. Its row in the table `host_scope` says which Bots there are, on which
  device each one works, and with which model.
- A **Bot** has a main thread, which talks with its owner, and other threads, which do the work.
- A **turn** is one message, or several, and the answer to it. The Host gives it as a **run** to a device.
- A **device** is a computer with a coding agent, for example Codex. It asks the Host for work, so it needs no open port.
- An **action** changes something outside of the conversation. A Bot can only propose it, on a **card**, and nothing happens
  before the owner agrees. The action of this example puts a note on the board of the scope.

Postgres is the only memory. Every request opens a Host, uses it and closes it. So it does not matter which instance answers,
and nothing is lost when one is cut off in the middle.

| File | What is in it |
| --- | --- |
| `src/worker.ts` | the handlers of the Worker |
| `src/routes.ts` | the HTTP routes |
| `src/clock.ts` | when the Host works: `HostClock`, and the pass after a request |
| `src/host.ts` | the packages of the SDK put together, the work that is due, and the clean-up |
| `src/product.ts` | what **you** decide: where a Bot works, with which model, and what it can propose |
| `src/host-scopes.ts` | the table `host_scope`, in place of your own tables for users and settings |
| `src/env.ts` | bindings, variables and the log |
| `src/operator-provision-cli.ts` | the command line that writes a scope |
| `src/device-runner.ts`, `src/device-session.ts` | a device for the command line |

Start with `product.ts`. The other files stay mostly as they are when you copy the example.

## Try it on this computer

You need Docker, and the Node and Bun versions of this repository. The commands start in the root of the repository.

**1. Build, and start Postgres and an S3 server.**

```sh
bun ci && bun run build
docker compose -f docker-compose.test.yml up -d --wait
```

**2. Make the tables.** Node does that. The Worker never changes a table.

```sh
export DATABASE_URL=postgres://byok:byok@127.0.0.1:5433/byok_test HOST_SCHEMA=public
deploy/scripts/migrate
cd examples/hosted-bot-collaboration-worker
node --import tsx src/operator-provision-cli.ts table
```

**3. Write a scope.** Save this as `scope.json`. `pi` is the runtime of the stub device below.

```json
{
  "model": { "id": "default", "harness": "pi" },
  "limits": { "ms": 7200000, "tokens": null },
  "bots": [{ "id": "main", "name": "Ada", "instructions": "Be short.", "device": null }]
}
```

`limits` hold for each request of the owner with everything that follows from it. `device: null` means the only device of
the scope. With more than one device, write the `deviceId` that a device prints when it is ready.

```sh
node --import tsx src/operator-provision-cli.ts scope my-scope --owner me --config scope.json
```

It prints the token of the owner once, and the table has only its hash. Keep it as `OWNER_TOKEN`. The same command changes a
scope later. It makes a new token each time, and the one before stops to work.

**4. Start the Worker.** Save this as `src/.dev.vars`. Git ignores the file.

```sh
HOST_SCHEMA="public"
BYOK_TOKEN_SECRET="the output of: openssl rand -hex 32"
HOST_ADMIN_TOKEN="local-operator"
BYOK_S3_ENDPOINT="http://127.0.0.1:9100"
BYOK_S3_BUCKET="byok"
BYOK_S3_REGION="us-east-1"
BYOK_S3_ACCESS_KEY_ID="byokminio"
BYOK_S3_SECRET_ACCESS_KEY="byokminio"
```

```sh
CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_BYOK_PG="$DATABASE_URL" \
  bunx wrangler dev --config src/wrangler.json --port 8787 --test-scheduled
```

Nobody has made the bucket `byok` here. The steps below do not need it: only a large result or a file goes there.

**5. Make the Bot, start the clock and get a code for a device**, in another terminal. On Cloudflare the cron starts the
clock.

```sh
post() { curl -s "http://127.0.0.1:8787$1" -H "authorization: Bearer $2" -H 'content-type: application/json' -d "$3"; }
post /host/bots local-operator '{"scope":"my-scope"}'
curl -s 'http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*'
post /host/pairing-code local-operator '{"scope":"my-scope"}'
```

**6. Start the device** with this code, in a third terminal. `stub` runs no model: you give the answers.

```sh
node --import tsx src/device-runner.ts --server-url http://127.0.0.1:8787 --pairing-code CODE --root /tmp/my-device --runtime stub
```

**7. Write to the Bot.** Its main thread has the id `<bot>/main`.

```sh
post /host/input "$OWNER_TOKEN" '{"threadId":"main/main","key":"1","request":"Hello"}'
```

The device prints `{"type":"started","taskId":"…"}`. End the task there with one line, and read the answer:

```jsonl
{"type":"finish","taskId":"…","document":{}}
```

```sh
post /host/threads "$OWNER_TOKEN" '{}'
```

With `--runtime real` the device starts the agents that are installed on the computer, and they use your account. Write the
id of one, for example `codex`, as `harness` into `scope.json`, and repeat step 3 and `/host/bots`.

## Routes

All below `/host/` are `POST` with a JSON object. A refusal is `{ "error": "<code>" }` with 400, 401, 404 or 409. A 500 says
nothing more than `internal`.

| Route | Who | Body | What it does |
| --- | --- | --- | --- |
| `/byok/*` | device | - | the routes of the SDK |
| `/host/input` | owner | `threadId`, `key`, `request` | a message for a Bot. The same `key` again gives the same `turnId` and sends nothing. Messages to a thread that is busy share one turn |
| `/host/cancel` | owner | `turnId` | stops a turn |
| `/host/threads` | owner | - | the Bots with their threads |
| `/host/turns` | owner | `threadId` | the newest turns of a thread with answers, questions and cards |
| `/host/decide` | owner | `cardId`, `digest`, `verdict` | `approve` or `reject`. `digest` is of the card that the owner has seen |
| `/host/pairing-code` | operator | `scope` | a code with which one device can pair |
| `/host/bots` | operator | `scope` | makes the Bots of the scope as its row describes them. **Call it after each change of the row** |
| `/host/passes` | operator | - | does at once what is due, but for the actions |

The owner has the token of his scope, and the operator has `HOST_ADMIN_TOKEN`. In your product the owner comes from your own
login. `Turns.command` can do more than these routes, for example answer a question of a Bot, and `Routines` and `Dreaming`
have what a person changes about routines and nights.

## When the Host works

Everything that waits is a row with a time. `Host.work` does what is due, in all scopes. Two things call it:

- **A request that brought something new**, for example a message or the report of a device. It happens after the response, in
  `ctx.waitUntil`, so nobody waits for it.
- **The clock.** `HostClock` is one Durable Object with one alarm. The alarm comes every `H_CLOCK_MS`, and earlier when
  something is due earlier. It is what starts routines, and it makes up for a pass after a request that got lost: it also
  tries again each turn that could not start, for example for want of a device.

The limits of Cloudflare that this is made for, from its documentation in December 2026:

| Limit | What follows |
| --- | --- |
| `waitUntil` ends 30 seconds after the response | a pass after a request carries out no action |
| an alarm may work for 15 minutes | the clock carries out the actions |
| two alarms of one Durable Object never overlap | while an action works, routines wait. Messages do not, because their passes run elsewhere |
| an alarm that throws is tried again up to six times | the clock logs a failure and does not throw |
| an instance can end at any time | the next alarm is set before the work begins, so there always is one |
| a Durable Object has one alarm | a call for an earlier time moves it, and nothing moves it to a later one |

What failed stays due. The clock then waits at least five seconds, so nothing fails in a loop, and one scope that fails does
not stop the others.

Two crons are in `wrangler.json`. `* * * * *` sets the clock going when it has no alarm, for example after a deployment.
`17 * * * *` cleans up: the words of runs that ended 30 days ago, uploads that nobody names, and what a revoked device left.

### Actions

`BoardNote` in `product.ts` is an action. The Host stores that it begins, calls `run`, and stores how it ended. When the
instance ends in between, nobody knows whether it happened. So the Host never calls `run` again. It asks `find`, which looks
in the other system for the id of the call. `find` says `unknown` as long as something that was sent can still arrive.

**Long actions.** The clock is there for all scopes, so the action here has ten seconds. When yours can take minutes, give
each one a Durable Object of its own: keep the `Approved` of `Turns.advance` in its storage, set its alarm to now, and call
`Turns.act` there. `act` can be repeated at any time.

An approved action starts at the alarm that `/host/decide` asks for. In rare cases a pass after another request sees the card
first. Then the action starts a minute later.

## Put it on Cloudflare

This makes resources that cost money.

1. Make the tables as in step 2, with the address of your Postgres. Give the Worker a role of its own, with the schema of the
   SDK as its `search_path`.
2. Make a Hyperdrive **without query cache**, because the Host reads what it has just written:
   `npx wrangler hyperdrive create my-host --connection-string="…" --caching-disabled`. Write its id into `wrangler.json`.
3. Make an R2 bucket and an API token for it. The Host uses the S3 API of R2, because devices upload with signed addresses.
4. Put the variables below into `wrangler.json`, and set each secret with
   `npx wrangler secret put <NAME> --config src/wrangler.json`.
5. `npx wrangler deploy --config src/wrangler.json`. The clock starts within a minute.

| Name | Kind | What it is |
| --- | --- | --- |
| `BYOK_PG` | Hyperdrive | Postgres |
| `HOST_CLOCK` | Durable Object | the clock |
| `HOST_SCHEMA` | variable | the schema of the table `host_scope` |
| `BYOK_TOKEN_SECRET` | **secret** | lowercase hex. It signs the tokens of the devices. A new one ends all of them, and each device gets another |
| `HOST_ADMIN_TOKEN` | **secret** | the token of the operator |
| `BYOK_S3_ENDPOINT`, `BYOK_S3_BUCKET`, `BYOK_S3_REGION` | variable | the bucket |
| `BYOK_S3_ACCESS_KEY_ID`, `BYOK_S3_SECRET_ACCESS_KEY` | **secret** | the API token of the bucket |
| `H_CLOCK_MS` | variable, optional | the longest time between two alarms, 1 to 15 000. 10 000 when it is not set |

The log has no words of a user, a Bot or a device. For an error it has the name and the code, never the message: a Postgres
error can quote a whole row. Keep it like that when you add to it.

## The device

`device-runner.ts` is a device for the command line. A product for ordinary people ships an app instead, with
`@byok-sdk/device` in it.

It writes one JSON object per line: `ready`, `started`, `finished` and `error`. None has the content of a task. On its input
it takes `{"type":"finish","taskId":"…","document":{…}}`, for `stub` only, and `{"type":"stop"}`. The end of the input and
Ctrl-C stop it too. The log of the SDK goes to stderr.

The key of the device is in the Keychain of macOS or the Credential Manager of Windows. `--macos-keychain-path` takes another
keychain. `--root` is where the homes of the Bots are.

The egress policy in `product.ts` is on both sides. A device takes no work with another one.

## Tests

```sh
docker compose -f docker-compose.test.yml up -d --wait
export BYOK_TEST_POSTGRES_URL=postgres://byok:byok@127.0.0.1:5433/byok_test BYOK_TEST_S3_ENDPOINT=http://127.0.0.1:9100
export BYOK_TEST_WORKER_DATAPLANE=1 # for the suites that start workerd and devices
bun run --filter @byok-sdk/example-hosted-bot-collaboration-worker test
```

Without the variables the suites that need them are skipped. In CI, `BYOK_REQUIRE_WORKER_DATAPLANE=1` makes that an error.
`worker-harness.test.ts` needs no variable: it always starts `wrangler dev`, without a database.

| File | What it shows | Needs |
| --- | --- | --- |
| `host.test.ts` | the handlers in one process: a turn, a thread and its report, an action that is cut off, one scope that fails, refusals, clean-up | Postgres |
| `worker.test.ts` | the command line of the operator; one turn, the board stream and the cron on `workerd` | Postgres; `workerd` |
| `clock.test.ts` | the alarm alone: a routine, two alarms at once, an instance lost in the alarm, lost alarms | `workerd` |
| `faults.test.ts` | a pass that is lost or doubled, an instance killed after an offer and after an end, one scope that fails | `workerd` |
| `two-devices.test.ts` | the command line of the device; two devices for two Bots, a restart while both work | nothing; `workerd` |
| `worker-harness.test.ts` | the start of `wrangler dev` for the tests: its port, and that the right server answers | `workerd` |
| `packed-cases.ts` | the example with the packed npm packages, started by `scripts/release/packed-examples.mjs` | `workerd` |
| `src/browser/` | the encryption of the wire in three browsers, see [its README](src/browser/README.md) | browsers |

The faults come from `faults.test-support.ts` through the `Seams` of `clock.ts`. The Worker that you deploy has none.

### What the tests show

They run on local `workerd` with Postgres 17 and an S3 server, with a runtime that calls no model, and with all devices on one
computer. They do not show how Cloudflare ends an instance, how Hyperdrive behaves under load, R2 itself, or two real
computers.
