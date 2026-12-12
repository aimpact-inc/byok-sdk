import { buildHandoffPack, PROVIDER_ENUM_MAX, type HandoffPackBudgets } from '@byok-sdk/protocol';
import {
  HostExecutionCore,
  hash,
  time,
  type ApplicationRows,
  type ExecutionServer,
  type HostLedger,
  type Intent,
  type LedgerState,
  type MessageTransaction,
  type OutcomeTransaction,
} from '@byok-sdk/server/execution-core';
import { DEFAULT_INSTRUCTION_MAX_BYTES, minimumInstructionBytes, withHostInstruction } from './rules/context.js';
import { stateOf, type CollaborationState, type Turn } from './model.js';
import { ownerThreadId } from './rules/threads.js';
import { checkLedgerWouldDo } from './ledger-compatibility.js';
import { DEFAULT_HANDOFF_BUDGETS, outcomeOffer, outcomeSchema, SYSTEM_PROMPT, type CheckedOffer, type OutcomeOffer } from './schema.js';
import { rootBudgetPolicy, type RootBudgetPolicy } from './rules/budget.js';
import type { Command, CommandPorts } from './rules/commands.js';
import type { CommitResult } from './commit.js';
import { BOT_DREAM, BOT_ROUTINE, routineCalendar, routineTurn, type BotRoutineInput } from './routines.js';
import { checkDreamInstruction, dreamPolicy, dreamYield, recordDream, type DreamPolicy } from './dream.js';
import { DEFAULT_AUTONOMY } from './rules/autonomy.js';
import { DEVICE_CONCURRENCY } from './rules/priority.js';
import { addBot, applyModels, composeBotExecution } from './team.js';
import { botCompactVeto, K8_FORMAT } from './compaction.js';
import { HISTORY_MAX_BYTES, HISTORY_MAX_ITEMS } from './rules/history.js';
import { admitBot, checkTopology, deviceRefusal } from './topology.js';
import { checkSwitchRecords, refuseExported } from './switch.js';
import { coalescePolicy, type CoalescePolicy } from './coalesce.js';
import { verified, type Principal } from './channel.js';
import { watchOptions, type WatchOptions } from './watches.js';
import type { WatchesState } from './rules/watches.js';
import { SYSTEM_PROMPT_MAX } from './rules/schema.js';
import { validateProviderConfiguration, type BotExecutionTemplate, type ProviderConfiguration } from './providers.js';
import type { AgentMessageInput, BotOptions, HostIntentHandler, HostIntentMessageHandler } from './host.js';

export interface ValidatedHostConfig {
  readonly options: BotOptions;
  readonly configuration: ProviderConfiguration | undefined;
  readonly hostIntentHandlers: ReadonlyMap<string, HostIntentHandler>;
  readonly hostIntentMessageHandlers: ReadonlyMap<string, HostIntentMessageHandler>;
  readonly owner: Principal;
  readonly now: () => number;
  readonly connectorStartTimeoutMs: number;
  readonly deliveryTimeoutMs: number;
  readonly historyTimeoutMs: number;
  readonly contextMaxBytes: number;
  readonly contextTurnLimit: number;
  readonly handoff: HandoffPackBudgets;
  readonly coalesce?: CoalescePolicy;
  readonly watch?: WatchOptions;
  readonly offer: CheckedOffer;
  readonly instructionMaxBytes: number;
  readonly promptBound: string;
  readonly dreaming: DreamPolicy | undefined;
  readonly rootBudget: RootBudgetPolicy;
  readonly deviceConcurrency: number;
  readonly exported: boolean;
}

/** A state with `BOT_WATCH_MAX` live watches of `botId`: the largest `watch_*` enums, for the construction budget check. */
function watchBudgetState(botId: string): CollaborationState {
  const rows: WatchesState['rows'] = {};
  for (let i = 0; i < 8; i += 1) {
    const id = hash(['watch-budget', i]);
    rows[id] = { id, botId, threadId: id, version: 1, state: 'active', createdAt: 0, config: undefined as never };
  }
  return { ...stateOf({}), watches: { rows, hits: {}, checks: {}, cursors: {} } };
}

/** A synthetic executor Turn for checking `confirmable_action` and `watch_*` schemas at construction and `setOffer`. */
function executorBudgetTurn(botId: string): Turn {
  return { id: 'check', root: 'check', botId, threadId: ownerThreadId(botId, 'check'), ordinal: 1, source: 'user', request: 'check', status: 'queued', authority: 'owner' };
}

export function modelsOf(options: BotOptions): Record<string, BotExecutionTemplate> {
  return options.models ?? { default: options.execution };
}

/**
 * Checks an offer across both coordinator and executor roles: composed once, so a Host draft outside the protocol limits
 * fails here and not at each Turn, and with watches, beside the `watch_*` branches at the Bot limit with every catalog
 * source (ADR-059 D9).
 */
export function checkedHostOffer(
  botId: string,
  models: Readonly<Record<string, BotExecutionTemplate>>,
  offer: OutcomeOffer,
  watch?: WatchOptions,
): CheckedOffer {
  const checked = outcomeOffer(offer), modelKeys = Object.keys(models);
  const providers = modelKeys.slice(0, PROVIDER_ENUM_MAX);
  outcomeSchema(botId, stateOf({}), undefined, modelKeys, [], checked, undefined, undefined, undefined, providers);
  outcomeSchema(botId, stateOf({}), executorBudgetTurn(botId), modelKeys, [], checked);
  if (watch) {
    outcomeSchema(botId, watchBudgetState(botId), executorBudgetTurn(botId), modelKeys, [], checked,
      { connection: 'connected', secrets: {}, bots: [botId], catalog: watch.catalog, hostBranches: watch.hostBranches });
  }
  return checked;
}

/**
 * Each template's `instruction` is the Host's base instruction, which every frozen Bot Turn carries after the role prompt
 * (`withHostInstruction`). It must be text, and a Bot Turn with it must still fit `instructionMaxBytes`.
 */
export function checkHostModelInstructions(
  models: Readonly<Record<string, BotExecutionTemplate>>,
  promptBound: string,
  instructionMaxBytes: number,
): void {
  for (const [name, template] of Object.entries(models)) {
    const { instruction } = template.payload;
    if (typeof instruction !== 'string') throw new Error(`The instruction of model ${name} must be text`);
    const minimum = minimumInstructionBytes(withHostInstruction(promptBound, instruction));
    if (instructionMaxBytes < minimum) {
      throw new Error(`The instruction of model ${name} needs instructionMaxBytes of at least ${minimum}`);
    }
  }
}

export function validateHostConfig(ledger: HostLedger, inputOptions: BotOptions): ValidatedHostConfig {
  if (!inputOptions.botId || inputOptions.execution.payload.agentRef.agentId !== inputOptions.botId) throw new Error('Select this Bot Agent');
  // #816: every compaction of this ledger must ask K8 first. #2286: the ledger's k8 row is the format of the K8 state.
  if (ledger.compactVeto !== botCompactVeto || ledger.formats.k8 !== K8_FORMAT) throw new Error('Open the Host ledger with botLedgerOptions');
  const options: BotOptions = {
    ...inputOptions,
    execution: structuredClone(inputOptions.execution),
    ...(inputOptions.models === undefined ? {} : { models: structuredClone(inputOptions.models) }),
  };
  const persisted = ledger.snapshot(), state = stateOf(persisted.application), team = state.team;
  const models = modelsOf(options);
  const configuration = state.providers?.configuration ?? options.providers;
  if (state.providers?.configuration === undefined && options.providers) {
    validateProviderConfiguration(options.providers, models, options.runtime, botId => (Object.hasOwn(team.bots, botId) ? team.bots[botId]?.model : undefined));
  }
  checkLedgerWouldDo(ledger, state);
  // #957: the owner records are read before any pass. Each refusal reads them again in the transaction that would write.
  checkTopology(state);
  // #975: an uncommitted import refuses here, before the constructor's own write and before K4 starts.
  checkSwitchRecords(state);
  // The team mode is stored in the ledger. A restart cannot change it.
  if (options.team === 'external' ? !team.external && Object.keys(team.bots).length : team.external) {
    throw new Error(`This ledger has ${team.external ? 'an external' : 'a local'} team`);
  }
  if (options.persona !== undefined && (options.persona !== 'external' || options.team !== 'external')) {
    throw new Error("The Host persona mode needs team: 'external'");
  }
  if (team.external && !!team.external.persona !== (options.persona === 'external')) {
    throw new Error(`This ledger has ${team.external.persona ? 'Host' : 'K8'} persona projections`);
  }
  const hostIntentHandlers = new Map(Object.entries(options.hostIntents ?? {}));
  const hostIntentMessageHandlers = new Map(Object.entries(options.hostIntentMessages ?? {}));
  for (const name of hostIntentMessageHandlers.keys()) {
    if (!hostIntentHandlers.has(name)) throw new Error(`A Host intent message handler needs the Host intent handler ${name}`);
  }
  for (const [key, { handler }] of Object.entries(stateOf(persisted.application).hostIntents ?? {})) {
    // A record whose intent K4 compacted is stale until the next pass. It needs no handler.
    const intent = persisted.intents[hash(key)];
    if (intent && intent.conclusion === undefined && !hostIntentHandlers.has(handler)) {
      throw new Error(`An open Host intent needs the handler ${handler}`);
    }
    if (intent && intent.conclusion === undefined && intent.execution.payload.messageEgress && !hostIntentMessageHandlers.has(handler)) {
      throw new Error(`An open Host intent needs the message handler ${handler}`);
    }
  }
  const owner: Principal = { id: options.owner ?? 'owner', kind: 'human' };
  if (!verified(owner)) throw new Error('Invalid owner principal');
  const now = () => time((options.now ?? Date.now)());
  const connectorStartTimeoutMs = time(options.connectorStartTimeoutMs ?? 5_000);
  if (connectorStartTimeoutMs < 1 || connectorStartTimeoutMs > 2_147_483_647) throw new Error('Invalid connector start timeout');
  const deliveryTimeoutMs = time(options.channel?.sendTimeoutMs ?? 15_000);
  if (deliveryTimeoutMs < 1 || deliveryTimeoutMs > 2_147_483_647) throw new Error('Invalid delivery timeout');
  const historyTimeoutMs = time(options.historyTimeoutMs ?? 10_000);
  if (historyTimeoutMs < 1 || historyTimeoutMs > 2_147_483_647) throw new Error('Invalid history timeout');
  const contextMaxBytes = time(options.contextMaxBytes ?? HISTORY_MAX_BYTES);
  const contextTurnLimit = time(options.contextTurnLimit ?? HISTORY_MAX_ITEMS);
  if (contextMaxBytes < 1 || contextTurnLimit < 1) throw new Error('Invalid ContextPack limits');
  const handoff = options.handoff ?? DEFAULT_HANDOFF_BUDGETS;
  buildHandoffPack([], handoff);
  const coalesce = options.coalesce ? coalescePolicy(options.coalesce, contextMaxBytes) : undefined;
  const watch = options.watches ? watchOptions(options.watches) : undefined;
  const offer = checkedHostOffer(options.botId, models, options.outcome ?? {}, watch);
  const instructionMaxBytes = time(options.instructionMaxBytes ?? DEFAULT_INSTRUCTION_MAX_BYTES);
  // A narrowed prompt (#881) keeps a subset of the SYSTEM_PROMPT sentences, so this minimum bounds it too. A Host with
  // watches adds the watch guidance (ADR-059 D9), so its longest prompt is SYSTEM_PROMPT_MAX.
  const promptBound = watch ? SYSTEM_PROMPT_MAX : SYSTEM_PROMPT;
  const minimum = minimumInstructionBytes(promptBound);
  if (instructionMaxBytes < minimum) throw new Error(`instructionMaxBytes must be at least ${minimum}`);
  checkHostModelInstructions(models, promptBound, instructionMaxBytes);
  const dreaming = dreamPolicy(options.dreaming);
  if (dreaming) checkDreamInstruction(instructionMaxBytes);
  const rootBudget = rootBudgetPolicy(options.rootBudget);
  const deviceConcurrency = time(options.deviceConcurrency ?? DEVICE_CONCURRENCY);
  if (deviceConcurrency < 1) throw new Error('Invalid device concurrency');
  return {
    options,
    configuration,
    hostIntentHandlers,
    hostIntentMessageHandlers,
    owner,
    now,
    connectorStartTimeoutMs,
    deliveryTimeoutMs,
    historyTimeoutMs,
    contextMaxBytes,
    contextTurnLimit,
    handoff,
    ...(coalesce === undefined ? {} : { coalesce }),
    ...(watch === undefined ? {} : { watch }),
    offer,
    instructionMaxBytes,
    promptBound,
    dreaming,
    rootBudget,
    deviceConcurrency,
    exported: Boolean(stateOf(persisted.application).switchExport),
  };
}

export function bootstrapHostLedger(
  ledger: HostLedger,
  options: BotOptions,
  models: Record<string, BotExecutionTemplate>,
  configuration: ProviderConfiguration | undefined,
  now: () => number,
): void {
  ledger.transaction((s: LedgerState) => {
    const state = stateOf(s.application);
    if (configuration) (state.providers ??= {}).configuration = structuredClone(configuration);
    if (options.team === 'external') {
      state.team.external ??= { revision: 0, ...(options.persona === 'external' ? { persona: true as const } : {}) };
    } else {
      // ADR-057 D1, D10: the first-run Main Bot is named Captain with a generic coordinator persona and its `main` thread.
      if (!state.team.bots[options.botId]) addBot(state, {
        id: options.botId,
        name: 'Captain',
        role: 'Coordinator',
        persona: "You are Captain, the owner's coordinator. Understand goals, talk through options, dispatch execution to threads, and track progress.",
        model: Object.keys(models)[0]!,
        mainBot: true,
        archived: false,
        autonomy: DEFAULT_AUTONOMY,
        revision: options.execution.payload.agentRef.profileRevision,
        readyRevision: options.execution.payload.agentRef.profileRevision,
        execution: composeBotExecution(options.execution, {}),
      }, now());
    }
    // #1357: the stored templates become the Host's current ones. Frozen intents keep the execution they froze with.
    applyModels(state, models);
  });
}

export interface HostCoreCallbacks {
  readonly now: () => number;
  readonly commitCallback: (
    state: CollaborationState,
    rows: ApplicationRows,
    commandId: string,
    command: Command,
    ports: Omit<CommandPorts, 'now'>,
  ) => CommitResult;
  readonly applyMessage: (input: AgentMessageInput, tx: MessageTransaction) => { outcome: 'accepted' | 'refused'; reasonCode?: string };
  readonly applyOutcome: (document: unknown, tx: OutcomeTransaction) => void;
  readonly onSettled: () => void;
  readonly admitsThreadSubmit: (intent: Intent, state: LedgerState) => boolean;
  readonly admitsDeviceSlot: (intent: Intent, state: LedgerState) => boolean;
}

export function createHostExecutionCore(
  server: ExecutionServer,
  ledger: HostLedger,
  options: BotOptions,
  cb: HostCoreCallbacks,
): HostExecutionCore {
  return new HostExecutionCore(server, ledger, {
    now: cb.now,
    reconcileMs: options.reconcileMs ?? 100,
    nextOccurrence: routineCalendar,
    // K8 owns only Turn and Host intents, so no K8 owner could settle an occurrence intent: L concludes a Host job result
    // with `execution` `failed` (#793 K5) and refuses `execution` routines (#954), as H does.
    hostJobExecution: 'fail',
    executionRoutines: 'refuse',
    ...(options.hostJobs ? { hostJobs: options.hostJobs } : {}),
    ...(options.onOutbox ? { onOutbox: options.onOutbox } : {}),
    occurrenceHooks: {
      [BOT_ROUTINE]: (run, tx) => {
        const state = stateOf(tx.application);
        // #957: a slot of a Bot whose device is frozen or owned by H throws, so K4 records neither the slot nor a Turn and the
        // SDK delivers the wake again later. After an abort the slot runs. From the export on (#975) every slot refuses, and
        // the new owner schedules the routine's wakes on its own SDK.
        admitBot(state, (run.input as BotRoutineInput).owner);
        refuseExported(state);
        cb.commitCallback(state, tx.rows, run.occurrenceKey, { kind: 'occurrence', key: run.occurrenceKey },
          { publish: tx.publish, occurrence: () => routineTurn(state, run) });
      },
      [BOT_DREAM]: (run, tx) => {
        const state = stateOf(tx.application);
        admitBot(state, (run.input as { owner: string }).owner);
        refuseExported(state);
        recordDream(state, run, cb.now());
      },
    },
    applyMessage: (input, tx) => cb.applyMessage(input, tx),
    applyOutcome: (document, tx) => cb.applyOutcome(document, tx),
    // #2244: K4 settles intents in drains that K8 did not start (events, cancel probes, retry timers).
    onSettled: () => cb.onSettled(),
    // #957: K4 sends nothing to a device that is frozen or owned by H: not the timer drain, not a `bot.core` call.
    // #1229: the Host also reserves one slot of each device for main-thread work.
    admitSubmit: (intent, state) => !deviceRefusal(stateOf(state.application as LedgerState['application']), intent.execution.deviceId)
      && cb.admitsThreadSubmit(intent, state) && cb.admitsDeviceSlot(intent, state),
    // #2334: a dream that no device has claimed yields to user input of its Bot.
    yieldUnclaimed: (state, intent) => dreamYield(stateOf(state.application as LedgerState['application']), intent.key),
  });
}
