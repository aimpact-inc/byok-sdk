# Host upgrade to 0.53.0

This checklist covers the upgrade from 0.52.0 to 0.53.0. Hosts on an earlier release first follow the
[0.52.0 checklist](host-upgrade-0.52.0.md) and its predecessors.

**Start with the stores.** Drain work, export the history you need and keep a
tested copy of the 0.52.0 build, stores and Agent homes. K8 ledger format 11
and hosted collaboration store 10 require fresh stores. Regenerate switch
exports at version 6. Keep the old set together for rollback.

**Desktop forks including AiphaBee.** Read [the schema 18 procedure](#desktop-host-store-schema-18-3058)
before opening the candidate. Ship bridge 31 on both sides. A schema 15
workspace requires explicit consent to Start fresh. A schema 17 prerelease
store has a separate conversion path. Review [product tools and packaging](#device-local-market-data)
before building the native bundles.

## Report layout moves to gen-ui (#2975)

**During upgrade.** A Host that composed reports with `@byok-sdk/protocol/report-layout` admits them through
`@aimpact-inc/gen-ui-host` instead (ADR-068). Translate a valid spec with `translateReportSpec(spec, blockComponent)`,
then create or edit a `HostSurfaceItem` with the result: its admission owns the number and text checks, block attempts,
single-block retry and the summary envelope. Call `validateReportLayout(input)` with the spec alone; it runs the
structural rules only, and now refuses a `blockId` that two `data_block`s mount (`duplicate_block_id`). `REPORT_LIMITS.maxEnvelopeBytes` is removed: the gen-ui host entry sizes the envelope. Replace
imports of the removed payload, retry, envelope and number exports with the gen-ui host entry, and the removed testing
fixtures with gen-ui's shared fixtures.

**After upgrading.** Stored payloads from the previous release are not read by this package; convert or retire them
in the Host that stored them.

## Desktop Host store moves to schema 18 (#2975)

**Before upgrading.** Starting from 0.52.0 (schema 15), use the one-step **Start fresh** procedure in #3058.
Only a pre-release schema 17 store is eligible for conversion. Back it up with the previous build.

- The converter refuses a store with Notion, Feishu or DingTalk save receipts that lack the saved revision
  (`rev`). The original store and remote IDs are retained. Keep the previous build and backup, reconcile those
  copies with the provider and resolve the missing revisions before retrying. Do not infer a revision or replay a write.
  Empty receipt tables without that column can convert.
- The Host preserves existing `topic_decisions` and `topic_files` records. At the first conversation
  open after conversion, it fills gaps in the decision log from retained K8 answers, card decisions
  and resolved tool approvals. An interrupted read retries on the next open. It never executes a
  decision again. History already removed by retention and file paths never recorded are unavailable.

**During upgrade.** The desktop reference Host converts a schema-17 `store.sqlite` once at open and keeps the old file
as `<store>.schema17`; every earlier schema is still refused. Each widget and report is rebuilt as a gen-ui item under
the live checks. Keep `<store>.schema17` until the converted store has been checked.

**After upgrading.**

- A card of one of the 9 fin-ui components that require a snapshot `subject` (fin-ui 0.3.0), stored without one,
  becomes a permanent `UpgradeRequired` placeholder. Its subject is never filled from the model-written `code`; a new
  `render_widget` call draws the data again. A widget with no other faithful form becomes the same placeholder.
- A report block whose copy has no faithful form becomes `UpgradeRequired` in place. A report that still cannot be
  admitted (no ready block left, a narrative, callout or title the live checks refuse, or one block mounted by two data
  blocks, which schema 17 allowed) disappears from its thread,
  with its Drive, OneDrive, Notion and 飞书/钉钉 save receipts; its original data stays in `<store>.schema17`. The
  Host logs one line per such report with its id and the rule.

## Connected user toolsets (#2978)

- Existing stdio definitions continue to work. When inspecting user MCP definitions, narrow with `'connectionId' in server` before accessing `command`. Handle the new `connection` variant in exhaustive switches over `McpLoopbackGatewayUpstream`.
- Embedded Hosts can supply `DaemonConfig.resolveMcpConnection`. Resolve only a known combination of toolset ID, server name and connection ID. Return a connection with a revocation signal and a client factory. Issue a new ID when the service or program changes.
- Use direct exposure and an ordinary task on an adapter with a loopback gateway. CLI configuration cannot supply a resolver. Leave credentials with the provider CLI, remote OAuth implementation or OS store.
- Upgrade the desktop Host and renderer together for bridge 31. Connect a supported tool in Settings, then choose the Bots that can use it. Remove connected entries before reverting to a client that accepts only stdio definitions.

## Remove direct Main Bot management actions (#3021)

**Before upgrading.** Stop the old Host and keep its stores and switch exports
for rollback. Outcome contract `bot-turn-outcome.v4`, K8 ledger format 11,
hosted example store version 10, and owner switch export version 6 refuse
previous formats without migrators. Complete any L/H switch before replacing
either Host, and upgrade daemons and Hosts together so every daemon accepts
`bot-turn-outcome.v4`.

**During upgrade.** Start fresh for the K8 ledger or hosted PostgreSQL schema (or generate
a fresh switch export on format 11 / export version 6).

Remove any Host offer `actions.main` entries naming `'create_bot'`,
`'update_bot'`, or `'delete_bot'`, and remove imports of `CreateBotAction`,
`UpdateBotAction`, `botTurnOutcomeFragments.createBot` / `updateBot` /
`deleteBot`, or the removed `BOT_TURN_OUTCOME_LIMITS` keys. Callers of
`@byok-sdk/bot-collaboration/host-kit` `applyManagement` drop the unused
`models` and `now` arguments, and callers of `updateBot` use `BotProfileUpdate`.

**After upgrading.** Verify that Main Bot `main` Turns offer only
`team_note` as a management action, and that daemons accept
`bot-turn-outcome.v4` offers.
Generate new switch exports before starting another switch. The same release
removes group-chat execution (#3048) and cross-Bot delegation (#3049).

## Desktop bridge version 31 (#3019, #3021)

Manifest entry `desktop-bridge-v31` covers the desktop bridge changes for Bot creation cards and explicit create-time autonomy.

- **Bridge version 31.** Package the desktop Host and shell together at `BRIDGE_VERSION = 31` (`EXPECTED_BRIDGE_VERSION = 31`); mismatched versions fail closed at `hello`.
- **`bot.save` autonomy on create (#3019).** Creating a new Bot via `bot.save` now requires `autonomy: 'auto' | 'observe'` and applies it via K8 `setBotAutonomy` in the same command; omitting `autonomy` on create fails closed with `invalid_params`, while omitting it on an edit keeps the Bot's stored autonomy unchanged.
- **`CardSubject` `'bot'` variant (#3021).** `conversation.view` cards can now carry `subject.kind === 'bot'` (`{ kind: 'bot', name, role, persona, model: { id, label }, tools: { id, label }[], skills: { id, label }[], autonomy }`) for `create_bot` confirmation cards.
- **`shell.openVoiceSettings` (voice input, ADR-0074).** A new renderer → shell method in the same bridge version, with no params and a null result: the shell opens the system settings page where the person allows voice input (macOS Privacy & Security, Windows Settings › Privacy › Speech). The Host never sees it. A fork that copies the desktop shell gets it with `byok-nsh-adapter`.

## Desktop usage refresh for one AI (#3030)

Manifest entry `desktop-usage-refresh-runtime`.

- **Bridge version 31.** Package the desktop Host and shell together at `BRIDGE_VERSION = 31` (`EXPECTED_BRIDGE_VERSION = 31`); mismatched versions fail closed at `hello`.
- **`usage.refresh` for one AI.** `usage.refresh` also accepts `{ target: 'runtime', runtimeId }`, which re-reads only that runtime's quota; other runtimes and the product meter answer from the Host's 60 s cache. A custom renderer's per-AI Check again should send this target; `{ target: 'all' }` keeps re-reading everything.

## Desktop web page artifacts, store schema 18 and bridge 31 (#3039)

Manifest entry `desktop-host-store-v16` (with #3058) covers the store schema 18 that also holds web page artifacts (ADR-0070 S1).

- **Host store schema 18.** `store.sqlite` adds `pages` and `page_versions` metadata tables (and `meta.page_seq`); each version's static MCP Apps shell HTML file is stored immutably under `<hostStorageRoot>/host/pages/<botId>/<pageId>/v<N>.html`. Follow #3058 for the desktop store upgrade and backup procedure.
- **Bridge version 31 additions.** Folded into `BRIDGE_VERSION = 31` (`EXPECTED_BRIDGE_VERSION = 31`): `shell.openPage` (`{ botId, pageId, version? } → { path }`), `shell.savePage` (`{ botId, pageId, version? } → { path } | null`), and shell-only `bot.pageFile` (`{ botId, pageId, version? } → { path, name }`). Package the desktop Host and shell together. Transcript items and `bot.library` now include `kind: 'page'` entries keyed `g<pageId>`.

## Desktop groups become boards of topics (#3048)

Manifest entry `desktop-groups-bbs` covers the desktop side of retiring the Rooms group chat (code kept at tag `archive/rooms`).

- **Bridge version 31.** The `room.*` methods are gone; the renderer uses `group.list`, `group.view`, `group.save`, `group.archive`, `group.topic`, `group.post`, `group.pinTopic` and `group.archiveTopic`. `group.save` takes a name and an announcement only. `group.post` takes the renderer's action id (reused on retry), the text, the Bots it calls, and a `groupId` for a new topic or a `topicId` for a follow-up.
- **Host store schema 18.** Export any room data you need and take a snapshot with the previous app before upgrading. The Host refuses v0.52.0 schema 15 and pre-release schema 16 stores without changing them. Use **Start fresh** to initialize a separate store. There is no in-place migration.
- **How a topic runs.** Each called Bot gets the post as an owner input on its `main`, which only splits and dispatches. A `main` Turn for a topic reads only that topic's earlier Turns, and other `main` Turns read none of a topic's. A Bot calls another by writing `@Name` in its reply, at most twice per owner post.

## Decision card undoability, expiry, and thread resolution evidence (#3049)

Manifest entry `cards-evidence-v4` folds decision-card undoability/expiry and required thread resolution evidence (ADR-0082) into the unreleased `0.53.0` format bumps (`bot-turn-outcome.v4`, K8 ledger format 11, hosted store 10, switch export 6, desktop bridge 31). No format version is bumped again, `RESULT_OUTCOME_MAX_BYTES` stays 128 KiB (`131_072`), and no migration is provided.

- **Protocol (`@byok-sdk/protocol`).**
  - `AskUserAction` (`single_choice`) now requires `undoable: boolean` and accepts optional `expires?: { minutes: number; default: string }` (`5..10080` integer minutes; `expires.default` must match an `options[].id`, enforced by `default-not-option`). Update any caller or test fixture constructing a `single_choice` `ask_user` outcome to include `undoable`.
  - `ResolveThreadAction` now requires `evidence: readonly ResolveThreadEvidence[]` (`1..3` items of `{ kind: 'link' | 'diff' | 'test' | 'file', ref: string (<=200), note?: string (<=80) }`). Update any caller or fixture emitting `resolve_thread` to supply 1..3 evidence items. K8 offers `resolve_thread` to no role and refuses a returned item, so the evidence is validated but never stored (see #3144).
- **K8 (`@byok-sdk/bot-collaboration`).**
  - `Question` adds optional `expiresAt`, `answeredBy` (`'owner' | 'expiry'`), and `answeredAt` (epoch ms); `Card` adds optional `decidedAt` (epoch ms).
  - `syncHead` now takes a required `emit: Publish` callback (matching `syncTail`) and answers overdue expiring `single_choice` questions via `expireQuestions` before Turn freezing (including at Host restart recovery). `collaborationDue` includes `questionDue` so Host timers wake at `expiresAt`. Custom Host adapters calling `syncHead` must pass their outbox `emit` callback so `question:<id>:answered` projections flush on expiry.
  - `ThreadFacts` (`threadFacts` / `stateThreadFacts`) exposes `questionFacts` (`ThreadQuestionFact[]`) and `cardFacts` (`ThreadCardFact[]`).
- **Desktop Host (bridge 31, additive fields).**
  - `QuestionChoice` gains required `undoable: boolean` and optional `expiresAt?: number`, `default?: string`.
  - `ConversationItem` (`kind: 'question'`) gains optional `expiresAt?: number`, `answeredBy?: 'owner' | 'expiry'`, `answeredAt?: number`.
  - `CardItem` gains optional `decidedAt?: number`.

## Remove cross-Bot delegation and add continue_thread (#3049)

**Before upgrading.** Stop the old Hosts and keep their stores and switch
exports for rollback. This change folds into the unreleased 0.53.0 format
versions (`bot-turn-outcome.v4`, K8 format 11, hosted store 10, switch export 6,
desktop store schema 18, bridge 31) with no migrator or compatibility path for
stored `delegations` / `batches` rows or removed outcome actions.

**During upgrade from 0.52.0.** Start fresh stores (K8 ledger format 11, hosted PostgreSQL
store version 10, desktop Host store schema 18) and generate fresh switch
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

## Standing rules and forward attribution (#3049)

Manifest entries `standing-rules` (ADR-0084) and `forward-attribution`.

- **Protocol (`@byok-sdk/protocol`).** `bot-turn-outcome.v4` adds `propose_rule: { action, reason }` (`reason` <= 200). A Host that builds its own outcome offer may offer it; a Host that switches over outcome actions handles it.
- **K8 (`@byok-sdk/bot-collaboration`).** `TurnAction` adds `propose_rule`. `Card` adds `confirmedBy` (`CardConfirmer`: `'owner' | 'rule'`) and `confirmedRuleId`. `BotOptions.matchStandingRule` (`MatchStandingRule`) lets the Host answer whether a confirmable action matches one of the owner's rules; `applyStandingRule` then confirms the card without asking. `PROPOSE_RULE_ACTION`, `PROPOSE_RULE_RUN_DEADLINE_MS` and `ProposeRuleDraft` describe the proposal card.
- **Forward attribution.** `ContextTurn` adds optional `forwardedFrom` (`MessageRef`) on a forwarded request.
- **Client (`@byok-sdk/client`).** `mcpToolApprovalSummary` builds the approval summary of a Host MCP tool call, so a Host can match it to a rule.
- Use a fresh K8 ledger (format 11) when upgrading from 0.52.0. Follow #3058 for the desktop store.

## Per-topic token budgets (#3049)

Manifest entry `topic-budget` (ADR-0085). Root budgets in `@byok-sdk/bot-collaboration` add a token cap next to the existing duration (default 2 h) and cost caps.

- `RootBudgetPolicy` adds `maxTokens` and the ledger `Budget` records `spentTokens`; `rootBudgetSpent`, `rootBudgetExhausted`, `reserveRootBudget`, `releaseRootBudget` and `settleRootBudget` count tokens as well as duration and cost.
- `BotCollaboration.setRootLimit(root, policy | null)` sets or clears a per-root override; `rootBudgetOverride` and `effectiveRootBudget` read it. `input` and `forward` accept `target.rootBudget`.
- `ExecutionUsageFact` carries the run's token usage; `flushThreadReports`, `mailboxDue`, `MailboxTurnState` and `reportCardDecisions` carry it into thread reports.
- `ThreadErrorCode` adds `budget_exhausted`: new work under a root at 100% of its budget is refused. Show it to the person.
- Use K8 11, hosted 10, switch 6, desktop Host store 18 and bridge 31. Follow #3058 for the desktop store.

## Desktop Host store schema 18 (#3058)

Ship the Host and native shell together at **bridge 31**. The desktop example
uses **SQLite schema 18**. The `v16` in the manifest IDs
`desktop-host-store-v16` and `desktop-host-v16-fresh-store` identifies the original
changes. It does not indicate an intermediate version to install.

**From 0.52.0 (schema 15, bridge 30), including AiphaBee forks.**

1. Drain work, export any history you need and take a complete snapshot with
   the previous app. Keep that build and a separate backup of the snapshot
   and Agent homes. If you need the old data in the new app, stay on the
   previous version until your product has verified an import path.
2. Install the 0.53 Host and shell together. The precheck refuses schema 15
   unchanged (`new-path-repair`, ADR-0057 D11). The same applies to pre-release
   schema 16. Confirm **Start fresh** only if an empty workspace is acceptable.
   This moves the SDK store, Host directory (including snapshots and
   `permissions.json`) and Agent homes to `*.aside-<stamp>`. It unpairs a
   configured product account and clears device enrollment.
3. The next start creates schema 18 directly. Pair again, reconnect the
   product account and review tool permissions before enabling automation.
   There is no automatic import of previous Bots, reports or approvals.
   For Google Drive, configure the brand's desktop and limited-input OAuth
   clients and enable the Drive API in its Google Cloud project.

**Pre-release schema 17.** Follow the desktop conversion steps in #2975,
including the checks for receipts without a saved revision. Do not run **Start fresh** as a fallback for a refused conversion.

**Rollback.** Stop the new Host. Restore the matching previous build, stores
and Agent homes from the retained backup. Review pairing and reconfirm
permissions as needed. Check remote saves separately before retrying them.

## Desktop connector switches act by themselves (#3062)

Manifest entry `desktop-connector-switches` covers the Host store schema 18, bridge 31, and reserved Outlook MCP toolset changes for autonomous Bot connector switches (ADR-0087).

- **Host store schema 18.** `notion_saves` and `cli_artifact_saves` each add `rev INTEGER NOT NULL CHECK (rev >= 1)`, and `notion_account` keeps the app language from the last Notion sign-in. Check for unversioned receipts before upgrading from pre-release schema 17 (see #2975).
- **Bridge version 31.** Folded into unreleased `BRIDGE_VERSION = 31` (`EXPECTED_BRIDGE_VERSION = 31`): adds `onedrive.pending`, adds `rev` to `NotionSaved` and `CliSavedArtifact` (`notion.saved`, `feishu.saved`, `dingtalk.saved`, `feishu.save`, `dingtalk.save`), requires `rev` on `feishu.save` / `dingtalk.save`, and moves Notion's `locale` from `notion.save` to a required `notion.connect` parameter. Package the desktop Host and shell together.
- **Outlook Bot toolset (`byok-desktop-outlook`).** Registers the Host-reserved MCP toolset with `outlook_agenda` (`read`/`allow`) and `outlook_create_draft` (`write`/`allow`, drafts only). No user or product toolset may claim `byok-desktop-outlook`.

## Desktop WeChat phone push (trial) (#3062)

Manifest entry `desktop-wechat-push` covers the Host store schema 18 and bridge 31 changes for trial WeChat phone push via Tencent's unofficial iLink Bot HTTP protocol (ADR-0069 D7).

- **Host store schema 18.** The Host adds singleton table `wechat_account` (`context_token`, `cursor`, `hello_at`, `expired`), cleared on disconnect. Credentials (`bot_token`, `ilink_user_id`, `ilink_bot_id`) live in the OS secret store. The schema 17 converter creates the table if it was absent.
- **Bridge version 31.** Folded into unreleased `BRIDGE_VERSION = 31` (`EXPECTED_BRIDGE_VERSION = 31`): adds renderer-forwarded Host methods `wechat.view`, `wechat.connect`, `wechat.cancel`, `wechat.disconnect`, `wechat.sendToSelf`, push event `wechat.auth`, and structured error codes `wechat_not_connected` and `wechat_waiting_hello`. Package the desktop Host and shell together.

## Device-local market data

Upgrade the Desktop Bot Host and shell together. The reference app enables
**Market data** by default for quotes, price history and fund NAV. A Bot
already using all 16 toolset slots keeps its selections. Free a slot and
enable Market data under the Bot's **Tools** if needed.

**Desktop forks (#3164).** In `examples/desktop-bot-app/extensions/host.ts`,
keep or remove the `@byok-sdk/market-data` MCP command, `marketDataToolset`
and `marketSnapshotSources` together. Export `{}` to omit all product
extensions. Withdrawing a seeded toolset detaches it from active Bots at
startup. Frozen work retains its requirements. If the toolset returns,
existing Bots need to select it again.

**AiphaBee and other custom products (#3164, #3165).**

1. Route finance and spreadsheet MCP commands through `runArgvRole` in
   `extensions/host.ts`. Built-ins run first. Return an exit code for a
   handled command and `undefined` otherwise. Use `createExtensions` with
   `helperHost.executable`, its optional `entry` and `nativeAssetRoot` to
   compose `productToolsets`, `connect.inboundMcp` and, on supported
   platforms, `connect.productAccount` and `usage.productMeter`. Remove
   duplicate launch hooks and static composition fields.
2. In the same factory, declare `snapshotSources` with exact
   `{ toolsetId, server, tool }` entries only for trusted direct tools that
   produce the widget data. Verify charts against structured results from
   the same task. Read permission alone cannot establish a source.
3. In `extensions/packaging.mjs`, map reviewed private workspace packages
   to app-relative directories in `firstPartyPackages` and list the exact
   imported binaries in `rustWasm`. Supply `crates.json` and
   `THIRD_PARTY_NOTICES.txt` beside each binary. If product tools replace
   the bundled spreadsheet skill, set `excludedCatalogSkills: ['xlsx']` in
   `brand.config.ts`. This exclusion alone leaves installed skills and
   permissions unchanged.
4. Exercise both commands in the Node CommonJS bundle and the packaged
   single executable. Check that the distributed notices include the Rust
   dependencies. See `examples/desktop-bot-app/FORKING.md` for build steps.

## Fold ui-runtime into cloud and server folded task reads (#3071)

`@byok-sdk/ui-runtime` has been folded into `@byok-sdk/cloud` and removed from
the release train. `ByokServer.tasks.activity` and `tasks.approvalTimeline` are
replaced by `tasks.timeline` and `tasks.approvals`, which return folded
`TaskTimelineSnapshot` and `TaskApprovalSnapshot` values directly.

- **Embedded Hosts (`@byok-sdk/server`):** Remove `@byok-sdk/ui-runtime` from
  `package.json`. Replace `server.tasks.activity(taskId)` + `replayTimeline(...)`
  with `server.tasks.timeline(taskId)`, and `server.tasks.approvalTimeline(taskId)`
  + `replayApprovalTimeline(...)` with `server.tasks.approvals(taskId)`. Import
  `TaskTimelineSnapshot`, `TaskApprovalSnapshot`, `TimelineItem` (and related
  snapshot/item types), `todoProgress`, and `TodoProgress` from `@byok-sdk/server`
  — no `@byok-sdk/cloud` dependency is needed.
- **Hosted multi-tenant Hosts (`@byok-sdk/cloud`):** Remove `@byok-sdk/ui-runtime`
  from `package.json` and import `replayTimeline`, `replayApprovalTimeline`,
  `todoProgress`, and the timeline/approval fold functions and types from
  `@byok-sdk/cloud`. Raw tail reads stay on `ByokCloud.readActivity` and
  `ByokCloud.readApprovalTimeline` so Hosts can redact before folding.

## Remove legacy input-preparation retired-key exports and unsupported-input handling (#3101)

`@byok-sdk/client` removes legacy pre-launch compatibility shims:

- **`INPUT_PREPARATION_RETIRED_REQUEST_KEYS`, `INPUT_PREPARATION_RETIRED_SNAPSHOT_KEYS`, `INPUT_PREPARATION_RETIRED_PROMPT_KEYS`:** Removed from `@byok-sdk/client`. `parseInputPreparationRequestParams` and the `input_preparation.prepare` control-socket method now reject those removed v1 fields (`toolExecutors`, `snapshot.tools`, `snapshot.prompt.selectedTools`, and related retired prompt keys) with `bad_request` via the standard exact-key check rather than returning `unsupported_input`. Remove imports of these constants and handle `bad_request` from `input_preparation.prepare` / `parseInputPreparationRequestParams`.

## Desktop effects MCP servers take Host-owned names (#3134)

Manifest entry `desktop-effects-server-names`.

- **New task server names.** `BROWSER_TOOLSET_ID` is `byok-desktop-browser` and `DESKTOP_TOOLSET_ID` is `byok-desktop-computer` (`examples/desktop-bot-app/src/effects/protocol.ts`). Before this, a codex Turn failed at start with `codex_mcp_server_name_collision` on any machine whose `~/.codex/config.toml` configures `cua-driver` or `agent-browser`. Model-visible tool names become `mcp__byok-desktop-browser__…` and `mcp__byok-desktop-computer__…`. Update any prompt, fixture or check that names `mcp__cua-driver__…` or `mcp__agent-browser__…`. The backend identity (`serverInfo.name`, `backend`, `TOOL_MINIMUMS`, installed file names) keeps the vendor names.
- **Permissions file schema 3.** `host/permissions.json` keys the owner's per-tool decisions `<server>/<tool>` under the new names. If the file is present in the active Host directory, the new Host rewrites a `schemaVersion: 2` file once, renaming the `agent-browser/` and `cua-driver/` keys, so saved allow/ask/deny choices carry over. **Start fresh** moves the old directory aside. In that case review the choices again in the new workspace. If a renamed key already exists, the Host refuses to start with "damaged or uses an unsupported format". Rollback: an older Host reads only schema 2, so it refuses a file the new Host has rewritten. After downgrading, restore a Host snapshot taken before the upgrade if one exists, or remove `host/permissions.json` and set the decisions again. This release retains the v2 reader. Its eventual retirement is tracked in #3135.
- **Settings › MCP.** It also refuses a user connector whose server reports `byok-desktop-browser` or `byok-desktop-computer`, as well as `agent-browser`, `cua-driver` and `agent-desktop`.
- **Locale keys.** `permissions.tool.agent-browser/*` and `permissions.tool.cua-driver/*` become `permissions.tool.byok-desktop-browser/*` and `permissions.tool.byok-desktop-computer/*`. A fork with its own locales renames them.
- **Forks.** A Host that carries its own copy of `effects/protocol.ts` and `host/permissions/domain.ts` (AiphaBee, Ancienttwo/aiphabee#2623) ports the rename and the migration together.

## Only the owner and idle expiry close Bot threads (#3144)

`@byok-sdk/bot-collaboration` no longer lets a model Turn close a thread (ADR-057 D7):

- **`TurnAction`:** `'resolve_thread'` is removed. Neither `main` nor executor offers carry `resolve_thread`. The protocol field stays optional, and K8 refuses an item a model still returns with `not_own_thread`. The protocol still validates the required `evidence` of a `resolve_thread` item (ADR-0082), but K8 never stores it: `Thread.evidence`, `ThreadFacts.evidence` and the desktop `ThreadSummary.evidence` do not exist, and the desktop app shows no thread evidence (no evidence list in a thread, no evidence mark on a thread card). Drop any Host code that matches on `'resolve_thread'` or reads thread evidence.
- **`Thread`:** gains optional `idleFrom` (the idle auto-close anchor, set by a real reopen and by the view that ends `ready_for_review`) and `reopened` (the next offer starts fresh with `sessionReset: 'reopen'`). Stored threads without them stay valid.
- **`botOutcomePorts` / `OutcomePorts`:** the `submitted` and `onCloseCancel` ports are removed, since no outcome closes a thread. Drop those arguments where a Host builds its outcome ports.
- **`recordThreadSession`:** a new rule export. A Host that observes Turn terminals writes the terminal session through it: a Turn that a close still waits on records its session on that close's cleanup intent only. Reopening a closed thread from the owner UI is `reopenThread` followed by the send.
- **Owner inbox** — Store the optional `Thread.review` with its thread. Use the `threadReview` rule to project the owner's queue and `BotCollaboration.reviewThread(threadId, endSeq, action)` for a direct owner selection. A false result means the list changed. Refresh it without retrying the selection. Hosts implementing `KeylessCommand` must handle `review_thread` and exclude parked threads from session pins. No model action is added.

## Desktop provider import (ADR-0071)

- **`keys.sources` (main method).** The shell runs a custody child with `{ "op": "sources" }`; it answers `{ ccSwitch: CcSwitchProvider[] | null }` without any key. A fork that ships its own byok-shell must route `keys.sources` like `keys.list`.
- **`keys.submit` `import` change.** `{ op: 'import', configuration, source: { app: 'claude' | 'codex', id } }`: custody reads the key from cc-switch by id and stores it only when `configuration.base_url` has the same host as the cc-switch provider (`import_host_mismatch` otherwise).
- **`keys.magpie` (Host method).** Answers Magpie's local gateway (`running` with its chat models, `not_running`, `not_installed`). Remote bridges deny it with the other key methods.

## OAR 0.148.0

- Update Codex to 0.175.0 or later and Grok to 1.0.106 or later on every device. Older CLIs are refused at detection with `version_unsupported`, and `Daemon.status()` names the upgrade command.
- A Claude turn that fails may now carry a different failure reason: the result frame's own errors are preferred over its text. A Host that shows the reason shows the new text.

## Pi 1.9.1 closure

- **Pi 1.9.1 closure.** Re-prepare Pi inputs bound to the 1.8.0 closure; they decline with `preparation_runtime_identity_mismatch`. Rebind Host accounting rulings to the new runtime identity string to avoid `accounting_policy_inapplicable`.
- **Durable replicas open in place.** `pi-durable` 1.9.1 keeps SQLite schema 3, so durable replicas written by 0.49.0–0.52.0 open without migration or refusal.
- **Keys catalog.** The pinned keys catalog follows `pi-ai` 1.9.1, removing 28 model IDs (including `opencode-go/hy3`, `opencode-go/hy4-preview`, `qwen-token-plan/MiniMax-M2.5`, `qwen-token-plan/kimi-k2.5`, `openrouter/openai/gpt-4`, and `openrouter/mistralai/mistral-large`) and adding 60 entries. Review `ModelRoutePolicy.default_models` and saved profiles against `PI_MODEL_CATALOG` and select replacements for any removed IDs.

## Remove SDK group-chat execution and local team relay

**Before upgrading.** Stop the old Hosts and keep their stores and switch
exports for rollback. Complete any in-progress L/H switch before replacing
either Host. Upgrade the daemons and Hosts together.

**During upgrade.** Start a new K8 ledger (format 11), a fresh PostgreSQL
schema for the hosted example (store version 10), and a new desktop Host
store (schema 18, bridge 31) when upgrading from 0.52.0. See #3058 for
the desktop backup and pairing steps. Generate new switch exports at version 6.

Use outcome contract `bot-turn-outcome.v4` without `speech`, `room_call`,
`create_room`, or `update_room`. Remove the corresponding Host APIs, options,
snapshots and group message routing. Remove local `byok-agent team` commands
and Team MCP grants from runtime configuration.

**After upgrading.** Verify that owner-authority Main Bot `main` Turns offer
`team_note`. Verified inbound IM group messages should
produce a `group_unsupported` audit record without creating a Turn.
