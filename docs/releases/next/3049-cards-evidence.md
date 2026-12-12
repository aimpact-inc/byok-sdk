## Decision card undoability, expiry, and thread resolution evidence (#3049)

Manifest entry `cards-evidence-v4` folds decision-card undoability/expiry and required thread resolution evidence (ADR-0082) into the unreleased `0.53.0` format bumps (`bot-turn-outcome.v4`, K8 ledger format 11, hosted store 10, switch export 6, desktop bridge 31). No format version is bumped again, `RESULT_OUTCOME_MAX_BYTES` stays 128 KiB (`131_072`), and no migration is provided.

- **Protocol (`@byok-sdk/protocol`).**
  - `AskUserAction` (`single_choice`) now requires `undoable: boolean` and accepts optional `expires?: { minutes: number; default: string }` (`5..10080` integer minutes; `expires.default` must match an `options[].id`, enforced by `default-not-option`). Update any caller or test fixture constructing a `single_choice` `ask_user` outcome to include `undoable`.
  - `ResolveThreadAction` now requires `evidence: readonly ResolveThreadEvidence[]` (`1..3` items of `{ kind: 'link' | 'diff' | 'test' | 'file', ref: string (<=200), note?: string (<=80) }`). Update any caller or fixture emitting `resolve_thread` to supply 1..3 evidence items. K8 offers `resolve_thread` to no role and refuses a returned item, so the evidence is validated but never stored ([Host steps of #3144](docs/releases/next/3144.md#only-the-owner-and-idle-expiry-close-bot-threads-3144)).
- **K8 (`@byok-sdk/bot-collaboration`).**
  - `Question` adds optional `expiresAt`, `answeredBy` (`'owner' | 'expiry'`), and `answeredAt` (epoch ms); `Card` adds optional `decidedAt` (epoch ms).
  - `syncHead` now takes a required `emit: Publish` callback (matching `syncTail`) and answers overdue expiring `single_choice` questions via `expireQuestions` before Turn freezing (including at Host restart recovery). `collaborationDue` includes `questionDue` so Host timers wake at `expiresAt`. Custom Host adapters calling `syncHead` must pass their outbox `emit` callback so `question:<id>:answered` projections flush on expiry.
  - `ThreadFacts` (`threadFacts` / `stateThreadFacts`) exposes `questionFacts` (`ThreadQuestionFact[]`) and `cardFacts` (`ThreadCardFact[]`).
- **Desktop Host (bridge 31, additive fields).**
  - `QuestionChoice` gains required `undoable: boolean` and optional `expiresAt?: number`, `default?: string`.
  - `ConversationItem` (`kind: 'question'`) gains optional `expiresAt?: number`, `answeredBy?: 'owner' | 'expiry'`, `answeredAt?: number`.
  - `CardItem` gains optional `decidedAt?: number`.
