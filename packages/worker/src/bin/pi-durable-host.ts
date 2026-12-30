import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import type { Model, ProviderStreams, ToolCall } from '@earendil-works/pi-ai';
import { type ToolExecutionResult, type ToolRegistration } from '@earendil-works/pi-durable';
import { extractPiConfigDigest, readPiHostConfig } from '../adapters/pi/runtime-host-binding.js';
import { applyPiHostNetworkDefaults } from './pi-host-network-defaults.js';
import { receiveLauncherCredential } from '../adapters/pi/launcher-credential.js';
import { PROVIDER_CREDENTIAL_ENV_DENY_NAMES } from '../adapters/provider-credential-environment.js';
import { admitReplica, type DurableReplicaBinding, type SqliteFileProbe } from '../adapters/pi-durable/replica.js';
import { DurableModelUnavailable, DurableRunInterrupted, openDurableEngine } from '../adapters/pi-durable/engine.js';
import { projectDurableEvent, withMcpIdentity } from '../adapters/pi-durable/events.js';
import { parseTaskScopedMcpConfig, McpServerPool } from '../adapters/pi/mcp-server-pool.js';
import { createPiMcpTools } from '../adapters/pi/mcp-tools.js';
import { mcpEventIdentities } from '@byok-sdk/runtime/internal';
import { type McpToolProjection, projectMcpTools } from '@byok-sdk/runtime/internal';
import { isReservedMcpServerName } from '@byok-sdk/runtime';
import { RPC_MAX_FRAME_BYTES } from '@byok-sdk/runtime/internal';
import { readJsonlLines } from '@byok-sdk/platform/internal';
import { parseToolAuthorizationIpcConfig, requestToolAuthorization } from '../tool-authorization-ipc.js';
import { formatToolAuthorizationDenial } from '@byok-sdk/runtime/internal';

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('durable config requires an object');
  return value as Record<string, unknown>;
};
const string = (value: unknown): string => { if (typeof value !== 'string' || !value || /[\0\r\n]/u.test(value)) throw new Error('durable config requires a single-line string'); return value; };
const DURABLE_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages'] as const;
type DurableApi = (typeof DURABLE_APIS)[number];
function projection(expectedProvider: string, expectedModel: string | undefined) {
  const bytes = readFileSync(path.join(string(process.env.PI_CODING_AGENT_DIR), 'models.json'));
  const digest = createHash('sha256').update(bytes).digest('hex');
  const parsed = object(JSON.parse(bytes.toString('utf8')));
  const providers = object(parsed.providers);
  if (Object.keys(parsed).length !== 1 || Object.keys(providers).length !== 1 || !Object.hasOwn(providers, expectedProvider)) throw new Error('durable provider projection differs from sealed selection');
  const provider = object(providers[expectedProvider]);
  if (Object.keys(provider).some(key => !['baseUrl','api','apiKey','authHeader','models'].includes(key)) || (provider.apiKey !== undefined && provider.apiKey !== 'byok:durable-ipc') || (provider.authHeader !== undefined && provider.authHeader !== true)) throw new Error('invalid durable provider projection');
  if (!Array.isArray(provider.models) || provider.models.length !== 1) throw new Error('durable requires one projected model');
  const entry = object(provider.models[0]);
  const modelId = string(entry.id);
  if ((expectedModel !== undefined && modelId !== expectedModel) || !DURABLE_APIS.includes(provider.api as DurableApi)) throw new Error('durable projected model or API differs');
  return { provider, entry, modelId, digest };
}

export async function runPiDurableHost(argv: readonly string[], sqliteProbe: SqliteFileProbe): Promise<void> {
  applyPiHostNetworkDefaults();
  const { args, digest } = extractPiConfigDigest(argv, message => { process.stderr.write(`byok-pi-durable: ${message}\n`); process.exit(78); });
  if (args.length !== 2 || args[0] !== '--config' || !path.isAbsolute(args[1]!)) throw new Error('durable accepts only --config <absolute path>');
  if (process.platform === 'win32') throw new Error('durable Pi requires validated parent-death process-tree recovery; Windows is unavailable');
  const config = object(readPiHostConfig(args[1]!, digest));
  if (config.format !== 'byok.pi.durable-launch' || config.version !== 6) throw new Error('unsupported durable launch config');
  const replica = object(config.replica);
  const agent = object(replica.agentRef);
  const authority: DurableReplicaBinding = { agentRef: { tenantId: string(agent.tenantId), agentId: string(agent.agentId), profileRevision: string(agent.profileRevision) }, taskId: string(replica.taskId), leaseId: string(replica.leaseId), canonicalHome: string(replica.canonicalHome) };
  const root = string(config.replicaRoot);
  const gate = config.toolAuthorization === null ? null : parseToolAuthorizationIpcConfig(config.toolAuthorization);
  const file = await admitReplica(root, authority);
  if (typeof config.instruction !== 'string' || config.instruction.length === 0) throw new Error('durable instruction missing');
  const instruction = config.instruction;
  // The digest-bound override is optional. For the default, use the model
  // in the launcher projection built from the exact bound profile.
  const expectedModel = config.model === null ? undefined : string(config.model);
  if (PROVIDER_CREDENTIAL_ENV_DENY_NAMES.some(name => Object.hasOwn(process.env, name))) throw new Error('durable credential environment refused');
  const { secret: key, providerId: expectedProvider } = await receiveLauncherCredential('durable', digest, string(config.profileRef));
  const { provider, entry, modelId, digest: projectionDigest } = projection(expectedProvider, expectedModel);
  if (process.connected) throw new Error('durable custody IPC still connected before tool construction');
  if (provider.apiKey !== undefined && !key) throw new Error('durable launcher credential missing');
  const api = provider.api as DurableApi;
  const streams: ProviderStreams = api === 'openai-completions'
    ? await import('@earendil-works/pi-ai/api/openai-completions')
    : api === 'openai-responses'
      ? await import('@earendil-works/pi-ai/api/openai-responses')
      : await import('@earendil-works/pi-ai/api/anthropic-messages');
  // SAFETY: The launcher builds this entry from the validated Pi model config.
  // This host checks its identity and supplies the API, provider, endpoint, and cost.
  const model = { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...entry, api, provider: expectedProvider, baseUrl: string(provider.baseUrl) } as unknown as Model<typeof api>;
  const models = createModels(); models.setProvider(createProvider({ id: expectedProvider, models: [model], api: streams, auth: { apiKey: { name: 'BYOK launcher', resolve: async () => ({ auth: key ? { apiKey: key } : {} }) } } }));
  const fail = (message: string): never => { throw new Error(message); };
  const mcp = parseTaskScopedMcpConfig(config.mcp, fail);
  const pool = new McpServerPool(mcp, fail);
  const tools: ToolRegistration[] = [];
  const projected = projectMcpTools(mcp.observation);
  const identities = mcpEventIdentities(mcp.observation, mcp.mcpServers);
  const reserved: McpToolProjection[] = [];
  for (const server of Object.keys(mcp.mcpServers).filter(isReservedMcpServerName).sort()) {
    for (const tool of await pool.observe(server)) reserved.push({ toolsetId: server, serverName: server, toolName: tool.name, description: tool.description, inputSchema: tool.inputSchema });
  }
  for (const [rows, naming] of [[projected, 'qualified'], [reserved, 'bare']] as const) {
    // The annotation makes the object literal an excess-property check: the
    // harness reads the model's text from `output` only (#1303).
    for (const tool of createPiMcpTools(rows, pool, naming)) tools.push({ name: tool.name, description: tool.description, parameters: tool.parameters as ToolRegistration['parameters'], replay: 'unsafe', execute: async (parameters, toolApi, ctx): Promise<ToolExecutionResult> => {
      const result = await tool.execute(toolApi.callId, parameters, ctx.abortSignal);
      // SAFETY: MCP CallToolResult fields are parsed JSON-RPC payloads, so `details` is always a JsonValue object.
      return { output: result.content, details: { ...result.details } as unknown as ToolExecutionResult['details'], isError: result.details.isError };
    } });
  }
  const authorize = gate === null ? undefined : async (toolCallId: string, call: ToolCall): Promise<string | undefined> => {
    const input = call.arguments as Record<string, unknown>;
    const verdict = await requestToolAuthorization(gate, { toolCallId, toolName: call.name, input, cwd: authority.canonicalHome });
    return verdict.decision === 'deny' ? formatToolAuthorizationDenial(verdict) : undefined;
  };
  const write = (frame: unknown) => process.stdout.write(`${JSON.stringify(frame)}\n`);
  const admitted = new Set<string>();
  const toolIds = new Map<string, string>();
  const pending = new Map<string, { resolve(): void; reject(error: Error): void }>();
  let engine: Awaited<ReturnType<typeof openDurableEngine>> | undefined;
  let started = false;
  const rejectPending = () => { for (const promise of pending.values()) promise.reject(new Error('durable transport closed')); pending.clear(); };
  const pendingShells=new Map<number,{resolve():void;reject(error:Error):void}>();
  const cleanup = async () => { for(const waiter of pendingShells.values())waiter.reject(new Error('durable shell custody ended'));pendingShells.clear();rejectPending(); if (engine) await engine.close(); await pool.close(); };
  // LF-only framing: `readline` would split a frame at a raw U+2028/U+2029 inside a JSON string.
  const lines = readJsonlLines(process.stdin, raw => {
    void (async () => {
      if (Buffer.byteLength(raw) > RPC_MAX_FRAME_BYTES) throw new Error('durable RPC frame exceeds limit');
      const command = object(JSON.parse(raw));
      const id = string(command.id), type = string(command.type);
      if(type==='shell_ack'){const pid=command.pid;if(typeof pid!=='number'||!pendingShells.has(pid))throw new Error('unknown shell acknowledgement');pendingShells.get(pid)!.resolve();pendingShells.delete(pid);write({type:'response',id,success:true});return;}
      if (type === 'tool_ack') {
        const callId = string(command.toolCallId); const waiter = pending.get(callId);
        if (!waiter) throw new Error('unknown durable tool acknowledgement');
        pending.delete(callId); admitted.add(callId); waiter.resolve(); write({ type: 'response', id, success: true }); return;
      }
      if (type === 'abort') { if (engine) await engine.abort(); write({ type: 'response', id, success: true }); return; }
      if (type === 'close') { await cleanup(); write({ type: 'response', id, success: true }); lines.close(); return; }
      if (type !== 'start' || started || (command.resume !== false && command.resume !== true)) throw new Error('invalid durable start');
      if (command.resume === true && command.projectionDigest !== projectionDigest) throw new Error('durable provider projection drift on recovery');
      started = true;
      engine = await openDurableEngine({ file, replicaRoot: root, binding: authority, sqliteProbe, models, model: { provider: expectedProvider, modelId }, instruction, resume: command.resume, ambient: process.env, tools,
        ...(authorize === undefined ? {} : { authorize }),
        shellOwnership:{own:pid=>new Promise<void>((resolve,reject)=>{pendingShells.set(pid,{resolve,reject});write({type:'tool_process',pid});}),released:pid=>write({type:'tool_process_closed',pid})},
        beforeTool: (nativeId, toolCallId, call) => new Promise<void>((resolve, reject) => {
          toolIds.set(nativeId, toolCallId);
          pending.set(toolCallId, { resolve, reject }); write({ type: 'tool_intent', toolCallId });
          write({ type: 'agent_event', event: withMcpIdentity({ type: 'tool_use', tool: call.name, toolCallId, input: call.arguments }, identities) });
        }),
        events: async events => { for (const event of events) {
          const toolCallId = event.type === 'tool_end' ? toolIds.get(event.callId) : undefined;
          if (event.type === 'tool_end' && event.entry !== undefined && toolCallId !== undefined && admitted.delete(toolCallId)) write({ type: 'tool_committed', toolCallId });
          for (const projectedEvent of projectDurableEvent(event)) {
            const normalized = projectedEvent.type === 'tool_result' && toolCallId ? { ...projectedEvent, toolCallId } : projectedEvent;
            write({ type: 'agent_event', event: withMcpIdentity(normalized, identities), ...(event.type === 'assistant' ? { usageId: String(event.entry.id) } : {}) });
          }
        } },
        completed: async () => { write({ type: 'durable_complete' }); },
      });
      write({ type: 'response', id, success: true, projectionDigest, workerPid:process.pid });
      void engine.run().catch((error: unknown) => {
        write({ type: 'durable_failed',
          ...(error instanceof DurableRunInterrupted ? { interrupted: true } : {}),
          ...(error instanceof DurableModelUnavailable ? { code: 'model_unavailable' } : {}),
        });
      });
    })().catch(() => { write({ type: 'durable_failed' }); process.exitCode = 1; lines.close(); void cleanup(); });
  });
  await lines.closed;
  await cleanup();
}
