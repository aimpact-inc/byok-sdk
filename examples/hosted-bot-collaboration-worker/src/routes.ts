/**
 * The HTTP side: the routes of the SDK for devices, and those of this product for the owner of a scope and the operator.
 *
 * Everything below `/host/` is `POST` with a JSON object. The owner has the session token of his scope as bearer token, and
 * the operator has `HOST_ADMIN_TOKEN`.
 */
import { BotError, type TurnId, cardId, threadId, turnId } from '@byok-sdk/bot-collaboration/next';
import { DEFAULT_COALESCE, UnfitError } from '@byok-sdk/bot-collaboration/next/rules';
import { ByokCoreError, type TenantId, tenantId } from '@byok-sdk/kernel';
import { releaseAfterBody } from './body-lifetime';
import { type Seams, onHost, passAfter, ringBy } from './clock';
import type { Env, ExecutionContext } from './env';
import { Host } from './host';
import { type HostScope, sha256Hex } from './host-scopes';
import { PRODUCT_ID } from './product';

/** What an invocation has: the request, its deployment, and whoever waits for its end. */
export interface Invocation {
  readonly request: Request;
  readonly env: Env;
  readonly ctx: ExecutionContext;
  readonly seams: Seams;
}

/** Ends a request with this answer. */
class Refusal extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

/** Everything below `/byok/`: devices pair, ask for work and report it. */
export async function serveDevice({ request, env, ctx, seams }: Invocation): Promise<Response> {
  let hasNews = false;
  /** The scopes of the devices that connected now, with runtimes that may have changed. */
  const connected = new Set<TenantId>();
  const host = await Host.open(env, {
    store: seams.store,
    observer: {
      onInboundCommitted: ({ tenantId: tenant, envelope }) => {
        hasNews = true;
        if (envelope.type === 'conn.hello') connected.add(tenant);
      },
      // A Bot starts its first turn after the device has stored who the Bot is.
      onAgentHomeProjectionCompleted: () => { hasNews = true; },
    },
  });
  let response: Response;
  try {
    response = await host.app.fetch(request);
  } catch (error) {
    ctx.waitUntil(host.close());
    throw error;
  }
  if (hasNews) passAfter(env, ctx, seams, async next => { for (const tenant of connected) await next.setUp(tenant); });
  // A stream goes on to read from Postgres while its body is open.
  return releaseAfterBody(response, () => ctx.waitUntil(host.close()));
}

/** Everything below `/host/`. */
export async function serveProduct(invocation: Invocation): Promise<Response> {
  const { request, env, ctx, seams } = invocation;
  const path = new URL(request.url).pathname;
  const owner = OWNER_ROUTES[path];
  const operator = OPERATOR_ROUTES[path];
  if (!owner && !operator) return refused(404, 'no_such_route');
  try {
    const bearer = /^Bearer (.+)$/u.exec(request.headers.get('authorization') ?? '')?.[1];
    if (bearer === undefined) throw new Refusal(401, 'unauthenticated');
    if (operator && await sha256Hex(bearer) !== await sha256Hex(env.HOST_ADMIN_TOKEN)) throw new Refusal(401, 'unauthenticated');
    const { answer, then } = await onHost(env, { store: seams.store }, async (host): Promise<Served> => {
      const scope = owner ? await host.scopes.ofOwner(bearer) : null;
      if (owner && !scope) throw new Refusal(401, 'unauthenticated');
      const input = await Input.of(request);
      if (owner && scope) return owner(host, input, scope);
      return operator!(host, input);
    });
    if (then === 'work') passAfter(env, ctx, seams);
    if (then === 'ring') ctx.waitUntil(ringBy(env, Date.now()));
    // The store has times as `bigint`, and JSON has none.
    return new Response(JSON.stringify(answer, (_key, value: unknown) => typeof value === 'bigint' ? String(value) : value), {
      headers: { 'content-type': 'application/json' },
    });
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal) return refused(refusal.status, refusal.code);
    throw error;
  }
}

/**
 * The answer, and what comes after it. `work`: whatever the request brought. `ring`: the alarm of the clock now, because
 * only that carries out actions.
 */
interface Served {
  readonly answer: unknown;
  readonly then?: 'work' | 'ring';
}

type OwnerRoute = (host: Host, input: Input, scope: HostScope) => Promise<Served>;
type OperatorRoute = (host: Host, input: Input) => Promise<Served>;

const now = () => BigInt(Date.now());
const newTurn = (): TurnId => turnId(crypto.randomUUID());

/** What the owner does with his Bots. `Turns.command` has much more of it, for example answers to a question. */
const OWNER_ROUTES: Readonly<Record<string, OwnerRoute | undefined>> = {
  /** `{ threadId, key, request }`: a message for a Bot. The same `key` again gives the same turn, and sends nothing again. */
  '/host/input': async ({ turns }, input, { tenant, owner }) => {
    const [thread, key, text] = [threadId(input.text('threadId')), input.text('key'), input.text('request')];
    const turn = await turns.say(tenant, owner, {
      thread,
      new: newTurn(),
      message: { id: crypto.randomUUID(), text, quoted: [], images: [], receivedAt: Date.now() },
      request: { key, digest: await sha256Hex(JSON.stringify([thread, text])) },
      // Messages to a thread that is busy share one turn.
      coalesce: DEFAULT_COALESCE,
    }, now());
    return { answer: { turnId: turn }, then: 'work' };
  },
  /** `{ turnId }`: stops a turn. It ends when the device has stopped it. */
  '/host/cancel': async ({ turns }, input, { tenant, owner }) => (
    { answer: await turns.cancelTurn(tenant, owner, turnId(input.text('turnId')), now()), then: 'work' }
  ),
  /** `{ cardId, digest, verdict }`: the word of the owner about an action. `digest` is of the card that he has seen. */
  '/host/decide': async ({ turns }, input, { tenant, owner }) => {
    const verdict = input.text('verdict');
    if (verdict !== 'approve' && verdict !== 'reject') throw new Refusal(400, 'invalid_input');
    await turns.command(tenant, owner, {
      intent: {
        kind: 'decide_card', card: cardId(input.text('cardId')), new: newTurn(), by: owner, shown: input.text('digest'), verdict,
      },
    }, now());
    return { answer: { verdict }, then: verdict === 'approve' ? 'ring' : 'work' };
  },
  /** `{}`: the Bots with their threads. */
  '/host/threads': async ({ views }, _input, { tenant, owner }) => {
    const { items } = await views.bots(tenant, owner, now());
    const bots = await Promise.all(items.map(async bot => ({
      ...bot, threads: (await views.threads(tenant, owner, bot.bot.id, 'all')).items,
    })));
    return { answer: { bots } };
  },
  /** `{ threadId }`: the newest turns of a thread, the oldest first, with their answers and cards. */
  '/host/turns': async ({ views }, input, { tenant, owner }) => (
    { answer: { turns: (await views.turns(tenant, owner, threadId(input.text('threadId')), 'newest')).items } }
  ),
};

const OPERATOR_ROUTES: Readonly<Record<string, OperatorRoute | undefined>> = {
  /** `{ scope }`: a code with which one device can pair. */
  '/host/pairing-code': async (host, input) => {
    const tenant = await knownScope(host, input);
    return { answer: await host.app.createPairingCode(tenant, { productId: PRODUCT_ID }) };
  },
  /** `{ scope }`: makes the Bots of the scope as its row describes them. Call it after each change of the row. */
  '/host/bots': async (host, input) => {
    await host.setUp(await knownScope(host, input));
    return { answer: {}, then: 'work' };
  },
  /** `{}`: does now what is due, but for the actions. The clock does all of it all the time. */
  '/host/passes': async host => ({ answer: await host.work({ withActions: false }) }),
};

async function knownScope(host: Host, input: Input): Promise<TenantId> {
  const tenant = tenantId(input.text('scope'));
  if (!await host.scopes.get(tenant)) throw new Refusal(404, 'not_found');
  return tenant;
}

/** The body of a request. */
class Input {
  private constructor(private readonly fields: Readonly<Record<string, unknown>>) {}

  static async of(request: Request): Promise<Input> {
    const body = await request.json().catch(() => null) as unknown;
    if (typeof body !== 'object' || body === null) throw new Refusal(400, 'invalid_input');
    return new Input(body as Record<string, unknown>);
  }

  text(name: string): string {
    const value = this.fields[name];
    if (typeof value !== 'string' || value.trim() === '') throw new Refusal(400, 'invalid_input');
    return value;
  }
}

/** The answer to an error that says something about the request, or `null` for any other error. */
function refusalOf(error: unknown): Refusal | null {
  if (error instanceof Refusal) return error;
  if (error instanceof BotError) {
    return new Refusal(error.code === 'not_found' ? 404 : 409, typeof error.refusal === 'string' ? error.refusal : error.code);
  }
  if (error instanceof UnfitError || (error instanceof ByokCoreError && /_id_invalid$|^id_invalid$/u.test(error.code))) {
    return new Refusal(400, 'invalid_input');
  }
  return null;
}

const refused = (status: number, error: string): Response => Response.json({ error }, { status });
