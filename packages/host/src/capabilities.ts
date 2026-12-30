/**
 * What a Host says that it can do (ADR-010). A client reads the declaration, and never tries a route to find out
 * from its 404. The declaration also decides which routes `App` mounts, so the two cannot disagree.
 */
import { type CapabilityDeclaration } from '@byok-sdk/wire';
import { hasCapability, parseCapabilityDeclaration } from '@byok-sdk/wire/internal';
import { type BlobContentProxy, ByokCloudError, type CloudStores, type TruthCommitter, type TruthObjectDownloads } from '@byok-sdk/store';

/** Every capability that `App` knows how to serve. */
export const CLOUD_CAPABILITIES = {
  /** `GET /byok/events` long-poll receive (§8). */
  eventsLongPoll: 'events.longpoll',
  /** `POST /byok/messages` batched send (§8.2). */
  messagesBatch: 'messages.batch',
  /** The three bearer-authed blob routes: reserve/grant, explicit finalize, committed-only download (§7). */
  blobsPresigned: 'blobs.presigned',
  /**
   * The two presigned `/byok/blobs/:id/content` routes, where the Host carries the bytes itself. A Host with an
   * object storage has `blobs.presigned` without it.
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
   * The Host asks a device to prepare the input of a run (`Runs.prepareInput`). It mounts no route: the two routes with
   * which a device answers are always there, or a device could not finish a request that it already has.
   */
  inputPreparation: 'agent.input.preparation',
  /**
   * The Host checks who calls one of its tools (`App.verifyTaskAssertion`). It has the name of
   * `HOST_MCP_TASK_CONTEXT_CAPABILITY`, which a device declares, and §8.1 requires both. It mounts no route, and
   * only a Host that checks the assertions declares it (§8.2(1)).
   */
  hostMcpTaskContext: 'host-mcp-task-context',
  /**
   * The routes for the keys of members (#654): register a key, append to the chain and read it, put and read keys of
   * a scope, and read the pairing MAC of a client.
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
  /** Off without it: a Host needs a store that commits records and their quota together. */
  readonly includeTruthRecords?: boolean;
  /** Off without it: nothing here can see that the Host checks the assertions (§8.2(1)). */
  readonly includeHostMcpTaskContext?: boolean;
  /** Off without it: the stores need an `e2eeMember`. */
  readonly includeE2eeMember?: boolean;
}

/**
 * What `App` needs for a capability that not each Host has, by the name of its option. The declaration and the
 * options agree in both directions (#1096), see {@link assertDeclarationMatchesPorts}.
 */
export const CAPABILITY_PORTS = {
  [CLOUD_CAPABILITIES.blobsContentProxy]: ['blobContentProxy'],
  [CLOUD_CAPABILITIES.truthRecords]: ['truthCommitter', 'truthObjectDownloads'],
  [CLOUD_CAPABILITIES.e2eeMember]: ['stores.e2eeMember'],
} as const satisfies Partial<Record<CloudCapability, readonly string[]>>;

/** The name of one capability port in {@link CAPABILITY_PORTS}. */
export type CapabilityPortName = (typeof CAPABILITY_PORTS)[keyof typeof CAPABILITY_PORTS][number];

/** The options of `App` that a capability can need. */
export interface CapabilityPorts {
  readonly blobContentProxy?: BlobContentProxy;
  readonly truthCommitter?: TruthCommitter;
  readonly truthObjectDownloads?: TruthObjectDownloads;
  readonly stores?: Pick<CloudStores, 'e2eeMember'>;
}

function capabilityPort(ports: CapabilityPorts, name: CapabilityPortName): unknown {
  return name === 'stores.e2eeMember' ? ports.stores?.e2eeMember : ports[name];
}

/** Whether every port `capability` is bound to is present. */
function portsServe(ports: CapabilityPorts, capability: keyof typeof CAPABILITY_PORTS): boolean {
  return CAPABILITY_PORTS[capability].every((port) => capabilityPort(ports, port) !== undefined);
}

/** What a Host with these options can do. The check of task assertions is in it only when the caller says so. */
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

/** Every capability that needs nothing of its own, and the ones that `options` names. */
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
 * Refuses a Host that would promise a route that it does not have, or would leave an option without a route.
 * Clients read the declaration as it is, so nothing here makes it fit silently.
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
