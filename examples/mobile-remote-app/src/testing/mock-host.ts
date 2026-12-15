import {
  createHostDirectChannelSession,
  encodeQrPairingPayload,
  generateHostStaticKeyRecord,
  generatePairingSecret,
  openHostStaticKeys,
  redeemPairingRequest,
  type HostDirectChannelSession,
  type HostStaticKeys,
} from "@byok-sdk/core/direct-channel";
import {
  MOBILE_REMOTE_PAIR_PATH,
  MOBILE_REMOTE_WS_PATH,
  type MobileEventPushFrame,
  type MobileRpcReplyFrame,
  type MobileRpcRequestFrame,
  type PhoneBoardView,
  type PhoneCallResult,
  type PhoneMethodResult,
  type PhoneRemoteMethod,
  type PhoneReportRead,
  type PhoneThreadView,
  type RemoteBridgeEvent,
} from "@byok-sdk/example-desktop-bot-app/phone-contract";
import type { DirectSocket, DirectSocketFactory, FetchLike } from "../transport/client.ts";
import type { ActivityCardItem } from "../state/store.ts";

export const MOCK_HOST_URL = "https://mock-host.invalid";

export interface WireTestEnvelope {
  readonly kind: "text" | "binary";
  readonly payload: string;
}

export interface RecordedRpcCall {
  readonly method: string;
  readonly params: unknown;
}

export interface DropRpcRule {
  readonly method: string;
  readonly commitFirst: boolean;
}

export interface MockHostState {
  deviceName: string;
  activityCards: ActivityCardItem[];
  board: PhoneBoardView;
  threads: Record<string, PhoneThreadView>;
  reports: Record<string, PhoneReportRead>;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function createDefaultMockHostState(): MockHostState {
  const mainThread: PhoneThreadView = {
    botId: "bot-alpha",
    threadId: "thread-main",
    thread: {
      id: "thread-main",
      botId: "bot-alpha",
      origin: "main",
      title: "Morning Brief",
      state: "open",
      status: "needs_you",
      at: 1_765_500_000_000,
      unread: true,
      reason: {
        kind: "card",
        cardId: "card-1",
        summary: "Publish alert webhook",
        undoability: "not-undoable",
      },
      approvals: [
        {
          taskId: "task-1",
          approvalId: "appr-1",
          undoability: "unknown",
          summary: "Run portfolio summary script",
        },
      ],
    },
    items: [
      {
        kind: "input",
        key: "i1",
        text: "Prepare today's brief",
        at: 1_765_500_000_000,
        folded: false,
        forwardable: true,
        reactions: [],
      },
      {
        kind: "reply",
        key: "m1",
        text: "Draft ready. Waiting on one tool approval and one question.",
        at: 1_765_500_005_000,
        folded: false,
        forwardable: true,
      },
      {
        kind: "report",
        key: "r1",
        rev: 7,
        title: "Daily Desk Report",
        layout: "report",
        subjects: ["AAPL", "MSFT"],
        envelope: {
          itemId: "r1",
          presentation: "report",
          rev: 7,
          digest: "d7",
          blockCount: 3,
          readyBlockCount: 2,
          degradedBlockCount: 1,
          asOf: "2026-12-12",
        },
        folded: false,
      },
      {
        kind: "question",
        key: "qq1",
        id: "q1",
        question: {
          question: "Include extended hours?",
          answerKind: "single_choice",
          options: [
            { id: "yes", label: "Yes, include" },
            { id: "no", label: "Regular only" },
          ],
          recommended: "yes",
          undoable: true,
        },
      },
      {
        kind: "card",
        key: "kc1",
        id: "card-1",
        folded: false,
        subject: { kind: "secret", name: "ALERT_WEBHOOK" },
        undoability: "not-undoable",
        summary: "Publish alert webhook",
        phase: "pending",
        expiresAt: 1_799_000_000_000,
      },
    ],
    artifacts: ["r1"],
    cancellable: [],
    forwardTargets: [],
  };

  const activityCards: ActivityCardItem[] = [
    {
      taskId: "task-1",
      botId: "bot-alpha",
      turnId: "turn-1",
      startedAt: 1_765_500_001_000,
      timeline: null,
      approvals: {
        taskId: "task-1",
        dropped: 0,
        items: [
          {
            kind: "approval",
            approvalId: "appr-1",
            lifecycle: "approval-requested",
            status: "pending",
            correlation: "unpaired-request",
            firstRevision: 1,
            sourceRevisions: [1],
            sourceEnvelopeIds: ["env-1"],
            summary: "Run portfolio summary script",
          },
        ],
      },
      summary: {
        tools: 1,
        failures: 0,
        pendingApprovals: 1,
      },
    },
  ];

  const board: PhoneBoardView = {
    bots: [
      {
        id: "bot-alpha",
        name: "Desk Analyst",
        role: "Market briefing",
        persona: "Concise.",
        model: "claude",
        archived: false,
        state: "waiting",
        pendingApprovals: 1,
        mainThreadId: "thread-main",
        last: {
          kind: "reply",
          at: 1_765_500_005_000,
          text: "Waiting on one tool approval",
        },
      },
    ],
    roles: [],
    models: [],
    providerLabels: [],
    groups: [
      {
        status: "needs_you",
        total: 1,
        threads: [mainThread.thread],
      },
    ],
    needsYou: 1,
    topicNeedsYou: [],
    busy: false,
    deviceName: "Kito Mac Studio",
  };

  const reports: Record<string, PhoneReportRead> = {
    "bot-alpha:r1": {
      rev: 7,
      summary: {
        blockCount: 3,
        readyBlockCount: 2,
        degradedBlockCount: 1,
        asOf: "2026-12-12",
      },
      items: [
        { ref: "macro_summary@a1b2c3" },
        { ref: "positions_table@d4e5f6" },
        { ref: "risk_flags@789abc" },
      ],
    },
  };

  return {
    deviceName: "Kito Mac Studio",
    activityCards,
    board,
    threads: { "bot-alpha:thread-main": mainThread },
    reports,
  };
}

export interface TestRouteRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body?: string | null;
}

export interface TestRouteResponse {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly delay?: number;
  readonly error?: string;
}

export interface MockHostController {
  readonly hostUrl: string;
  readonly hostKeys: HostStaticKeys;
  readonly state: MockHostState;
  readonly rpcCalls: RecordedRpcCall[];
  readonly pairRequests: number[];
  qrPayload(): Promise<string>;
  rpcCount(method: string): number;
  /** Registers a paired phone directly (bypassing QR) for focused test setup. */
  registerPhone(phoneId: string, signPublicKey: Uint8Array): void;
  /** Marks a phone revoked so the Host issues a real signed `revocation_notice`. */
  revokePhone(phoneId: string): Promise<void>;
  /** Revokes every registered phone so UI tests can trigger Host-signed revocation on resume. */
  revokeAllPhones(): Promise<void>;
  /** Returns currently registered phone IDs. */
  registeredPhoneIds(): readonly string[];
  /** Sets HTTP status (401/403) returned by an unauthenticated edge/proxy on WS connect + probe. */
  setEdgeAuthStatus(status: 401 | 403 | null): void;
  /** Injects a forged/unauthenticated `revocation_notice` on next active frame to verify fail-closed. */
  setForgeInvalidRevocation(enabled: boolean): void;
  /** Delays replies to a specific RPC method (e.g. `activity.cards` for D7 case a). */
  setMethodDelay(method: string, delayMs: number): void;
  /** Simulates a connection drop after receiving an RPC (D7 case b, with or without Host commit). */
  dropNextRpc(rule: DropRpcRule | null): void;
  /** Returns `{ ok: false }` for the next call to `method` to exercise reconciliation failure recovery. */
  failNextRpc(method: string | null, message?: string): void;
  /** Runs `mutate()` and delivers a `{ kind: "changed" }` event BEFORE returning the next `method` reply. */
  injectChangedBeforeNextReply(method: string | null, mutate?: () => void): void;
  /** Simulates the desktop resolving an approval while the phone is backgrounded (D7 case a). */
  desktopResolveApproval(taskId: string, approvalId: string, decision: "approved" | "rejected"): void;
  /** Simulates the desktop deciding a confirmation card while backgrounded. */
  desktopDecideCard(cardId: string, phase: "succeeded" | "rejected"): void;
  /** Pushes a real encrypted `RemoteBridgeEvent` to active in-VM sockets. */
  pushEvent(event: RemoteBridgeEvent): Promise<void>;
  /** Creates an in-memory `DirectSocketFactory` + `FetchLike` pair for direct transport tests. */
  createInMemoryClientHooks(): { fetchFn: FetchLike; socketFactory: DirectSocketFactory };
  /** Builds `nsh/test` `open(..., { network })` routes for end-to-end headless & iOS simulator tests. */
  networkRoutes(): Record<string, (req: TestRouteRequest) => Promise<TestRouteResponse> | TestRouteResponse>;
}

/**
 * Full-crypto stateful mock Host backed by `@byok-sdk/core/direct-channel` (`redeemPairingRequest`,
 * `createHostDirectChannelSession`, real AEAD frames, real signed `revocation_notice`).
 */
export async function createMockHost(
  initialState: MockHostState = createDefaultMockHostState(),
  hostUrl: string = MOCK_HOST_URL,
): Promise<MockHostController> {
  const hostRecord = await generateHostStaticKeyRecord();
  const hostKeys = await openHostStaticKeys(hostRecord);
  let activeSecret = generatePairingSecret();
  let pairingActive = true;
  let edgeAuthStatus: 401 | 403 | null = null;
  let forgeInvalidRevocation = false;
  const methodDelays = new Map<string, number>();
  let nextDropRule: DropRpcRule | null = null;
  let nextFailRule: { method: string; message: string } | null = null;
  let nextInjectChangedRule: { method: string; mutate?: () => void } | null = null;

  const registeredPhones = new Map<string, Uint8Array>();
  const revokedPhones = new Map<string, { revokedAtMs: number; pubKey?: Uint8Array }>();
  const rpcCalls: RecordedRpcCall[] = [];
  const pairRequests: number[] = [];

  interface ActiveHostSession {
    readonly id: string;
    readonly dc: HostDirectChannelSession;
    readonly outbox: WireTestEnvelope[];
    phoneId: string | null;
    closed: boolean;
    closedCode?: number;
    closedReason?: string;
    liveDeliver?: (envelope: WireTestEnvelope) => void;
    liveClose?: (code: number, reason: string) => void;
  }

  const sessions = new Map<string, ActiveHostSession>();
  let sessionSeq = 0;

  function emitEnvelope(session: ActiveHostSession, envelope: WireTestEnvelope): void {
    if (session.liveDeliver) {
      session.liveDeliver(envelope);
    } else {
      session.outbox.push(envelope);
    }
  }

  function closeSession(session: ActiveHostSession, code: number, reason: string): void {
    if (session.closed) return;
    session.closed = true;
    session.closedCode = code;
    session.closedReason = reason;
    session.dc.close();
    session.liveClose?.(code, reason);
  }

  function applyApprovalDecision(taskId: string, approvalId: string, decision: "approved" | "rejected"): boolean {
    let found = false;
    initialState.activityCards = initialState.activityCards.map((card) => {
      if (card.taskId !== taskId || !card.approvals) return card;
      let changed = false;
      const items = card.approvals.items.map((item) => {
        if (item.approvalId !== approvalId) return item;
        found = true;
        if (item.status !== "pending") return item;
        changed = true;
        return {
          ...item,
          lifecycle: "approval-responded" as const,
          status: decision,
          decision: decision === "approved" ? ("approve" as const) : ("reject" as const),
          resolvedBy: "host" as const,
        };
      });
      if (!changed) return card;
      const pendingApprovals = items.filter((i) => i.status === "pending").length;
      return {
        ...card,
        approvals: { ...card.approvals, items },
        summary: { ...card.summary, pendingApprovals },
      };
    });
    return found;
  }

  function applyCardDecision(cardId: string, phase: "succeeded" | "rejected"): boolean {
    let found = false;
    for (const [key, thread] of Object.entries(initialState.threads)) {
      let threadChanged = false;
      const items = thread.items.map((item) => {
        if (item.kind !== "card" || item.id !== cardId) return item;
        found = true;
        threadChanged = true;
        return { ...item, phase, decidedAt: Date.now() };
      });
      if (!threadChanged) continue;
      let nextThreadSummary = thread.thread;
      if (thread.thread.reason?.kind === "card" && thread.thread.reason.cardId === cardId) {
        const { reason: _removed, ...restSummary } = thread.thread;
        nextThreadSummary = restSummary;
      }
      initialState.threads[key] = { ...thread, thread: nextThreadSummary, items };
      initialState.board = {
        ...initialState.board,
        groups: initialState.board.groups.map((group) => ({
          ...group,
          threads: group.threads.map((summary) =>
            summary.id === thread.threadId && summary.botId === thread.botId ? nextThreadSummary : summary,
          ),
        })),
      };
    }
    return found;
  }

  function executeRpc(
    method: PhoneRemoteMethod,
    params: unknown,
  ): { reply: PhoneCallResult; followUpEvents?: RemoteBridgeEvent[] } {
    rpcCalls.push({ method, params });

    switch (method) {
      case "status":
        return { reply: { ok: true, result: { state: "running", pid: 4242, activeWork: 0 } } };

      case "activity.cards":
        return { reply: { ok: true, result: initialState.activityCards } };

      case "activity.card": {
        const taskId = (params as { taskId?: string } | undefined)?.taskId;
        const found = initialState.activityCards.find((c) => c.taskId === taskId);
        if (!found) return { reply: { ok: false, code: "invalid_params", message: "Unknown taskId" } };
        return { reply: { ok: true, result: found } };
      }

      case "board.view": {
        const p = (params as { botId?: string | null; threadId?: string | null } | undefined) ?? {};
        const thread = p.botId && p.threadId ? initialState.threads[`${p.botId}:${p.threadId}`] : undefined;
        const result: PhoneBoardView = {
          ...initialState.board,
          ...(thread ? { thread } : {}),
        };
        return { reply: { ok: true, result } };
      }

      case "thread.markViewed": {
        const threadId = (params as { threadId?: string } | undefined)?.threadId;
        for (const [key, thread] of Object.entries(initialState.threads)) {
          if (thread.threadId === threadId && thread.thread.unread) {
            const { unread: _ignored, ...restThread } = thread.thread;
            initialState.threads[key] = { ...thread, thread: restThread };
          }
        }
        return { reply: { ok: true, result: null } };
      }

      case "thread.report": {
        const p = params as { botId: string; itemKey: string };
        const report = initialState.reports[`${p.botId}:${p.itemKey}`];
        if (!report) return { reply: { ok: false, code: "invalid_params", message: "Unknown report" } };
        return { reply: { ok: true, result: report } };
      }

      case "thread.open":
        return { reply: { ok: true, result: { threadId: "thread-new" } } };

      case "thread.send": {
        const p = params as { actionId: string; botId: string; threadId: string; text: string };
        const key = `${p.botId}:${p.threadId}`;
        const existing = initialState.threads[key];
        const turnId = `turn-${rpcCalls.length}`;
        if (existing) {
          initialState.threads[key] = {
            ...existing,
            items: [
              ...existing.items,
              {
                kind: "input",
                key: `i-${rpcCalls.length}`,
                text: p.text,
                at: Date.now(),
                folded: false,
                forwardable: true,
                reactions: [],
              },
              {
                kind: "working",
                key: `w-${turnId}`,
                turnId,
                draft: { text: `Working on: ${p.text}`, state: "open" },
              },
            ],
            cancellable: [turnId],
          };
        }
        return {
          reply: { ok: true, result: { turnId } },
          followUpEvents: [
            {
              kind: "draft",
              botId: p.botId,
              threadId: p.threadId,
              turnId,
              revision: 1,
              draft: { text: `Streaming: ${p.text}`, state: "open" },
            },
          ],
        };
      }

      case "thread.cancel": {
        const p = params as { turnId: string };
        for (const [key, thread] of Object.entries(initialState.threads)) {
          if (thread.cancellable.includes(p.turnId)) {
            initialState.threads[key] = {
              ...thread,
              items: [
                ...thread.items.filter((item) => !(item.kind === "working" && item.turnId === p.turnId)),
                {
                  kind: "ended",
                  key: `e-${p.turnId}`,
                  folded: false,
                  end: { turnId: p.turnId, conclusion: "cancelled" },
                },
              ],
              cancellable: thread.cancellable.filter((id) => id !== p.turnId),
            };
          }
        }
        return { reply: { ok: true, result: { turnId: p.turnId, result: "cancelled" } } };
      }

      case "activity.approve": {
        const p = params as { taskId: string; approvalId: string };
        const ok = applyApprovalDecision(p.taskId, p.approvalId, "approved");
        return { reply: ok ? { ok: true, result: null } : { ok: false, code: "invalid_params", message: "Stale approval" } };
      }

      case "activity.reject": {
        const p = params as { taskId: string; approvalId: string };
        const ok = applyApprovalDecision(p.taskId, p.approvalId, "rejected");
        return { reply: ok ? { ok: true, result: null } : { ok: false, code: "invalid_params", message: "Stale approval" } };
      }

      case "thread.decideCard": {
        const p = params as { cardId: string; decision: "confirmed" | "rejected" };
        const ok = applyCardDecision(p.cardId, p.decision === "confirmed" ? "succeeded" : "rejected");
        return { reply: ok ? { ok: true, result: null } : { ok: false, code: "invalid_params", message: "Card not pending" } };
      }

      case "thread.act": {
        const p = params as { botId: string; itemKey: string; action: string; actionKey: string; values: { answer?: string } };
        if (!p.itemKey.startsWith("q") || p.action !== "answer") {
          return {
            reply: {
              ok: false,
              code: "remote_method_forbidden",
              message: "Use the desktop app for this action.",
              setupHint: "desktop",
            },
          };
        }
        for (const [key, thread] of Object.entries(initialState.threads)) {
          if (thread.botId !== p.botId) continue;
          const items = thread.items.map((item) => {
            if (item.kind !== "question" || item.key !== p.itemKey) return item;
            return {
              ...item,
              answer: String(p.values?.answer ?? ""),
              answeredBy: "owner" as const,
              answeredAt: Date.now(),
            };
          });
          initialState.threads[key] = { ...thread, items };
        }
        return { reply: { ok: true, result: null } };
      }
      default: {
        const exhaustive: never = method;
        return { reply: { ok: false, code: "unknown_method", message: `Unknown method ${String(exhaustive)}` } };
      }
    }
  }

  async function handlePairHttp(rawBody: unknown): Promise<TestRouteResponse> {
    pairRequests.push(Date.now());
    if (edgeAuthStatus !== null) {
      return { status: edgeAuthStatus, body: "Edge auth required" };
    }
    if (!pairingActive) {
      return { status: 404, body: { error: "pairing_inactive" } };
    }
    const result = await redeemPairingRequest({
      request: rawBody,
      hostKeys,
      activeQr: {
        hostUrl,
        pairingSecret: new Uint8Array(activeSecret),
        expiresAtMs: Date.now() + 600_000,
      },
      hostMetadata: {
        productId: "byok-mobile-test",
        productName: "BYOK Desktop",
        deviceName: initialState.deviceName,
        releaseVersion: "0.53.0",
      },
      nowMs: Date.now(),
      commitPairing: async (commit) => {
        if (!pairingActive) return { ok: false, reason: "pairing_inactive" };
        if (revokedPhones.has(commit.phoneId)) return { ok: false, reason: "phone_revoked" };
        pairingActive = false;
        registeredPhones.set(commit.phoneId, new Uint8Array(commit.phoneSignPublicKey));
        return { ok: true, committedAtMs: Date.now() };
      },
    });
    if (!result.ok) {
      return { status: 403, body: { error: result.reason } };
    }
    return { status: 200, body: { confirmation: result.confirmation } };
  }

  function openHostSession(
    liveDeliver?: (envelope: WireTestEnvelope) => void,
    liveClose?: (code: number, reason: string) => void,
  ): ActiveHostSession {
    const id = `sess-${++sessionSeq}`;
    const dc = createHostDirectChannelSession({ hostKeys });
    const session: ActiveHostSession = {
      id,
      dc,
      outbox: [],
      phoneId: null,
      closed: false,
      liveDeliver,
      liveClose,
    };
    sessions.set(id, session);
    const challenge = dc.createChallenge(Date.now());
    emitEnvelope(session, { kind: "text", payload: JSON.stringify(challenge) });
    return session;
  }

  async function processClientEnvelope(
    session: ActiveHostSession,
    envelope: WireTestEnvelope,
  ): Promise<{ delayMs?: number }> {
    if (session.closed) return {};
    const dc = session.dc;

    if (dc.state === "awaiting_client_hello") {
      if (envelope.kind !== "text") {
        closeSession(session, 1002, "expected_text");
        return {};
      }
      const parsed = JSON.parse(envelope.payload) as unknown;
      const outcome = await dc.acceptClientHello({
        clientHello: parsed,
        nowMs: Date.now(),
        lookupPhone: async (phoneId) => {
          const rev = revokedPhones.get(phoneId);
          if (rev) {
            return {
              status: "revoked",
              revokedAtMs: rev.revokedAtMs,
              ...(rev.pubKey ? { phoneSignPublicKey: rev.pubKey } : {}),
            };
          }
          const pub = registeredPhones.get(phoneId);
          if (!pub) return { status: "unknown" };
          return { status: "active", phoneSignPublicKey: pub };
        },
      });
      if (!outcome.ok) {
        closeSession(session, 1008, "handshake_rejected");
        return {};
      }
      if (outcome.kind === "revocation_notice") {
        emitEnvelope(session, { kind: "text", payload: JSON.stringify(outcome.notice) });
        closeSession(session, 4403, "revoked");
        return {};
      }
      session.phoneId = outcome.phoneId;
      emitEnvelope(session, { kind: "text", payload: JSON.stringify(outcome.serverHello) });
      return {};
    }

    if (dc.state === "awaiting_client_confirm") {
      if (envelope.kind !== "text") {
        closeSession(session, 1002, "expected_text");
        return {};
      }
      const parsed = JSON.parse(envelope.payload) as unknown;
      const outcome = await dc.acceptClientConfirm({
        clientConfirm: parsed,
        registerAndCheckFence: async ({ phoneId }) => {
          const rev = revokedPhones.get(phoneId);
          if (rev) return { allowed: false, revokedAtMs: rev.revokedAtMs };
          if (!registeredPhones.has(phoneId)) return { allowed: false };
          return { allowed: true };
        },
      });
      if (!outcome.ok) {
        closeSession(session, 1008, "handshake_rejected");
        return {};
      }
      if (outcome.kind === "revocation_notice") {
        emitEnvelope(session, { kind: "text", payload: JSON.stringify(outcome.notice) });
        closeSession(session, 4403, "revoked");
        return {};
      }
      emitEnvelope(session, { kind: "text", payload: JSON.stringify(outcome.serverActivate) });
      return {};
    }

    if (dc.state !== "active" || envelope.kind !== "binary") {
      closeSession(session, 1002, "expected_binary");
      return {};
    }

    const bytes = base64ToBytes(envelope.payload);
    const req = await dc.openJson<MobileRpcRequestFrame>(bytes);
    if (forgeInvalidRevocation && session.phoneId && dc.sessionId) {
      forgeInvalidRevocation = false;
      emitEnvelope(session, {
        kind: "text",
        payload: JSON.stringify({
          type: "revocation_notice",
          v: 1,
          hostKeyId: hostKeys.hostKeyId,
          phoneId: session.phoneId,
          bindingKind: "session",
          sessionId: dc.sessionId,
          revokedAtMs: Date.now(),
          hostRevocationSig: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        }),
      });
      return {};
    }

    if (nextDropRule && nextDropRule.method === req.method) {
      const rule = nextDropRule;
      nextDropRule = null;
      if (rule.commitFirst) {
        executeRpc(req.method as PhoneRemoteMethod, req.params);
      } else {
        rpcCalls.push({ method: req.method, params: req.params });
      }
      closeSession(session, 1006, "connection_reset");
      return {};
    }

    const delayMs = methodDelays.get(req.method);
    if (nextFailRule && nextFailRule.method === req.method) {
      const fail = nextFailRule;
      nextFailRule = null;
      rpcCalls.push({ method: req.method, params: req.params });
      const failFrame: MobileRpcReplyFrame = {
        kind: "rpc_result",
        id: req.id,
        method: req.method,
        result: { ok: false, code: "invalid_params", message: fail.message },
      };
      const sealedFail = await dc.sealJson(failFrame);
      emitEnvelope(session, { kind: "binary", payload: bytesToBase64(sealedFail) });
      return delayMs === undefined ? {} : { delayMs };
    }

    if (nextInjectChangedRule && nextInjectChangedRule.method === req.method) {
      const rule = nextInjectChangedRule;
      nextInjectChangedRule = null;
      rule.mutate?.();
      const changedFrame: MobileEventPushFrame = { kind: "event", event: { kind: "changed", seq: Date.now() } };
      const sealedChanged = await dc.sealJson(changedFrame);
      emitEnvelope(session, { kind: "binary", payload: bytesToBase64(sealedChanged) });
    }

    const { reply, followUpEvents } = executeRpc(req.method as PhoneRemoteMethod, req.params);
    const replyFrame: MobileRpcReplyFrame = {
      kind: "rpc_result",
      id: req.id,
      method: req.method,
      result: reply,
    };
    const sealedReply = await dc.sealJson(replyFrame);
    emitEnvelope(session, { kind: "binary", payload: bytesToBase64(sealedReply) });

    if (followUpEvents) {
      for (const event of followUpEvents) {
        const pushFrame: MobileEventPushFrame = { kind: "event", event };
        const sealedPush = await dc.sealJson(pushFrame);
        emitEnvelope(session, { kind: "binary", payload: bytesToBase64(sealedPush) });
      }
    }

    return delayMs === undefined ? {} : { delayMs };
  }

  const controller: MockHostController = {
    hostUrl,
    hostKeys,
    state: initialState,
    rpcCalls,
    pairRequests,

    async qrPayload(): Promise<string> {
      activeSecret = generatePairingSecret();
      pairingActive = true;
      return encodeQrPairingPayload({
        hostUrl,
        hostSignPublicKey: hostKeys.signingPublicKey,
        hostKemPublicKey: hostKeys.kemPublicKey,
        pairingSecret: activeSecret,
      });
    },

    rpcCount(method: string): number {
      return rpcCalls.filter((call) => call.method === method).length;
    },

    registerPhone(phoneId: string, signPublicKey: Uint8Array): void {
      revokedPhones.delete(phoneId);
      registeredPhones.set(phoneId, new Uint8Array(signPublicKey));
    },

    async revokePhone(phoneId: string): Promise<void> {
      const pubKey = registeredPhones.get(phoneId);
      registeredPhones.delete(phoneId);
      const revokedAtMs = Date.now();
      revokedPhones.set(phoneId, { revokedAtMs, pubKey });
      for (const session of sessions.values()) {
        if (!session.closed && session.phoneId === phoneId) {
          if (session.dc.state === "active" || session.dc.state === "awaiting_client_confirm") {
            const notice = await session.dc.issueRevocationNotice(revokedAtMs);
            emitEnvelope(session, { kind: "text", payload: JSON.stringify(notice) });
          }
          closeSession(session, 4403, "revoked");
        }
      }
    },

    async revokeAllPhones(): Promise<void> {
      const ids = Array.from(registeredPhones.keys());
      for (const id of ids) {
        await controller.revokePhone(id);
      }
    },

    registeredPhoneIds(): readonly string[] {
      return Array.from(registeredPhones.keys());
    },

    setEdgeAuthStatus(status: 401 | 403 | null): void {
      edgeAuthStatus = status;
    },

    setForgeInvalidRevocation(enabled: boolean): void {
      forgeInvalidRevocation = enabled;
    },

    setMethodDelay(method: string, delayMs: number): void {
      if (delayMs <= 0) methodDelays.delete(method);
      else methodDelays.set(method, delayMs);
    },

    dropNextRpc(rule: DropRpcRule | null): void {
      nextDropRule = rule;
    },

    failNextRpc(method: string | null, message = "Host busy"): void {
      nextFailRule = method ? { method, message } : null;
    },

    injectChangedBeforeNextReply(method: string | null, mutate?: () => void): void {
      nextInjectChangedRule = method ? { method, mutate } : null;
    },

    desktopResolveApproval(taskId: string, approvalId: string, decision: "approved" | "rejected"): void {
      applyApprovalDecision(taskId, approvalId, decision);
    },

    desktopDecideCard(cardId: string, phase: "succeeded" | "rejected"): void {
      applyCardDecision(cardId, phase);
    },

    async pushEvent(event: RemoteBridgeEvent): Promise<void> {
      const frame: MobileEventPushFrame = { kind: "event", event };
      for (const session of sessions.values()) {
        if (!session.closed && session.dc.state === "active") {
          const sealed = await session.dc.sealJson(frame);
          emitEnvelope(session, { kind: "binary", payload: bytesToBase64(sealed) });
        }
      }
    },

    createInMemoryClientHooks(): { fetchFn: FetchLike; socketFactory: DirectSocketFactory } {
      const fetchFn: FetchLike = async (input, init) => {
        const parsed = new URL(input);
        if (parsed.pathname === MOBILE_REMOTE_PAIR_PATH && (init?.method ?? "GET") === "POST") {
          const raw = typeof init?.body === "string" ? JSON.parse(init.body) : null;
          const res = await handlePairHttp(raw);
          const text = typeof res.body === "string" ? res.body : JSON.stringify(res.body ?? null);
          return new Response(text, {
            status: res.status ?? 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (parsed.pathname === MOBILE_REMOTE_WS_PATH) {
          const status = edgeAuthStatus ?? 426;
          return new Response("", { status });
        }
        return new Response("", { status: 404 });
      };

      const socketFactory: DirectSocketFactory = () => {
        let hostSession: ActiveHostSession | null = null;
        let clientClosed = false;
        let sendQueue: Promise<void> = Promise.resolve();
        let deliverQueue: Promise<void> = Promise.resolve();

        const clientSocket: DirectSocket = {
          onOpen: null,
          onMessage: null,
          onClose: null,
          onError: null,
          send(data) {
            if (clientClosed || !hostSession) return;
            const envelope: WireTestEnvelope =
              typeof data === "string"
                ? { kind: "text", payload: data }
                : { kind: "binary", payload: bytesToBase64(data) };
            const target = hostSession;
            sendQueue = sendQueue.then(() => processClientEnvelope(target, envelope)).then(() => {});
          },
          close(code = 1000, reason = "") {
            if (clientClosed) return;
            clientClosed = true;
            if (hostSession) closeSession(hostSession, code, reason);
          },
        };

        queueMicrotask(() => {
          if (clientClosed) return;
          if (edgeAuthStatus !== null) {
            clientClosed = true;
            clientSocket.onError?.(new Error(`HTTP ${edgeAuthStatus}`));
            clientSocket.onClose?.({
              code: 1006,
              reason: `edge_auth_${edgeAuthStatus}`,
              wasClean: false,
            });
            return;
          }
          clientSocket.onOpen?.();
          hostSession = openHostSession(
            (env) => {
              const delivered = env.kind === "text" ? env.payload : base64ToBytes(env.payload);
              deliverQueue = deliverQueue.then(() => {
                if (!clientClosed) clientSocket.onMessage?.(delivered);
              });
            },
            (code, reason) => {
              deliverQueue = deliverQueue.then(() => {
                if (clientClosed) return;
                clientClosed = true;
                clientSocket.onClose?.({ code, reason, wasClean: code === 1000 });
              });
            },
          );
        });

        return clientSocket;
      };

      return { fetchFn, socketFactory };
    },

    networkRoutes(): Record<string, (req: TestRouteRequest) => Promise<TestRouteResponse> | TestRouteResponse> {
      return {
        [`POST ${hostUrl}${MOBILE_REMOTE_PAIR_PATH}`]: async (req) => {
          const parsed = req.body ? JSON.parse(req.body) : null;
          return handlePairHttp(parsed);
        },

        [`GET ${hostUrl}${MOBILE_REMOTE_WS_PATH}`]: () => ({
          status: edgeAuthStatus ?? 426,
        }),

        [`POST ${hostUrl}/_test/ws/open`]: () => {
          if (edgeAuthStatus !== null) {
            return { status: edgeAuthStatus, body: { error: `edge_auth_${edgeAuthStatus}` } };
          }
          const session = openHostSession();
          const messages = session.outbox.splice(0);
          return { status: 200, body: { sid: session.id, messages } };
        },

        [`POST ${hostUrl}/_test/ws/send`]: async (req) => {
          const parsed = JSON.parse(req.body ?? "{}") as { sid: string; envelope: WireTestEnvelope };
          const session = sessions.get(parsed.sid);
          if (!session || session.closed) {
            return { status: 200, body: { messages: [], closed: { code: 1006, reason: "closed" } } };
          }
          const meta = await processClientEnvelope(session, parsed.envelope);
          const messages = session.outbox.splice(0);
          const closed = session.closed
            ? { code: session.closedCode ?? 1006, reason: session.closedReason ?? "" }
            : undefined;
          return {
            status: 200,
            ...(meta.delayMs ? { delay: meta.delayMs } : {}),
            body: { messages, ...(closed ? { closed } : {}) },
          };
        },

        [`POST ${hostUrl}/_test/ws/close`]: (req) => {
          const parsed = JSON.parse(req.body ?? "{}") as { sid: string; code?: number; reason?: string };
          const session = sessions.get(parsed.sid);
          if (session) closeSession(session, parsed.code ?? 1000, parsed.reason ?? "client_close");
          return { status: 200, body: { ok: true } };
        },
      };
    },
  };
  return controller;
}
