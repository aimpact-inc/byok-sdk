# R5 — remote `ask_user` answering invariants (#3370, parent #3367, Refs #3322)

Deterministic, zero-network verification of the structured remote `ask_user` path. Evidence file:
`packages/bot-collaboration/src/__tests__/r5-remote-ask-user.test.ts` (12 tests, all pass; no product file changed).

Two owners, deliberately not merged:

| Surface | Owner | Durable | Remote authority |
| --- | --- | --- | --- |
| K8 questions (`askFromTask`, `ask_user` outcome, `answer`, expiry) | `packages/bot-collaboration` over the K4 `HostLedger` (SQLite) | yes | `ownerOnly(by, 'answer', id)` — a `Principal` the Host bridge already authenticated |
| `NativeInteractionController` (provider-native prompt) | `packages/client/src/native-interactions.ts`, public from `@byok-sdk/client` | no, one process generation | none: "a local adapter/Host seam, not a remote authorization or persistence API" |

`NativeInteractionController` and `NativeInteractionError` are exported from `packages/client/src/index.ts:661`, so the test
imports them from `@byok-sdk/client` with no deep relative import.

## Verified matrix

Names in the brief that do not exist in source, and what the source actually has:

- There is no `PrincipalAuthorizationError`. `Host.ownerOnly` (`host.ts:617-622`) throws plain `Error` with `unverified_sender: …` or `not_owner: …` and appends an audit line.
- There is no `CommandConflictError`. A conflicting answer throws `Error('Answer identity conflict')` (`rules/commands.ts:323`).
- `Principal` is `{ id, kind: 'human' | 'bot' }` (`channel.ts:4`). The owner is `human` with `BotOptions.owner` as id (`isOwner`, `channel.ts:82`). The remote phone is modelled as `owner: 'remote-phone-1'`.
- `askFromTask` always records an `answerKind: 'text'` question without `expires` (`host-intents.ts:452`). Expiring `single_choice` questions only come from the `ask_user` outcome (`recordAskUser`, `rules/outcome.ts:80`).

| # | Invariant | Test | Owning code |
| --- | --- | --- | --- |
| 1 | `askFromTask` returns `false` and writes no question, projection or ledger byte for: wrong `taskId`/`turnId`/`botId`/`threadId`, a gen-0 `taskId` after K4 began gen 1 (`taskId(key, generation)`), a cancelled intent, a settled Turn. The gen-1 `taskId` is accepted. Same `(task, reason)` is idempotent. | R5.1 (2 tests) | `host-intents.ts:432-461`; `core.ts:837-839` (`generation++`, new task id) |
| 1 | Native: a response for another controller's `requestId` (`<generation>:<n>`) is `unknown_request`; after `close()` it is `request_settled`; `open` after close is `closed`. | R5.1/R5.5 native | `native-interactions.ts:254-265`, `250-253` |
| 2 | K8: unknown id → `Question not found`; option outside `single_choice`, blank, empty → `Invalid answer`; the ledger (with the audit trail excluded) is byte-identical afterwards. | R5.2 | `rules/commands.ts:319-327` |
| 2 | Native: unknown option, two options on a single question, text when `allowText: false`, unknown question id, wrong answer count, wrong kind, unknown field → `invalid_response`; foreign id → `unknown_request`; `transport.respond/cancel` never called, request still pending, then a valid answer is written once. | R5.2 native | `native-interactions.ts:156-182` |
| 3 | A `human` peer, a `bot` with the owner id and an unverified principal (empty id or explicit `undefined`) are refused (`not_owner` / `unverified_sender`), the ledger is unchanged except for one audit line each, no `answer` Turn. The authenticated owner records `answeredBy: 'owner'` and exactly one `answer` Turn with `authority: 'owner'` in the question's thread. | R5.3 | `host.ts:612-622`, `host.ts:729-731`, `rules/questions.ts:36-61` |
| 4 | K8: `now = expiresAt - 1` leaves the question open; at `expiresAt` a pass records `answeredBy: 'expiry'` with `expires.default` and one `answer` Turn. A later owner answer with another option is `Answer identity conflict`, ledger unchanged; the same option is a no-op; `answeredBy`/`answeredAt` are not overwritten. | R5.4 | `rules/questions.ts:67-77`, `rules/commands.ts:322-325` |
| 4 | Native: timeout settles `timed-out`/`deadline`, calls `transport.cancel('deadline')` once, and a late answer is `request_settled` with no native write. | R5.4 native | `native-interactions.ts:238`, `265` |
| 5 | K8: after `bot.close()` + reopen of the same SQLite file, `recover()` expires the overdue question (`expiry`), keeps the unexpired one unanswered, and the remote owner can then answer it (a peer cannot) and its `answer` Turn runs to `succeeded`. | R5.5 | `host-commands.ts:231-236`, `rules/questions.ts:67`, `adapter-steps.ts:81` |
| 5 | Native: `close('process-exited')` resolves pending prompts as `cancelled`/`process-exited` without any transport call; a successor controller has a new `generation`, no pending request, and rejects the old id as `unknown_request`. | R5.5 native | `native-interactions.ts:249-253` |
| 6 | K8: `Promise.all` of identical phone and desktop answers yields one `answer` Turn; conflicting answers yield one fulfilled and one rejected with `Answer identity conflict`, the winner is whichever call `exclusive()` ran first, and exactly one `answer` Turn exists. | R5.6 | `host.ts:729-731` via `exclusive`; `rules/commands.ts:322-325` |
| 6 | Native: identical concurrent responses give the same receipt with one `transport.respond`; the conflicting one rejects `NativeInteractionError('response_conflict')`; later conflicting or identical answers still conflict/replay the first receipt without a second write. | R5.6 native | `native-interactions.ts:259-264` |

## Finding: an owner answer after `expiresAt` but before an expiry pass wins

`answer` (`rules/commands.ts:319-334`) never compares `ports.now()` with `question.expiresAt`; expiry only materialises in a
pass (`expireQuestions` in `syncHead`, driven by the `questionDue` timer or `recover()`). Reproduction (not kept as a test,
because it pins behaviour that contradicts the ADR): single_choice with `expires: { minutes: 5, default: 'opt_b' }`, set the
Host clock to `expiresAt + 1`, call `bot.answer(id, 'opt_a', owner)` without a pass. Observed:
`{ answer: 'opt_a', answeredBy: 'owner', answeredAt: expiresAt + 1 }`.

ADR-0082 says an owner answer wins only "before expiry". In production the window is the timer latency, but it is unbounded when
the Host process was suspended past the deadline (laptop sleep) and a remote answer arrives before the first pass. This is not an
authorization bypass (the principal check still runs) and it is not changed here (this work package owns no product file).
Whether the late owner answer or the default should win is a product decision; if the ADR rule is kept, the `answer` case would
need the same `now >= expiresAt` check as `expirableQuestion`.

## Residual boundaries

- Transport authentication, replay protection and rate limiting for the phone stay at the Host bridge. K8 trusts the `Principal` it is handed and the tests supply it directly. `ownerOnly` defaults an omitted principal to the owner, so a bridge must always pass the authenticated sender explicitly.
- A refused owner action appends an audit line, so "ledger unchanged" is asserted with the audit trail excluded and the audit lines asserted separately.
- The generation-1 state is produced with the same `phase: 'backoff', notBefore: 0` ledger edit that `examples/host-execution-core/src/submit-admission.test.ts` uses, followed by a real `core.drain()` that opens generation 1.
- Concurrency is deterministic: `exclusive()` serialises K8 calls, and the native `respond` fences synchronously before its first await. Real parallel processes on one SQLite file are out of scope.
- Retired question ids: retention does not retire questions (only turn/input identities), so an unknown id is the only "retired" shape.
- The native controller is memory only by design; its durability story is "none", and K8 questions are the durable path.
