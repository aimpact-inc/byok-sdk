import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';

export interface FakeMcpRequest {
  name: string;
  arguments: Record<string, unknown>;
}

export async function startFakeRemoteMcp(options: {
  /** A static token the server accepts instead of OAuth; it then publishes no OAuth metadata. */
  readonly bearer?: string;
  readonly callTool?: (request: FakeMcpRequest) => unknown;
  readonly revocation?: boolean;
  readonly registration?: false;
  readonly resourceMetadataPath?: string;
  readonly tools?: readonly string[];
  readonly upload?: (body: string, headers: IncomingHttpHeaders) => unknown;
} = {}) {
  const resourceMetadataPath = options.resourceMetadataPath ?? '/.well-known/oauth-protected-resource/mcp';
  const registrations: Record<string, unknown>[] = [];
  const refreshes: string[] = [];
  const revoked: string[] = [];
  let refreshToken = 'refresh-1';
  let accessToken = 'access-1';
  let rejectRefresh = false;
  let sseSize = 0;
  let challenge: string | null = null;
  let redirectUri: string | null = null;
  let origin: string;
  const json = (response: ServerResponse, body: unknown, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, origin);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const form = new URLSearchParams(body);
    switch (url.pathname) {
      case resourceMetadataPath:
        if (options.bearer !== undefined) {
          response.writeHead(404).end();
          return;
        }
        json(response, { resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ['default'] });
        return;
      case '/.well-known/oauth-authorization-server':
        json(response, {
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          ...(options.registration === false ? {} : { registration_endpoint: `${origin}/register` }),
          token_endpoint: `${origin}/token`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          token_endpoint_auth_methods_supported: ['none'],
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
          ...(options.revocation === false ? {} : { revocation_endpoint: `${origin}/revoke` }),
        });
        return;
      case '/register': {
        const data = JSON.parse(body);
        registrations.push(data);
        json(response, { ...data, client_id: 'public-client' }, 201);
        return;
      }
      case '/authorize': {
        challenge = url.searchParams.get('code_challenge');
        redirectUri = url.searchParams.get('redirect_uri');
        if (!redirectUri || url.searchParams.get('code_challenge_method') !== 'S256') {
          response.writeHead(400).end();
          return;
        }
        const callback = new URL(redirectUri);
        callback.searchParams.set('state', url.searchParams.get('state')!);
        callback.searchParams.set('code', 'authorization-code');
        callback.searchParams.set('iss', origin);
        response.writeHead(302, { location: callback.href }).end();
        return;
      }
      case '/token': {
        if (form.get('client_id') !== 'public-client' || form.get('resource') !== `${origin}/mcp`) {
          json(response, { error: 'invalid_client' }, 400);
          return;
        }
        if (form.get('grant_type') === 'refresh_token') {
          refreshes.push(form.get('refresh_token') ?? '');
          if (rejectRefresh || form.get('refresh_token') !== refreshToken) {
            json(response, { error: 'invalid_grant' }, 400);
            return;
          }
          refreshToken = `refresh-${refreshes.length + 1}`;
          accessToken = `access-${refreshes.length + 1}`;
        } else if (form.get('code') !== 'authorization-code' || form.get('redirect_uri') !== redirectUri
          || createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== challenge) {
          json(response, { error: 'invalid_grant' }, 400);
          return;
        }
        json(response, { token_type: 'Bearer', access_token: accessToken, refresh_token: refreshToken, expires_in: 3600 });
        return;
      }
      case '/revoke':
        revoked.push(form.get('token')!);
        response.writeHead(200).end();
        return;
      case '/upload':
        json(response, options.upload?.(body, request.headers) ?? { error: 'unsupported' });
        return;
      case '/mcp': {
        if (request.headers.authorization !== `Bearer ${options.bearer ?? accessToken}`) {
          response.writeHead(401, options.bearer === undefined
            ? { 'www-authenticate': `Bearer resource_metadata="${origin}${resourceMetadataPath}"` } : {}).end();
          return;
        }
        if (request.method === 'GET' || request.method === 'DELETE') {
          response.writeHead(405).end();
          return;
        }
        const message = JSON.parse(body);
        const envelope = { jsonrpc: '2.0', id: message.id };
        if (message.method === 'initialize') {
          json(response, { ...envelope, result: {
            protocolVersion: message.params.protocolVersion,
            serverInfo: { name: 'fake-remote-mcp', version: '1' },
            capabilities: { tools: {} },
          } });
        } else if (message.method === 'tools/list') {
          const result = { tools: (options.tools ?? ['echo']).map(name => ({ name, inputSchema: { type: 'object' } })) };
          if (sseSize > 0) {
            response.writeHead(200, { 'content-type': 'text/event-stream' })
              .end(`data: ${' '.repeat(sseSize)}${JSON.stringify({ ...envelope, result })}\n\n`);
          } else {
            json(response, { ...envelope, result });
          }
        } else if (message.method === 'tools/call') {
          json(response, { ...envelope, result: (await options.callTool?.(message.params)) ?? {
            content: [{ type: 'text', text: JSON.stringify(message.params.arguments) }],
          } });
        } else {
          response.writeHead(202).end();
        }
        return;
      }
      default: response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Fake MCP server has no TCP address');
  origin = `http://127.0.0.1:${address.port}`;
  return {
    url: `${origin}/mcp`,
    registrations, refreshes, revoked,
    oversizeSse(bytes: number) { sseSize = bytes; },
    rejectRefresh() { rejectRefresh = true; accessToken = 'expired'; },
    close() { server.close(); server.closeAllConnections(); },
  };
}
