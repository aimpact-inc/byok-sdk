/**
 * The commands of the attempt rules, sent the way a Host and two paired devices
 * send them: `Runs` calls for the Host, `POST /byok/messages` for a device. What
 * an attempt became is read back from the Host and from the polls of the device.
 */
import { randomUUID } from 'node:crypto';
import type { InboundRefusalReason } from '@byok-sdk/host';
import { type AttemptId, agentId, attemptId, lane, runId } from '@byok-sdk/kernel';
import { type Attempt, outcome } from '@byok-sdk/kernel/attempt';
import { type Clock, RunRefusedError } from '@byok-sdk/store';
import { type Envelope, VERSION, createEnvelope } from '@byok-sdk/wire';
import { BYOK_MESSAGES_PATH, MessagesSendResponseSchema } from '@byok-sdk/wire/internal';
import { TENANT_A } from '../cloud/fixtures';
import { openHost, pairDevice } from '../cloud/host';
import { type AppProcess, DAY, type Device, type Host, NO_RETRY, PRODUCT } from './app-device';
import type { AttemptState, AttemptTable, Command, Message, Report } from './attempt-table';

/** One store composition. {@link dispose} closes it. */
export interface AttemptRulesComposition {
  readonly clock: Clock;
  readonly process: Omit<AppProcess, 'close'>;
  dispose(): Promise<void>;
}

export type AttemptRulesFactory = () => Promise<AttemptRulesComposition>;

/** What the Host did with one command. */
export type Observed =
  | { readonly decision: 'commit'; readonly after: AttemptState; readonly messages: readonly Message[] }
  | { readonly decision: 'replay' }
  | { readonly decision: 'refuse'; readonly reason: InboundRefusalReason; readonly answer: string }
  /** The request schema refused the message, so no store and no rule saw it. */
  | { readonly decision: 'invalid'; readonly answer: string };

export interface Snapshot extends AttemptState {
  /** Everything the Host stores about the attempt. */
  readonly stored: string;
}

/** One offered attempt. */
export interface Offered {
  readonly attempt: AttemptId;
  readonly offerId: string;
  readonly messages: readonly Message[];
}

const SESSION_REF = 'session-1';
const CAPABILITIES = ['agent-home-contract', 'agent-home-readers'];

export class AttemptHost {
  readonly tenant = TENANT_A;
  readonly #refusals = new Map<string, InboundRefusalReason>();
  readonly #devices = new Map<string, Device>();
  readonly host: Host;
  #cursor = 0;

  private constructor(private readonly composition: AttemptRulesComposition, private readonly names: AttemptTable['attempt']) {
    this.host = openHost({ ...composition.process, close: async () => undefined }, composition.clock, {
      observer: {
        onInboundCommitted: () => undefined,
        onInboundRefused: ({ envelopeId, reason }) => void this.#refusals.set(envelopeId, reason),
      },
    });
  }

  static async open(composition: AttemptRulesComposition, table: AttemptTable): Promise<AttemptHost> {
    const host = new AttemptHost(composition, table.attempt);
    const executors = new Set(table.commands.flatMap((command) => (command.type === 'claim' ? [command.executor] : [])));
    for (const installation of new Set(table.commands.flatMap((command) => ('by' in command ? [command.by] : [])))) {
      const device = await pairDevice(host.host, host.tenant);
      await device.say(host.host, createEnvelope('conn.hello', {
        protocolVersions: [VERSION],
        harnesses: [...executors].map((id) => ({ id, capabilities: { selectionModes: ['device-default'], effort: false } })),
        capabilities: CAPABILITIES,
        deviceId: device.id,
        productId: PRODUCT,
      }));
      host.#devices.set(installation, device);
    }
    return host;
  }

  device(installation: string): Device {
    return this.#devices.get(installation)!;
  }

  get #agentRef() {
    return { agentId: this.names.agent, profileRevision: '1' };
  }

  get #now(): bigint {
    return BigInt(this.composition.clock.now().getTime());
  }

  /** The offer of a run. Each run reads the home in a lane of its own, so that none waits for another one. */
  async offer(run = `run-${randomUUID()}`): Promise<Offered> {
    await this.host.runs.submit(this.tenant, {
      run: runId(run),
      installation: this.device(this.names.installation).id,
      offer: {
        instruction: 'work', target: { lane: 'auto' }, agentRef: this.#agentRef,
        session: { mode: 'resume', sessionRef: SESSION_REF },
      },
      home: { access: 'reader', lane: lane(randomUUID()) },
      wait: BigInt(DAY),
      retry: NO_RETRY,
    }, this.#now);
    const attempt = attemptId(`${run}.1`);
    const events = await this.#newEvents(attempt);
    return { attempt, offerId: events[0]!.id, messages: events.map((event) => this.#message(event)) };
  }

  /** Applies one command, and says what it changed. `before` is the attempt as it is now. */
  async apply(offered: Offered, before: Snapshot, command: Command): Promise<{ readonly observed: Observed; readonly after: Snapshot }> {
    const refusal = await this.#command(offered, command);
    const after = await this.read(offered.attempt);
    const messages = (await this.#newEvents(offered.attempt)).map((event) => this.#message(event));
    const changed = after.stored !== before.stored || messages.length > 0;
    if (refusal !== undefined) {
      if (changed) throw new Error(`a refused command changed the attempt: ${JSON.stringify({ command, refusal, before, after })}`);
      return { observed: refusal, after };
    }
    if (!changed) return { observed: { decision: 'replay' }, after };
    const { phase, outcome: result } = after;
    return { observed: { decision: 'commit', after: { phase, outcome: result }, messages }, after };
  }

  async #command(offered: Offered, command: Command): Promise<Exclude<Observed, { decision: 'commit' | 'replay' }> | undefined> {
    const { attempt } = offered;
    if (command.type === 'cancel' || command.type === 'retire') {
      const run = (await this.#attempt(attempt)).run!;
      try {
        await this.host.runs.apply(this.tenant, { kind: 'execute', run, command }, this.#now);
        return undefined;
      } catch (caught) {
        if (caught instanceof RunRefusedError && (caught.refusal === 'Ended' || caught.refusal === 'AlreadySettled')) {
          return { decision: 'refuse', reason: 'attempt_already_settled', answer: 'state_conflict' };
        }
        throw caught;
      }
    }
    const device = this.device(command.by);
    const agentRef = this.#agentRef;
    switch (command.type) {
      case 'claim':
        return this.#send(device, 'task.claim', attempt, { deviceId: device.id, executor: { id: command.executor }, agentRef });
      case 'start':
        return this.#send(device, 'task.started', attempt, {});
      case 'settle':
        return this.#send(device, ...report(offered, command.report, {
          agentRef,
          ...(command.executor === null ? {} : { executor: { id: command.executor } }),
        }));
    }
  }

  /** The payload goes out as it is, so that the entry and not this test refuses an invalid one. */
  async #send(device: Device, type: string, attempt: AttemptId, payload: Record<string, unknown>) {
    const id = randomUUID();
    const envelope = { v: VERSION, id, ts: this.composition.clock.now().toISOString(), type, task_id: attempt, payload };
    const response = await device.request(this.host, BYOK_MESSAGES_PATH, { method: 'POST', body: JSON.stringify({ messages: [envelope] }) });
    if (response.status !== 200) throw new Error(`POST ${BYOK_MESSAGES_PATH} answered HTTP ${response.status}: ${await response.text()}`);
    const said = MessagesSendResponseSchema.parse(await response.json()).outcomes[0]!;
    if (said.outcome !== 'rejected') return undefined;
    const reason = this.#refusals.get(id);
    return reason === undefined
      ? { decision: 'invalid' as const, answer: said.reason! }
      : { decision: 'refuse' as const, reason, answer: said.reason! };
  }

  /** What the installation of the attempts polls and did not have before. */
  async #newEvents(attempt: AttemptId): Promise<readonly Envelope[]> {
    const { status, body, text } = await this.device(this.names.installation).poll(this.host, `?cursor=${this.#cursor}`);
    if (status !== 200) throw new Error(`the poll answered HTTP ${status}: ${text}`);
    this.#cursor = body.cursor;
    const other = body.events.find(({ task_id }) => task_id !== attempt);
    if (other !== undefined) throw new Error(`a message for another attempt: ${JSON.stringify(other)}`);
    return body.events;
  }

  #message(envelope: Envelope): Message {
    switch (envelope.type) {
      case 'task.offer':
        return { type: 'offer', attempt: this.names.id, agent: agentId(envelope.payload.agentRef.agentId) };
      case 'task.cancel':
        return { type: 'cancel', attempt: this.names.id, reason: envelope.payload.reason! };
      default:
        throw new Error(`the rules know no message ${envelope.type}`);
    }
  }

  async #attempt(id: AttemptId): Promise<Attempt> {
    const attempt = await this.host.runs.attempt(this.tenant, id);
    if (attempt === null) throw new Error(`attempt ${id} does not exist`);
    return attempt;
  }

  async read(id: AttemptId): Promise<Snapshot> {
    const attempt = await this.#attempt(id);
    const [facts, terminal, run] = await Promise.all([
      this.host.runs.facts(this.tenant, id), this.host.runs.terminal(this.tenant, id), this.host.runs.get(this.tenant, attempt.run!),
    ]);
    const stored = JSON.stringify({ attempt, facts, terminal, run: { ...run, submission: undefined } }, (_, value: unknown) =>
      (typeof value === 'bigint' ? String(value) : value));
    // The Host keeps the digest of a result, and the result itself only in the report of the device.
    const summary = terminal?.envelope.type === 'task.complete' && terminal.envelope.payload.sealed === undefined
      ? terminal.envelope.payload.summary
      : undefined;
    return { ...withResult({ phase: attempt.phase, outcome: outcome(attempt) }, summary), stored };
  }

  async close(): Promise<void> {
    await this.composition.dispose();
  }
}

function withResult(state: AttemptState, summary: string | undefined): AttemptState {
  if (summary === undefined) return state;
  return JSON.parse(JSON.stringify(state), (key, value: unknown) =>
    (key === 'result' && typeof value === 'string' && value.startsWith('sha256:') ? summary : value)) as AttemptState;
}

function report({ attempt, offerId }: Offered, reported: Report, echo: Record<string, unknown>): [string, AttemptId, Record<string, unknown>] {
  switch (reported.kind) {
    case 'completed':
      return ['task.complete', attempt, { ...echo, summary: reported.result, sessionRef: SESSION_REF }];
    case 'failed':
      return ['task.fail', attempt, { ...echo, reason: reported.reason, retryable: reported.retryable }];
    case 'declined':
      return ['task.decline', attempt, { ...echo, reason: reported.reason, retryable: reported.retryable }];
    case 'cancelled':
      return ['task.cancelled', attempt, echo];
    case 'interrupted':
      return ['task.fail', attempt, { ...echo, recovery: { kind: 'daemon_interrupted', offerId }, reason: 'daemon_interrupted', retryable: false }];
  }
}
