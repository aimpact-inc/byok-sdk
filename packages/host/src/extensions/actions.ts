/**
 * Actions that change something elsewhere, after a person or a rule confirmed them.
 *
 * {@link Actions.start} commits the action before it carries it out, and the receipt after that.
 * Between the two nobody can know whether it happened: the answer can get lost, and so can this
 * process. Then the action is asked what it finds. **{@link Action.run} is never called twice for one
 * key**, whatever happens in between.
 */
import type { TenantId } from '@byok-sdk/kernel';
import {
  type Clock,
  RUN_STORE_MAX_CONFLICTS,
  type RowChange,
  type RowCheck,
  type RunStore,
  StoreConflictError,
  type Versioned,
  type WakingRow,
  writeExtensionRows,
} from '@byok-sdk/store';
import { hashedId } from '../message-id.js';
import { type Connector, type Credential, readCredential } from './connector.js';
import { type Definition, digestOf, objectSchema } from './definitions.js';
import { ExtensionError, needlessConnection, reasonOf, unfit } from './errors.js';
import type { Registry } from './registry.js';

/** An action is never removed, because one that was forgotten would be carried out again. */
const ACTIONS = 'actions';
const PAGE = 64;
/** How long one look may take, or the wait for a credential. */
const LOOK_MS = 30_000;
/** The pause after the first try that came to nothing. Each one is twice as long as the one before. */
const PAUSE_MS = 5_000;
const PAUSE_MAX_MS = 60 * 60_000;
/** What nobody could find out for this long stays unknown. */
export const GIVE_UP_MS = 24 * 60 * 60_000;
/** A look that comes this much too late says that the Host was away. */
const AWAY_MS = 10 * 60_000;
/**
 * So many looks since the Host was away last come before it gives up. With their pauses they take more
 * than 40 minutes, because a computer that starts may have no network yet.
 */
const MIN_LOOKS = 10;
/**
 * So many looks are enough in any case, because a Host whose timer always comes late seems to be away
 * before each of them. One that is never late takes less than half as many.
 */
const MAX_LOOKS = 100;
/** So much of the reason why an end was not known at once is kept. */
const FAILED = 'it failed';
const WHY_MAX_CHARS = 1_024;
const LATE = Symbol('late');

/** The pause after so many tries. */
const pause = (tries: number): number => Math.min(PAUSE_MS * 2 ** Math.min(tries, 10), PAUSE_MAX_MS);

/** What an action is, for the model that proposes it and the person who confirms it. */
export interface ActionDefinition {
  /**
   * The description has to change when the action comes to mean something else, because an approval
   * holds only for the same {@link Offered.contract}.
   */
  readonly about: Definition;
  /** The connector whose account it works with. */
  readonly connector: string | null;
  /** The owner may allow it for good. False for what must be asked every time. */
  readonly repeatable: boolean;
  /** How long it may run: 1 second to 15 minutes. */
  readonly limitMs: number;
}

/** One action that was confirmed. */
export interface Call {
  readonly tenant: TenantId;
  /**
   * No other action has this id, also not one of another tenant. An action that leaves it in the other
   * system, as an idempotency key or as a mark, can find its work again.
   */
  readonly id: string;
  /** The {@link Request.key}: what was confirmed. It says nothing outside of this Host. */
  readonly key: string;
  /** The input as it was confirmed. */
  readonly input: string;
  /** It is there when the action has a connector. */
  readonly credential: Credential | null;
  /** The time of the call is over. Nothing may be sent any more, because somebody looks for it already. */
  readonly signal: AbortSignal;
}

/** What is known about a call. Whoever is not sure says `unknown`, and an error says the same. */
export type Outcome =
  /**
   * It happened. The receipt says what came of it, for example the id of a document. It is stored, and
   * the asker may show it to a person and to the model.
   */
  | { readonly kind: 'done'; readonly receipt: string }
  /**
   * It did not happen, and what was sent for it cannot make it happen later. `why` goes where a receipt
   * goes, so it is no place for internals.
   */
  | { readonly kind: 'not_done'; readonly why: string }
  /** `why` is for the log, and it is stored with the action. The text of an error goes to the log only. */
  | { readonly kind: 'unknown'; readonly why: string };

export interface Action {
  readonly definition: ActionDefinition;
  /**
   * Why the action cannot take this input, or `null`. It is asked before anybody has to confirm it, and
   * the text is for the model.
   */
  check(input: string): string | null;
  /** Carries the action out. It is called once at most. After {@link ActionDefinition.limitMs} nobody waits for it. */
  run(call: Call): Promise<Outcome>;
  /**
   * Finds out what became of {@link run} and changes nothing. It is called when nobody waits for the call
   * any more. A `run` that ignores {@link Call.signal} may still send then, and what it sent may still
   * arrive, so that finding nothing is `unknown`, unless the other system rules a late arrival out.
   */
  find(call: Call): Promise<Outcome>;
}

/** An action as the Host offers it now. */
export class Offered {
  readonly #action: Action;
  readonly #connector: Connector | null;
  readonly definition: ActionDefinition;
  /** Digest of the name, the description, the schema and the connector. An approval names it. */
  readonly contract: string;

  constructor(action: Action, connector: Connector | null) {
    const { definition } = action;
    const { name, description, inputSchema } = definition.about;
    if (name === '') throw unfit(name, 'an action needs a name');
    if (objectSchema(inputSchema) === null) throw unfit(name, 'its input schema is not one of an object');
    if (!(Number.isSafeInteger(definition.limitMs) && definition.limitMs >= 1_000 && definition.limitMs <= 15 * 60_000)) {
      throw unfit(name, 'it runs for 1 second to 15 minutes');
    }
    this.#action = action;
    this.#connector = connector;
    this.definition = definition;
    this.contract = digestOf(JSON.stringify([[name, description, inputSchema], definition.connector]));
  }

  /** See {@link Action.check}. */
  check(input: string): string | null {
    return this.#action.check(input);
  }

  run(call: Call): Promise<Outcome> {
    return this.#action.run(call);
  }

  find(call: Call): Promise<Outcome> {
    return this.#action.find(call);
  }

  /** What a call works with. */
  async credential(tenant: TenantId, connection: string | null): Promise<Credential | null> {
    if (this.#connector === null) {
      if (connection !== null) throw needlessConnection(this.definition.about.name);
      return null;
    }
    const credential = connection === null ? null : await readCredential(this.#connector, tenant, connection);
    if (credential === null) throw new ExtensionError('not_connected', 'the tenant has no such connection now');
    return credential;
  }
}

/** An action that a person or a rule confirmed. */
export interface Request {
  /**
   * The idempotency key: what was confirmed, for example the id of a card. The same key is the same
   * action for ever.
   */
  readonly key: string;
  readonly action: string;
  /** The {@link Offered.contract} that was confirmed. */
  readonly contract: string;
  /** Exactly as it was confirmed. */
  readonly input: string;
  /** The connection to the account that was confirmed, when the action has a connector. */
  readonly connection: string | null;
}

/** How an action ended. It is written once. What it says may reach a person and the model. */
export type Ending =
  | { readonly kind: 'done'; readonly receipt: string }
  | { readonly kind: 'not_done'; readonly why: string }
  /** Nobody could find out within {@link GIVE_UP_MS}, or longer if the Host was away. It may have happened. */
  | { readonly kind: 'unknown' };

export type Progress =
  /** It may have happened. {@link Actions.advance} finds out. */
  | { readonly kind: 'open' }
  /** This is final. The asker can hear of it a little later, see {@link Asker.ended}. */
  | { readonly kind: 'ended'; readonly ending: Ending };

/** Whoever asks for actions, such as the cards of a Bot. */
export interface Asker {
  /**
   * The rows that change when an action ends. They are written in one commit with its receipt. A lost
   * race calls it again, so it reads its rows inside of this call. An end cannot be refused: when it
   * comes too late for the asker, no row changes. After an error the Host keeps the end and asks again
   * later.
   */
  ended(tenant: TenantId, request: Request, ending: Ending): Promise<readonly RowChange[]>;
}

type State =
  /** Until the wake of the first look somebody may still carry it out. `looks` counts since the Host was away last. */
  | { readonly kind: 'open'; readonly looks: number; readonly allLooks: number; readonly wake: number }
  /** The end is known, and the asker could not take it yet. */
  | { readonly kind: 'known'; readonly ending: Ending; readonly tries: number; readonly wake: number }
  | { readonly kind: 'ended'; readonly ending: Ending };

/** What the store keeps of an action. */
interface ActionRecord {
  readonly request: Request;
  readonly begun: number;
  /** Why its end was not known at once, for whoever looks into a problem. No person or model reads it otherwise. */
  readonly unclear: string | null;
  readonly state: State;
}

/** Why an end was not known at once: told by the one who carried it out, or seen by whoever looked for the action. */
type Unclear = { readonly told: string } | 'nobody_told';

export interface ActionsOptions {
  readonly registry: Registry;
  readonly store: RunStore;
  readonly clock: Clock;
  readonly asker?: Asker;
  /**
   * The Host stops: nothing new starts, and nobody waits any longer for a call. An action that was
   * under way stays open, and {@link Actions.advance} finds out after the next start.
   */
  readonly signal?: AbortSignal;
  /** It hears why nobody knows yet how an action ended. */
  readonly unclear?: (action: string, why: string) => void;
}

/** Carries actions out and keeps their receipts. The timer that calls {@link advance} belongs to the caller. */
export class Actions {
  readonly #options: ActionsOptions;

  constructor(options: ActionsOptions) {
    this.#options = options;
  }

  /**
   * Carries a confirmed action out, and returns when its end is known or the action has run out of time.
   * `rows` are those of the asker that say that it started, written in the same commit as the action.
   * `checks` are the ones that it only read, such as the rule that allowed the action. If one of them
   * changed before that commit, nothing starts. A later change stops nothing.
   *
   * After an error of the store the action can have started or not. A {@link StoreConflictError} mostly
   * means that one of these rows changed and nothing was sent, but it can also come after the action ran.
   * The asker reads its rows again: if they say that it started, it did.
   *
   * Repeating the call is safe at any time: it tells what is known and sends nothing.
   *
   * `signal` stops this action only. Before that commit begins, nothing starts and the call throws. Later,
   * {@link Call.signal} is aborted and nobody waits any longer. The action may have happened, so it stays
   * open until {@link advance} finds out, and it is not run again.
   */
  async start(
    tenant: TenantId,
    request: Request,
    { rows = [], checks = [], signal }: {
      readonly rows?: readonly RowChange[];
      readonly checks?: readonly RowCheck[];
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<Progress> {
    const before = await this.#repeated(tenant, request);
    if (before !== null) return before;
    const offered = this.#options.registry.action(request.action);
    if (offered.contract !== request.contract) {
      throw new ExtensionError('contract_changed', 'the action means something else than what was confirmed');
    }
    /** Another call with this key can have begun in the meantime. */
    const orRepeated = async (error: unknown): Promise<Progress> => {
      const repeated = await this.#repeated(tenant, request);
      if (repeated === null) throw error;
      return repeated;
    };
    let credential: Credential | null;
    try {
      credential = await this.#credential(tenant, offered, request, signal);
    } catch (error) {
      return orRepeated(error);
    }
    const begun = this.#now();
    const until = begun + offered.definition.limitMs;
    const record: ActionRecord = { request, begun, unclear: null, state: { kind: 'open', looks: 0, allLooks: 0, wake: until } };
    try {
      await writeExtensionRows(this.#options.store, tenant, checks, [rowOf(record, null), ...rows]);
    } catch (error) {
      if (error instanceof StoreConflictError) return orRepeated(error);
      throw error;
    }
    // From here on only this call may run it, until the time is over.
    let outcome: Outcome = await this.#ask(tenant, request, credential, until, (call) => offered.run(call), signal);
    let unclear: Unclear | null = null;
    if (outcome.kind === 'unknown') {
      unclear = { told: [...outcome.why].slice(0, WHY_MAX_CHARS).join('') };
      this.#log(request, outcome);
      if (signal?.aborted !== true) outcome = await this.#look(tenant, request, signal);
    }
    return this.#learn(tenant, request, outcome, unclear);
  }

  /**
   * Looks what became of every action whose time has come, in all tenants. One that fails stops no other
   * one, and stays due.
   */
  async advance(): Promise<readonly { readonly due: WakingRow; readonly error: unknown }[]> {
    const now = BigInt(this.#now());
    const failed: { readonly due: WakingRow; readonly error: unknown }[] = [];
    let after: WakingRow | undefined;
    for (;;) {
      const page = await this.#options.store.wakingRows(ACTIONS, now, { limit: PAGE, ...(after === undefined ? {} : { after }) });
      if (page.length === 0) return failed;
      // Side by side, so that one system that does not answer holds nobody else up.
      await Promise.all(page.map((due) => this.#settle(due.tenantId, due.key).catch((error: unknown) => failed.push({ due, error }))));
      after = page.at(-1);
    }
  }

  /** The first time at which {@link advance} has something to do. It can lie in the past. */
  async nextWake(): Promise<bigint | null> {
    const [first] = await this.#options.store.wakingRows(ACTIONS, BigInt(Number.MAX_SAFE_INTEGER), { limit: 1 });
    return first?.at ?? null;
  }

  async #settle(tenant: TenantId, key: string): Promise<void> {
    const found = await this.#load(tenant, key);
    if (found === null) throw new StoreConflictError();
    const { request, state } = found.value;
    if (state.kind === 'open') {
      const outcome = await this.#look(tenant, request);
      // A look that the end of the Host cut short is none, and the last one would end the action.
      if (outcome.kind === 'unknown' && this.#options.signal?.aborted === true) return;
      await this.#learn(tenant, request, outcome, 'nobody_told');
    }
    // Nobody has to look again, and nothing more is learned.
    if (state.kind === 'known') await this.#learn(tenant, request, { kind: 'unknown', why: '' }, null);
  }

  async #look(tenant: TenantId, request: Request, signal?: AbortSignal): Promise<Outcome> {
    let outcome: Outcome & { readonly error?: string };
    try {
      const offered = this.#options.registry.action(request.action);
      const credential = await this.#credential(tenant, offered, request, signal);
      outcome = await this.#ask(tenant, request, credential, this.#now() + LOOK_MS, (call) => offered.find(call), signal);
    } catch (error) {
      outcome = { kind: 'unknown', why: FAILED, error: reasonOf(error) };
    }
    if (outcome.kind === 'unknown') this.#log(request, outcome);
    return outcome;
  }

  /** A log that fails must not keep an action open. */
  #log(request: Request, { why, error }: { readonly why: string; readonly error?: string }): void {
    try {
      this.#options.unclear?.(request.action, error ?? why);
    } catch {
      // Nobody else can be told.
    }
  }

  async #credential(tenant: TenantId, offered: Offered, request: Request, signal?: AbortSignal): Promise<Credential | null> {
    const credential = await this.#within(this.#now() + LOOK_MS, () => offered.credential(tenant, request.connection), signal);
    if (credential === LATE) throw new ExtensionError('unavailable', 'the credentials cannot be read now');
    return credential;
  }

  /** The outcome without the credential. An error can name internals, so its text is apart from what is stored. */
  async #ask(
    tenant: TenantId,
    request: Request,
    credential: Credential | null,
    until: number,
    ask: (call: Call) => Promise<Outcome>,
    signal?: AbortSignal,
  ): Promise<Outcome & { readonly error?: string }> {
    const id = await hashedId({ domain: 'byok:action', tenant, key: request.key });
    const hide = (text: string): string => credential?.hide(text) ?? text;
    let outcome: Outcome | typeof LATE;
    try {
      outcome = await this.#within(until, (stop) => ask({ tenant, id, key: request.key, input: request.input, credential, signal: stop }), signal);
    } catch (error) {
      return { kind: 'unknown', why: FAILED, error: hide(reasonOf(error)) };
    }
    if (outcome === LATE) {
      const why = this.#options.signal?.aborted === true ? 'the Host stopped' : signal?.aborted === true ? 'it was stopped' : 'it ran out of time';
      return { kind: 'unknown', why };
    }
    return outcome.kind === 'done' ? { kind: 'done', receipt: hide(outcome.receipt) } : { kind: outcome.kind, why: hide(outcome.why) };
  }

  async #learn(tenant: TenantId, request: Request, outcome: Outcome, unclear: Unclear | null): Promise<Progress> {
    const told = unclear !== null && unclear !== 'nobody_told' ? unclear.told : null;
    for (let conflicts = 0; conflicts < 2 * RUN_STORE_MAX_CONFLICTS; conflicts += 1) {
      const found = await this.#load(tenant, request.key);
      if (found === null) throw new StoreConflictError();
      const { revision, value } = found;
      const now = this.#now();
      let state = learn(value, outcome, now);
      // A look at the same moment can end it before the one who knows why.
      if (state.kind === 'ended' && (told === null || told === value.unclear)) return progressOf(state);
      let rows: readonly RowChange[] = [];
      let failure: { readonly error: unknown } | null = null;
      if (state.kind === 'known') {
        const { ending, tries } = state;
        try {
          if (conflicts >= RUN_STORE_MAX_CONFLICTS) throw new StoreConflictError();
          rows = await this.#options.asker?.ended(tenant, request, ending) ?? [];
          state = { kind: 'ended', ending };
        } catch (error) {
          // The end must not get lost with the rows of the asker.
          failure = { error };
          state = { kind: 'known', ending, tries: tries + 1, wake: now + pause(tries) };
        }
      }
      const next: ActionRecord = {
        ...value,
        unclear: told ?? value.unclear ?? (unclear === null ? null : 'it was interrupted'),
        state,
      };
      try {
        await writeExtensionRows(this.#options.store, tenant, [], [rowOf(next, revision), ...rows]);
      } catch (error) {
        if (error instanceof StoreConflictError) continue;
        throw error;
      }
      if (failure !== null) throw failure.error;
      return progressOf(state);
    }
    throw new StoreConflictError();
  }

  /** What is known about a request that was started before. */
  async #repeated(tenant: TenantId, request: Request): Promise<Progress | null> {
    const found = await this.#load(tenant, request.key);
    if (found === null) return null;
    if (!isSame(found.value.request, request)) {
      throw new ExtensionError('key_reused', 'the key is already used for a different action');
    }
    return progressOf(found.value.state);
  }

  async #load(tenant: TenantId, key: string): Promise<Versioned<ActionRecord> | null> {
    const row = await this.#options.store.loadRow(tenant, ACTIONS, key);
    return row === null ? null : { revision: row.revision, value: JSON.parse(row.value) as ActionRecord };
  }

  /** Waits for the work until its time is over, or the Host or `signal` stops it. */
  async #within<T>(until: number, work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T | typeof LATE> {
    const isLate = () => this.#now() >= until;
    const stopping = AbortSignal.any([this.#options.signal, signal].filter((one) => one !== undefined));
    if (isLate() || stopping.aborted) return LATE;
    const stop = new AbortController();
    let halt = (): void => undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<typeof LATE>((resolve) => {
      const wait = (): void => {
        if (isLate()) resolve(LATE);
        else timer = setTimeout(wait, until - this.#now());
      };
      wait();
      halt = () => resolve(LATE);
    });
    stopping.addEventListener('abort', halt);
    try {
      const done = await Promise.race([work(stop.signal), late]);
      // A computer that slept can wake up after the time is over, and somebody may have looked for the work already.
      return isLate() ? LATE : done;
    } finally {
      clearTimeout(timer);
      stopping.removeEventListener('abort', halt);
      stop.abort();
    }
  }

  #now(): number {
    return this.#options.clock.now().getTime();
  }
}

/** The state after `outcome` was learned. Only an open action learns something. */
function learn({ begun, state }: ActionRecord, outcome: Outcome, now: number): State {
  if (state.kind !== 'open') return state;
  if (outcome.kind !== 'unknown') return { kind: 'known', ending: outcome, tries: 0, wake: now };
  const looks = now > state.wake + AWAY_MS ? 1 : state.looks + 1;
  const allLooks = state.allLooks + 1;
  const isEnough = looks >= MIN_LOOKS || allLooks >= MAX_LOOKS;
  return now >= begun + GIVE_UP_MS && isEnough
    ? { kind: 'known', ending: { kind: 'unknown' }, tries: 0, wake: now }
    : { kind: 'open', looks, allLooks, wake: now + pause(looks - 1) };
}

function progressOf(state: State): Progress {
  return state.kind === 'open' ? { kind: 'open' } : { kind: 'ended', ending: state.ending };
}

function rowOf(record: ActionRecord, expected: number | null): RowChange {
  const { state } = record;
  return {
    area: ACTIONS,
    key: record.request.key,
    expected,
    body: JSON.stringify(record),
    wake: state.kind === 'ended' ? null : BigInt(state.wake),
  };
}

function isSame(one: Request, other: Request): boolean {
  return one.key === other.key && one.action === other.action && one.contract === other.contract
    && one.input === other.input && one.connection === other.connection;
}
