import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../../daemon/agent-egress-policy';
import { createInterface } from 'node:readline';
import type { Server as HttpServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { serve } from '@hono/node-server';
import { type Work, createHmacTokenSigner } from '@byok-sdk/host';
import { openEmbeddedHost } from '@byok-sdk/host/node';
import { attemptId, installationId, runConclusion, runId } from '@byok-sdk/kernel';
import { type AgentRef, type HostOfferPlainPayload, encodeEnvelope } from '@byok-sdk/wire';

interface Config {
  readonly dbPath: string;
  readonly port: number;
  readonly productId: string;
  readonly tokenSecret: string;
  readonly faultFile: string;
  readonly faultReachedFile: string;
  readonly receiptFaultFile: string;
  readonly receiptFaultReachedFile: string;
}

interface RpcRequest {
  readonly id: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

const config = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as Config;

// What the product keeps, in a file of its own: the Host has its file open alone. Each statement
// commits by itself, so it is durable before a SIGKILL that follows it.
const product = new DatabaseSync(`${config.dbPath}.fixture`);
product.exec(`
  CREATE TABLE IF NOT EXISTS fixture_message (task_id TEXT PRIMARY KEY, payload TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS fixture_wire (body TEXT NOT NULL);
`);
const recordWire = (messages: readonly unknown[]) => product.prepare('INSERT INTO fixture_wire (body) VALUES (?)').run(JSON.stringify(messages));

const tokenSecret = new TextEncoder().encode(config.tokenSecret);
if (tokenSecret.byteLength !== 32) throw new Error('fixture tokenSecret must encode to exactly 32 bytes');
const host = await openEmbeddedHost({
  productId: config.productId,
  path: config.dbPath,
  keepMs: 7n * 86_400_000n,
  // The daemon goes on with its token after a restart of this process.
  tokenSigner: createHmacTokenSigner(tokenSecret, { now: () => new Date() }),
  agentMessage: { consume: async ({ taskId, payload }) => {
    product.prepare('INSERT OR IGNORE INTO fixture_message (task_id, payload) VALUES (?, ?)').run(taskId, JSON.stringify(payload));
    return { outcome: 'accepted' };
  } },
  longPollHoldMs: 100,
});
const { runs, tenant } = host;

const report = runs.report.bind(runs);
runs.report = async (...args) => {
  const applied = await report(...args);
  if (args[2].type === 'settle' && applied === 'committed' && existsSync(config.receiptFaultFile)) {
    unlinkSync(config.receiptFaultFile);
    writeFileSync(config.receiptFaultReachedFile, 'terminal-committed\n');
    process.kill(process.pid, 'SIGKILL');
  }
  return applied;
};

function hasTerminal(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const messages = (body as { messages?: unknown }).messages;
  return Array.isArray(messages) && messages.some((message) => {
    if (typeof message !== 'object' || message === null) return false;
    return ['task.complete', 'task.fail', 'task.cancelled', 'task.decline'].includes(String((message as { type?: unknown }).type));
  });
}

/** The device tells with each poll up to where it keeps the messages. The Host does not store it. */
let ackedSeq = 0;

const httpServer = serve({
  hostname: '127.0.0.1',
  port: config.port,
  fetch: async (request: Request) => {
    const { pathname, searchParams } = new URL(request.url);
    const faultCandidate = request.method === 'POST' && pathname === '/byok/messages'
      ? await request.clone().json().catch(() => undefined)
      : undefined;
    if (faultCandidate !== undefined) {
      const messages = (faultCandidate as { messages?: Array<{ type: string; payload: unknown }> }).messages ?? [];
      const publishAt = messages.findIndex((message) => message.type === 'agent.message.publish');
      // The runtime starts only after the claim's answer (#2294), so task.started
      // can leave before the runtime publishes. Refusing a request that carries
      // task.started without the publish keeps both queued until they leave together.
      if (publishAt < 0 && messages.some((message) => message.type === 'task.started') && existsSync(`${config.dbPath}.started-gate`)) {
        return new Response('message admission unavailable', { status: 503 });
      }
      if (publishAt >= 0 && existsSync(`${config.dbPath}.message-outage`)) {
        appendFileSync(`${config.dbPath}.message-blocked-batches`, `${JSON.stringify(messages.map((message) => message.type))}\n`);
        // The Host applies a batch in order and never rolls back (app/messages.ts),
        // so an outage at the publish leaves the envelopes before it committed.
        // No test arms the terminal fault below together with this outage.
        if (publishAt > 0) {
          const prefix = messages.slice(0, publishAt);
          const headers = new Headers(request.headers);
          headers.delete('content-length');
          recordWire(prefix);
          const committed = await host.fetch(new Request(request.url, {
            method: 'POST', headers, body: JSON.stringify({ ...(faultCandidate as object), messages: prefix }),
          }));
          if (!committed.ok) return committed;
        }
        writeFileSync(`${config.dbPath}.message-blocked`, JSON.stringify(messages[publishAt]!.payload));
        return new Response('message admission unavailable', { status: 503 });
      }
      recordWire(messages);
    }
    const response = await host.fetch(request);
    if (response.ok && pathname === '/byok/events') ackedSeq = Number(searchParams.get('cursor') ?? 0);
    if (response.ok && hasTerminal(faultCandidate) && existsSync(config.faultFile)) {
      unlinkSync(config.faultFile);
      writeFileSync(config.faultReachedFile, 'terminal-answered\n');
      process.kill(process.pid, 'SIGKILL');
    }
    return response;
  },
}, (info) => {
  process.stdout.write(`${JSON.stringify({ ready: true, url: `http://127.0.0.1:${info.port}`, tenant })}\n`);
}) as HttpServer;

/**
 * Submits a run of one attempt as soon as the Host knows from the `conn.hello` of the daemon what the
 * device can do. Returns the id under which the daemon knows the attempt.
 */
async function submit(
  { deviceId, taskId }: Record<string, unknown>,
  { messageContext, ...offer }: Pick<HostOfferPlainPayload, 'instruction' | 'agentRef'> & Partial<HostOfferPlainPayload> & Pick<Work, 'messageContext'>,
): Promise<{ readonly taskId: string }> {
  const work: Work = {
    run: runId(String(taskId ?? globalThis.crypto.randomUUID())),
    installation: installationId(String(deviceId)),
    offer: {
      target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
      session: { mode: 'fresh' },
      egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      terminalProjection: { mode: 'none' },
      ...offer,
    },
    ...(messageContext === undefined ? {} : { messageContext }),
    home: { access: 'writer' },
    wait: 86_400_000n,
    retry: { delays: [], failures: false },
  };
  for (const deadline = Date.now() + 10_000; ;) {
    try {
      await runs.submit(tenant, work, BigInt(Date.now()));
      return { taskId: `${work.run}.1` };
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'agent_capability_missing' || Date.now() >= deadline) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function readAttempt(taskId: unknown) {
  const attempt = await runs.attempt(tenant, attemptId(String(taskId)));
  const run = attempt?.run === undefined ? null : await runs.get(tenant, attempt.run);
  if (attempt === null || run === null) throw new Error(`there is no attempt ${String(taskId)}`);
  return { run: run.submission.id, phase: attempt.phase, conclusion: runConclusion(run) };
}

function respond(id: number, result?: unknown, error?: unknown): void {
  process.stdout.write(`${JSON.stringify(error === undefined ? { id, result } : { id, error: String(error) })}\n`);
}

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  void (async () => {
    const request = JSON.parse(line) as RpcRequest;
    const params = request.params ?? {};
    switch (request.method) {
      case 'createPairingCode':
        return host.createPairingCode();
      case 'submitRun':
        // Without an agentRef each run has its own Agent, so no two of them share a home.
        return submit(params, {
          instruction: String(params.instruction),
          agentRef: (params.agentRef as AgentRef | undefined) ?? { agentId: `recovery-${globalThis.crypto.randomUUID()}`, profileRevision: '1' },
        });
      case 'submitMessageRun':
        return submit(params, {
          instruction: 'publish durable reply',
          agentRef: { agentId: 'agent-message', profileRevision: 'profile-v1' },
          messageEgress: { mode: 'required', contract: 'fixture.chat.v1', contentType: 'text/markdown', maxBytes: 100_000 },
          messageContext: { destinationBinding: 'fixture-conversation', freshnessCursor: 'fixture-turn' },
        });
      case 'submitResultRun':
        return submit(params, {
          instruction: 'submit one structured result',
          agentRef: { agentId: 'agent-result', profileRevision: 'profile-v1' },
          terminalProjection: { mode: 'result-document', contract: 'fixture.result.v1', schema: {
            type: 'object', additionalProperties: false, required: ['verdict'],
            properties: { verdict: { type: 'string', enum: ['pass', 'fail'] }, score: { type: 'integer', minimum: 0 } },
          } },
        });
      case 'readMessages':
        return product.prepare('SELECT * FROM fixture_message').all();
      case 'readWire':
        return product.prepare('SELECT body FROM fixture_wire').all().flatMap((row) => JSON.parse(String(row.body)));
      case 'cancelRun':
        return runs.cancel(tenant, (await readAttempt(params.taskId)).run, String(params.reason), BigInt(Date.now()));
      case 'readAttempt':
        return readAttempt(params.taskId);
      case 'readTerminalBody': {
        const terminal = await runs.terminal(tenant, attemptId(String(params.taskId)));
        return terminal === null ? undefined : encodeEnvelope(terminal.envelope);
      }
      case 'readCursor':
        return ackedSeq;
      case 'close':
        await new Promise<void>((resolve) => {
          httpServer.close(() => resolve());
          // The live daemon can keep a polling connection open after listener shutdown.
          httpServer.closeAllConnections();
        });
        await host.close();
        product.close();
        lines.close();
        return 'closed';
      default:
        throw new Error(`unknown fixture RPC method ${request.method}`);
    }
  })().then((result) => respond((JSON.parse(line) as RpcRequest).id, result), (error) => respond((JSON.parse(line) as RpcRequest).id, undefined, error));
});
