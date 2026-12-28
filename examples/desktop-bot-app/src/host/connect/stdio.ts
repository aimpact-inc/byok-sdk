import type { Readable, Writable } from 'node:stream';
import { MCP_SERVER_MAX_IN_FLIGHT, MCP_SERVER_MAX_LINE_BYTES } from '@byok-sdk/device/mcp-server';
import { MCP_SERVER_MAX_FRAME_BYTES } from '@byok-sdk/device/mcp-server';
import { filePortStore } from '../personal-host.ts';
import { inboundMcpPortFile, inboundMcpPost } from './endpoint.ts';
import { INBOUND_MCP_KEY_ENV, INBOUND_MCP_STDIO_PATH } from './types.ts';

/** Bounded newline framing for stdin and the SDK HTTP transport's SSE replies. */
async function* lines(chunks: AsyncIterable<Uint8Array>, maximum: number): AsyncGenerator<string> {
  let pending: Uint8Array[] = [];
  let length = 0;
  for await (const bytes of chunks) {
    let from = 0;
    while (from < bytes.length) {
      const end = bytes.indexOf(10, from);
      const part = bytes.subarray(from, end < 0 ? bytes.length : end);
      length += part.length;
      if (length > maximum) throw new Error('Inbound MCP frame exceeds the size limit');
      pending.push(part);
      if (end < 0) break;
      yield new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(pending, length));
      pending = [];
      length = 0;
      from = end + 1;
    }
  }
}

/**
 * The Host's HTTP transport already runs serveMcpOverStdio internally. Relay
 * frames to that core so discovery, authentication and revocation stay live on
 * every stdio request.
 */
export async function runInboundMcpStdio(hostStorageRoot: string, args: readonly string[],
  io: { input: Readable; output: Writable } = { input: process.stdin, output: process.stdout }): Promise<number> {
  if (args.length !== 0) throw new Error('byok-inbound-mcp-stdio takes no arguments');
  const key = process.env[INBOUND_MCP_KEY_ENV];
  const stop = new AbortController();
  const inflight = new Set<Promise<void>>();
  let session: string | undefined;
  let initializing: Promise<void> | undefined;
  let endpoint: string | undefined;
  const write = (line: string) => new Promise<void>((resolve, reject) => {
    if (Buffer.byteLength(line) > MCP_SERVER_MAX_FRAME_BYTES) {
      reject(new Error('Inbound MCP response exceeds the size limit'));
      return;
    }
    io.output.write(`${line}\n`, error => error ? reject(error) : resolve());
  });
  const fail = (id: string | number | null, code: number, message: string) =>
    write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));

  const relay = async (frame: string, id: string | number | null, method: unknown, notification: boolean): Promise<void> => {
    if (!key) {
      if (!notification) await fail(id, -32000, 'Set BYOK_INBOUND_MCP_KEY to an inbound MCP key');
      return;
    }
    const timeout = AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]);
    try {
      if (!endpoint) {
        const port = await filePortStore(inboundMcpPortFile(hostStorageRoot)).read();
        if (port === null) throw new Error('Inbound MCP listener unavailable');
        endpoint = `http://127.0.0.1:${port}${INBOUND_MCP_STDIO_PATH}`;
      }
      const reply = await fetch(endpoint, inboundMcpPost(key, frame, timeout, session));
      const contentType = reply.headers.get('content-type');
      if (reply.ok && method === 'initialize') session = reply.headers.get('mcp-session-id') ?? undefined;
      if (reply.status === 202 || reply.status === 204) return;
      if (contentType === 'application/json') {
        const body = await reply.text();
        if (!notification) await write(body);
      } else if (reply.ok && contentType === 'text/event-stream' && reply.body) {
        for await (const line of lines(responseChunks(reply.body), MCP_SERVER_MAX_FRAME_BYTES + 6)) {
          if (line.startsWith('data: ')) await write(line.slice(6));
        }
      } else {
        await reply.body?.cancel();
        if (!notification) {
          await fail(id, -32000, reply.status === 401 ? 'Inbound MCP key is invalid or revoked'
            : 'The desktop Host could not accept the inbound MCP request');
        }
      }
    } catch {
      if (!notification && !stop.signal.aborted) {
        await fail(id, -32000, 'Inbound MCP is unavailable. Start the desktop Host and enable inbound MCP.');
      }
    }
  };

  try {
    for await (const frame of lines(io.input, MCP_SERVER_MAX_LINE_BYTES)) {
      if (!frame.trim()) continue;
      let message: { jsonrpc?: unknown; method?: unknown; id?: unknown } | null;
      try { message = JSON.parse(frame); }
      catch { await fail(null, -32700, 'Invalid JSON'); continue; }
      const id = typeof message?.id === 'string' || typeof message?.id === 'number' ? message.id : null;
      const notification = message?.jsonrpc === '2.0' && typeof message.method === 'string' && !Object.hasOwn(message, 'id');
      if (initializing) await initializing;
      if (inflight.size >= MCP_SERVER_MAX_IN_FLIGHT && message?.method !== 'notifications/cancelled') {
        if (!notification) await fail(id, -32000, 'Too many inbound MCP requests');
        continue;
      }
      const pending = relay(frame, id, message?.method, notification).catch(() => { stop.abort(); });
      inflight.add(pending);
      void pending.finally(() => inflight.delete(pending));
      if (message?.method === 'initialize') initializing = pending;
      if (stop.signal.aborted) break;
    }
    await Promise.all(inflight);
    return Number(stop.signal.aborted);
  } catch {
    stop.abort();
    await Promise.all(inflight);
    return 1;
  } finally {
    if (key && session && endpoint) {
      await fetch(endpoint, { method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(1000),
        headers: { authorization: `Bearer ${key}`, 'mcp-session-id': session } }).catch(() => {});
    }
  }
}

async function* responseChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      yield chunk.value;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
