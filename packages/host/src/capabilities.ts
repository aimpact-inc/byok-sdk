/**
 * The hosted capability declaration (ADR-010).
 *
 * A client learns what a deployment supports by READING a declaration, never
 * by probing an endpoint and interpreting 404/405/501. `@byok-sdk/core` owns the
 * declaration shape and the `hasCapability`/`assertCapability` enforcement
 * point; what lives here is the hosted vocabulary and the mapping from a
 * capability name to the routes that provide it.
 *
 * `GET /byok/capabilities` is a hosted-only route: it is not part of the
 * frozen device wire contract, `@byok-sdk/protocol` is untouched by it, and the
 * daemon does not consume it yet (that lands in a later slice). What it
 * already does here is drive route selection — a deployment that does not
 * declare `blobs.presigned` does not mount the grant routes at all, and one
 * that does not declare `blobs.contentproxy` does not mount the two `/content`
 * routes, so the declaration and the surface cannot disagree.
 */
import { type CapabilityDeclaration } from '@byok-sdk/wire';
import { hasCapability, parseCapabilityDeclaration } from '@byok-sdk/wire/internal';
import type { ByokCloudOptions } from './cloud.js';
import { ByokCloudError, type CloudStores } from '@byok-sdk/store';

/** The hosted capability vocabulary this package knows how to serve. */
export const CLOUD_CAPABILITIES = {
  /** `GET /byok/events` long-poll receive (§8). */
  eventsLongPoll: 'events.longpoll',
  /** `POST /byok/messages` batched send (§8.2). */
  messagesBatch: 'messages.batch',
  /** The three bearer-authed blob routes: reserve/grant, explicit finalize, committed-only download (§7). */
  blobsPresigned: 'blobs.presigned',
  /**
   * The two presigned `/byok/blobs/:id/content` routes — cloud carrying the
   * bytes itself.
   *
   * Split out of `blobs.presigned` because it was one capability describing two
   * separable facts. A composition whose bytes live in object storage mints
   * grants (`blobs.presigned`) but has no byte-proxy path at all, and saying so
   * by declaration is ADR-010's whole posture: a client reads what a deployment
   * serves, it never probes a `/content` route and interprets the status code.
   *
   * Spelled all-lowercase because core's declaration schema pins capability
   * names to `/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/` — the same reason the sibling
   * above reads `events.longpoll` and not `events.longPoll`.
   */
  blobsContentProxy: 'blobs.contentproxy',
  /** Board list/claim/unclaim/status routes. Polling is first-class under this declaration. */
  boardCoordination: 'board.coordination',
  /** Additional SSE transport for the same board read model. */
  boardSse: 'board.sse',
  /** Device-scoped five-level presence publication. */
  presenceHints: 'presence.hints',
  /** Bounded task activity batch publication. */
  activityTail: 'activity.tail',
  /** Request-bound device proof record manifest/read/write surface (S6). */
  truthRecords: 'truth.records',
  /**
   * Remote authenticated runtime input preparation (C07 G4): the host control
   * plane enqueues `agent.input.preparation` and the device discharges it
   * through the completion/status pair.
   *
   * Informational like `host-mcp-task-context`, not route-gating. Both routes
   * mount unconditionally (`cloud.ts`) because the completion route is the
   * DEVICE's only way to discharge a mailbox row this same deployment handed
   * it — withholding it would strand the device's redelivery cursor rather
   * than degrade a feature. For the same reason the completion route asserts
   * no DEVICE capability either: the device-level `agent-input-preparation-v9`
   * flag gates ADMISSION (`enqueueInputPreparation`) and nothing else, so an
   * unconfigured device is refused a row instead of being handed one whose
   * only honest answer — `input_preparation_unconfigured` — it could not then
   * record. What declaring THIS capability promises is that this deployment's
   * host side actually drives the lane, which is what a Host reads before
   * calling `enqueueInputPreparation` instead of probing.
   */
  inputPreparation: 'agent.input.preparation',
  /**
   * Contract §8.1's capability gate for task-scoped tool authority
   * (`byok-task-assertion-v1`), deployment-level channel.
   *
   * The SAME literal name `@byok-sdk/protocol`'s
   * `HOST_MCP_TASK_CONTEXT_CAPABILITY` carries on the device-level channel —
   * §8.1 requires both to be in place, and a name spelled differently in the
   * two would make "both" unverifiable.
   *
   * Unlike its siblings above this capability mounts no route in this package:
   * what a deployment promises by declaring it is that its host side actually
   * VERIFIES task assertions (`authenticateHostedTaskAssertion` plus the frozen
   * offer check that only the host can make). That is why it is default-off
   * below and not derivable from anything this package can inspect — §8.2(1):
   * the capability is declared only once it is completely implemented.
   */
  hostMcpTaskContext: 'host-mcp-task-context',
  /**
   * The E2EE member device routes (#654): register a member key bundle,
   * append and read the member chain, put and read scope key packages, and
   * read the relayed client pairing MAC. Composition-bound like
   * `truth.records`: declaring it without a `CloudStores.e2eeMember`, or
   * passing one without declaring it, is refused at construction.
   */
  e2eeMember: 'e2ee.member',
  /**
   * The member KEM epoch rules of #654 E5b-2 (owner batch §77a): v2 key
   * packages only, the per-member KEM floor from `rotate` entries, and the
   * paged own-package read with the scope head. Declared exactly when
   * `e2ee.member` is.
   */
  e2eeMemberKemEpoch: 'e2ee.member.kem-epoch',
} as const;

export type CloudCapability = (typeof CLOUD_CAPABILITIES)[keyof typeof CLOUD_CAPABILITIES];

export interface FullCapabilityDeclarationOptions {
  /**
   * Composition-bound capabilities require an explicit application authority.
   * `truth.records` is omitted by default because the embedded
   * composition cannot truthfully promise a cross-store atomic commit.
   */
  readonly includeTruthRecords?: boolean;
  /**
   * Contract §8.2(1): the task lane is declared only by a deployment whose host
   * side verifies task assertions end to end. There is nothing this package can
   * probe to decide that for an embedder, and guessing would declare a gate the
   * deployment does not hold — so it is off unless a composition says otherwise.
   */
  readonly includeHostMcpTaskContext?: boolean;
  /** `e2ee.member` is default-off: the composition's `CloudStores` must carry an `e2eeMember`. */
  readonly includeE2eeMember?: boolean;
}

/**
 * Each port-bound capability and the `createByokCloud` ports that serve it.
 * The declaration and the ports agree in both directions (#1096):
 * `createByokCloud` refuses a capability declared without all of its ports and
 * a port passed without its capability, and `capabilityDeclarationForPorts`
 * declares exactly the capabilities whose ports are all present.
 *
 * A port is a `createByokCloud` option, except `cloud.e2eeMember`: the E2EE
 * member store is a store of the composition, so the device directory that
 * retires its state and the routes that serve it read the same one (#2267).
 */
export const CAPABILITY_PORTS = {
  [CLOUD_CAPABILITIES.blobsContentProxy]: ['blobContentProxy'],
  [CLOUD_CAPABILITIES.truthRecords]: ['truthCommitter', 'truthObjectDownloads'],
  [CLOUD_CAPABILITIES.e2eeMember]: ['cloud.e2eeMember'],
} as const satisfies Partial<Record<CloudCapability, readonly (keyof ByokCloudOptions | 'cloud.e2eeMember')[]>>;

/** The name of one capability port in {@link CAPABILITY_PORTS}. */
export type CapabilityPortName = (typeof CAPABILITY_PORTS)[keyof typeof CAPABILITY_PORTS][number];

/** The `createByokCloud` inputs a port-bound capability is bound to. */
export type CapabilityPorts = Pick<ByokCloudOptions, Exclude<CapabilityPortName, 'cloud.e2eeMember'>> & {
  readonly cloud?: Pick<CloudStores, 'e2eeMember'>;
};

/** The port `name` in `ports`, `undefined` when absent. */
export function capabilityPort(ports: CapabilityPorts, name: CapabilityPortName): unknown {
  return name === 'cloud.e2eeMember' ? ports.cloud?.e2eeMember : ports[name];
}

/** Whether every port `capability` is bound to is present. */
function portsServe(ports: CapabilityPorts, capability: keyof typeof CAPABILITY_PORTS): boolean {
  return CAPABILITY_PORTS[capability].every((port) => capabilityPort(ports, port) !== undefined);
}

/**
 * The declaration a composition's ports back: every standard capability, each
 * port-bound capability exactly when all of its ports are present, and
 * `host-mcp-task-context` only when the composition explicitly opts in via
 * `options.includeHostMcpTaskContext` (§8.2(1): no cloud port alone proves
 * the host verifies task assertions end to end).
 */
export function capabilityDeclarationForPorts(
  ports: CapabilityPorts,
  version = 1,
  options: Pick<FullCapabilityDeclarationOptions, 'includeHostMcpTaskContext'> = {},
): CapabilityDeclaration {
  const full = fullCapabilityDeclaration(version, {
    includeTruthRecords: portsServe(ports, CLOUD_CAPABILITIES.truthRecords),
    includeE2eeMember: portsServe(ports, CLOUD_CAPABILITIES.e2eeMember),
    ...(options.includeHostMcpTaskContext === true ? { includeHostMcpTaskContext: true } : {}),
  });
  return portsServe(ports, CLOUD_CAPABILITIES.blobsContentProxy)
    ? full
    : { ...full, capabilities: full.capabilities.filter((capability) => capability !== CLOUD_CAPABILITIES.blobsContentProxy) };
}

/** Every capability the standard composition can serve, plus explicitly wired composition-bound ones. */
export function fullCapabilityDeclaration(
  version = 1,
  options: FullCapabilityDeclarationOptions = {},
): CapabilityDeclaration {
  return {
    schema: 'byok-capabilities-v1',
    version,
    capabilities: Object.values(CLOUD_CAPABILITIES).filter((capability) => {
      if (capability === CLOUD_CAPABILITIES.truthRecords) return options.includeTruthRecords === true;
      if (capability === CLOUD_CAPABILITIES.hostMcpTaskContext) {
        return options.includeHostMcpTaskContext === true;
      }
      if (capability === CLOUD_CAPABILITIES.e2eeMember || capability === CLOUD_CAPABILITIES.e2eeMemberKemEpoch) {
        return options.includeE2eeMember === true;
      }
      return true;
    }),
  };
}

export function declares(declaration: CapabilityDeclaration, capability: CloudCapability): boolean {
  return hasCapability(declaration, capability);
}

/**
 * Fail closed when the declaration and this composition's ports disagree, in
 * either direction (#1096).
 *
 * Route mounting alone cannot enforce this: `GET /byok/capabilities` serves the
 * declaration verbatim and is mounted unconditionally, so a deployment that
 * declares `blobs.contentproxy` without a proxy publishes the capability and
 * 404s both routes. Refusing at construction is the only placement where the
 * deployment cannot exist in that state — the alternative, sanitizing the
 * declaration down to what got mounted, would make the running surface a second
 * authority over what the host said it was deploying. A port passed without its
 * capability is refused for the same reason seen from the other side: it would
 * never be mounted, so the host would wire a store and then see 404s.
 */
export function assertDeclarationMatchesPorts(declaration: CapabilityDeclaration, ports: CapabilityPorts): void {
  if (
    declares(declaration, CLOUD_CAPABILITIES.boardSse) &&
    !declares(declaration, CLOUD_CAPABILITIES.boardCoordination)
  ) {
    throw new ByokCloudError(
      'capability_over_declared',
      `${CLOUD_CAPABILITIES.boardSse} requires ${CLOUD_CAPABILITIES.boardCoordination}; without polling, reconciliation and declared fallback cannot be served.`,
    );
  }
  const undeclared: string[] = [];
  for (const [capability, names] of Object.entries(CAPABILITY_PORTS) as [CloudCapability, readonly CapabilityPortName[]][]) {
    if (declares(declaration, capability)) {
      const missing = names.filter((name) => capabilityPort(ports, name) === undefined);
      if (missing.length > 0) {
        throw new ByokCloudError(
          'capability_over_declared',
          `This deployment declares ${capability} but was given no ${missing.join(' or ')}, so its routes would be published and unserved.`,
        );
      }
    } else {
      for (const name of names) if (capabilityPort(ports, name) !== undefined) undeclared.push(`${name} (${capability})`);
    }
  }
  if (undeclared.length > 0) {
    throw new ByokCloudError(
      'capability_port_undeclared',
      `This deployment was given ${undeclared.join(', ')} without declaring the capability; declare it or stop passing the port.`,
    );
  }
}

export function parseDeclaration(declaration: CapabilityDeclaration): CapabilityDeclaration {
  try {
    return parseCapabilityDeclaration(declaration);
  } catch (cause) {
    throw new ByokCloudError(
      'capability_declaration_invalid',
      'The capability declaration this deployment was configured with is not a valid ADR-010 declaration.',
      { cause },
    );
  }
}
