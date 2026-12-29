import { randomUUID } from 'node:crypto';
import {
  type AttemptId,
  type RunId,
  type TenantId,
  attemptId,
  installationId,
  runConclusion,
  runId,
} from '@byok-sdk/kernel';
import type { DeviceTerminal, Runs, WaitingApproval, Work } from '@byok-sdk/host';
import { type AgentRef, type ExecutionTarget, type HostOfferPlainPayload, encodeEnvelope } from '@byok-sdk/wire';
import { vi } from 'vitest';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../../daemon/agent-egress-policy';
import { freshTestAgentRef } from './test-agent';

/** The runs of one tenant of a real Host. */
export interface TenantRuns {
  readonly tenant: TenantId;
  /** Without what names a `Home`: a Host of this fixture can come from the source, and its class is another one. */
  readonly runs: Omit<Runs, 'follower' | 'giveHome'>;
}

export interface AgentRunInput {
  readonly deviceId: string;
  readonly instruction: HostOfferPlainPayload['instruction'];
  readonly run?: string;
  /** Selects the default model of this harness, `pi` without it. */
  readonly harness?: string;
  readonly target?: ExecutionTarget;
  /** A new Agent without it, so that no two runs wait for one home. */
  readonly agentRef?: AgentRef;
  readonly session?: HostOfferPlainPayload['session'];
  /** More terms of the offer, which replace the ones of this fixture. */
  readonly offer?: Partial<HostOfferPlainPayload>;
  /** Goes with a `messageEgress` of the offer. */
  readonly messageContext?: Work['messageContext'];
}

/** A run of one attempt: a test sees every outcome, and no retry hides one. */
export function agentWork({ deviceId, run, harness, target, agentRef, session = { mode: 'fresh' }, offer, messageContext, instruction }: AgentRunInput): Work {
  return {
    run: runId(run ?? randomUUID()),
    installation: installationId(deviceId),
    offer: {
      instruction,
      target: target ?? { lane: 'harness', harnessId: harness ?? 'pi', selection: { mode: 'device-default' } },
      agentRef: agentRef ?? freshTestAgentRef(),
      session,
      // Without a policy, the activity of a run is batched and not only its latest value.
      ...(session.mode === 'fresh' ? { egressPolicy: DEFAULT_AGENT_EGRESS_POLICY, terminalProjection: { mode: 'none' as const } } : {}),
      ...offer,
    },
    ...(messageContext === undefined ? {} : { messageContext }),
    home: { access: 'writer' },
    wait: 86_400_000n,
    retry: { delays: [], failures: false },
  };
}

export interface SubmittedRun {
  readonly run: RunId;
  /** The first attempt. The device knows it as its task id. */
  readonly attempt: AttemptId;
}

export const now = (): bigint => BigInt(Date.now());

/**
 * Submits a run as soon as the Host knows what the device can do, which the first `conn.hello` tells
 * it. A refused submission writes nothing. The daemon must run with an Agent home and Agent egress.
 */
export async function submitAgentRun(host: TenantRuns, input: AgentRunInput): Promise<SubmittedRun> {
  const work = agentWork(input);
  await vi.waitFor(() => host.runs.submit(host.tenant, work, now()), { timeout: 5_000, interval: 20 });
  return { run: work.run, attempt: firstAttempt(work.run) };
}

export const firstAttempt = (run: RunId): AttemptId => attemptId(`${run}.1`);

export async function attemptPhase({ tenant, runs }: TenantRuns, attempt: AttemptId): Promise<string | undefined> {
  return (await runs.attempt(tenant, attempt))?.phase.phase;
}

export async function waitForPhase(host: TenantRuns, attempt: AttemptId, phase: string): Promise<void> {
  await waitUntil(async () => {
    const reached = await attemptPhase(host, attempt);
    return reached === phase ? true : `attempt ${attempt} is ${reached}, not ${phase}`;
  });
}

/** How the run ended, or `null` while it is open. */
export async function conclusionOf({ tenant, runs }: TenantRuns, run: RunId): Promise<Conclusion | null> {
  const stored = await runs.get(tenant, run);
  if (stored === null) throw new Error(`there is no run ${run}`);
  return runConclusion(stored);
}

export async function waitForConclusion(host: TenantRuns, run: RunId, timeout?: number): Promise<Conclusion> {
  return waitUntil(async () => await conclusionOf(host, run) ?? `run ${run} has not ended`, timeout);
}

type Conclusion = NonNullable<ReturnType<typeof runConclusion>>;
type Terminal = DeviceTerminal['envelope'];
type PlainPayload<T extends Terminal['type']> = Extract<Extract<Terminal, { type: T }>['payload'], { sealed?: undefined }>;

/** What the device said when it ended the attempt, once the Host has it. Fails for a terminal of another type. */
export async function waitForTerminal<T extends Terminal['type']>({ tenant, runs }: TenantRuns, attempt: AttemptId, type: T, timeout?: number): Promise<PlainPayload<T>> {
  const { envelope } = await waitUntil(async () => await runs.terminal(tenant, attempt) ?? `attempt ${attempt} has no terminal`, timeout);
  if (envelope.type !== type) throw new Error(`attempt ${attempt} ended with ${envelope.type}, not ${type}`);
  return envelope.payload as PlainPayload<T>;
}

/** The canonical bytes of the message with which the device ended the attempt, as its journal keeps them. */
export async function terminalBytes({ tenant, runs }: TenantRuns, attempt: AttemptId): Promise<string | undefined> {
  const terminal = await runs.terminal(tenant, attempt);
  return terminal === null ? undefined : encodeEnvelope(terminal.envelope);
}

/** The tool approval that the attempt waits for. */
export function waitForApproval({ tenant, runs }: TenantRuns, attempt: AttemptId): Promise<WaitingApproval> {
  return waitUntil(async () => await runs.approval(tenant, attempt) ?? `attempt ${attempt} waits for no approval`);
}

export async function approve({ tenant, runs }: TenantRuns, { attempt, request }: WaitingApproval): Promise<void> {
  await runs.decideApproval(tenant, attempt, request.approvalId, { decision: 'approve' }, now());
}

export function steer({ tenant, runs }: TenantRuns, attempt: AttemptId, text: string): Promise<string> {
  return runs.steer(tenant, attempt, { text }, now());
}

/** Waits for a value. A string says what is still missing. */
function waitUntil<T>(read: () => Promise<T | string>, timeout = 5_000): Promise<Exclude<T, string>> {
  return vi.waitFor(async () => {
    const value = await read();
    if (typeof value === 'string') throw new Error(value);
    return value as Exclude<T, string>;
  }, { timeout, interval: 20 });
}
