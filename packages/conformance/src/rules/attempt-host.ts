/**
 * The commands of the attempt rules, sent the way a Host and two paired devices
 * send them: `ByokCloud` calls for the Host, `POST /byok/messages` for a device.
 * What an attempt became is read back from the Host API and the device mailbox.
 */
import { randomUUID } from 'node:crypto';
import {
  AGENT_HOME_CONTRACT_CAPABILITY,
  type ByokCloud,
  type ByokCloudOptions,
  type InboundRefusalReason,
  createByokCloud,
  createHmacTokenSigner,
} from '@byok-sdk/host';
import {
  type TaskAbandonCause,
  type TaskAttempt,
  createInProcessMailboxWake,
  isCloudError,
} from '@byok-sdk/store';
import { type TenantId, agentId, executor as asExecutor } from '@byok-sdk/kernel';
import { generateEd25519KeyPair } from '@byok-sdk/wire/crypto';
import { type Envelope, VERSION, decodeEnvelope } from '@byok-sdk/wire';
import {
  BYOK_MESSAGES_PATH,
  BYOK_PAIR_PATH,
  MessagesSendResponseSchema,
  PairResponseSchema,
} from '@byok-sdk/wire/internal';
import { TENANT_A } from '../cloud/fixtures';
import type { AttemptState, AttemptTable, Command, Message, Outcome, Phase, Report } from './attempt-table';

/** One store composition, as `createByokCloud` takes it. */
export interface AttemptRulesComposition {
  readonly options: Pick<
    ByokCloudOptions,
    'core' | 'cloud' | 'proofReceiptRetention' | 'capabilities' | 'blobContentProxy' | 'clock' | 'crypto'
  >;
  dispose(): Promise<void>;
}

export type AttemptRulesFactory = () => Promise<AttemptRulesComposition>;

/** What TypeScript did with one command. */
export type Observed =
  | { readonly decision: 'commit'; readonly after: ObservedState; readonly messages: readonly Message[] }
  | { readonly decision: 'replay' }
  | { readonly decision: 'refuse'; readonly reason: InboundRefusalReason; readonly answer: string }
  /** The request schema refused the message, so no store and no rule saw it. */
  | { readonly decision: 'invalid'; readonly answer: string };

/** An attempt in the terms of the rules, and whether TypeScript calls it terminal. */
export interface ObservedState extends AttemptState {
  readonly terminal: boolean;
}

export interface Snapshot extends ObservedState {
  /** Everything TypeScript stores about the attempt, except `updatedAt`. */
  readonly stored: string;
}

interface PairedDevice {
  readonly deviceId: string;
  readonly accessToken: string;
}

/** One offered attempt. */
export interface Offered {
  readonly taskId: string;
  readonly offerId: string;
  readonly messages: readonly Message[];
}

const PRODUCT_ID = 'attempt-rules';
const ORIGIN = 'http://cloud.test';
const SESSION_REF = 'session-1';
const AGENT_REVISION = '1';

/** `retire` is `abandonTask`: after a revocation the device gets 401, so no later command reaches a rule. */
const CAUSES: Readonly<Record<string, TaskAbandonCause>> = { 'retire-a': 'device_revoked', 'retire-b': 'operator' };

export class AttemptHost {
  readonly #refusals = new Map<string, InboundRefusalReason>();
  #seq = 0;

  private constructor(
    readonly cloud: ByokCloud,
    readonly tenant: TenantId,
    private readonly composition: AttemptRulesComposition,
    private readonly names: AttemptTable['attempt'],
    private readonly devices: Map<string, PairedDevice>,
  ) {}

  static async open(composition: AttemptRulesComposition, table: AttemptTable): Promise<AttemptHost> {
    const tenant = TENANT_A;
    const { options } = composition;
    await options.core.quota.writeEntitlement(tenant, {
      version: 1n,
      hardLimitBytes: 1_000_000_000n,
      maxObjectBytes: 1_000_000n,
      maxInlineBytes: 1_000_000n,
      mailboxLimitBytes: 1_000_000_000n,
      retentionPolicyId: 'test',
    });
    const devices = new Map<string, PairedDevice>();
    const host: AttemptHost = new AttemptHost(
      createByokCloud({
        ...options,
        mailboxWake: createInProcessMailboxWake(),
        tokenSigner: createHmacTokenSigner(new Uint8Array(32).fill(7), options.clock),
        observer: {
          onInboundCommitted: () => undefined,
          onInboundRefused: ({ envelopeId, reason }) => void host.#refusals.set(envelopeId, reason),
        },
      }),
      tenant,
      composition,
      table.attempt,
      devices,
    );
    const executors = new Set(table.commands.flatMap((command) => (command.type === 'claim' ? [command.executor] : [])));
    for (const installation of new Set(table.commands.flatMap((command) => ('by' in command ? [command.by] : [])))) {
      devices.set(installation, await host.#pair(installation, [...executors]));
    }
    return host;
  }

  async #post(path: string, body: unknown, accessToken?: string): Promise<unknown> {
    const response = await this.cloud.fetch(new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(accessToken === undefined ? {} : { authorization: `Bearer ${accessToken}` }) },
      body: JSON.stringify(body),
    }));
    if (response.status !== 200) throw new Error(`POST ${path} answered HTTP ${response.status}: ${await response.text()}`);
    return response.json();
  }

  async #pair(installation: string, executors: readonly string[]): Promise<PairedDevice> {
    const { code } = await this.cloud.createPairingCode(this.tenant, { productId: PRODUCT_ID });
    const { publicKeyBase64Url } = await generateEd25519KeyPair();
    const device = PairResponseSchema.parse(await this.#post(BYOK_PAIR_PATH, {
      pairingCode: code,
      deviceName: installation,
      devicePublicKey: publicKeyBase64Url,
      expectedDeviceDigest: null,
    }));
    await this.#send(device, 'conn.hello', undefined, {
      protocolVersions: [VERSION],
      harnesses: executors.map((id) => ({ id, capabilities: { selectionModes: ['device-default'], effort: false } })),
      capabilities: [AGENT_HOME_CONTRACT_CAPABILITY],
      deviceId: device.deviceId,
      productId: PRODUCT_ID,
    });
    return device;
  }

  deviceId(installation: string): string {
    return this.devices.get(installation)!.deviceId;
  }

  async offer(taskId = `attempt-${randomUUID()}`): Promise<Offered> {
    const agentRef = { agentId: this.names.agent, profileRevision: AGENT_REVISION };
    const { envelope } = await this.cloud.enqueueAgentOffer(this.tenant, this.deviceId(this.names.installation), {
      taskId,
      payload: { agentRef, session: { mode: 'resume', sessionRef: SESSION_REF }, instruction: 'work', target: { lane: 'auto' } },
    });
    return { taskId, offerId: envelope.id, messages: await this.#newMessages(taskId) };
  }

  /** Applies one command, and says what it changed. `before` is the attempt as it is now. */
  async apply(offered: Offered, before: Snapshot, command: Command): Promise<{ readonly observed: Observed; readonly after: Snapshot }> {
    const refusal = await this.#command(offered, command);
    const after = await this.read(offered.taskId);
    const messages = await this.#newMessages(offered.taskId);
    const changed = after.stored !== before.stored || messages.length > 0;
    if (refusal !== undefined) {
      if (changed) throw new Error(`a refused command changed the attempt: ${JSON.stringify({ command, refusal, before, after })}`);
      return { observed: refusal, after };
    }
    if (!changed) return { observed: { decision: 'replay' }, after };
    const { phase, outcome, terminal } = after;
    return { observed: { decision: 'commit', after: { phase, outcome, terminal }, messages }, after };
  }

  async #command(offered: Offered, command: Command): Promise<Exclude<Observed, { decision: 'commit' | 'replay' }> | undefined> {
    const { taskId } = offered;
    if (command.type === 'cancel') {
      try {
        await this.cloud.cancelTask(this.tenant, taskId, command.reason);
        return undefined;
      } catch (caught) {
        if (isCloudError(caught, 'task_already_settled')) {
          return { decision: 'refuse', reason: 'attempt_already_settled', answer: 'state_conflict' };
        }
        throw caught;
      }
    }
    if (command.type === 'retire') return void (await this.cloud.abandonTask(this.tenant, taskId, CAUSES[command.cause]!));
    const device = this.devices.get(command.by)!;
    const agentRef = { agentId: this.names.agent, profileRevision: AGENT_REVISION };
    switch (command.type) {
      case 'claim':
        return this.#send(device, 'task.claim', taskId, { deviceId: this.deviceId(command.by), executor: { id: command.executor }, agentRef });
      case 'start':
        return this.#send(device, 'task.started', taskId, {});
      case 'settle':
        return this.#send(device, ...report(offered, command.report, {
          agentRef,
          ...(command.executor === null ? {} : { executor: { id: command.executor } }),
        }));
    }
  }

  /** The payload goes out as it is, so that the entry and not this test refuses an invalid one. */
  async #send(device: PairedDevice, type: string, taskId: string | undefined, payload: Record<string, unknown>) {
    const id = randomUUID();
    const envelope = { v: VERSION, id, ts: this.composition.options.clock.now().toISOString(), type, ...(taskId === undefined ? {} : { task_id: taskId }), payload };
    const answer = await this.#post(BYOK_MESSAGES_PATH, { messages: [envelope] }, device.accessToken);
    const outcome = MessagesSendResponseSchema.parse(answer).outcomes[0]!;
    if (outcome.outcome !== 'rejected') return undefined;
    const reason = this.#refusals.get(id);
    return reason === undefined
      ? { decision: 'invalid' as const, answer: outcome.reason! }
      : { decision: 'refuse' as const, reason, answer: outcome.reason! };
  }

  /** The messages for the installation of the attempts that no call returned yet. */
  async #newMessages(taskId: string): Promise<Message[]> {
    const page = await this.composition.options.core.mailbox.readAfter(this.tenant, {
      deviceId: this.deviceId(this.names.installation),
      afterSeq: this.#seq,
    });
    this.#seq = page.nextSeq;
    return page.messages.map(({ body }) => {
      const envelope = decodeEnvelope(body);
      if (envelope.task_id !== taskId) throw new Error(`a message for another attempt: ${body}`);
      return this.#message(envelope);
    });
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

  async read(taskId: string): Promise<Snapshot> {
    const attempt = await this.cloud.readTaskAttempt(this.tenant, taskId);
    if (attempt === undefined) throw new Error(`attempt ${taskId} does not exist`);
    const evidence = await this.cloud.readDeviceTerminal(this.tenant, taskId);
    const result = await this.cloud.readTaskResult(this.tenant, taskId);
    const { updatedAt, ...facts } = attempt;
    return {
      phase: phaseOf(attempt, evidence === undefined ? undefined : reportOf(evidence.envelope)),
      outcome: outcomeOf(result),
      terminal: ['complete', 'failed', 'cancelled'].includes(attempt.status),
      stored: JSON.stringify({ facts, evidence, result }),
    };
  }

  async close(): Promise<void> {
    await this.composition.dispose();
  }
}

function report({ taskId, offerId }: Offered, reported: Report, echo: Record<string, unknown>): [string, string, Record<string, unknown>] {
  switch (reported.kind) {
    case 'completed':
      return ['task.complete', taskId, { ...echo, summary: reported.result, sessionRef: SESSION_REF }];
    case 'failed':
      return ['task.fail', taskId, { ...echo, reason: reported.reason, retryable: reported.retryable }];
    case 'declined':
      return ['task.decline', taskId, { ...echo, reason: reported.reason, retryable: reported.retryable }];
    case 'cancelled':
      return ['task.cancelled', taskId, echo];
    case 'interrupted':
      return ['task.fail', taskId, { ...echo, recovery: { kind: 'daemon_interrupted', offerId }, reason: 'daemon_interrupted', retryable: false }];
  }
}

type DeviceEvidence = NonNullable<Awaited<ReturnType<ByokCloud['readDeviceTerminal']>>>['envelope'];

/** No offer of this suite seals its output. */
function plain<P extends { readonly sealed?: unknown }>(payload: P): Extract<P, { readonly sealed?: undefined }> {
  if (payload.sealed !== undefined) throw new Error('unexpected sealed payload');
  return payload as Extract<P, { readonly sealed?: undefined }>;
}

function reportOf(envelope: DeviceEvidence): Report {
  switch (envelope.type) {
    case 'task.complete':
      return { kind: 'completed', result: plain(envelope.payload).summary };
    case 'task.fail': {
      const { recovery, reason, retryable } = plain(envelope.payload);
      return recovery === undefined ? { kind: 'failed', reason, retryable: retryable! } : { kind: 'interrupted' };
    }
    case 'task.decline': {
      const { reason, retryable } = plain(envelope.payload);
      return { kind: 'declined', reason, retryable: retryable! };
    }
    case 'task.cancelled':
      return { kind: 'cancelled' };
  }
}

/** The status that the inbound gate stores for each report. */
const STATUS_OF_REPORT = { completed: 'complete', failed: 'failed', declined: 'failed', interrupted: 'failed', cancelled: 'cancelled' } as const;

/** Reads the row as the README of the rules says. A row that it does not describe is an error. */
function phaseOf(attempt: TaskAttempt, evidence: Report | undefined): Phase {
  const executor = attempt.claimedExecutor === undefined ? null : asExecutor(attempt.claimedExecutor.id);
  const cause = Object.keys(CAUSES).find((name) => CAUSES[name] === attempt.terminalCause);
  const undescribed = () => new Error(`the rules do not describe this attempt: ${JSON.stringify({ attempt, evidence })}`);
  if (attempt.cancellation !== undefined) {
    const { reason } = attempt.cancellation;
    if (reason === undefined) throw undescribed();
    if (evidence === undefined && cause === undefined) {
      if (attempt.status !== 'cancel_requested') throw undescribed();
      return { phase: 'cancelling', executor, reason };
    }
    if (attempt.status !== 'cancelled') throw undescribed();
    const closed = {
      ...(evidence === undefined ? {} : { report: evidence }),
      ...(cause === undefined ? {} : { retirement: { cause } }),
    } as { report: Report };
    return { phase: 'settled', settlement: { by: 'host', executor, reason, closed_by: closed } };
  }
  if (evidence !== undefined) {
    if (attempt.status !== STATUS_OF_REPORT[evidence.kind]) throw undescribed();
    return { phase: 'settled', settlement: { by: 'installation', executor, report: evidence } };
  }
  switch (attempt.status) {
    case 'offered':
      return { phase: 'offered' };
    case 'claimed':
    case 'running':
      if (executor === null) throw undescribed();
      return { phase: attempt.status, executor };
    case 'cancelled':
      if (cause === undefined) throw undescribed();
      return { phase: 'settled', settlement: { by: 'retired', cause } };
    default:
      throw undescribed();
  }
}

function outcomeOf(result: Awaited<ReturnType<ByokCloud['readTaskResult']>>): Outcome | null {
  switch (result?.state) {
    case undefined:
      return null;
    case 'complete':
      return { status: 'completed', result: result!.summary! };
    case 'failed':
      return { status: 'failed', reason: result!.recovery === undefined ? result!.reason! : 'interrupted', retryable: result!.retryable! };
    case 'cancelled': {
      const reason = result!.reason ?? result!.terminalCause ?? null;
      return { status: 'cancelled', reason: Object.keys(CAUSES).find((name) => CAUSES[name] === reason) ?? reason };
    }
  }
}
