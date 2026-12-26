import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentExecutionInputSchema } from '../agent-execution.js';
import { createEnvelope } from '@byok-sdk/wire';
import { createByokServer, createHmacTokenSigner } from '../server';
import { connectFakeDaemonLongPoll, startServer, stopServer } from './test-support';

// Faults run as TEMP triggers on the store's own connection: a trigger written
// into the file is an object schema 10 does not know, and the open refuses it.
const faults = vi.hoisted((): string[] => []);
afterEach(() => { faults.length = 0; });
vi.mock('../../../store/src/sqlite-support.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@byok-sdk/store/sqlite')>();
  return { ...actual, openSqliteDatabase: (...args: Parameters<typeof actual.openSqliteDatabase>) => {
    const db = actual.openSqliteDatabase(...args);
    for (const fault of faults) db.exec(fault);
    return db;
  } };
});

it('recovers recurring admission and independent observations through a recreated SQLite facade', async () => {
  const root = mkdtempSync(join(tmpdir(), 'byok-execution-submit-restart-'));
  const path = join(root, 'sdk.sqlite');
  const inputPath = join(root, 'host-input.json');
  let consumed = 0;
  const options = {
    productId: 'execution-submit-restart', storage: { kind: 'sqlite' as const, path }, longPollHoldMs: 20,
    tokenSigner: createHmacTokenSigner(randomBytes(32), { now: () => new Date() }),
    agentMessage: { consume: async () => { consumed++; return { outcome: 'accepted' as const }; } },
  };
  let instance = createByokServer(options);
  let http = await startServer(instance);
  const restart = async () => {
    await stopServer(http.server); await instance.close();
    instance = createByokServer(options); http = await startServer(instance);
  };
  try {
    const device = await connectFakeDaemonLongPoll(http.baseUrl, instance, { productId: options.productId, capabilities: [
      'agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-message-egress',
      'terminal-projection-selection', 'agent-egress-fresh-session',
    ] });
    const input = AgentExecutionInputSchema.parse({ taskId: 'persisted-execution', deviceId: device.deviceId,
      payload: { instruction: '历史与当前输入', target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } },
        agentRef: { agentId: 'recurring-agent', profileRevision: '1' }, session: { mode: 'fresh' },
        egressPolicy: { policyRevision: '1', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
          reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 8192 },
          transfers: { workspace: { maxBytes: 512, allowedMimeTypes: ['text/plain'] }, transcript: 'disabled', artifact: 'disabled' } },
        messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 1024 },
        terminalProjection: { mode: 'none' } },
      agentMessageContext: { destinationBinding: 'conversation', freshnessCursor: 'turn' },
    });
    writeFileSync(inputPath, JSON.stringify(input));
    await stopServer(http.server); await instance.close();
    faults.push("CREATE TEMP TRIGGER fail_append BEFORE INSERT ON main.mailbox_message BEGIN SELECT RAISE(ABORT, 'restart append fault'); END;");
    instance = createByokServer(options); http = await startServer(instance);
    await expect(instance.executions.submit(input)).rejects.toThrow('restart append fault');
    // Single-commit rollback leaves zero partial attempt or offer receipt.
    expect(await instance.tasks.attempt(input.taskId)).toBeUndefined();
    expect(await instance.tasks.offer(input.taskId)).toBeUndefined();
    await stopServer(http.server); await instance.close();
    faults.length = 0;
    instance = createByokServer(options); http = await startServer(instance);
    const restored = AgentExecutionInputSchema.parse(JSON.parse(readFileSync(inputPath, 'utf8')));
    await instance.executions.submit(restored);
    expect(await instance.tasks.offer(restored.taskId)).toMatchObject({ delivered: true, payload: restored.payload });
    await expect(instance.executions.submit(restored)).rejects.toMatchObject({ code: 'agent_task_already_exists' });
    const message = createEnvelope('agent.message.publish', {
      agentRef: restored.payload.agentRef, sessionRef: 'native-session', contract: 'conversation-turn/v1',
      messageId: '10000000-0000-4000-8000-000000000099', cursor: 1, contentType: 'text/markdown', body: 'hello', byteCount: 5,
      contentHash: 'sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
    }, { taskId: restored.taskId });
    const publish = () => fetch(`${http.baseUrl}/byok/messages`, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${device.accessToken}` },
      body: JSON.stringify({ messages: [message] }) });
    expect(await (await publish()).json()).toMatchObject({ accepted: 1 });
    const receipt = await instance.tasks.messageDisposition(restored.taskId, restored.deviceId, message.payload);
    expect(receipt).toMatchObject({ outcome: 'accepted' });
    await instance.tasks.cancel(restored.taskId, 'stop remaining');
    const attempt = await instance.tasks.attempt(restored.taskId);
    expect(attempt).toMatchObject({ cancellation: { reason: 'stop remaining' } });
    await restart();
    expect(await instance.tasks.attempt(restored.taskId)).toEqual(attempt);
    expect(await instance.tasks.messageDisposition(restored.taskId, restored.deviceId, message.payload)).toEqual(receipt);
    expect(await instance.tasks.agentMessage(restored.taskId, restored.deviceId, restored.payload.agentRef))
      .toEqual({ payload: message.payload, context: restored.agentMessageContext, disposition: receipt });
    expect(await instance.tasks.agentMessage(restored.taskId, restored.deviceId, { ...restored.payload.agentRef, agentId: 'wrong' })).toBeUndefined();
    expect(await instance.tasks.deviceTerminal(restored.taskId)).toBeUndefined();
    expect(await (await publish()).json()).toMatchObject({ accepted: 1 });
    expect(consumed).toBe(1);
  } finally {
    await stopServer(http.server); await instance.close(); rmSync(root, { recursive: true, force: true });
  }
});
