/** What a device puts before every run of an agent: who the agent is, and what always holds for it. */
import { type AgentId, type InstallationId, type TenantId, hash } from '@byok-sdk/kernel';
import {
  ByokCloudError,
  type ExtensionRowStore,
  type RowChange,
  type RowCheck,
  type RunStore,
  type Versioned,
  tellExtensionRow,
} from '@byok-sdk/store';
import { DEVICE_PLACES, DEVICE_ROW_AREAS } from '@byok-sdk/store/internal';
import {
  type AgentHomeProjectionCompletionRequest,
  type AgentHomeProjectionPayload,
  AgentHomeProjectionPayloadSchema,
  type AgentHomeProjectionReadback,
  type AgentRef,
  type TerminalAgentHomeProjection,
} from '@byok-sdk/wire';
import { FORGOTTEN, readRow, sameAgentRef, untilWritten } from './rows.js';

export const [HOMES] = DEVICE_ROW_AREAS;

interface HomeRecord {
  readonly request: AgentHomeProjectionPayload;
  readonly at: string;
  /** `lost`: it took the text, and a run began without it. */
  readonly completion?: { readonly outcome: AgentHomeProjectionCompletionRequest['outcome'] | 'lost'; readonly at: string };
  /**
   * A run went without a text that the device had taken, and no run has shown since that the device uses
   * one. A second time is no reason to send it again: each time costs a new session, and an old program
   * never says what its runs had.
   */
  readonly isDoubtful: boolean;
}

/** A home, and the check that the device was given nothing newer. */
export interface GivenHome {
  readonly home: Home;
  readonly check: RowCheck;
}

/** The text of one agent on one device, as the Host gave it last. */
export class Home {
  // The text belongs to the user, so it stays out of logs.
  readonly #record: HomeRecord;

  private constructor(readonly installation: InstallationId, record: HomeRecord) {
    this.#record = record;
  }

  /** @internal */
  static of(installation: InstallationId, record: HomeRecord): Home {
    return new Home(installation, record);
  }

  /** What a device was given for an agent with {@link Runs.giveHome}, or `null`. */
  static async load(store: ExtensionRowStore, tenant: TenantId, installation: InstallationId, agent: AgentId): Promise<GivenHome | null> {
    const key = keyOf(installation, agent);
    const stored = await loadHome(store, tenant, key);
    return stored === null ? null : given(installation, key, stored);
  }

  /** Whether a device can take this text. A product asks before it stores what the text is made of. */
  static fits(text: string): boolean {
    return AgentHomeProjectionPayloadSchema.shape.projection.safeParse(projectionOf(text)).success;
  }

  get agent(): AgentId {
    return this.#record.request.agentRef.agentId as AgentId;
  }

  get text(): string {
    return (this.#record.request.projection as ReturnType<typeof projectionOf>).persona;
  }

  /** What every offer of this agent names as its `profileRevision`. It grows with every text. */
  get revision(): bigint {
    return BigInt(this.#record.request.agentRef.profileRevision);
  }

  /** The device puts the text before every run of the agent from now on. */
  get isThere(): boolean {
    const outcome = this.#record.completion?.outcome;
    return outcome === 'applied' || outcome === 'idempotent';
  }

  /** When the device said that it does not take the text. */
  get refusedAt(): bigint | null {
    const { completion } = this.#record;
    return completion?.outcome === 'stale' || completion?.outcome === 'conflict' ? ms(completion.at) : null;
  }

  /** Since when the device owes an answer. */
  get waitsSince(): bigint | null {
    const { completion, at } = this.#record;
    return completion === undefined ? ms(at) : null;
  }

  /**
   * What the Host learns when a run completed, or `null` when that is nothing new. `check` came with this
   * home. `offered` is the agent that the offer named, and `had` is the `agentHomeProjection` of the
   * result: the text that the run had, as the device says. When the run went without this text, for
   * example because the device lost its files, the next {@link Runs.giveHome} sends it once more.
   */
  afterRun(check: RowCheck, offered: AgentRef, had: TerminalAgentHomeProjection | undefined, now: bigint): RowChange | null {
    const { agentRef: { profileRevision }, projectionHash } = this.#record.request;
    const isUsed = had?.profileRevision === profileRevision && had.projectionHash === projectionHash;
    // A home whose doubt stands or falls as before has nothing to learn.
    if (isUsed !== this.#record.isDoubtful || offered.profileRevision !== profileRevision || !this.isThere) return null;
    return change(this.installation, check.revision, {
      ...this.#record,
      isDoubtful: !isUsed,
      ...(isUsed ? {} : { completion: { outcome: 'lost', at: iso(now) } }),
    });
  }
}

const keyOf = (installation: InstallationId, agentId: string): string => JSON.stringify([installation, agentId]);
const projectionOf = (text: string) => ({ schemaVersion: 'bot-profile.v1', persona: text }) as const;
const iso = (now: bigint): string => new Date(Number(now)).toISOString();
const ms = (at: string): bigint => BigInt(Date.parse(at));

const given = (installation: InstallationId, key: string, { revision, value }: Versioned<HomeRecord>): GivenHome =>
  ({ home: Home.of(installation, value), check: { area: HOMES, key, revision } });

function change(installation: InstallationId, expected: number | null, record: HomeRecord): RowChange {
  return {
    area: HOMES,
    key: keyOf(installation, record.request.agentRef.agentId),
    expected,
    body: JSON.stringify(record),
    places: [{ index: DEVICE_PLACES, group: installation, at: 0n }],
  };
}

export async function loadHome(store: ExtensionRowStore, tenant: TenantId, key: string): Promise<Versioned<HomeRecord> | null> {
  const row = await readRow<HomeRecord>(store, tenant, HOMES, key);
  // The device was revoked. Another registration of its id starts again.
  return row === null || row.value === 'forgotten' ? null : { revision: row.revision, value: row.value };
}

/** Changes nothing while the device has this text or owes the answer about it. */
export function giveHome(
  store: RunStore,
  tenant: TenantId,
  installation: InstallationId,
  agent: AgentId,
  text: string,
  now: bigint,
  assertCapable: (request: AgentHomeProjectionPayload) => Promise<void>,
): Promise<GivenHome> {
  const key = keyOf(installation, agent);
  return untilWritten(async () => {
    const row = await readRow<HomeRecord>(store, tenant, HOMES, key);
    const stored = row === null || row.value === 'forgotten' ? null : { revision: row.revision, value: row.value };
    const before = stored === null ? null : given(installation, key, stored);
    if (before !== null && before.home.text === text && (before.home.isThere || before.home.waitsSince !== null)) return before;
    const last = before?.home.revision ?? 0n;
    const projection = projectionOf(text);
    const request = AgentHomeProjectionPayloadSchema.safeParse({
      requestId: crypto.randomUUID(),
      // Never behind the clock, so that a Host that lost its rows is not behind its device.
      agentRef: { agentId: agent, profileRevision: String(now > last ? now : last + 1n) },
      projectionHash: `sha256:${hash(projection)}`,
      projection,
    });
    if (!request.success) throw new ByokCloudError('coordination_input_invalid', 'No device takes this text for this agent.');
    await assertCapable(request.data);
    const value: HomeRecord = { request: request.data, at: iso(now), isDoubtful: stored?.value.isDoubtful ?? false };
    const expected = row?.revision ?? null;
    await tellExtensionRow(store, tenant, installation, change(installation, expected, value), { version: request.data.requestId });
    return given(installation, key, { revision: (expected ?? 0) + 1, value });
  });
}

/** Stores the first answer of the device, with the rows of `follow`. A replaced request is not found any more. */
export function completeHomeProjection(
  store: RunStore,
  tenant: TenantId,
  installation: InstallationId,
  receipt: AgentHomeProjectionCompletionRequest,
  now: bigint,
  follow: (home: Home) => Promise<readonly RowChange[]>,
): Promise<AgentHomeProjectionReadback> {
  return untilWritten(async () => {
    const stored = await loadHome(store, tenant, keyOf(installation, receipt.agentRef.agentId));
    if (stored === null || stored.value.request.requestId !== receipt.requestId || !sameAgentRef(stored.value.request.agentRef, receipt.agentRef)) {
      throw new ByokCloudError(
        'agent_home_projection_request_not_found',
        `Agent-home projection request ${receipt.requestId} was not found for this device.`,
      );
    }
    const { request, completion } = stored.value;
    if (receipt.projectionHash !== request.projectionHash) {
      throw new ByokCloudError(
        'agent_home_projection_receipt_mismatch',
        `Agent-home projection completion ${receipt.requestId} does not exactly match its desired fact.`,
      );
    }
    const readback = (completedAt: string): AgentHomeProjectionReadback => ({
      tenantId: tenant,
      deviceId: installation,
      requestId: request.requestId,
      agentRef: request.agentRef,
      projectionHash: request.projectionHash,
      status: receipt.outcome,
      completedAt,
    });
    if (completion !== undefined) {
      if (completion.outcome === receipt.outcome) return readback(completion.at);
      throw new ByokCloudError(
        'agent_home_projection_completion_conflict',
        `Agent-home projection request ${receipt.requestId} already has a different terminal completion.`,
      );
    }
    const at = iso(now);
    const record: HomeRecord = { ...stored.value, completion: { outcome: receipt.outcome, at } };
    const followed = await follow(Home.of(installation, record));
    await store.writeRows(tenant, { rows: [change(installation, stored.revision, record), ...followed] });
    return readback(at);
  });
}

/** Empties every row that hangs on a device. After an error, a repetition continues. */
export async function forgetDeviceRows(store: ExtensionRowStore, tenant: TenantId, installation: InstallationId): Promise<void> {
  for (const area of DEVICE_ROW_AREAS) {
    for (;;) {
      const [place] = await store.places(tenant, area, DEVICE_PLACES, installation, { limit: 1 });
      if (place === undefined) break;
      await untilWritten(async () => {
        const row = await store.loadRow(tenant, area, place.key);
        if (row === null) throw new Error(`Place ${area}/${place.key} has no row`);
        await store.writeRows(tenant, { rows: [{ area, key: place.key, expected: row.revision, body: FORGOTTEN }] });
      });
    }
  }
}
