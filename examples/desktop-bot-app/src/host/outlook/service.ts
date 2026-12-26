import { HostMcpTaskAssertionError, verifyHostMcpTaskAssertion } from '@byok-sdk/host';
import type { ByokServer } from '@byok-sdk/host/node';
import { BridgeError } from '../../bridge/protocol.ts';
import type { Outlook } from '../microsoft/outlook.ts';
import type { MicrosoftConnection } from '../microsoft/service.ts';
import { OAuthConsentRequired } from '../oauth/connection.ts';
import type { HostStore } from '../store/store.ts';
import type { PageCaller } from '../store/types.ts';
import {
  OUTLOOK_LIMITS, OUTLOOK_TOOL_ROUTES, OUTLOOK_TOOLSET_AUDIENCE, OUTLOOK_TOOLSET_ID,
  outlookAgendaInputSchema, outlookCreateDraftInputSchema,
  type OutlookErrorCode, type OutlookOutcome, type OutlookToolRoute,
} from './protocol.ts';

export type OutlookHandler = (request: Request) => Promise<Response>;
export type OutlookToolsetHandlers = Readonly<Record<OutlookToolRoute, OutlookHandler>>;

type OutlookFailure = Extract<OutlookOutcome<never>, { ok: false }>;

const refused = (status: number, error: string): Response => Response.json({ error }, { status });
const fail = (error: OutlookErrorCode, message: string): OutlookFailure => ({ ok: false, failure: { error, message } });
const utf8 = new TextEncoder();
const MAX_AGENDA_MS = OUTLOOK_LIMITS.maxAgendaDays * 24 * 60 * 60 * 1000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The Outlook toolset's routes on the loopback listener. Bound once the k8 domain opens; until then they answer 503
 * immediately so a waiting request cannot stall shutdown after a failed start.
 */
export function lateOutlookRoute(): {
  readonly matches: (request: Request) => boolean;
  readonly handle: OutlookHandler;
  bind(handlers: OutlookToolsetHandlers): void;
} {
  const unavailable: OutlookHandler = async () => refused(503, 'unavailable');
  const routes: ReadonlySet<string> = new Set(Object.values(OUTLOOK_TOOL_ROUTES));
  let bound: OutlookToolsetHandlers | undefined;
  const pathOf = (request: Request) => new URL(request.url).pathname as OutlookToolRoute;
  return {
    matches: request => request.method === 'POST' && routes.has(pathOf(request)),
    handle: request => (bound?.[pathOf(request)] ?? unavailable)(request),
    bind: handlers => { bound = handlers; },
  };
}

interface Envelope {
  readonly assertion: unknown;
  readonly arguments: unknown;
}

async function envelopeOf(request: Request): Promise<Envelope | undefined> {
  const body: unknown = await request.json().catch(() => undefined);
  if (typeof body !== 'object' || body === null || Object.keys(body).length !== 2) return undefined;
  return Object.hasOwn(body, 'assertion') && Object.hasOwn(body, 'arguments') ? body as Envelope : undefined;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const INLINE = /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g;

function formatInline(raw: string): string {
  let out = '';
  let last = 0;
  for (const match of raw.matchAll(INLINE)) {
    const index = match.index;
    if (index > last) out += escapeHtml(raw.slice(last, index));
    if (match[1] !== undefined) {
      out += `<code>${escapeHtml(match[1])}</code>`;
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const parsed = URL.parse(match[3]);
      if (parsed && (parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:') && !parsed.username && !parsed.password) {
        out += `<a href="${escapeHtml(parsed.href)}">${escapeHtml(match[2])}</a>`;
      } else {
        out += escapeHtml(match[0]);
      }
    } else if (match[4] !== undefined) {
      out += `<strong>${escapeHtml(match[4])}</strong>`;
    } else if (match[5] !== undefined) {
      out += `<em>${escapeHtml(match[5])}</em>`;
    }
    last = index + match[0].length;
  }
  if (last < raw.length) out += escapeHtml(raw.slice(last));
  return out;
}

/** Converts Markdown into simple, escaped HTML suitable for an Outlook draft body. Raw HTML is escaped. */
export function markdownToSimpleHtml(markdown: string): string {
  const blocks: string[] = [];
  let paragraph: string[] = [];
  let list: { tag: 'ul' | 'ol'; items: string[] } | undefined;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    blocks.push(`<p>${paragraph.join('<br>')}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (!list) return;
    blocks.push(`<${list.tag}>${list.items.join('')}</${list.tag}>`);
    list = undefined;
  };

  for (const line of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    if (line.trim() === '') {
      flushParagraph();
      flushList();
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      blocks.push(`<h${heading[1]!.length}>${formatInline(heading[2]!.trim())}</h${heading[1]!.length}>`);
      continue;
    }
    const unordered = /^\s*[-*]\s+(.+)$/.exec(line);
    if (unordered) {
      flushParagraph();
      if (list?.tag !== 'ul') {
        flushList();
        list = { tag: 'ul', items: [] };
      }
      list.items.push(`<li>${formatInline(unordered[1]!)}</li>`);
      continue;
    }
    const ordered = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (ordered) {
      flushParagraph();
      if (list?.tag !== 'ol') {
        flushList();
        list = { tag: 'ol', items: [] };
      }
      list.items.push(`<li>${formatInline(ordered[1]!)}</li>`);
      continue;
    }
    flushList();
    paragraph.push(formatInline(line));
  }
  flushParagraph();
  flushList();
  return blocks.join('\n');
}

function normalizeIsoBound(value: string): string {
  return DATE_ONLY.test(value) ? `${value}T00:00:00Z` : value;
}

export interface OutlookServiceOptions {
  readonly server: ByokServer;
  readonly serverUrl: string;
  readonly callerOf: (taskId: string, agentRef: { readonly agentId: string; readonly profileRevision: string }) => PageCaller;
  readonly store: Pick<HostStore, 'connectorBots'>;
  readonly microsoft?: Pick<MicrosoftConnection, 'view'>;
  readonly outlook?: Pick<Outlook, 'createDraft' | 'agenda'>;
  readonly shutdownSignal?: AbortSignal | undefined;
}

/**
 * Authorizes and dispatches `outlook_create_draft` and `outlook_agenda` (ADR-0087). Every call checks the calling
 * Bot's `outlook` switch and the device's Microsoft connection with the Outlook grant before touching Graph.
 */
export class OutlookService {
  readonly #options: OutlookServiceOptions;
  readonly #calls = new Set<Promise<Response>>();
  #closing = false;

  constructor(options: OutlookServiceOptions) {
    this.#options = options;
  }

  readonly createDraft: OutlookHandler = request => this.#admit(request, envelope => this.#createDraft(envelope));
  readonly agenda: OutlookHandler = request => this.#admit(request, envelope => this.#agenda(envelope));

  async close(): Promise<void> {
    this.#closing = true;
    await Promise.all(this.#calls);
  }

  #admit<T>(request: Request, run: (envelope: Envelope) => Promise<OutlookOutcome<T>>): Promise<Response> {
    if (this.#closing || this.#options.shutdownSignal?.aborted) return Promise.resolve(refused(503, 'unavailable'));
    const call = this.#answer(request, run).catch(() => refused(500, 'internal'));
    this.#calls.add(call);
    return call.finally(() => this.#calls.delete(call));
  }

  async #answer<T>(request: Request, run: (envelope: Envelope) => Promise<OutlookOutcome<T>>): Promise<Response> {
    const envelope = await envelopeOf(request);
    if (!envelope) return refused(400, 'bad_envelope');
    let outcome: OutlookOutcome<T>;
    try {
      outcome = await run(envelope);
    } catch (error) {
      if (!(error instanceof HostMcpTaskAssertionError)) throw error;
      if (error.code !== 'task_inactive' && error.code !== 'toolset_not_offered') return refused(401, 'unauthorized');
      outcome = fail('task_inactive', 'This task can no longer use the outlook toolset');
    }
    return Response.json(outcome);
  }

  async #gate(envelope: Envelope): Promise<{ readonly ok: true; readonly outlook: Pick<Outlook, 'createDraft' | 'agenda'> } | OutlookFailure> {
    const { server, serverUrl, callerOf, store, microsoft, outlook } = this.#options;
    const { taskId, agentRef } = await verifyHostMcpTaskAssertion(server, {
      assertion: envelope.assertion,
      issuer: new URL(serverUrl).origin,
      audience: OUTLOOK_TOOLSET_AUDIENCE,
      toolset: OUTLOOK_TOOLSET_ID,
    });
    const caller = callerOf(taskId, agentRef);
    const attempt = await server.tasks.attempt(taskId);
    if (!attempt || attempt.cancellation !== undefined || (attempt.status !== 'claimed' && attempt.status !== 'running')) {
      return fail('task_inactive', 'This task can no longer use the outlook toolset');
    }
    const turn = caller.activeTurn();
    if (!turn) return fail('task_inactive', 'This task can no longer use the outlook toolset');
    if (!store.connectorBots('outlook').includes(turn.botId)) {
      return fail('connector_off', 'Outlook is turned off for this Bot. Turn it on in Bot settings › Tools.');
    }
    if (!microsoft || !outlook) {
      return fail('outlook_not_connected', 'Connect Outlook in Settings › Connectors first.');
    }
    const view = microsoft.view();
    if (view.state !== 'connected' || !view.services.outlook) {
      return fail('outlook_not_connected', 'Connect Outlook in Settings › Connectors first.');
    }
    return { ok: true, outlook };
  }

  async #createDraft(envelope: Envelope): Promise<OutlookOutcome<{ readonly webLink?: string }>> {
    const gated = await this.#gate(envelope);
    if (!gated.ok) return gated;
    const parsed = outlookCreateDraftInputSchema.safeParse(envelope.arguments);
    if (!parsed.success || utf8.encode(parsed.data.body).byteLength > OUTLOOK_LIMITS.maxBodyBytes) {
      return fail('invalid_arguments', `outlook_create_draft needs subject (<= ${OUTLOOK_LIMITS.maxSubjectChars} chars), body (<= ${OUTLOOK_LIMITS.maxBodyBytes} bytes), and optional to (<= ${OUTLOOK_LIMITS.maxRecipients} emails).`);
    }
    try {
      const created = await gated.outlook.createDraft({
        subject: parsed.data.subject,
        bodyHtml: markdownToSimpleHtml(parsed.data.body),
        ...(parsed.data.to === undefined ? {} : { to: parsed.data.to }),
      });
      return { ok: true, value: created.webLink === undefined ? {} : { webLink: created.webLink } };
    } catch (error) {
      if (error instanceof OAuthConsentRequired || (error instanceof BridgeError && error.code === 'microsoft_expired')) {
        return fail('outlook_not_connected', 'Connect Outlook in Settings › Connectors first.');
      }
      return fail('outlook_failed', 'Outlook could not create the draft.');
    }
  }

  async #agenda(envelope: Envelope): Promise<OutlookOutcome<{ readonly events: Awaited<ReturnType<Outlook['agenda']>> }>> {
    const gated = await this.#gate(envelope);
    if (!gated.ok) return gated;
    const parsed = outlookAgendaInputSchema.safeParse(envelope.arguments);
    if (!parsed.success) {
      return fail('invalid_arguments', `outlook_agenda needs ISO dates { from, to } with span <= ${OUTLOOK_LIMITS.maxAgendaDays} days.`);
    }
    const from = normalizeIsoBound(parsed.data.from);
    const to = normalizeIsoBound(parsed.data.to);
    const span = Date.parse(to) - Date.parse(from);
    if (span <= 0 || span > MAX_AGENDA_MS) {
      return fail('invalid_arguments', `outlook_agenda requires from < to and a span of at most ${OUTLOOK_LIMITS.maxAgendaDays} days.`);
    }
    try {
      const events = await gated.outlook.agenda({ from, to });
      return { ok: true, value: { events } };
    } catch (error) {
      if (error instanceof OAuthConsentRequired || (error instanceof BridgeError && error.code === 'microsoft_expired')) {
        return fail('outlook_not_connected', 'Connect Outlook in Settings › Connectors first.');
      }
      return fail('outlook_failed', 'Outlook could not read the calendar.');
    }
  }
}
