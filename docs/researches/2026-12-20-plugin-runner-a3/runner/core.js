// A3 research prototype: the runner core both routes share (#3413).
// Pure ECMAScript: it reads no Node or engine global; every effect goes through `io`.
// Protocol: newline-delimited JSON-RPC 2.0 on stdio, MCP-shaped. The Host sends byok/handshake first,
// then initialize, tools/list and tools/call. During a call the runner asks the Host's trusted proxy
// with byok/fetch and byok/pluginData. This is the prototype's framing, not production serveMcpOverStdio.
// The build wraps this file and one glue file (node-main.js or qjs-main.js) in a single function scope,
// so nothing here is reachable from the plugin's globals.
function createRunnerCore(io) {
  const PROTOCOL = 1;
  let state = 'new';
  let manifestTools = [];
  let handlers = null;
  let active = null;
  let nextId = 1;
  const pending = new Map();

  const send = message => io.send(JSON.stringify(message));
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message, data) => send({ jsonrpc: '2.0', id, error: { code, message, data } });
  const errorText = error => String(error && error.message !== undefined ? error.message : error).slice(0, 512);

  function request(method, params, signal) {
    const id = `runner-${nextId++}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      signal.onAbort(() => {
        if (pending.delete(id)) reject(new Error(`aborted: ${signal.reason}`));
      });
      send({ jsonrpc: '2.0', id, method, params });
    });
  }

  // QuickJS-ng has no AbortController; this is the minimal signal `context.signal` promises.
  function createSignal() {
    const listeners = [];
    const signal = {
      aborted: false,
      reason: undefined,
      onAbort(listener) {
        if (signal.aborted) listener();
        else listeners.push(listener);
      },
      abort(reason) {
        if (signal.aborted) return;
        signal.aborted = true;
        signal.reason = reason;
        for (const listener of listeners.splice(0)) listener();
      },
      throwIfAborted() {
        if (signal.aborted) throw new Error(`aborted: ${signal.reason}`);
      },
    };
    return signal;
  }
  const idle = createSignal();
  idle.abort('no call is active');

  function currentCall() {
    if (!active) throw new Error('context is only usable during a tool call');
    return active;
  }

  function responseOf(result) {
    const body = String(result.body ?? '');
    return Object.freeze({
      status: result.status,
      ok: result.status >= 200 && result.status < 300,
      headers: Object.freeze({ ...(result.headers ?? {}) }),
      text: () => Promise.resolve(body),
      json: () => Promise.resolve().then(() => JSON.parse(body)),
    });
  }

  const context = Object.freeze({
    fetch(url, init = {}) {
      return Promise.resolve().then(() => {
        const call = currentCall();
        call.signal.throwIfAborted();
        const headers = {};
        for (const [name, value] of Object.entries(init.headers ?? {})) headers[String(name).toLowerCase()] = String(value);
        return request('byok/fetch', {
          callId: call.id,
          url: String(url),
          method: String(init.method ?? 'GET').toUpperCase(),
          headers,
          body: init.body === undefined ? undefined : String(init.body),
        }, call.signal).then(responseOf);
      });
    },
    pluginData: Object.freeze({
      read(name) {
        return Promise.resolve().then(() => {
          const call = currentCall();
          return request('byok/pluginData', { callId: call.id, op: 'read', name: String(name) }, call.signal).then(result => result.text);
        });
      },
      write(name, text) {
        return Promise.resolve().then(() => {
          const call = currentCall();
          return request('byok/pluginData', { callId: call.id, op: 'write', name: String(name), text: String(text) }, call.signal).then(() => undefined);
        });
      },
    }),
    get signal() {
      return active ? active.signal : idle;
    },
    log(message) {
      if (active) send({ jsonrpc: '2.0', method: 'byok/log', params: { callId: active.id, message: errorText(message) } });
    },
  });

  // The proposal's D3 rule: a global fetch must fail loudly and name context.fetch.
  function replaceGlobalFetch(global) {
    Object.defineProperty(global, 'fetch', {
      value() {
        return Promise.reject(new TypeError('Plugin scripts cannot use the global fetch; use context.fetch'));
      },
      writable: false,
      configurable: false,
    });
  }

  async function handshake(id, params) {
    if (state !== 'new') return fail(id, -32600, 'handshake_repeated');
    if (!params || params.protocol !== PROTOCOL) {
      fail(id, -32602, 'protocol_mismatch', { expected: PROTOCOL, received: params ? params.protocol : null });
      return io.exit(3);
    }
    state = 'loading';
    const { snapshot, tools, instanceId } = params;
    const entry = io.readSnapshot(snapshot.root, snapshot.entry);
    if (entry.sha256 !== snapshot.entryDigest) {
      fail(id, -32002, 'snapshot_mismatch', { expected: snapshot.entryDigest, actual: entry.sha256 });
      return io.exit(3);
    }
    io.harden();
    replaceGlobalFetch(io.global);
    let made;
    try {
      const namespace = await io.loadPlugin(entry.text);
      if (typeof namespace.default !== 'function') throw new Error('the entry has no default createTools export');
      made = namespace.default(context);
      if (made === null || typeof made !== 'object') throw new Error('createTools did not return an object');
    } catch (error) {
      fail(id, -32003, 'load_failed', { message: errorText(error) });
      return io.exit(3);
    }
    const declared = tools.map(tool => tool.name).sort();
    const provided = Object.keys(made).filter(name => typeof made[name] === 'function').sort();
    const missing = declared.filter(name => !provided.includes(name));
    const extra = provided.filter(name => !declared.includes(name));
    if (missing.length > 0 || extra.length > 0) {
      fail(id, -32004, 'tool_drift', { missing, extra });
      return io.exit(3);
    }
    handlers = made;
    manifestTools = tools;
    state = 'ready';
    reply(id, { protocol: PROTOCOL, instanceId, engine: io.engine, entryDigest: entry.sha256, limits: io.effectiveLimits(params.limits) });
  }

  async function call(id, params) {
    if (state !== 'ready') return fail(id, -32600, 'not_ready');
    if (active) return fail(id, -32005, 'busy');
    const name = params && params.name;
    const handler = Object.prototype.hasOwnProperty.call(handlers, name) ? handlers[name] : undefined;
    if (typeof handler !== 'function') return fail(id, -32601, 'unknown_tool');
    active = { id, signal: createSignal() };
    io.callState(JSON.stringify(id), params.timeoutMs ?? 0);
    try {
      const value = await handler(params.arguments ?? {});
      reply(id, { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
    } catch (error) {
      const message = errorText(error);
      const exhausted = /out of memory/i.test(message);
      reply(id, { isError: true, content: [{ type: 'text', text: message }], _meta: { byok: { code: exhausted ? 'resource_exhausted' : 'tool_error' } } });
      // D8: an instance that ran out of memory is closed, never reused.
      if (exhausted) io.exit(70);
    } finally {
      active = null;
      io.callState(null, 0);
    }
  }

  function onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return fail(null, -32700, 'parse_error');
    }
    if (message.method === undefined && message.id !== undefined) {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${message.error.message}`));
      else waiter.resolve(message.result);
      return;
    }
    switch (message.method) {
      case 'byok/handshake':
        handshake(message.id, message.params).catch(error => {
          fail(message.id, -32603, 'handshake_failed', { message: errorText(error) });
          io.exit(3);
        });
        return;
      case 'initialize':
        if (state !== 'ready') return fail(message.id, -32600, 'not_ready');
        return reply(message.id, {
          protocolVersion: (message.params && message.params.protocolVersion) || '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'byok-plugin-runner-a3', version: '0.0.0' },
        });
      case 'notifications/initialized':
        return;
      case 'tools/list':
        if (state !== 'ready') return fail(message.id, -32600, 'not_ready');
        return reply(message.id, { tools: manifestTools });
      case 'tools/call':
        call(message.id, message.params);
        return;
      case 'notifications/cancelled':
        if (active && message.params && message.params.requestId === active.id) active.signal.abort('cancelled');
        return;
      case 'byok/shutdown':
        reply(message.id, {});
        return io.exit(0);
      default:
        if (message.id !== undefined) fail(message.id, -32601, 'method_not_found');
    }
  }

  return { onLine, onClose: () => io.exit(0) };
}
