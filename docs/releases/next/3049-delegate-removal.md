## Remove cross-Bot delegation and add continue_thread (#3049)

**Before upgrading.** Stop the old Hosts and keep their stores and switch
exports for rollback. This change folds into the unreleased 0.53.0 format
versions (`bot-turn-outcome.v4`, K8 format 11, hosted store 10, switch export 6,
desktop store schema 17, bridge 31) with no migrator or compatibility path for
stored `delegations` / `batches` rows or removed outcome actions.

**During upgrade.** Start fresh stores (K8 ledger format 11, hosted PostgreSQL
store version 10, desktop Host store schema 17) and generate fresh switch
exports at version 6.

Update Host code and callers:

1. **Outcome offers & protocol (`@byok-sdk/protocol`).** Replace `'delegate'` and
   `'cancel_delegation'` in `OutcomeOffer.actions.turn` with `'continue_thread'`,
   and drop `'cancel_delegation'` from `OutcomeOffer.actions.main` (only
   `'team_note'` remains). Remove imports of `DelegateAction`,
   `CancelDelegationAction`, `botTurnOutcomeFragments.delegate` /
   `cancelDelegation`, and the removed `BOT_TURN_OUTCOME_LIMITS` keys
   (`delegate*`, `cancelDelegationMaxItems`). Use `ContinueThreadAction` and
   `botTurnOutcomeFragments.continueThread()` where constructing schemas.
2. **BotCollaboration & host-kit / rules (`@byok-sdk/bot-collaboration`).**
   Remove `BotOptions.{cancelGraceMs, uncertainAfterMs}` and calls to
   `cancelDelegation`, `abandonDelegation`, `DelegationError`,
   `DelegationCancelResult`, `BOT_REPLY_MAX_BYTES`, `Delegation`, `ReplyEntry`,
   `DelegationTimers`, `ReplyCheck`, `ReplyReadback`, `delegationThreadId`,
   `replyCheckDue`, `checkReply`, `observeDevices`, `settleDelegations`, and
   `delegationCancelAnswer`. Update callers of `collaborationDue(state, statusOf?, canDispatch?)`
   (the `timers` parameter was removed), `ContextTurn` and `ThreadReport` (`hop`
   removed), `ThreadOrigin` (`'delegation'` removed), `ThreadFacts` and
   `StateThreadFactsSlice` (`delegations` removed), `ThreadStatusReason`
   (`kind: 'delegation'` removed), and `WouldDoAction` (`'delegate'` removed).
   Keep `BotOptions.rootBudget` / `setRootBudget()` if configured: it now bounds
   `continue_thread` alongside the per-thread (4) and per-root (16) limits.
3. **Instruction budget.** With `REPLY_REQUEST_MAX_BYTES` and
   `OPEN_DELEGATIONS_MAX_BYTES` removed from `minimumInstructionBytes()`,
   Hosts no longer need extra `instructionMaxBytes` overrides above
   `DEFAULT_INSTRUCTION_MAX_BYTES` solely to compensate for delegation overhead
   (desktop Host removed `HOST_INSTRUCTION_ALLOWANCE_BYTES`).
4. **Hosted example & desktop Host views.** Hosted deployments remove
   `HostedPassPorts.{replies, devices}`, `HostedPassTimings.{replies, devices}`,
   `HostedCommandEntry.{cancelDelegation, abandonDelegation}`,
   `HostedCollaborationStore.{cancelDelegation, replyChecks, settleReplyCheck, awaitsDevice, observeDevices}`,
   and `timers` store options. Desktop / downstream UIs remove `'delegation'`
   from `ThreadOrigin` / `ThreadReason`, `from` from `ThreadSummary`,
   `'bot_request'` from `PromptItem['origin']`, and `'delegate'` from
   `SuggestionView`, and update skills/prompts from self-`delegate` to
   `continue_thread`.

**After upgrading.** Verify that executor threads offer `continue_thread` (and
enforce the 4/thread, 16/root and `rootBudget` caps), that coordinator `main`
and `watch` hit Turns omit `continue_thread`, and that cross-Bot collaboration
uses Host BBS groups or explicit `BotCollaboration.forward`.
