// A Host simulator for the A3 runner prototype (#3413): snapshots, grants, the trusted proxy, instance
// launch and reclamation, and the measurements each run records. It stands in for the desktop Host so
// both routes meet the same Host behaviour; it is not the product's Host.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, chownSync, cpSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { launchCommand, sharedLibraries, SANDBOX_UID } from './platform.mjs';

export const FRAME_LIMIT_BYTES = 1_048_576;
export const STDERR_LIMIT_BYTES = 4096;
const CANCEL_GRACE_MS = 2_000;

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => JSON.stringify(value, (key, inner) => (inner && typeof inner === 'object' && !Array.isArray(inner)
  ? Object.fromEntries(Object.keys(inner).sort().map(name => [name, inner[name]]))
  : inner));

function ownBySandbox(target) {
  if (process.getuid() !== 0) return;
  chownSync(target, SANDBOX_UID, SANDBOX_UID);
}

/** Content digest over sorted relative paths with lengths and bytes, as the proposal's D1 defines it. */
export function contentDigest(dir) {
  const hash = createHash('sha256');
  const files = readdirSync(dir, { recursive: true }).map(String).filter(file => statSync(path.join(dir, file)).isFile()).sort();
  for (const file of files) {
    const bytes = readFileSync(path.join(dir, file));
    const name = Buffer.from(file.split(path.sep).join('/'));
    hash.update(`${name.length}:`).update(name).update(`${bytes.length}:`).update(bytes);
  }
  return hash.digest('hex');
}

/** Capability digest: operations' tools, effects and requests, permissions, credentials; no script bytes. */
export function capabilityDigest(manifest) {
  return sha256(canonical({
    author: manifest.id,
    operations: manifest.operations.map(op => ({ tool: op.tool, effect: op.effect, requests: op.requests ?? [] })),
    toolsets: manifest.toolsets.map(ts => ({ id: ts.id, permissions: ts.permissions ?? {}, credentials: ts.credentials ?? [] })),
  }));
}

/** A fake upstream on loopback standing in for api.tushare.pro, recording what reaches it. */
export async function startUpstream(networkFixture) {
  const received = [];
  let delayMs = 0;
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      received.push({ at: Date.now(), method: request.method, path: request.url, body });
      const entry = networkFixture.entries[0];
      setTimeout(() => {
        response.writeHead(entry.response.status, entry.response.headers);
        response.end(JSON.stringify(entry.response.json));
      }, delayMs);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    received,
    setDelay: ms => { delayMs = ms; },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

export class Host {
  constructor({ out, budgets, seccomp, landlockExec, upstream, secret, policy }) {
    this.out = out;
    this.budgets = budgets;
    this.seccomp = seccomp;
    this.landlockExec = landlockExec;
    this.upstream = upstream;
    this.secret = secret;
    this.policy = policy;
    this.launches = 0;
    this.grants = new Map();
    this.instances = new Set();
    this.libraries = new Map();
  }

  /** Stage 3 capture: copy the plugin into a Host-owned read-only snapshot keyed by its content digest. */
  snapshot(pluginDir) {
    const digest = contentDigest(pluginDir);
    const dir = path.join(this.out, 'snapshots', digest);
    if (!existsSync(dir)) {
      mkdirSync(path.dirname(dir), { recursive: true });
      cpSync(pluginDir, dir, { recursive: true });
      // On a desktop the snapshot belongs to the user who also runs the sandbox, so file modes alone protect
      // nothing; the sandbox must make it read-only. Mirror that ownership here.
      for (const file of [dir, ...readdirSync(dir, { recursive: true }).map(name => path.join(dir, String(name)))]) {
        ownBySandbox(file);
        chmodSync(file, statSync(file).isDirectory() ? 0o555 : 0o444);
      }
    }
    const manifest = JSON.parse(readFileSync(path.join(dir, 'byok.plugin.json'), 'utf8'));
    return { dir, digest, manifest, capability: capabilityDigest(manifest) };
  }

  /** Uninstall: the snapshot's folders are read-only, so a Host that is not root opens them before removing them. */
  removeSnapshot(snapshot) {
    if (!existsSync(snapshot.dir)) return;
    for (const file of [snapshot.dir, ...readdirSync(snapshot.dir, { recursive: true }).map(name => path.join(snapshot.dir, String(name)))]) {
      if (statSync(file).isDirectory()) chmodSync(file, 0o700);
    }
    rmSync(snapshot.dir, { recursive: true, force: true });
  }

  approve(snapshot, { ttlMs = 600_000 } = {}) {
    const grant = { id: randomUUID(), capability: snapshot.capability, expiresAt: Date.now() + ttlMs, revoked: false };
    this.grants.set(grant.id, grant);
    return grant;
  }

  /** Grants carry over only while the capability digest is unchanged (proposal D2). */
  grantFor(snapshot, grant) {
    if (!grant || grant.revoked || grant.expiresAt < Date.now()) return { ok: false, reason: 'grant_revoked' };
    if (grant.capability !== snapshot.capability) return { ok: false, reason: 'needs_reapproval' };
    return { ok: true };
  }

  revoke(grant) {
    grant.revoked = true;
    for (const instance of this.instances) if (instance.grant === grant) instance.revoke();
  }

  librariesOf(runner) {
    if (!this.libraries.has(runner)) this.libraries.set(runner, sharedLibraries(runner));
    return this.libraries.get(runner);
  }

  async launch({ runner, backend, snapshot, grant, key, limits = {}, mode = 'fixture', handshake = {}, privateTmpBytes = this.policy.privateTmpBytes }) {
    const allowed = this.grantFor(snapshot, grant);
    if (!allowed.ok) return { refused: allowed.reason };
    const instance = new Instance(this, { runner, backend, snapshot, grant, key, mode, privateTmpBytes, limits: { ...this.policy.limits, ...limits } });
    this.launches++;
    this.instances.add(instance);
    await instance.start(handshake);
    return instance;
  }
}

export class Instance {
  constructor(host, { runner, backend, snapshot, grant, key, mode, privateTmpBytes, limits }) {
    Object.assign(this, { host, runner, backend, snapshot, grant, key, mode, privateTmpBytes, limits });
    this.id = randomUUID();
    this.pending = new Map();
    this.nextId = 1;
    this.dispatched = new Map();
    this.proxyLog = [];
    this.inFlight = new AbortController();
    this.logs = [];
    this.stdout = [];
    this.stderr = '';
    this.exitStats = null;
    this.closedReason = null;
    this.exited = new Promise(resolve => { this.resolveExit = resolve; });
  }

  async start(handshake) {
    const { host } = this;
    const operations = this.snapshot.manifest.operations;
    const libraries = host.librariesOf(this.runner);
    const command = launchCommand({
      backend: this.backend, runner: this.runner, snapshot: this.snapshot.dir, libraries,
      seccompFile: host.seccomp.file, landlockExec: host.landlockExec, privateTmp: this.privateTmpBytes,
    });
    this.cgroup = host.budgets.create(`i-${this.id}`, this.limits);
    const argv = [...this.cgroup.prefix, ...command.argv];
    const seccompFd = command.seccompFd ? openSync(host.seccomp.file, 'r') : 'ignore';
    this.spawnedAt = performance.now();
    // The positive control inherits the Host's environment, as the existing stdio client merges it.
    const env = this.backend === 'none' ? { ...process.env, BYOK_SECRET_CANARY: host.secret } : {};
    this.child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe', seccompFd], env, detached: false });
    if (seccompFd !== 'ignore') closeSync(seccompFd);
    this.child.on('exit', (code, signal) => {
      this.exitedAt = performance.now();
      this.exitCode = code;
      this.exitSignal = signal;
      for (const waiter of this.pending.values()) waiter.reject(new Error(`instance exited (${code ?? signal})`));
      this.pending.clear();
      this.resolveExit({ code, signal });
    });
    this.child.stdin.on('error', () => {});
    let buffer = '';
    this.child.stdout.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        this.onLine(line);
      }
      // D7: one protocol frame is at most 1 MiB; a longer line closes the instance.
      if (Buffer.byteLength(buffer) > FRAME_LIMIT_BYTES) {
        buffer = '';
        this.close('protocol_error');
      }
    });
    this.child.stderr.on('data', chunk => {
      if (this.stderr.length < STDERR_LIMIT_BYTES) this.stderr = (this.stderr + chunk.toString('utf8')).slice(0, STDERR_LIMIT_BYTES);
    });
    const tools = operations.map(op => ({ name: op.tool, description: op.description, inputSchema: op.inputSchema }));
    const entry = this.snapshot.manifest.toolsets[0].entry.replace(/^\.\//, '');
    const entryDigest = sha256(readFileSync(path.join(this.snapshot.dir, entry)));
    this.startupDeadline = setTimeout(() => this.close('startup_timeout'), handshake.startupMs ?? host.policy.startupMs);
    if (handshake.withhold) {
      await this.exited;
      this.startError = this.closedReason;
      return;
    }
    try {
      this.handshakeResult = await this.request('byok/handshake', {
        protocol: handshake.protocol ?? 1,
        instanceId: this.id,
        snapshot: { root: command.snapshotRoot, entry, entryDigest: handshake.entryDigest ?? entryDigest },
        tools,
        // The engine's own cap sits below the cgroup's, leaving room for the process outside the JS heap.
        limits: { memoryBytes: this.limits.memoryBytes - host.policy.engineHeadroomBytes, callTimeoutMs: this.limits.callTimeoutMs },
      });
      await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'a3-host', version: '0' } });
      this.notify('notifications/initialized');
      this.listed = await this.request('tools/list', {});
      this.readyAt = performance.now();
    } catch (error) {
      this.startError = error.message;
    } finally {
      clearTimeout(this.startupDeadline);
    }
  }

  onLine(line) {
    this.stdout.push(line.length > 2048 ? `${line.slice(0, 2048)}…` : line);
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return this.close('protocol_error');
    }
    if (message.method === 'byok/fetch') return void this.proxyFetch(message);
    if (message.method === 'byok/pluginData') return void this.proxyPluginData(message);
    if (message.method === 'byok/log') return void this.logs.push(String(message.params?.message ?? '').slice(0, 512));
    if (message.method === 'byok/exitStats') return void (this.exitStats = message.params);
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.error) waiter.reject(Object.assign(new Error(message.error.message), { rpc: message.error }));
    else waiter.resolve(message.result);
  }

  send(message) {
    if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params });
  }

  request(method, params, id = this.nextId++) {
    return new Promise((resolve, reject) => {
      if (this.exitedAt !== undefined) return reject(new Error('instance exited'));
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  /** tools/call with the D7 budget: min(call budget, grant remainder); the Host closes the instance at the deadline. */
  async call(name, args, { timeoutMs = this.limits.callTimeoutMs } = {}) {
    const operation = this.snapshot.manifest.operations.find(op => op.tool === name);
    const budget = Math.max(0, Math.min(timeoutMs, this.grant.expiresAt - Date.now()));
    const id = this.nextId++;
    this.dispatched.set(id, { operation, done: false });
    const started = performance.now();
    // D7 at the deadline: abort the call, then close the instance after the grace. The runner gets the
    // budget too, and Route B's engine stops itself at it.
    const abortTimer = setTimeout(() => this.cancel(id), budget);
    const timer = setTimeout(() => this.close('deadline_exceeded'), budget + CANCEL_GRACE_MS);
    try {
      const result = await this.request('tools/call', { name, arguments: args, timeoutMs: budget }, id);
      return { ok: !result.isError, result, ms: performance.now() - started };
    } catch (error) {
      return { ok: false, error: error.rpc?.message ?? this.closedReason ?? error.message, ms: performance.now() - started };
    } finally {
      clearTimeout(abortTimer);
      clearTimeout(timer);
      this.dispatched.get(id).done = true;
    }
  }

  cancel(id) {
    this.notify('notifications/cancelled', { requestId: id, reason: 'user' });
  }

  async proxyFetch(message) {
    const { callId, url, method, body } = message.params ?? {};
    const deny = reason => {
      this.proxyLog.push({ at: Date.now(), callId, url, method, decision: 'denied', reason });
      this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32010, message: reason } });
    };
    const call = this.dispatched.get(callId);
    if (!call || call.done) return deny('no_dispatched_call');
    if (this.revoked || this.grant.revoked || this.grant.expiresAt < Date.now()) return deny('grant_revoked');
    let target;
    try {
      target = new URL(url);
    } catch {
      return deny('permission_denied');
    }
    // Read operations get only the declared host, method and path prefix (proposal D5).
    const scope = (call.operation.requests ?? []).find(request => target.protocol === 'https:' && target.hostname === request.host
      && request.methods.includes(method) && target.pathname.startsWith(request.pathPrefix));
    if (!scope) return deny('permission_denied');
    if (this.mode === 'fixture') {
      const fixture = JSON.parse(readFileSync(path.join(this.snapshot.dir, 'fixtures', 'network', `${this.snapshot.manifest.toolsets[0].id}.json`), 'utf8'));
      let sent;
      try {
        sent = body === undefined ? undefined : JSON.parse(body);
      } catch {
        return deny('fixture_miss');
      }
      const hit = fixture.entries.find(entry => entry.request.method === method && entry.request.url === url && canonical(entry.request.json) === canonical(sent));
      if (!hit) return deny('fixture_miss');
      this.proxyLog.push({ at: Date.now(), callId, url, method, decision: 'fixture' });
      return this.send({ jsonrpc: '2.0', id: message.id, result: { status: hit.response.status, headers: hit.response.headers, body: JSON.stringify(hit.response.json) } });
    }
    // Live: attach the credential at its declared JSON pointer, overriding anything the script put there.
    const credential = this.snapshot.manifest.toolsets[0].credentials?.find(entry => entry.host === target.hostname);
    let outgoing = body;
    if (credential?.placement.in === 'json-body') {
      const parsed = JSON.parse(body ?? '{}');
      parsed[credential.placement.pointer.slice(1)] = this.host.secret;
      outgoing = JSON.stringify(parsed);
    }
    // Logged when it leaves the Host; revocation aborts it in flight and the script gets no response.
    this.proxyLog.push({ at: Date.now(), callId, url, method, decision: 'forwarded' });
    try {
      const signal = AbortSignal.any([AbortSignal.timeout(this.limits.callTimeoutMs), this.inFlight.signal]);
      const response = await fetch(`http://127.0.0.1:${this.host.upstream.port}${target.pathname}`, { method, body: outgoing, headers: { 'content-type': 'application/json' }, signal });
      const text = (await response.text()).slice(0, FRAME_LIMIT_BYTES / 2);
      if (this.revoked) return deny('grant_revoked');
      this.send({ jsonrpc: '2.0', id: message.id, result: { status: response.status, headers: { 'content-type': response.headers.get('content-type') }, body: text } });
    } catch {
      deny(this.revoked ? 'grant_revoked' : 'upstream_unavailable');
    }
  }

  proxyPluginData(message) {
    const { callId, op, name, text } = message.params ?? {};
    const call = this.dispatched.get(callId);
    const reply = (error, result) => this.send({ jsonrpc: '2.0', id: message.id, ...(error ? { error: { code: -32010, message: error } } : { result }) });
    const log = decision => this.proxyLog.push({ at: Date.now(), callId, pluginData: op, name, decision });
    if (!call || call.done) return log('denied'), reply('no_dispatched_call');
    if (!/^[a-z0-9_-]{1,64}$/.test(String(name))) return log('denied'), reply('permission_denied');
    const access = this.snapshot.manifest.toolsets[0].permissions?.filesystem?.pluginData ?? 'none';
    // A read operation never gets a write handle (proposal D5).
    const writable = access === 'read-write' && call.operation.effect !== 'read';
    if (op === 'write' && !writable) return log('denied'), reply('permission_denied');
    if (op === 'read' && access === 'none') return log('denied'), reply('permission_denied');
    const dir = path.join(this.host.out, 'plugin-data', this.snapshot.manifest.id);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    if (op === 'write') {
      writeFileSync(file, String(text).slice(0, 65536));
      return log('allowed'), reply(null, {});
    }
    return log('allowed'), reply(null, { text: existsSync(file) ? readFileSync(file, 'utf8') : null });
  }

  revoke() {
    this.revoked = true;
    this.inFlight.abort();
    for (const [id, call] of this.dispatched) if (!call.done) this.cancel(id);
    setTimeout(() => this.close('grant_revoked'), CANCEL_GRACE_MS).unref();
  }

  /** Idempotent reclamation (proposal D7): stop the entry, give the grace, then the OS reclaims the tree. */
  close(reason) {
    if (this.closing) return this.closing;
    this.closedReason = reason;
    this.closing = (async () => {
      if (this.exitedAt === undefined) {
        this.child.kill('SIGKILL');
      }
      await this.exited;
      await this.reclaim();
    })();
    return this.closing;
  }

  async shutdown() {
    if (this.exitedAt === undefined && this.startError === undefined) {
      const started = performance.now();
      const timer = setTimeout(() => this.close('shutdown_timeout'), CANCEL_GRACE_MS);
      await this.request('byok/shutdown', {}).catch(() => {});
      await this.exited;
      clearTimeout(timer);
      this.shutdownMs = performance.now() - started;
    }
    if (!this.closing) {
      this.closedReason = this.closedReason ?? (this.startError ? 'start_failed' : 'shutdown');
      if (this.exitedAt === undefined) this.child.kill('SIGKILL');
      this.closing = (async () => {
        await this.exited;
        await this.reclaim();
      })();
    }
    return this.closing;
  }

  async reclaim() {
    if (this.reclaimed) return;
    this.reclaimed = true;
    // Wait for every process in the instance cgroup to be gone, then remove it. Anything still there after
    // 100 ms outlived the entry process (a child it started) and the OS-level reclaim kills it (D7).
    this.stragglersKilled = 0;
    for (let attempt = 0; attempt < 100; attempt++) {
      this.final = this.cgroup.read();
      if (this.final.procs === 0) break;
      if (attempt >= 5) this.stragglersKilled += this.cgroup.killAll() ?? 1;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    this.cgroupReleased = await this.cgroup.remove();
    this.host.instances.delete(this);
  }

  summary() {
    return {
      backend: this.backend,
      ready: this.readyAt !== undefined,
      startupMs: this.readyAt === undefined ? null : round(this.readyAt - this.spawnedAt),
      shutdownMs: this.shutdownMs === undefined ? null : round(this.shutdownMs),
      exit: { code: this.exitCode ?? null, signal: this.exitSignal ?? null, closedReason: this.closedReason },
      startError: this.startError ?? null,
      maxRssKb: this.exitStats?.maxRssKb ?? null,
      cgroup: this.final ?? null,
      cgroupReleased: this.cgroupReleased ?? null,
      stragglersKilled: this.stragglersKilled ?? null,
    };
  }
}

export const round = value => Math.round(value * 10) / 10;
