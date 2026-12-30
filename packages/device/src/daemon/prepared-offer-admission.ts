import type { AgentRef, InputPreparationOfferBinding, TerminalProjectionSelection } from '@byok-sdk/wire';
import type { PreparedAgentMemoryMode, PreparedOfferDeclineCode } from '@byok-sdk/wire/internal';
import { type InputPreparationRuntimeIdentityV1 } from '@byok-sdk/runtime';
import {
  inputPreparationDigest,
  inputPreparationRuntimeIdentityString,
  preparedToolBindingDigest,
} from '@byok-sdk/runtime/internal';
import type { RuntimePreparedLaunchV1 } from '@byok-sdk/runtime';
import type { McpToolsetServerObservation } from '@byok-sdk/runtime';
import { fingerprintPreparedToolSurface } from './prepared-tool-surface.js';
import type { InputPreparationRecord } from './input-preparation-store.js';
import { inputPreparationReadinessReasons } from './input-preparation-service.js';
import type { PreparedAgentMemoryState } from '@byok-sdk/runtime';

/**
 * The item-by-item comparison one prepared `task.offer` must survive before a
 * single byte is claimed or dispatched.
 *
 * WHY item by item, rather than one digest over everything: a prepared
 * Execution that is refused has to say WHAT differed. "the observation digest
 * differs" is true of a rotated policy revision, a re-published toolset, a
 * replaced server binary and a schema change alike, and an operator holding
 * that sentence has learned nothing they can act on. So every fact that has its
 * own durable counterpart is compared as itself, in order from most specific to
 * least, and each difference carries its own reason.
 *
 * WHAT the durable record can and cannot answer, stated plainly because it
 * decides the shape of this file:
 *
 * - The binding answers device, Agent, profile revision, policy revision,
 *   runtime identity and request digest DIRECTLY. Those are
 *   compared as values.
 * - The artifact summary answers the envelope digest, the counted tool names
 *   and the two surface digests.
 * - Nothing durable carries the toolset definition revisions or the observed
 *   schemas as values — they exist only inside `toolBindingDigest` and
 *   `observationDigest`. So the definition revisions are compared through
 *   `toolBindingDigest`, and the schemas through `observationDigest`.
 *
 * WHERE the live values come from: this daemon's OWN admission of this offer —
 * the servers it projected and the `tools/list` observation its admission
 * probe took. Nothing is re-probed here.
 *
 * The live surface digests are produced by
 * {@link fingerprintPreparedToolSurface} and {@link preparedToolBindingDigest} —
 * the SAME functions the preparation path computed the recorded ones with. A
 * launch-side reimplementation would be a second definition of the counted
 * manifest, and the two could drift for a whole release without anything
 * noticing, which is precisely what these digests exist to catch.
 */

/**
 * One way a prepared offer is refused: its `task.decline` code (protocol
 * `PREPARED_OFFER_DECLINE_CODES`). All of them are terminal for this offer:
 * re-offering the same reference against the same device state reaches the
 * same answer, and a prepared failure never permits sending a DIFFERENT input
 * under the same accounting.
 */
export interface PreparedOfferDecline {
  readonly ok: false;
  readonly code: PreparedOfferDeclineCode;
  /** A stable, operator-actionable sentence naming the item that differed. */
  readonly detail: string;
}

export interface PreparedOfferAdmission {
  readonly ok: true;
  /**
   * Everything the prepared start variant needs, assembled from the record's
   * own binding and artifact summary. It is NOT produced here as a commitment:
   * the caller seals, pins and claims first, and only then hands this to the
   * adapter.
   */
  readonly launch: RuntimePreparedLaunchV1;
}

export type PreparedOfferAdmissionResult = PreparedOfferAdmission | PreparedOfferDecline;

/** One projected MCP toolset server, exactly as this task resolved it. */
export interface PreparedOfferServerProjection {
  readonly serverName: string;
  readonly toolsetId: string;
  readonly command: string;
  readonly args: readonly string[];
}

export interface PreparedOfferAdmissionInput {
  readonly terminalProjection?: TerminalProjectionSelection;
  /** The durable record this offer names, already looked up by reference. */
  readonly record: InputPreparationRecord;
  /** The absolute path of the record's retained artifact (`InputPreparationStore.artifactPathOf`). */
  readonly artifactPath: string;
  /** What the Host re-presented on the wire. Never authority; only ever compared. */
  readonly offered: InputPreparationOfferBinding;
  readonly agentRef: AgentRef;
  readonly deviceId: string;
  /** The operator's limits-policy revision in force on this daemon right now. */
  readonly policyRevision: string;
  /** The VERIFIED installed runtime/compiler identity this daemon would compile with today. */
  readonly runtime: InputPreparationRuntimeIdentityV1;
  /** The exact SDK memory selection re-presented by this prepared offer. */
  readonly offeredAgentMemory: PreparedAgentMemoryMode;
  /** The current descriptor observation; null only for `none`. */
  readonly memory: PreparedAgentMemoryState | null;
  /** The live `tools/list` answer this task's own admission probe took. */
  readonly observation: Readonly<Record<string, McpToolsetServerObservation>> | undefined;
  /** The projected servers, as this task resolved them from its registry. */
  readonly servers: readonly PreparedOfferServerProjection[];
  /** `toolsetId` -> definition revision, from the same registry read. */
  readonly toolsetDefinitionRevisions: Readonly<Record<string, string>>;
  readonly nowMs: number;
}

function decline(code: PreparedOfferDeclineCode, detail: string): PreparedOfferDecline {
  return Object.freeze({ ok: false as const, code, detail });
}

/** Byte order, so a name comparison does not depend on the host locale. */
function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function quoted(values: readonly string[]): string {
  return values.map((value) => JSON.stringify(value)).join(', ');
}

/**
 * Compare one already-counted preparation record against the Execution this
 * device is about to admit, item by item.
 *
 * Returns the prepared launch on equality. It does NOT seal, pin, claim or
 * start: this function decides whether those are allowed to happen, and keeping
 * it side-effect-free is what lets a losing runner in a race call it and then
 * dispatch nothing.
 */
export async function admitPreparedOffer(
  input: PreparedOfferAdmissionInput,
): Promise<PreparedOfferAdmissionResult> {
  const { record } = input;

  // --- readiness --------------------------------------------------------
  // Asked first, and through the SAME derivation a receipt answers with: a
  // record that is not ready is not ready for an Execution either, and a second
  // opinion about readiness here is how a device comes to admit something its
  // own receipt called unready.
  const reasons = inputPreparationReadinessReasons(record, input.nowMs);
  if (reasons.length > 0) {
    return decline(
      'preparation_not_ready',
      `the named preparation is not ready to admit an Execution: ${reasons.join(', ')}`,
    );
  }
  const summary = record.artifact;
  if (summary === undefined) {
    // Unreachable while `inputPreparationReadinessReasons` reports `not_prepared`
    // for a record with no artifact; kept because the launch below dereferences
    // it, and a fail-closed branch is cheaper than a future refactor's crash.
    return decline('preparation_not_ready', 'the named preparation retains no artifact summary');
  }

  // --- identity, as values the binding carries directly -----------------
  const binding = record.binding;
  if (binding.deviceId !== input.deviceId) {
    return decline(
      'preparation_device_mismatch',
      `the named preparation was counted for device ${JSON.stringify(binding.deviceId)}, not this one`,
    );
  }
  if (binding.agentRef !== input.agentRef.agentId) {
    return decline(
      'preparation_agent_mismatch',
      `the named preparation was counted for Agent ${JSON.stringify(binding.agentRef)},`
      + ` and this offer is for ${JSON.stringify(input.agentRef.agentId)}`,
    );
  }
  if (binding.profileRevision !== input.agentRef.profileRevision) {
    return decline(
      'preparation_profile_revision_mismatch',
      `the named preparation was counted under profile revision ${JSON.stringify(binding.profileRevision)},`
      + ` and this offer presents ${JSON.stringify(input.agentRef.profileRevision)}`,
    );
  }
  if (binding.policyRevision !== input.policyRevision) {
    return decline(
      'preparation_policy_revision_mismatch',
      `the named preparation was counted under limits-policy revision ${JSON.stringify(binding.policyRevision)},`
      + ` and ${JSON.stringify(input.policyRevision)} is in force on this device`,
    );
  }
  if (binding.requestDigest !== input.offered.requestDigest || record.requestDigest !== input.offered.requestDigest) {
    return decline(
      'preparation_request_digest_mismatch',
      'this offer re-presents a request digest the named preparation does not carry',
    );
  }
  if (input.offered.artifactDigest !== undefined && summary.envelopeDigest !== input.offered.artifactDigest) {
    return decline(
      'preparation_artifact_digest_mismatch',
      'this offer re-presents an envelope digest the named preparation does not carry',
    );
  }
  if (binding.agentMemory !== input.offeredAgentMemory
    || (binding.agentMemory === 'none' ? input.memory !== null : input.memory === null)) {
    return decline(
      'agent_memory_mismatch',
      'the prepared Agent memory selection or its sealed descriptor state differs from the named preparation',
    );
  }
  if (inputPreparationDigest(binding.terminalProjection ?? null) !== inputPreparationDigest(input.terminalProjection ?? null)) {
    return decline('preparation_result_schema_mismatch', 'the offered result selection differs from the schema and contract frozen by this preparation');
  }
  const runtimeIdentity = inputPreparationRuntimeIdentityString(input.runtime);
  if (inputPreparationDigest(binding.runtime) !== inputPreparationDigest(input.runtime)) {
    return decline(
      'preparation_runtime_identity_mismatch',
      `the named preparation was compiled against ${JSON.stringify(inputPreparationRuntimeIdentityString(binding.runtime))},`
      + ` and this device has ${JSON.stringify(runtimeIdentity)} installed`,
    );
  }

  if (input.observation === undefined) {
    return decline(
      'preparation_tool_set_mismatch',
      'this task projected no observed MCP toolset servers, and the named preparation counted a manifest of them',
    );
  }

  // --- the concrete tool set --------------------------------------------
  const fingerprinted = await fingerprintPreparedToolSurface({
    agentMemory: binding.agentMemory,
    terminalProjection: binding.terminalProjection,
    memory: input.memory,
    observation: input.observation,
    runtimeIdentity,
    toolsetDefinitionRevisions: input.toolsetDefinitionRevisions,
  });
  if (!fingerprinted.ok) {
    return decline(
      'preparation_tool_surface_unfingerprintable',
      `this task's own tool surface could not be fingerprinted (${fingerprinted.detail}): ${fingerprinted.message}`,
    );
  }
  const live = fingerprinted.fingerprint;

  // Names first, by name, because a decline can then say WHICH tool appeared or
  // vanished.
  const countedNames = [...summary.toolNames].sort(compareNames);
  const liveNames = [...live.toolNames];
  if (countedNames.length !== liveNames.length || countedNames.some((name, index) => name !== liveNames[index])) {
    const added = liveNames.filter((name) => !countedNames.includes(name));
    const missing = countedNames.filter((name) => !liveNames.includes(name));
    return decline(
      'preparation_tool_set_mismatch',
      'this task registers a different model-visible tool set than the named preparation counted'
      + `${added.length === 0 ? '' : `; not counted: ${quoted(added)}`}`
      + `${missing.length === 0 ? '' : `; counted but absent: ${quoted(missing)}`}`,
    );
  }

  // The toolset definition revisions and the argv — the facts that need no
  // spawn, in the digest that was frozen over them.
  const liveToolBindingDigest = preparedToolBindingDigest({
    agentMemory: binding.agentMemory,
    toolsetDefinitionRevisions: input.toolsetDefinitionRevisions,
    servers: [...input.servers]
      .sort((left, right) => compareNames(left.serverName, right.serverName))
      .map((entry) => ({
        serverName: entry.serverName,
        toolsetId: entry.toolsetId,
        command: entry.command,
        args: [...entry.args],
      })),
  });
  if (liveToolBindingDigest !== summary.toolBindingDigest) {
    return decline(
      'preparation_tool_binding_digest_mismatch',
      'the toolset definition revisions or server argv this task resolved are not the ones the named'
      + ' preparation bound',
    );
  }

  // Everything that took a spawn to learn: the schemas the servers published
  // and the executor fingerprints over them.
  if (live.observationDigest !== summary.observationDigest) {
    return decline(
      'preparation_observation_digest_mismatch',
      'the schemas this task observed are not the ones the named preparation counted',
    );
  }

  return Object.freeze({
    ok: true as const,
    launch: Object.freeze({
      reference: Object.freeze({
        scopeId: record.key.scopeId,
        agentRef: record.key.agentRef,
        requestId: record.key.requestId,
        recordId: record.recordId,
      }),
      artifactPath: input.artifactPath,
      expected: Object.freeze({
        envelopeDigest: summary.envelopeDigest,
        toolManifestDigest: summary.toolManifestDigest,
        // From the durable record, never from the envelope on disk: the native
        // contract is explicit that a value read out of the envelope can never
        // serve as its own expectation.
        model: record.model,
        binding: Object.freeze({
          inputIdentity: `${binding.source.revision}:${binding.source.digest}`,
          runtimeIdentity: inputPreparationRuntimeIdentityString(binding.runtime),
          policyIdentity: binding.policyRevision,
          profileRevision: binding.profileRevision,
        }),
      }),
      agentMemory: binding.agentMemory,
      ...(binding.terminalProjection === undefined ? {} : { terminalProjection: binding.terminalProjection }),
      memory: input.memory,
      toolBindingDigest: summary.toolBindingDigest,
      observationDigest: summary.observationDigest,
      toolsetDefinitionRevisions: input.toolsetDefinitionRevisions,
    }),
  });
}
