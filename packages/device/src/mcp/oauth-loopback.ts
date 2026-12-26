import { createServer } from 'node:http';

/** A one-shot native OAuth redirect. The OS picks the port before registration. */
export async function listenForMcpOAuthCallback(state: string, signal: AbortSignal) {
  const { promise, resolve, reject } = Promise.withResolvers<{ code: string; issuer?: string }>();
  // The browser can return while the caller is still waiting for its opener.
  void promise.catch(() => {});
  const server = createServer((request, response) => {
    const callback = URL.parse(request.url ?? '/', 'http://127.0.0.1');
    if (request.method !== 'GET' || callback?.pathname !== '/callback') {
      response.writeHead(404).end();
      return;
    }
    if (callback.searchParams.get('state') !== state) {
      response.writeHead(400).end('Invalid authorization state.');
      return;
    }
    const code = callback.searchParams.get('code');
    const error = callback.searchParams.has('error');
    if (!code || error) {
      response.writeHead(400).end('Authorization was not completed. You can close this tab.');
      reject(new Error('The authorization server did not return an authorization code.'));
      return;
    }
    const issuer = callback.searchParams.get('iss');
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      .end('Authorization received. You can close this tab.');
    resolve({ code, ...(issuer === null ? {} : { issuer }) });
  });

  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const close = () => {
    signal.removeEventListener('abort', abort);
    server.close();
    server.closeAllConnections();
  };
  try {
    signal.throwIfAborted();
    await new Promise<void>((ready, failed) => {
      server.once('error', failed);
      server.listen(0, '127.0.0.1', ready);
    });
    signal.throwIfAborted();
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('OAuth callback listener has no TCP address');
    return { redirectUrl: new URL(`http://127.0.0.1:${address.port}/callback`), result: promise, close };
  } catch (error) {
    close();
    throw error;
  }
}
