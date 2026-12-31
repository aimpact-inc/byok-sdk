import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { ToolAuthorizationVerdict } from '@byok-sdk/runtime';
import type { CancellableToolAuthorizationGate, ToolAuthorizationCall } from '@byok-sdk/runtime/internal';
import type { FileScopeGrant } from '@byok-sdk/runtime';
import type { ScopedFileDenial } from '@byok-sdk/runtime/internal';
import { fileScopeGateBinding } from '@byok-sdk/runtime/internal';
import {
  TOOL_AUTHORIZATION_GATE_ENV,
  type ToolAuthorizationIpcConfig,
  parseFileScopeDenial,
  parseToolAuthorizationCall,
  parseToolAuthorizationIpcConfig,
  parseToolAuthorizationVerdict,
  toolAuthorizationUnavailableVerdict,
} from '@byok-sdk/runtime/internal';

export {
  TOOL_AUTHORIZATION_GATE_ENV,
  type ToolAuthorizationIpcConfig,
  parseToolAuthorizationIpcConfig,
} from '@byok-sdk/runtime/internal';

export function setToolAuthorizationGateEnv(config: ToolAuthorizationIpcConfig | null, filePath: string): void {
  if (config === null) delete process.env[TOOL_AUTHORIZATION_GATE_ENV];
  else {
    writeFileSync(filePath, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
    process.env[TOOL_AUTHORIZATION_GATE_ENV] = filePath;
  }
}

/** Malformed inherited configuration must never turn a gated child into an ungated session. */
export function readToolAuthorizationGateEnv(): ToolAuthorizationIpcConfig | undefined {
  const filePath = process.env[TOOL_AUTHORIZATION_GATE_ENV];
  return filePath === undefined ? undefined : parseToolAuthorizationIpcConfig(JSON.parse(readFileSync(filePath, 'utf8')));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error('tool authorization request exceeds 1 MiB');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** One loopback endpoint per runtime process, closed with the runtime. */
export async function startToolAuthorizationIpc(
  gate: CancellableToolAuthorizationGate,
): Promise<{ readonly config: ToolAuthorizationIpcConfig; readonly fileScope?: FileScopeGrant; close(): Promise<void> }> {
  const token = randomBytes(32).toString('hex');
  const binding = fileScopeGateBinding(gate);
  let closed = false;
  const { createServer } = await import('node:http');
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(403).end();
      return;
    }
    if (request.url === '/file-scope-audit') {
      if (binding === undefined) {
        response.writeHead(404).end();
        return;
      }
      try {
        binding.onDeny(parseFileScopeDenial(await readBody(request)));
        response.writeHead(204).end();
      } catch {
        response.writeHead(400).end();
      }
      return;
    }
    if (request.url !== '/authorize-tool') {
      response.writeHead(404).end();
      return;
    }
    const caller = new AbortController();
    const disconnect = () => caller.abort();
    // The request body may be complete while the caller still awaits approval.
    response.once('close', disconnect);
    let verdict: ToolAuthorizationVerdict;
    try {
      const call = parseToolAuthorizationCall(await readBody(request));
      if (response.destroyed) return;
      verdict = closed ? toolAuthorizationUnavailableVerdict() : await gate.authorize(call, undefined, caller.signal);
    } catch {
      verdict = toolAuthorizationUnavailableVerdict('invalid tool authorization request');
    } finally {
      response.off('close', disconnect);
    }
    if (response.destroyed) return;
    if (closed && verdict.decision === 'allow') verdict = toolAuthorizationUnavailableVerdict();
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(verdict));
  });
  server.requestTimeout = gate.timeoutMs + 5_000;
  server.headersTimeout = 60_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('tool authorization IPC did not bind');
  const config = Object.freeze({ url: `http://127.0.0.1:${address.port}/authorize-tool`, token, timeoutMs: gate.timeoutMs });
  let closing: Promise<void> | undefined;
  return { config, ...(binding === undefined ? {} : { fileScope: binding.grant }), close() {
    if (closing) return closing;
    closed = true;
    closing = new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    return closing;
  } };
}

/**
 * Report one scoped-tool denial to the daemon's local audit. The deny has
 * already been enforced in the runtime when this runs; a transport failure
 * returns false and is never turned into an allow.
 */
export async function reportFileScopeDenial(config: ToolAuthorizationIpcConfig, denial: ScopedFileDenial): Promise<boolean> {
  try {
    const response = await fetch(new URL('/file-scope-audit', config.url), {
      method: 'POST', headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(denial), signal: AbortSignal.timeout(5_000), redirect: 'error',
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** Any transport or shape failure denies: a missing authority never grants execution. */
export async function requestToolAuthorization(config: ToolAuthorizationIpcConfig, call: ToolAuthorizationCall): Promise<ToolAuthorizationVerdict> {
  try {
    const response = await fetch(config.url, {
      method: 'POST', headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(call), signal: AbortSignal.timeout(config.timeoutMs + 5_000), redirect: 'error',
    });
    if (!response.ok) return toolAuthorizationUnavailableVerdict();
    return parseToolAuthorizationVerdict(await response.json());
  } catch { /* fall through */ }
  return toolAuthorizationUnavailableVerdict();
}
