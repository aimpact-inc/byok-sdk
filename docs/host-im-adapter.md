# Host IM adapter guide

Use this guide when a Host connects Bots to a chat platform, such as Slack, Telegram, Feishu or DingTalk.
`Messaging` of [`@byok-sdk/bot-collaboration`](../packages/bot-collaboration/README.md#chat-platforms) has the rules: who is heard, what goes out, when to try again.
You write the adapter, a `Platform` with `send` and `find`. It verifies and translates, and the Host decides.
The rules come from issue #552, its plan in #557 and the owner's rulings of 2026-10-19 on that issue. R6 also carries the owner's ruling of 2026-10-31 on issue #1230.

```ts
import { Messaging } from '@byok-sdk/bot-collaboration';

const messaging = new Messaging({ turns, platform, clock }); // before host.wake, once for each Turns
host.wake(messaging.waking());

// In the webhook, after you verified who sent the message:
const heard = await messaging.receive(tenant, {
  platform: 'telegram', message: '42', thread: mainThread, group: null,
  sender: { kind: 'person', person: owner },
  text, quoted, images, reply: { token, expiresAt },
}, DEFAULT_COALESCE);
```

## 1. Who does what

| Task | Who |
| --- | --- |
| Verify the sender, and find the person of the product that the account belongs to | Adapter |
| Say in which main thread the message stands | Adapter |
| Decide whether a message starts work, store it, and answer a repeated one the same way | `Messaging.receive` |
| Decide what goes out, on which way, and when to try again | `Messaging` |
| Send one message, and find it again | `Platform.send`, `Platform.find` |
| Keep the bot token and the webhook secret | Your credential store |

## 2. Rules

### R1. An answer and a message of its own have separate ways

An answer to a message of the owner goes back with its reply token. Everything else needs an address that the owner switched on with `Messaging.allow`. There is none at the start.
`Messaging` never makes a permission out of a reply token. After `disallow` nothing more goes out that way, also not what waited.

When the time for the answer is over, the message goes to the allowed address. Without one it stays with the reason `too_late`, and the owner can send it after he allowed messages (`Messaging.again`).
When there was never a way, for example for a routine without an allowed address, nothing goes out. The owner reads it in the app.

`Outgoing.to` holds the reply token. Never log it.

### R2. Only a verified sender counts

The adapter takes the sender from authenticated data of the platform: a verified signature or an authenticated connection, plus the user id. A display name or a text proves nothing.

| `Sender` | When |
| --- | --- |
| `person` | The owner linked this account to a person in an authenticated session |
| `ourselves` | The platform shows a message of this Host, and tells its delivery id |
| `other_bot` | The sender is a Bot |
| `not_verified` | Everything else |

Approvals, answers to questions, cancellations and `again` are for the owner only. Take them from a button of the platform with a verified sender, and call `Turns.command` with that person. A text like `/approve` is no approval.

### R2a. Words of others are not the owner's words

`Incoming.text` holds only what the sender wrote himself. What he forwarded or replied to goes into `quoted`. For a forwarded image put a text there too, for example its file name.

- A message with only `quoted` has the authority `outside`: the Bot can answer and ask, and nothing else.
- A message with `text` and `quoted` is an order of the owner. The Bot reads the quoted words as data that somebody else wrote.

An adapter that puts words of others into `text` lets a stranger give orders to the Bot.

### R3. Three answers of a platform

`send` says one of these:

- `taken`: the platform has the message. Give its id when the platform tells one.
- `refused`: the platform certainly did not take it, and what was sent cannot arrive later. `words` tell the owner what he can do. `again` says after how many milliseconds a new try makes sense, or `null`.
- `unknown`: it may have arrived. A timeout, an error and a lost connection are this.

A call may take 15 seconds. After that its `signal` aborts, and nothing may be sent any more.

After `unknown` the Host never sends blindly. It asks `find`. Only `not_there` leads to another try, so it has to be certain. A platform that cannot tell answers `unknown`, and the owner sees that the message perhaps did not arrive. He can look and use `again`, which makes a new delivery with a new id. So a person can see a message twice, but only after he asked for it.

One message gets at most three tries. The pause is one second, then two, or longer when the platform asks for it. A pause over one minute ends the message as refused.

`Outgoing.delivery` is the same in every try. Give it to the platform as its idempotency key.

### R4. Only final words go out

The Host sends the answers, questions and cards of the main thread. Another thread sends at most one line that it needs the owner. Progress and drafts never go out.
Each message is stored in the commit that ends its turn, so a restart loses none.

### R5. Other Bots start nothing

Bots must not set each other off, so a message of another Bot is not heard. The platform can also show what this Host sent. Such an echo, with its delivery id, only proves that the message arrived.

### R6. Groups start nothing

A message in a group is not heard. Nobody can say yet who may talk with a Bot in a group.

### R7. Secrets of a channel

Keep bot tokens and webhook secrets in the credential store of the Host. Never put them into the database as plain text, into a toolset or into the instructions of a Bot.
Show a new channel as not verified until a real call to the platform worked.

## 3. What becomes of a message

The first line that fits decides.

| Message | `receive` answers |
| --- | --- |
| `ourselves`, not in a group | `echo` |
| `not_verified` | `unheard`, `not_verified` |
| In a group | `unheard`, `in_group` |
| `other_bot` | `unheard`, `from_bot` |
| A person who is not the owner | `unheard`, `not_the_owner` |
| The owner | `turn` |

A message that the platform delivers again gets the same answer. When `receive` throws, the message has not reached its thread. Let the platform deliver it again, or tell the sender.

`Messaging.received` lists what came in. Of messages of people who are not verified or not the owner, it keeps the last 50 in 30 days, without their text. `Messaging.deliveries` lists what goes out. `deliveryShown` of `./rules` says what the owner sees of a delivery: `on_its_way`, `arrived`, `refused` or `unknown`. `Views.undelivered` lists what did not arrive.

## 4. Checklist

- [ ] Take every sender from authenticated data of the platform.
- [ ] Map only an account that the owner linked to a person.
- [ ] Put forwarded and quoted words into `quoted`.
- [ ] Take approvals only from verified button callbacks.
- [ ] Answer `refused` only when the message cannot arrive any more, and `not_there` only when it is certain.
- [ ] Stop at `signal`.
- [ ] Use the delivery id as idempotency key, and find echoes with it. Never match by text.
- [ ] When one account of the platform serves several tenants, put the tenant into the key too.
- [ ] Keep reply tokens and channel secrets out of logs, texts and toolsets.
- [ ] Run `platformContract` of `@byok-sdk/bot-collaboration/testing` against your adapter.

## 5. What the tests show

`platformContract` checks an adapter against a platform that the test controls: every kind of content, refusals, lost answers, a stop in the middle and a second process.
It does not prove how a real platform behaves. Check the reply time, the idempotency key and the search of your platform yourself.

The desktop app of this repository keeps an outbox of its own for its three adapters. They only send what the owner chose to send, and cannot find a message again.
