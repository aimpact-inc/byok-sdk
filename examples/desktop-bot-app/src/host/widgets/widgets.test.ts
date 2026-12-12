import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FIN_UI_LIMITS } from '@aimpact-inc/fin-ui-spec';
import { BotCollaboration } from '@byok-sdk/bot-collaboration';
import * as sdkClient from '@byok-sdk/client';
import * as runtimeAdapters from '@byok-sdk/client/adapters';
import { requestTaskAssertion } from '@byok-sdk/client/assertion-client';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import type { JsonValue } from '@byok-sdk/core';
import { composeReportPayload, reportEnvelopeFits } from '@byok-sdk/protocol/report-layout';
import { RETRY_SCENARIO, VALID_SPEC } from '@byok-sdk/protocol/report-layout/testing';
import * as sdkServer from '@byok-sdk/server';
import { DesktopResultRuntime } from '../../test/result-runtime.test-support.ts';
import { widgetTestLaunch, widgetTestServer } from '../../test/widget-server.test-support.ts';
import { ADDED, CHANGE_LIST_BYTE_ARGS, changeListSnapshotOfSize, GOLDEN, HOST_REFUSED, LIVE_UPDATES, type HostSituation } from '../../widgets/fixtures.ts';
import { WIDGET_LIMITS } from '../../widgets/limits.ts';
import type { BaseModelArgs, FinanceModelArgs, ModelArgs, SnapshotRef, WidgetItemId } from '../../widgets/spec.ts';
import type { WidgetErrorCode } from '../../widgets/types.ts';
import { composeHost, type ComposedHost, type HostCompositionOptions } from '../compose.ts';
import { Conversation } from '../k8/conversation.ts';
import { waitForTurnEnd } from '../../../../../scripts/testing/host-turn.ts';
import { copyDigest, defaultReportExtensions } from '../reports/defaults.ts';
import type { ReportBlockOutcome, ReportExtensions } from '../reports/extensions.ts';
import { HostStore } from '../store/store.ts';
import type { WidgetCaller } from '../store/types.ts';
import { encodeJson, PATCH_REPORT_INPUT_SCHEMA, READ_REPORT_INPUT_SCHEMA, REPORT_INPUT_SCHEMA, REPORT_PATCH_ROUTE, REPORT_READ_ROUTE, REPORT_ROUTE, WIDGET_CATALOG, WIDGET_ROUTE, WIDGET_TOOLSET_AUDIENCE, WIDGET_TOOLSET_ID, widgetToolset } from './protocol.ts';
import { lateWidgetRoute, WidgetService } from './service.ts';
import { resolveSnapshot } from './snapshot.ts';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import { offlineFetch } from '../effects/fake-tools.ts';

const OTHER_AUDIENCE = 'other-audience';
const WRITER = { id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Short answers.', model: 'pi' };
const progress = (value: number, replaces?: WidgetItemId): BaseModelArgs =>
  ({ component: 'progress', props: { label: 'Backfill', value }, ...(replaces === undefined ? {} : { replaces }) });

const widgetServer = widgetTestServer();
const THREAD_TITLE = 'Widget work';

let root: string;
const cleanups: (() => unknown)[] = [];
beforeEach(async () => {
  // Short and real: the daemon's mutex socket path must fit the platform limit.
  root = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-wdg-')));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

interface Reply { result?: { tools?: { name: string; description?: string; inputSchema: unknown }[]; content?: { text: string }[]; structuredContent?: unknown; isError?: boolean }; error?: { code: number; message: string } }

/** A stdio MCP client. `call` takes the arguments as JSON text, so a test can send what `JSON.stringify` cannot write. */
function mcpClient({ command, args = [] }: { command: string; args?: readonly string[] }) {
  const child = spawn(command, args, { stdio: 'pipe' });
  let stderr = '', id = 0;
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const waiting = new Map<number, (reply: Reply) => void>();
  createInterface({ input: child.stdout }).on('line', line => {
    const reply = JSON.parse(line) as Reply & { id: number };
    waiting.get(reply.id)?.(reply);
  });
  const request = (method: string, params: string) => new Promise<Reply>((resolve, reject) => {
    const requestId = ++id;
    const onExit = (code: number | null) => {
      waiting.delete(requestId);
      reject(new Error(`The widget child exited with ${code}: ${stderr}`));
    };
    waiting.set(requestId, reply => {
      waiting.delete(requestId);
      child.off('exit', onExit);
      resolve(reply);
    });
    child.once('exit', onExit);
    child.stdin.write(`{"jsonrpc":"2.0","id":${requestId},"method":"${method}","params":${params}}\n`);
  });
  cleanups.push(() => { child.kill(); });
  return {
    list: () => request('tools/list', '{}'),
    call: (json: string | undefined, tool = 'render_widget') => request('tools/call', `{"name":"${tool}"${json === undefined ? '' : `,"arguments":${json}`}}`),
    stderr: () => stderr,
  };
}
const failureOf = ({ result }: Reply) => {
  expect(result?.isError).toBe(true);
  return JSON.parse(result!.content![0]!.text) as { error: string };
};

/** A real Host: server, listener, daemon, K8 and store. Only the runtime that would run the model is a stub. */
async function openHost(options: Pick<HostCompositionOptions, 'reportExtensions'> = {}) {
  const adapter = new DesktopResultRuntime();
  vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([adapter]);
  const createServerSpy = vi.spyOn(sdkServer, 'createByokServer');
  const openStore = vi.spyOn(HostStore, 'open');
  const openConversation = vi.spyOn(Conversation, 'open');
  // A second audience lets a test mint a real assertion that the widget route must refuse.
  const createDaemon = sdkClient.createDaemonWithAdapters;
  vi.spyOn(sdkClient, 'createDaemonWithAdapters').mockImplementation((config, ...rest) =>
    createDaemon({ ...config, deviceAssertion: { audiences: [WIDGET_TOOLSET_AUDIENCE, OTHER_AUDIENCE] } }, ...rest));
  const changed = vi.fn();
  const host: ComposedHost = await composeHost({
    productId: 'byok-widget-test', productName: 'BYOK Widget Test', releaseVersion: '0.0.1', storeDir: path.join(root, 'store'),
    hostStorageRoot: path.join(root, 'home'), deviceCredentials: new InMemoryDeviceCredentialBackend(), widgetServer,
    effectsRunner: { command: process.execPath, args: ['-e', '0'] }, effectsToolsFetch: offlineFetch, onChanged: changed,
    ...options,
  });
  let closed: Promise<void> | undefined;
  const close = () => closed ??= host.close();
  cleanups.push(close);
  await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
  const { handlers } = host.domains;
  const server = createServerSpy.mock.results[0]!.value as sdkServer.ByokServer;
  const store = openStore.mock.results.at(-1)!.value as HostStore;
  const conversation = await (openConversation.mock.results[0]!.value as Promise<Conversation>);
  await handlers['settings.setProviders']({ configuration: {
    coordinator: 'pi', overlays: { pi: { classification: { tier: 'fast', capabilities: ['coding'] } } },
  } });
  await handlers['bot.save']({ ...WRITER, autonomy: 'auto' });
  const { threadId } = await handlers['thread.open']({ requestId: 'widgets', botId: WRITER.id, title: THREAD_TITLE, provider: 'pi' });

  // K8 reads task attempts too (`HostExecutionCore.reconcile`), so the hook takes only the widget service's read.
  const attempt = server.tasks.attempt;
  let duringRead: (() => unknown) | undefined;
  vi.spyOn(server.tasks, 'attempt').mockImplementation(async taskId => {
    const act = new Error().stack?.includes('WidgetService') ? duringRead : undefined;
    if (act) duringRead = undefined;
    const read = await attempt(taskId);
    await act?.();
    return read;
  });
  /** Runs `act` once, after the next call's last read and before its write. */
  const beforeNextWrite = (act: () => unknown) => { duringRead = act; };

  const started = async (turnId: string) => {
    const { start, taskId } = await vi.waitFor(() => {
      const taskId = conversation.bot.core.intent(turnId)?.taskId;
      const start = adapter.starts.find(input => input.manifest.taskId === taskId);
      if (taskId === undefined || !start) {
        const turn = conversation.bot.snapshot().turns[turnId];
        throw new Error(`Turn ${turnId} is not running (${turn?.conclusion ?? turn?.status ?? 'unrecorded'})`);
      }
      return { start, taskId };
    }, { timeout: 15_000 });
    const server = (name: string) => widgetTestLaunch(start, name);
    const launch = await server(WIDGET_TOOLSET_ID);
    const mint = async (from = launch, audience: string = WIDGET_TOOLSET_AUDIENCE) => {
      const issued = await requestTaskAssertion({ contextFile: from.args!.at(-1)!, audience });
      if (!issued.ok) throw new Error(`No assertion: ${issued.code}`);
      return issued.assertion;
    };
    return { turnId, taskId, launch, server, mint, agentRef: start.manifest.agentRef!, session: adapter.sessions.get(taskId)! };
  };
  const send = async (actionId: string) => started((await handlers['thread.send']({ actionId, botId: WRITER.id, threadId, text: actionId })).turnId);
  const first = await send('a1');
  const serverUrl = first.launch.args!.at(-2)!;
  const post = (body: string) => fetch(new URL(WIDGET_ROUTE, serverUrl), { method: 'POST', body });
  const render = async (assertion: unknown, args: unknown) =>
    await (await post(JSON.stringify({ assertion, arguments: args }))).json() as { ok: boolean; value?: unknown; failure?: { error: string } };
  return { host, close, handlers, store, conversation, changed, first, threadId, serverUrl, post, render, send, started, beforeNextWrite };
}

describe('render_widget through the real Host and child', { timeout: 60_000 }, () => {
  it('lists and renders with the definition that composeHost installs, also after the user edits toolsets', async () => {
    const { handlers, host, store, changed, first, threadId, serverUrl, send } = await openHost();
    expect(first.launch).toMatchObject({ command: widgetServer.command, args: [...widgetServer.args, serverUrl, expect.any(String)] });
    const probe = mcpClient({ ...first.launch, args: first.launch.args!.slice(0, -1) });
    const task = {
      list: () => first.launch.request<Reply>('tools/list'),
      call: (json: string) => first.launch.request<Reply>('tools/call', { name: 'render_widget', arguments: JSON.parse(json) }),
    };
    for (const client of [probe, task]) {
      const tools = (await client.list()).result?.tools;
      expect(tools).toMatchObject([
        { name: 'render_widget', inputSchema: WIDGET_CATALOG.inputSchema }, { name: 'compose_report', inputSchema: REPORT_INPUT_SCHEMA },
        { name: 'patch_report', inputSchema: PATCH_REPORT_INPUT_SCHEMA }, { name: 'read_report', inputSchema: READ_REPORT_INPUT_SCHEMA },
      ]);
      expect(tools?.[0]?.description).toMatch(/no asOf/i);
      expect(tools?.[0]?.description).toMatch(/only metric_compare takes props\.metrics/i);
      expect(tools?.[0]?.description).toContain(`${FIN_UI_LIMITS.COMPARE_METRICS_MIN} to ${FIN_UI_LIMITS.COMPARE_METRICS_MAX}`);
      expect(tools?.[1]?.description).toMatch(/report_root/);
      expect(tools?.[1]?.description).toContain(REPORT_INPUT_SCHEMA.description);
    }

    changed.mockClear();
    expect((await task.call(JSON.stringify(progress(35)))).result).toMatchObject({ structuredContent: { id: 'w1', rev: 1 } });
    expect(changed).toHaveBeenCalled();
    // The Host spends each assertion once, so a second success needs a new one.
    expect((await task.call(JSON.stringify(progress(50, 'w1')))).result).toMatchObject({ structuredContent: { id: 'w1', rev: 2 } });
    expect(failureOf(await task.call('{"component":"price_chart","props":{},"snapshotRef":{"server":"s","tool":"t","input":{}}}')).error).toBe('SNAPSHOT_REF_UNRESOLVED');
    expect(failureOf(await mcpClient(first.launch).call('{"component":"progress","props":{"label":"","value":1e999}}')).error).toBe('WIDGET_INVALID');
    expect(store.widgets(WRITER.id)).toMatchObject([{ anchor: 1, item: { id: 'w1', rev: 2, props: { value: 50 } } }]);
    expect((await handlers['board.view']({ botId: WRITER.id, threadId })).thread!.items.filter(item => item.kind === 'widget'))
      .toMatchObject([{ key: 'w1', rev: 2, folded: false }]);

    const empty = await handlers['settings.toolsets'](undefined);
    expect(empty.toolsets).toEqual([]);
    const saved = await handlers['settings.saveToolset']({
      id: 'docs', config: { mcpServers: { docs: { command: process.execPath } } }, expectedRevision: empty.revision,
    });
    if (!saved.ok) throw new Error(saved.message);
    expect(saved.registry.toolsets.map(({ id }) => id)).toEqual(['docs']);
    const removed = await handlers['settings.removeToolset']({ id: 'docs', expectedRevision: saved.registry.revision });
    expect(removed.ok).toBe(true);
    await handlers['settings.reloadToolsets'](undefined);
    expect(host.daemon.status().toolsets.toolsets).toEqual([]);

    await first.session.finish({}, true, 'Done');
    const second = await send('a2');
    expect((await mcpClient(second.launch).call(JSON.stringify(progress(1)))).result).toMatchObject({ structuredContent: { id: 'w2', rev: 1 } });
  });

  it('maps a missing context and every route failure to a fixed error, and sends nothing without an assertion', async () => {
    const { first } = await openHost();
    const answers: ((response: ServerResponse) => void)[] = [];
    const bodies: string[] = [];
    const fake = createServer((request: IncomingMessage, response: ServerResponse) => {
      let body = '';
      request.on('data', chunk => { body += String(chunk); });
      request.on('end', () => { bodies.push(body); answers.shift()!(response); });
    }).listen(0, '127.0.0.1');
    await once(fake, 'listening');
    cleanups.push(() => { fake.close(); });
    const fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    const contextFile = first.launch.args!.at(-1)!;
    const client = (...context: string[]) => mcpClient({ ...widgetServer, args: [...widgetServer.args, fakeUrl, ...context] });
    const call = JSON.stringify(progress(1));
    for (const context of [[], [path.join(root, 'missing')]]) expect((await client(...context).call(call)).error?.code).toBe(-32001);
    expect(bodies).toEqual([]);

    const task = client(contextFile);
    const codes: (number | undefined)[] = [];
    for (const status of [401, 400, 503, 500]) {
      answers.push(response => response.writeHead(status).end('{"error":"canary-from-route"}'));
      codes.push((await task.call(call)).error?.code);
    }
    answers.push(response => response.writeHead(307, { location: '/elsewhere' }).end());
    answers.push(response => response.writeHead(200).end('not JSON'));
    answers.push(response => response.destroy());
    for (let index = 0; index < 3; index++) {
      const { error } = await task.call(call);
      codes.push(error?.code);
      expect(error?.message).toBe('The widget Host is unavailable');
    }
    expect(codes).toEqual([-32001, -32002, -32002, -32002, -32002, -32002, -32002]);
    expect(bodies).toHaveLength(7);
    expect(task.stderr()).toBe('');
  });

  it('refuses every other assertion, task and toolset with its own error and writes nothing', async ({ signal }) => {
    const { handlers, store, conversation, first, render, post, send } = await openHost();
    const writeWidget = vi.spyOn(store, 'writeWidget');
    const status = async (assertion: unknown) => (await post(JSON.stringify({ assertion, arguments: progress(1) }))).status;
    expect(await status(await first.mint(first.launch, OTHER_AUDIENCE))).toBe(401);
    expect(await status('forged')).toBe(401);
    const spent = await first.mint();
    expect(await render(spent, { component: 'nope' })).toMatchObject({ failure: { error: 'WIDGET_UNKNOWN_COMPONENT' } });
    expect(await status(spent)).toBe(401);
    const caller = (taskId: string, agentRef = first.agentRef) => conversation.widgetCaller(taskId, agentRef).activeTurn()?.id;
    expect([caller(first.taskId), caller('another-task'), caller(first.taskId, { ...first.agentRef, agentId: 'critic' }),
      caller(first.taskId, { ...first.agentRef, profileRevision: '99' })]).toEqual([first.turnId, undefined, undefined, undefined]);

    // A user toolset that also takes assertions for this audience still names itself in them.
    const inactive = { ok: false, failure: { error: 'WIDGET_TASK_INACTIVE' } };
    const { revision } = await handlers['settings.toolsets'](undefined);
    const ownServer = widgetTestServer('own');
    const own = { mcpServers: { own: { ...ownServer, args: [...ownServer.args, 'http://127.0.0.1:9'], taskContext: true as const } } };
    const saved = await handlers['settings.saveToolset']({ id: 'own', config: own, expectedRevision: revision });
    if (!saved.ok) throw new Error(saved.message);
    const late = await first.mint();
    await first.session.finish({}, true, 'Done');
    await waitForTurnEnd(conversation.bot, first.turnId, signal);
    expect(conversation.bot.core.intent(first.turnId)?.conclusion).toBe('succeeded');
    expect(await render(late, progress(1))).toMatchObject(inactive);

    expect(await handlers['bot.save']({ ...WRITER, toolsets: ['own'], toolsetsRevision: saved.registry.revision })).toBeNull();
    const second = await send('a2');
    expect(await render(await second.mint(await second.server('own')), progress(1))).toMatchObject(inactive);
    const cancelled = await second.mint();
    await handlers['thread.cancel']({ turnId: second.turnId });
    expect(await render(cancelled, progress(1))).toMatchObject(inactive);
    expect(writeWidget).not.toHaveBeenCalled();
    expect(store.widgets(WRITER.id)).toEqual([]);
  });

  it('checks the assertion before the argument size, accepts exactly 32 KiB, and echoes no input', async () => {
    const { store, first, post, render } = await openHost();
    const logs = (['log', 'info', 'warn', 'error'] as const).map(level => vi.spyOn(console, level));
    const rows = Array.from({ length: 36 }, () => Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(key => [key, 'x'.repeat(100)])));
    const table = { component: 'table', props: { columns: Object.keys(rows[0]!).map(key => ({ key, label: key, type: 'text' })), rows } };
    const size = () => Buffer.byteLength(JSON.stringify(table));
    for (const cell of rows.flatMap(row => Object.keys(row).map(key => [row, key] as const))) {
      cell[0][cell[1]] += 'x'.repeat(Math.max(0, Math.min(99, WIDGET_LIMITS.argsBytes - size())));
    }
    expect(size()).toBe(32_768);
    const over = structuredClone(table);
    over.props.rows[35]!.h += 'x';
    expect((await post(JSON.stringify({ assertion: 'forged', arguments: over }))).status).toBe(401);
    expect(await render(await first.mint(), over)).toMatchObject({ failure: { error: 'WIDGET_TOO_LARGE' } });
    expect(await render(await first.mint(), table)).toEqual({ ok: true, value: { id: 'w1', rev: 1 } });

    const canary = 'canary-5f1c';
    const answers = [
      await post(`{"${canary}`), await post(`{"assertion":"${canary}","arguments":{},"extra":1}`), await post(`"${canary}"`),
      await post(`{"assertion":"${canary}","arguments":{"component":"${canary}"}}`),
      await post(JSON.stringify({ assertion: await first.mint(), arguments: { component: 'text', props: { markdown: 1, variant: canary } } })),
    ];
    expect(answers.map(answer => answer.status)).toEqual([400, 400, 400, 401, 200]);
    for (const answer of answers) expect(await answer.text()).not.toContain(canary);
    expect(logs.flatMap(log => log.mock.calls)).toEqual([]);
    expect(store.widgets(WRITER.id)).toHaveLength(1);
  });

  it('rechecks K8 and the target in the write, after any wait', async () => {
    const { handlers, store, conversation, first, threadId, render, beforeNextWrite } = await openHost();
    const { ledger } = conversation.bot;
    const inactive = { ok: false, failure: { error: 'WIDGET_TASK_INACTIVE' } };
    /** The call's last read still says that the task is active, and `act` lands after it. */
    const duringWait = async (act: () => unknown, args: BaseModelArgs) => {
      const acted = vi.fn(act);
      beforeNextWrite(acted);
      const outcome = await render(await first.mint(), args);
      expect(acted).toHaveBeenCalledOnce();
      return outcome;
    };
    expect(await render(await first.mint(), progress(1))).toMatchObject({ ok: true });
    expect(await render(await first.mint(), progress(2))).toMatchObject({ ok: true, value: { id: 'w2' } });

    // Both updates see rev 99, but only one writes rev 100.
    const caller = conversation.widgetCaller(first.taskId, first.agentRef);
    for (let rev = 2; rev <= 99; rev++) store.writeWidget(progress(rev, 'w1'), caller);
    const updates = await Promise.all([render(await first.mint(), progress(1, 'w1')), render(await first.mint(), progress(2, 'w1'))]);
    expect(updates.filter(({ ok }) => ok)).toEqual([{ ok: true, value: { id: 'w1', rev: 100 } }]);
    expect(updates.find(({ ok }) => !ok)).toMatchObject({ failure: { error: 'WIDGET_TURN_LIMIT' } });

    const before = store.widgets(WRITER.id);
    const clear = () => handlers['thread.clear']({ actionId: 'c1', botId: WRITER.id, threadId });
    expect(await duringWait(clear, progress(9, 'w2'))).toMatchObject({ failure: { error: 'WIDGET_NOT_FOUND' } });
    expect(store.widgets(WRITER.id)).toEqual(before);
    // The Turn's input is before the clear, so its next widget starts folded and cannot be replaced.
    expect(await render(await first.mint(), progress(3))).toEqual({ ok: true, value: { id: 'w3', rev: 1 } });
    expect((await handlers['board.view']({ botId: WRITER.id, threadId })).thread!.items.filter(item => item.kind === 'widget').map(item => item.folded))
      .toEqual([true, true, true]);
    expect(await render(await first.mint(), progress(4, 'w3'))).toMatchObject({ failure: { error: 'WIDGET_NOT_FOUND' } });

    // Once K8 has recorded the start, an archive does not cancel the Turn, so it can still add a widget. Before that,
    // the archive cancels it.
    await vi.waitFor(() => expect(ledger.snapshot().executions[first.taskId]?.started).toBe(true), { timeout: 10_000 });
    await handlers['bot.archive']({ id: WRITER.id });
    expect(await render(await first.mint(), progress(5))).toMatchObject({ ok: true, value: { id: 'w4' } });
    expect(await duringWait(() => handlers['thread.cancel']({ turnId: first.turnId }), progress(6))).toMatchObject(inactive);
    expect(store.widgets(WRITER.id)).toHaveLength(4);
  });

  it('anchors a widget at the input that its Turn answers, before that input is bound', async () => {
    const { handlers, store, conversation, first, threadId, render, started } = await openHost();
    await first.session.finish({}, true, 'Done');
    await vi.waitFor(() => expect(store.transcript(threadId)).toHaveLength(2), { timeout: 10_000 });
    let bind!: () => void;
    const gate = new Promise<void>(resolve => { bind = resolve; });
    const input = conversation.bot.input.bind(conversation.bot);
    let turnId: string | undefined;
    vi.spyOn(conversation.bot, 'input').mockImplementationOnce(async (...args) => {
      turnId = await input(...args);
      await gate;
      return turnId;
    });
    const sending = handlers['thread.send']({ actionId: 'a2', botId: WRITER.id, threadId, text: 'Second' });
    await vi.waitFor(() => expect(turnId).toBeDefined(), { timeout: 10_000 });
    const second = await started(turnId!);
    store.recordInput('a3', WRITER.id, threadId, 'Third');
    const [unbound, later] = store.unboundInputs();
    expect([unbound?.actionId, later?.actionId]).toEqual(['a2', 'a3']);
    expect(await render(await second.mint(), progress(1))).toMatchObject({ ok: true });
    expect(store.widgets(WRITER.id).map(({ anchor }) => anchor)).toEqual([unbound!.seq]);
    bind();
    await sending;
  });

  it('answers 503 until the conversation opens, and a failed start closes the listener', async () => {
    vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([new DesktopResultRuntime()]);
    const listen = vi.spyOn(sdkServer, 'listenLoopback');
    let url: URL | undefined;
    vi.spyOn(Conversation, 'open').mockImplementationOnce(async () => {
      url = new URL(WIDGET_ROUTE, (await (listen.mock.results[0]!.value as Promise<{ serverUrl: string }>)).serverUrl);
      expect((await fetch(url, { method: 'POST', body: '{}', signal: AbortSignal.timeout(2000) })).status).toBe(503);
      throw new Error('K8 did not open');
    });
    await expect(composeHost({
      productId: 'byok-widget-test', productName: 'BYOK Widget Test', releaseVersion: '0.0.1', storeDir: path.join(root, 'store'),
      hostStorageRoot: path.join(root, 'home'), deviceCredentials: new InMemoryDeviceCredentialBackend(), widgetServer, effectsRunner: { command: process.execPath, args: ['-e', '0'] }, effectsToolsFetch: offlineFetch, onChanged: () => {},
    })).rejects.toThrow('K8 did not open');
    await expect(fetch(url!, { method: 'POST', body: '{}' })).rejects.toThrow();
  });

  it('finishes an admitted call before the conversation and the store close, and refuses new ones', async () => {
    const { close, store, conversation, first, render, post, beforeNextWrite } = await openHost();
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(reached => {
      beforeNextWrite(async () => {
        reached();
        await held;
      });
    });
    const [closeConversation, closeStore] = [conversation.close.bind(conversation), store.close.bind(store)];
    vi.spyOn(conversation, 'close').mockImplementation(() => { order.push('conversation'); return closeConversation(); });
    vi.spyOn(store, 'close').mockImplementation(() => { order.push('store'); closeStore(); });
    cleanups.push(() => { release(); });
    const admitted = render(await first.mint(), progress(1)).then(outcome => { order.push('answer'); return outcome; });
    await waiting;
    const closing = close();
    await vi.waitFor(async () => expect((await post('{}')).status).toBe(503));
    expect(order).toEqual([]);
    const write = vi.spyOn(store, 'writeWidget').mockImplementationOnce((args, caller) => {
      order.push('write');
      return HostStore.prototype.writeWidget.call(store, args, caller);
    });
    release();
    expect(await admitted).toEqual({ ok: true, value: { id: 'w1', rev: 1 } });
    await closing;
    expect(write).toHaveBeenCalledOnce();
    expect(order.filter(step => step !== 'answer')).toEqual(['write', 'conversation', 'store']);
  });
});

/**
 * A report registry for the real Host, where the stub runtime renders base widgets only: a progress widget of the Bot is
 * a block, ready once its value reaches 50, and a retry reads it again. It exercises the extension seam of
 * `composeHost`; the public app's own registry refuses progress as model-filled (see below).
 */
function progressReports(store: HostStore): ReportExtensions {
  const outcome = (widgetId: unknown, botId: string, attemptId: string): ReportBlockOutcome | undefined => {
    const source = typeof widgetId === 'string' ? store.widgetSource(botId, widgetId) : undefined;
    if (!source || source.item.component !== 'progress') return undefined;
    const { item } = source;
    return (item.props.value ?? 0) >= 50
      ? {
        attempt: { attemptId, status: 'ready', ref: item.id, snapshot: { ref: `${item.id}@${item.rev}`, digest: copyDigest(item) }, asOf: '2026-11-28' },
        copy: structuredClone(item) as unknown as JsonValue,
      }
      : { attempt: { attemptId, status: 'failed', ref: item.id, code: 'PROGRESS_NOT_DONE' } };
  };
  const widgetIdOf = (binding: unknown) => typeof binding === 'object' && binding !== null ? (binding as { widgetId?: unknown }).widgetId : undefined;
  return {
    ...defaultReportExtensions(store),
    registry: {
      kindClass: kind => kind === 'progress' ? 'host_bound' : undefined,
      sourceOf: block => String(widgetIdOf(block.binding)),
      resolve: (block, scope) => {
        const resolved = outcome(widgetIdOf(block.binding), scope.botId, 'a1');
        return resolved ? { ok: true, value: { source: String(widgetIdOf(block.binding)), ...resolved } } : { ok: false, rule: 'block_ref_not_found' };
      },
      rerun: async (block, attemptId, scope) => outcome(widgetIdOf(block.binding), scope.botId, attemptId) ?? null,
    },
    evidence: {
      evidence: (_blockId, block) => block.copy === undefined ? null : [{ value: (block.copy as { props: { value: number } }).props.value, unit: 'plain' }],
      subjects: () => [],
    },
  };
}

const progressReport = (done: string, waiting: string, markdown = 'The first backfill is at 80.') => JSON.stringify({
  schemaVersion: 'dynamic_report.v1', root: 'root',
  elements: [
    { id: 'root', type: 'report_root', props: { title: 'Backfill', layout: 'report' }, children: ['grid', 'reading'] },
    { id: 'grid', type: 'grid', props: { columns: 2 }, children: ['done', 'waiting'] },
    { id: 'done', type: 'data_block', props: { blockId: 'b_done', emphasis: 'primary' } },
    { id: 'waiting', type: 'data_block', props: { blockId: 'b_waiting', emphasis: 'compact' } },
    { id: 'reading', type: 'narrative', props: { markdown, citations: ['b_done'] } },
  ],
  blocks: [{ blockId: 'b_done', kind: 'progress', binding: { widgetId: done } }, { blockId: 'b_waiting', kind: 'progress', binding: { widgetId: waiting } }],
});

describe('compose_report through the real Host and child', { timeout: 60_000 }, () => {
  const settle = <T>(answer: () => T | Promise<T>) => Promise.resolve().then(answer);

  it('composes, places, reads and retries a report through the child and the k8 handlers', async () => {
    const { handlers, first, threadId, changed, store } = await openHost({ reportExtensions: progressReports });
    const task = mcpClient(first.launch);
    expect((await task.call(JSON.stringify(progress(80)))).result).toMatchObject({ structuredContent: { id: 'w1', rev: 1 } });
    expect((await task.call(JSON.stringify(progress(10)))).result).toMatchObject({ structuredContent: { id: 'w2', rev: 1 } });
    expect(failureOf(await task.call(progressReport('w1', 'w2', 'The first backfill is at 81.'), 'compose_report')))
      .toMatchObject({ error: 'REPORT_NARRATIVE_UNSUPPORTED_NUMBER', issues: [{ pointer: '/elements/4/props/markdown' }] });
    changed.mockClear();
    expect((await task.call(progressReport('w1', 'w2'), 'compose_report')).result).toMatchObject({ structuredContent: { id: 'r1', rev: 1 } });
    expect(changed).toHaveBeenCalled();
    expect(failureOf(await task.call(progressReport('w1', 'w2'), 'compose_report')).error).toBe('REPORT_TURN_LIMIT');
    expect(store.reports(WRITER.id).map(({ id }) => id)).toEqual(['r1']);

    const shown = async () => (await handlers['board.view']({ botId: WRITER.id, threadId })).thread!.items.filter(item => item.kind === 'widget' || item.kind === 'report');
    expect((await shown()).map(item => item.key)).toEqual(['w1', 'w2', 'r1']);
    expect((await shown())[2]).toMatchObject({
      kind: 'report', key: 'r1', rev: 1, folded: false, schemaVersion: 'dynamic_report.v1',
      envelope: { reportId: 'r1', status: 'completed', title: 'Backfill', summary: { blockCount: 2, readyBlockCount: 1, degradedBlockCount: 1 } },
    });
    // #2733: the thread's carousel and the Bot's Library list the same artifacts, newest first, the report with its envelope.
    expect((await handlers['board.view']({ botId: WRITER.id, threadId })).thread!.artifacts).toEqual(['r1', 'w2', 'w1']);
    const library = await handlers['bot.library']({ botId: WRITER.id });
    expect(library.threads.map(({ threadId, title, artifacts }) => [threadId, title, artifacts.map(item => item.key)]))
      .toEqual([[threadId, THREAD_TITLE, ['r1', 'w2', 'w1']]]);
    expect(library.threads[0]!.artifacts[0]).toMatchObject({ kind: 'report', key: 'r1', envelope: { title: 'Backfill' } });
    expect(library.threads[0]!.artifacts[2]).toMatchObject({ kind: 'widget', key: 'w1', id: 'w1', props: { value: 80 } });
    await expect(handlers['bot.library']({ botId: 'nobody' })).rejects.toThrow('Unknown Bot nobody');
    const read = await settle(() => handlers['thread.report']({ botId: WRITER.id, itemKey: 'r1' }));
    expect(read.rev).toBe(1);
    expect(read.payload.blocks.map(block => block.attempts.map(attempt => attempt.status))).toEqual([['ready'], ['failed']]);
    expect(read.items).toMatchObject([{ ref: 'w1@1', item: { id: 'w1', props: { value: 80 } } }]);
    const summary = { id: 'r1', rev: 1, title: 'Backfill', layout: 'report', subjects: [], blockCount: 2, readyBlockCount: 1, degradedBlockCount: 1 };
    expect((await task.call('{}', 'read_report')).result?.structuredContent).toEqual({ reports: [summary], truncated: false });

    // The widget finishes; the user's retry reruns only the failed block, with no model call and no widget quota.
    expect((await task.call(JSON.stringify(progress(60, 'w2')))).result).toMatchObject({ structuredContent: { id: 'w2', rev: 2 } });
    changed.mockClear();
    expect(await handlers['thread.retryReportBlock']({ botId: WRITER.id, itemKey: 'r1', blockId: 'b_waiting' })).toEqual({ rev: 2 });
    expect(changed).toHaveBeenCalled();
    expect(await handlers['thread.retryReportBlock']({ botId: WRITER.id, itemKey: 'r1', blockId: 'b_done' })).toEqual({ rev: 2 });
    expect((await shown())[2]).toMatchObject({ rev: 2, envelope: { summary: { readyBlockCount: 2, degradedBlockCount: 0 } } });
    const after = await settle(() => handlers['thread.report']({ botId: WRITER.id, itemKey: 'r1' }));
    expect(after.payload.spec).toEqual(read.payload.spec);
    expect(after.payload.blocks[0]).toEqual(read.payload.blocks[0]);
    expect(after.items.map(({ ref }) => ref)).toEqual(['w1@1', 'w2@2']);
    const patch = (baseRev: number) => JSON.stringify({ reportId: 'r1', baseRev, ops: [
      { op: 'replace', path: '/elements/4/props', value: { markdown: 'The second backfill is at 60.', citations: ['b_waiting'] } },
    ] });
    expect(failureOf(await task.call(patch(1), 'patch_report'))).toMatchObject({ error: 'REPORT_REV_CONFLICT', currentRev: 2 });
    changed.mockClear();
    expect((await task.call(undefined, 'read_report')).result?.structuredContent).toEqual({
      reports: [{ ...summary, rev: 2, readyBlockCount: 2, degradedBlockCount: 0 }], truncated: false,
    });
    expect((await task.call('null', 'read_report')).error?.code).toBe(-32602);
    expect((await task.call('{"reportId":"r1"}', 'read_report')).result?.structuredContent).toEqual({
      id: 'r1', rev: 2, spec: after.payload.spec,
      blocks: [{ blockId: 'b_done', status: 'ready', attempts: 1 }, { blockId: 'b_waiting', status: 'ready', attempts: 2 }],
    });
    expect(changed).not.toHaveBeenCalled();
    expect((await task.call(patch(2), 'patch_report')).result?.structuredContent).toEqual({ id: 'r1', rev: 3 });
    expect(changed).toHaveBeenCalled();
    expect((await shown())[2]).toMatchObject({ key: 'r1', rev: 3 });
    const patched = await settle(() => handlers['thread.report']({ botId: WRITER.id, itemKey: 'r1' }));
    expect(patched.payload.blocks).toEqual(after.payload.blocks);
    expect(patched.items).toEqual(after.items);
    await expect(settle(() => handlers['thread.report']({ botId: WRITER.id, itemKey: 'r2' }))).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(handlers['thread.retryReportBlock']({ botId: WRITER.id, itemKey: 'r1', blockId: 'b_ghost' })).rejects.toMatchObject({ code: 'invalid_params' });
  });

  it('board.view still answers when one stored report has no envelope that L1 builds: that report alone is placed without one', async () => {
    const { handlers, first, threadId, store } = await openHost({ reportExtensions: progressReports });
    const task = mcpClient(first.launch);
    expect((await task.call(JSON.stringify(progress(80)))).result).toMatchObject({ structuredContent: { id: 'w1', rev: 1 } });
    expect((await task.call(JSON.stringify(progress(10)))).result).toMatchObject({ structuredContent: { id: 'w2', rev: 1 } });
    expect((await task.call(progressReport('w1', 'w2'), 'compose_report')).result).toMatchObject({ structuredContent: { id: 'r1', rev: 1 } });
    const items = async () => (await handlers['board.view']({ botId: WRITER.id, threadId })).thread!.items;
    const before = await items();

    // A row that compose would refuse, written past it: a damaged store, or one that a stricter L1 reads.
    const damaged: WidgetCaller = { activeTurn: () => ({ id: 'damaged', botId: WRITER.id, source: 'answer', threadId }), inputRoot: () => undefined };
    const stale = Array.from({ length: 8 }, (_, index) => `${index}${'\u0001'.repeat(47)}`);
    const written = store.writeReport(damaged, id => {
      const attempts = { ...RETRY_SCENARIO.firstAttempts, b_revenue: { ...RETRY_SCENARIO.firstAttempts.b_revenue, staleDatasets: stale } };
      const payload = composeReportPayload(id, VALID_SPEC, attempts);
      if (!payload.ok) throw new Error(JSON.stringify(payload.error));
      expect(reportEnvelopeFits(payload.value, [])).toBe(false);
      return { ok: true, value: { payload: payload.value, subjects: [], items: [] } };
    });
    expect(written).toEqual({ ok: true, value: { id: 'r2', rev: 1 } });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const after = await items();
    expect(after.find(item => item.key === 'r2')).toEqual({
      kind: 'report', key: 'r2', rev: 1, schemaVersion: 'dynamic_report.v1', envelope: null, folded: false,
    });
    // Every other row, the good report and its envelope among them, is the one the view showed before.
    expect(after.filter(item => item.key !== 'r2')).toEqual(before);
    expect(before.find(item => item.key === 'r1')).toMatchObject({ envelope: { reportId: 'r1', status: 'completed', title: 'Backfill' } });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('Report r2 of Bot writer'), expect.any(Error));
  });

  it('refuses a base widget as a block with the public registry, and answers an ended task as inactive', async ({ signal }) => {
    const { first, store, serverUrl, conversation } = await openHost();
    const task = mcpClient(first.launch);
    expect((await task.call(JSON.stringify(progress(80)))).result).toMatchObject({ structuredContent: { id: 'w1' } });
    expect(failureOf(await task.call(progressReport('w1', 'w2'), 'compose_report')))
      .toMatchObject({ error: 'REPORT_SPEC_INVALID', reason: 'block_ref_model_filled', issues: [{ pointer: '/blocks/0/kind' }] });
    expect(failureOf(await task.call('{"schemaVersion":"dynamic_report.v1"}', 'compose_report'))).toMatchObject({ error: 'REPORT_SPEC_INVALID', reason: 'schema' });

    const late = await first.mint();
    await first.session.finish({}, true, 'Done');
    await waitForTurnEnd(conversation.bot, first.turnId, signal);
    expect(conversation.bot.core.intent(first.turnId)?.conclusion).toBe('succeeded');
    const answer = await fetch(new URL(REPORT_ROUTE, serverUrl), { method: 'POST', body: JSON.stringify({ assertion: late, arguments: JSON.parse(progressReport('w1', 'w1')) }) });
    expect(await answer.json()).toMatchObject({ ok: false, failure: { error: 'WIDGET_TASK_INACTIVE' } });
    expect(store.reports(WRITER.id)).toEqual([]);
  });
});

type Observation = sdkClient.DaemonTaskMcpObservation;
type Observations = sdkClient.DaemonTaskMcpObservations;
type ResultObservation = Extract<Observation, { type: 'tool_result' }>;
type WaitForObservations = sdkClient.Daemon['waitForTaskMcpObservations'];

function financeArgs(args: ModelArgs): FinanceModelArgs {
  if (!('snapshotRef' in args)) throw new Error('Expected a finance fixture');
  return args;
}

function hostFixture(situation: HostSituation) {
  const fixture = HOST_REFUSED.find(fixture => fixture.situation === situation)!;
  return { ...fixture, args: financeArgs(fixture.args) };
}

const mcpOf = ({ server, tool }: SnapshotRef) => ({ server, tool });
const toolUse = (ref: SnapshotRef, toolCallId = 'data-call') =>
  ({ type: 'tool_use', mcp: mcpOf(ref), toolCallId, input: ref.input }) as const;
const toolResult = (ref: SnapshotRef, output: unknown): ResultObservation =>
  ({ type: 'tool_result', mcp: mcpOf(ref), toolCallId: 'data-call', isError: false, output });
const structured = (structuredContent: unknown) => ({ content: [], structuredContent });
const textContent = (text: string) => ({ type: 'text', text });

function observations(entries: readonly Observation[], exposure: 'direct' | 'search' = 'direct'): Observations {
  return { status: 'active', revision: entries.length, toolsetServers: { findata: { exposure, toolsetId: 'findata' } }, entries };
}

const earlierTask = hostFixture('called only in an earlier task');
const price = GOLDEN.find(fixture => fixture.name === 'w05')!;
const priceRef = financeArgs(price.args).snapshotRef;
const priceUse = toolUse(priceRef);
const priceResult = toolResult(priceRef, structured(price.payload));

const omittedUse = { type: priceUse.type, mcp: priceUse.mcp, toolCallId: 'omitted-call', payloadOmitted: true } as const;
const unverified = hostFixture('result is an error');
const unverifiedUse = toolUse(unverified.args.snapshotRef);
const unverifiedResult = toolResult(unverified.args.snapshotRef, structured({ error: 'trading_halted' }));
const duplicate = hostFixture('called twice with the same input');
const overflow = hostFixture('observation index overflowed');

describe('finance observation resolution', () => {
  const cases = [
    ['overflow', { status: 'incomplete' }, overflow.error, overflow.args.snapshotRef],
    ['unavailable index', { status: 'unavailable' }, 'SNAPSHOT_REF_UNAVAILABLE'],
    ['search exposure', observations([], 'search'), 'SNAPSHOT_REF_UNAVAILABLE'],
    ['server outside frozen toolsets', observations([]), 'SNAPSHOT_REF_UNRESOLVED', { ...priceRef, server: 'other' }],
    ['same arguments with an uncertain candidate', observations([omittedUse, priceUse, toolUse(priceRef, 'another-call')]), duplicate.error, duplicate.args.snapshotRef],
    ['omitted input despite a proven match', observations([priceUse, priceResult, omittedUse]), 'SNAPSHOT_REF_UNAVAILABLE'],
    ['missing input', observations([{ type: priceUse.type, mcp: priceUse.mcp, toolCallId: priceUse.toolCallId }]), 'SNAPSHOT_REF_UNAVAILABLE'],
    ['input outside the JSON object shape', observations([{ ...priceUse, input: [priceUse.input] }]), 'SNAPSHOT_REF_UNAVAILABLE'],
    ['use without a call ID', observations([{ type: priceUse.type, mcp: priceUse.mcp, input: priceUse.input }]), 'SNAPSHOT_REF_UNAVAILABLE'],
    ['result without a call ID', observations([priceUse, { type: 'tool_result', mcp: priceUse.mcp, isError: false, output: priceResult.output }]), 'SNAPSHOT_REF_UNAVAILABLE'],
    ['repeated use call ID', observations([priceUse, { ...priceUse, input: {} }, priceResult]), 'SNAPSHOT_REF_UNAVAILABLE'],
    ['repeated result call ID', observations([priceUse, priceResult, priceResult]), 'SNAPSHOT_REF_UNAVAILABLE'],
    ['different result identity', observations([priceUse, { ...priceResult, mcp: { ...priceUse.mcp, tool: 'get_other_data' } }]), 'SNAPSHOT_REF_UNAVAILABLE'],
    ['explicit tool error', observations([unverifiedUse, { ...unverifiedResult, isError: true }]), unverified.error, unverified.args.snapshotRef],
    ['unknown tool success', observations([priceUse, { type: 'tool_result', mcp: priceUse.mcp, toolCallId: priceUse.toolCallId, output: priceResult.output }]), 'SNAPSHOT_REF_UNAVAILABLE'],
    ['missing envelope', observations([priceUse, { ...priceResult, output: undefined }]), 'SNAPSHOT_REF_UNAVAILABLE'],
    ['non-object envelope', observations([priceUse, { ...priceResult, output: [] }]), 'SNAPSHOT_REF_UNAVAILABLE'],
    ['envelope without an array of content', observations([priceUse, { ...priceResult, output: { content: null, structuredContent: price.payload } }]), 'SNAPSHOT_REF_UNAVAILABLE'],
    ['multiple content items', observations([priceUse, { ...priceResult, output: { content: [textContent('{}'), textContent('{}')] } }]), 'SNAPSHOT_INVALID'],
    ['non-text content', observations([priceUse, { ...priceResult, output: { content: [{ type: 'resource', resource: {} }] } }]), 'SNAPSHOT_INVALID'],
    ['unparseable text', observations([priceUse, { ...priceResult, output: { content: [textContent('not JSON')] } }]), 'SNAPSHOT_INVALID'],
  ] satisfies Array<[string, Observations, WidgetErrorCode, SnapshotRef?]>;

  it.each(cases)('refuses %s', (_name, index, error, ref = priceRef) => {
    expect(resolveSnapshot(index, ref)).toMatchObject({ ok: false, failure: { error } });
  });

  it('names the servers a reference can use when its server is not one of them', () => {
    for (const server of ['findata_x', 'mcp__findata', 'toString']) {
      expect(resolveSnapshot(observations([]), { ...priceRef, server })).toEqual({
        ok: false,
        failure: {
          error: 'SNAPSHOT_REF_UNRESOLVED', reason: 'unresolved', truncated: false,
          issues: [{ pointer: '/snapshotRef/server', keyword: 'unresolved', message: 'This task has no data tool server by that name; set snapshotRef.server to the exact id of the server you called: "findata"' }],
        },
      });
    }
  });

  it('takes structured content when text is also present', () => {
    const output = { ...structured(price.payload), content: [textContent('not JSON')] };
    expect(resolveSnapshot(observations([priceUse, { ...priceResult, output }]), priceRef)).toEqual({ ok: true, value: price.payload });
  });
});

function openSnapshotService(index = observations([priceUse, priceResult])) {
  const taskId = 'current-task';
  const indexes = new Map([[taskId, index]]);
  const read = vi.fn((task: string): Observations => indexes.get(task) ?? { status: 'unavailable' });
  const wait = vi.fn<WaitForObservations>().mockImplementation((_task, _revision, signal) => new Promise<void>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const attempt = vi.fn(async (_task: string): Promise<{ status: string } | undefined> => ({ status: 'running' }));
  vi.spyOn(sdkServer, 'verifyHostMcpTaskAssertion').mockResolvedValue({
    taskId, agentRef: { agentId: WRITER.id, profileRevision: '1' },
  } as Awaited<ReturnType<typeof sdkServer.verifyHostMcpTaskAssertion>>);
  const store = HostStore.open(':memory:');
  cleanups.push(() => { store.close(); });
  store.saveBot(WRITER, () => {});
  const activeTurn = vi.fn<WidgetCaller['activeTurn']>(() => ({ id: 'current-turn', botId: WRITER.id, source: 'answer', threadId: mainThreadId(WRITER.id) }));
  const shutdown = new AbortController();
  const service = new WidgetService({
    server: { tasks: { attempt } } as unknown as sdkServer.ByokServer,
    serverUrl: 'http://127.0.0.1:1', daemon: { readTaskMcpObservations: read, waitForTaskMcpObservations: wait },
    conversation: { widgetCaller: () => ({ activeTurn, inputRoot: () => undefined }) }, store, changed: vi.fn(), shutdownSignal: shutdown.signal,
    composeReport: () => { throw new Error('render_widget never composes a report'); },
    patchReport: () => { throw new Error('render_widget never patches a report'); },
    readReport: () => { throw new Error('render_widget never reads a report'); },
  });
  const render = async (args: unknown): Promise<unknown> => {
    const request = { json: async () => ({ assertion: 'fake', arguments: args }) } as Request;
    return (await service.handle(request)).json();
  };
  return { taskId, indexes, read, wait, attempt, store, activeTurn, shutdown, render };
}

describe('render_widget with task observations', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('waits for a revision, copies JSON text through the pointer, then replaces the snapshot in place', async () => {
    const { taskId, indexes, wait, read, store, render } = openSnapshotService(observations([priceUse]));
    const text = textContent(JSON.stringify(price.payload));
    const reordered = { ...priceUse, input: Object.fromEntries(Object.entries(priceUse.input).reverse()) };
    wait.mockImplementationOnce(async () => {
      indexes.set(taskId, observations([reordered, toolResult(priceRef, { content: [text] })]));
    });
    const created = { id: 'w1', rev: 1 };
    expect(await render(price.args)).toEqual({ ok: true, value: created });
    expect(wait).toHaveBeenCalledExactlyOnceWith(taskId, 1, expect.any(AbortSignal));
    expect(read.mock.calls).toEqual([[taskId], [taskId]]);
    expect(store.widgets(WRITER.id)).toEqual([{ anchor: 0, turnId: expect.any(String), threadId: mainThreadId(WRITER.id), item: { ...price.item, ...created } }]);

    const updated = LIVE_UPDATES.find(fixture => fixture.name === 'w05 rev 2')!;
    const ref = financeArgs(updated.args).snapshotRef;
    indexes.set(taskId, observations([priceUse, priceResult, toolUse(ref, 'next-call'), { ...toolResult(ref, structured(updated.payload)), toolCallId: 'next-call' }]));
    const replaced = { id: 'w1', rev: 2 };
    expect(await render({ ...updated.args, replaces: created.id })).toEqual({ ok: true, value: replaced });
    expect(store.widgets(WRITER.id)).toEqual([{ anchor: 0, turnId: expect.any(String), threadId: mainThreadId(WRITER.id), item: { ...updated.item, ...replaced } }]);
  });

  const missingResult = hostFixture('no result within the wait');
  it.each([
    { fixture: earlierTask, current: observations([toolUse({ ...priceRef, input: {} })]) },
    { fixture: missingResult, current: observations([toolUse(missingResult.args.snapshotRef)]) },
  ])('times out after five seconds for $fixture.name', async ({ fixture: { args, error }, current }) => {
    vi.useFakeTimers();
    const { taskId, indexes, wait, read, store, render } = openSnapshotService(current);
    indexes.set('earlier-task', observations([priceUse, priceResult]));
    const finished = vi.fn();
    const response = render(args).then(outcome => { finished(); return outcome; });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(finished).not.toHaveBeenCalled();
    expect(wait).toHaveBeenCalledExactlyOnceWith(taskId, 1, expect.any(AbortSignal));
    await vi.advanceTimersByTimeAsync(1);
    expect(await response).toMatchObject({ ok: false, failure: { error } });
    expect(read.mock.calls).toEqual([[taskId]]);
    expect(store.widgets(WRITER.id)).toEqual([]);
  });

  it.each(['cancel', 'End'] as const)('refuses %s committed while waiting even if the index closed', async transition => {
    const fixture = hostFixture('task cancelled or ended');
    const { taskId, indexes, wait, attempt, activeTurn, store, render } = openSnapshotService(observations([priceUse]));
    wait.mockImplementationOnce(async () => {
      if (transition === 'cancel') activeTurn.mockReturnValue(undefined);
      else attempt.mockResolvedValue({ status: 'complete' });
      indexes.set(taskId, { status: 'unavailable' });
    });
    expect(await render(fixture.args)).toMatchObject({ ok: false, failure: { error: fixture.error } });
    expect(wait).toHaveBeenCalledOnce();
    expect(store.widgets(WRITER.id)).toEqual([]);
  });

  it('rechecks uniqueness after awaiting the attempt read and before writing', async () => {
    const { taskId, indexes, wait, attempt, store, render } = openSnapshotService(observations([priceUse]));
    wait.mockImplementationOnce(async () => {
      indexes.set(taskId, observations([priceUse, priceResult]));
      attempt.mockImplementationOnce(async () => {
        indexes.set(taskId, observations([priceUse, priceResult, toolUse(priceRef, 'another-call')]));
        return { status: 'running' };
      });
    });
    expect(await render(duplicate.args)).toMatchObject({ ok: false, failure: { error: duplicate.error } });
    expect(wait).toHaveBeenCalledOnce();
    expect(store.widgets(WRITER.id)).toEqual([]);
  });

  it('aborts an admitted wait on Host shutdown', async () => {
    vi.useFakeTimers();
    const { wait, shutdown, store, render } = openSnapshotService(observations([priceUse]));
    const response = render(price.args);
    await vi.advanceTimersByTimeAsync(0);
    expect(wait).toHaveBeenCalledOnce();
    shutdown.abort();
    expect(await response).toMatchObject({ ok: false, failure: { error: 'SNAPSHOT_REF_UNAVAILABLE' } });
    expect(store.widgets(WRITER.id)).toEqual([]);
  });

  it('refuses a missing pointer with no echoed pointer or data', async () => {
    const { store, render } = openSnapshotService();
    const pointer = '/missing-from-tool-result';
    const result = await render({ ...price.args, snapshotRef: { ...priceRef, pointer } });
    expect(result).toMatchObject({ ok: false, failure: { error: 'SNAPSHOT_INVALID' } });
    expect(JSON.stringify(result)).not.toContain(pointer);
    expect(store.widgets(WRITER.id)).toEqual([]);
  });

  it('resolves an oversized tool result from the daemon index and enforces the assembled item limit', { timeout: 60_000 }, async ({ signal }) => {
    const args = CHANGE_LIST_BYTE_ARGS;
    const { snapshotRef } = args;
    const { host, handlers, store, conversation, first, send, render } = await openHost();
    const { revision } = await handlers['settings.toolsets'](undefined);
    const saved = await handlers['settings.saveToolset']({
      id: 'findata', expectedRevision: revision,
      config: { exposure: 'direct', mcpServers: { [snapshotRef.server]: { command: process.execPath } } },
    });
    if (!saved.ok) throw new Error(saved.message);
    await first.session.finish({}, true, 'Done');
    await waitForTurnEnd(conversation.bot, first.turnId, signal);
    expect(await handlers['bot.save']({ ...WRITER, toolsets: ['findata'], toolsetsRevision: saved.registry.revision })).toBeNull();
    const task = await send('finance snapshot');

    const eventCap = sdkClient.DEFAULT_MAX_INLINE_EVENT_BYTES;
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
    const tool = `mcp__${snapshotRef.server}__${snapshotRef.tool}`;
    const rawResult = (output: unknown) => ({ ...toolResult(snapshotRef, output), tool });
    const snapshot = changeListSnapshotOfSize(eventCap - bytes(rawResult(structured({ watchlist: {} }))) + 2);
    const payload = { watchlist: snapshot };
    const single = rawResult(structured(payload));
    const doubled = rawResult({ ...structured(payload), content: [textContent(JSON.stringify(payload))] });
    expect(bytes(single)).toBe(eventCap);
    expect(bytes(doubled.output)).toBeGreaterThan(eventCap);

    const resolved = { ok: true, value: payload };
    task.session.emit({ ...toolUse(snapshotRef), tool });
    task.session.emit(single);
    const read = () => host.daemon.readTaskMcpObservations(task.taskId);
    await vi.waitFor(() => expect(resolveSnapshot(read(), snapshotRef)).toEqual(resolved));

    const oversizedRef = { ...snapshotRef, input: { ...snapshotRef.input, includeText: true } };
    task.session.emit({ ...toolUse(oversizedRef, 'data-call-2'), tool });
    task.session.emit({ ...doubled, toolCallId: 'data-call-2' });
    await vi.waitFor(() => expect(resolveSnapshot(read(), oversizedRef)).toEqual(resolved));

    const oversizedArgs = { ...args, snapshotRef: oversizedRef };
    expect(await render(await task.mint(), oversizedArgs)).toEqual({ ok: true, value: { id: 'w1', rev: 1 } });
    const [record] = store.widgets(WRITER.id);
    expect(record?.item.snapshot).toEqual(snapshot);
    expect(bytes(record!.item)).toBeLessThanOrEqual(WIDGET_LIMITS.itemBytes);

    const props = { title: 'x'.repeat(WIDGET_LIMITS.labelChars) };
    expect(bytes({ ...record!.item, props })).toBeGreaterThan(WIDGET_LIMITS.itemBytes);
    expect(await render(await task.mint(), { ...oversizedArgs, props })).toMatchObject({ ok: false, failure: { error: 'WIDGET_TOO_LARGE' } });
    expect(store.widgets(WRITER.id)).toEqual([record]);
  });
});

describe('the widget store', () => {
  const turn = (id: string, botId = WRITER.id): WidgetCaller => ({
    activeTurn: () => ({ id, botId, source: 'answer', threadId: mainThreadId(botId) }), inputRoot: () => { throw new Error('Only a user Turn looks up its input'); },
  });
  const open = () => {
    const store = HostStore.open(path.join(root, 'store.sqlite'));
    cleanups.push(() => { store.close(); });
    return store;
  };
  const error = (outcome: ReturnType<HostStore['writeWidget']>) => outcome.ok ? 'ok' : outcome.failure.error;

  it('limits widgets and revs, refuses a target it cannot replace, and a refusal uses no id', () => {
    const store = open();
    store.saveBot(WRITER, () => {});
    const t1 = turn('t1');
    const situations = new Map(HOST_REFUSED.map(({ situation, error: expected }) => [situation, expected]));
    expect(store.writeWidget(progress(0), t1)).toEqual({ ok: true, value: { id: 'w1', rev: 1 } });
    expect(store.widgets(WRITER.id)[0]?.anchor).toBe(0);
    for (let rev = 2; rev <= WIDGET_LIMITS.revsPerWidget; rev++) expect(store.writeWidget(progress(1, 'w1'), t1)).toEqual({ ok: true, value: { id: 'w1', rev } });
    expect(error(store.writeWidget(progress(1, 'w1'), t1))).toBe(situations.get('target at rev 100'));
    expect(error(store.writeWidget({ component: 'text', props: { markdown: '' }, replaces: 'w1' }, t1))).toBe('WIDGET_INVALID');
    expect(error(store.writeWidget(progress(1, 'w99'), t1))).toBe(situations.get('no replaces target'));
    expect(error(store.writeWidget(progress(1, 'w1'), turn('t2', 'critic')))).toBe('WIDGET_NOT_FOUND');

    // The argument caps keep a base item below its cap, so this one skips them. The refusal comes before any write.
    const oversized = { component: 'text', props: { markdown: 'x'.repeat(WIDGET_LIMITS.itemBytes) } } as BaseModelArgs;
    expect(error(store.writeWidget(oversized, t1))).toBe('WIDGET_TOO_LARGE');
    const ids = Array.from({ length: WIDGET_LIMITS.widgetsPerTurn - 1 }, () => store.writeWidget(progress(1), t1)).map(outcome => outcome.ok && outcome.value.id);
    expect(ids).toEqual(['w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8']);
    expect(error(store.writeWidget(progress(1), t1))).toBe(situations.get('eight widgets in this turn'));

    // Anchors of a Turn without an input: the Bot's latest entry, which a later entry does not move.
    store.recordInput('a1', WRITER.id, mainThreadId(WRITER.id), 'one');
    for (const id of ['w9', 'w10']) expect(store.writeWidget(progress(1), turn('t3'))).toMatchObject({ value: { id } });
    store.recordInput('a2', WRITER.id, mainThreadId(WRITER.id), 'two');
    expect(store.writeWidget(progress(2, 'w9'), turn('t4'))).toEqual({ ok: true, value: { id: 'w9', rev: 2 } });
    expect(store.widgets(WRITER.id).slice(-2).map(({ anchor, item }) => [anchor, item.id, item.rev])).toEqual([[1, 'w9', 2], [1, 'w10', 1]]);
    store.recordClear('c1', WRITER.id, mainThreadId(WRITER.id));
    expect(error(store.writeWidget(progress(1, 'w9'), turn('t4')))).toBe('WIDGET_NOT_FOUND');
  });

  it('refuses a malformed stored item on a read and on a replace, and keeps its row', () => {
    const store = open();
    store.saveBot(WRITER, () => {});
    expect(error(store.writeWidget(progress(1), turn('t1')))).toBe('ok');
    const db = new DatabaseSync(path.join(root, 'store.sqlite'));
    cleanups.push(() => { db.close(); });
    const stored = () => (db.prepare('SELECT item FROM widgets WHERE id = 1').get() as { item: string }).item;
    const put = (item: unknown) => { db.prepare('UPDATE widgets SET item = ? WHERE id = 1').run(JSON.stringify(item)); };
    const valid = JSON.parse(stored()) as Record<string, unknown>;
    const fixture = (name: string): Record<string, unknown> => ({ ...ADDED.find(added => added.name === name)!.item, id: 'w1' });
    const table = fixture('partial wins over empty'), finance = fixture('financial_trend with a gap'), page = { shown: 1, total: 2 };
    const without = (item: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(item).filter(([name]) => name !== key));
    const malformed: unknown[] = [
      null, [valid], { ...valid, kind: 'input' }, { ...valid, specVersion: 2 }, { ...valid, id: 'w2' },
      { ...valid, rev: 0 }, { ...valid, rev: 1.5 }, { ...valid, rev: WIDGET_LIMITS.revsPerWidget + 1 },
      { ...valid, component: '' }, { ...valid, props: [] }, { ...valid, state: 'unknown' },
      without(valid, 'snapshot'), { ...valid, snapshot: [] }, { ...valid, acceptedActions: [1] },
      { ...finance, acceptedActions: ['a1'] },
      { ...valid, component: 'unknown' }, { ...valid, state: 'degraded' }, { ...valid, snapshot: {} },
      { ...valid, state: 'partial', page }, { ...table, state: 'ready' }, { ...table, page: '1 of 2' }, { ...table, page: { shown: 1 } },
      { ...finance, state: 'partial' }, { ...finance, snapshot: null }, { ...finance, page },
      without(finance, 'source'), { ...finance, source: 'findata' }, { ...finance, source: { label: 'findata' } },
    ];
    for (const item of malformed) {
      put(item);
      const row = stored();
      expect(() => store.widgets(WRITER.id), row).toThrow('Invalid item for widget 1');
      expect(() => store.writeWidget(progress(2, 'w1'), turn('t1')), row).toThrow('Invalid item for widget 1');
      expect(stored()).toBe(row);
    }
    expect(finance.state).toBe('degraded');
    for (const item of [table, finance]) {
      put(item);
      expect(store.widgets(WRITER.id)).toEqual([{ anchor: 0, turnId: 't1', threadId: mainThreadId(WRITER.id), item }]);
    }
  });

  it.each([
    ['after the counter update', `UPDATE meta SET value = ? WHERE key = 'widget_seq'`, { inTransaction: true, counter: 1, widgets: 0 }],
    ['after the insert and before the commit', 'INSERT INTO widgets ', { inTransaction: true, counter: 1, widgets: 1 }],
    ['after the commit', '', undefined],
  ] as const)('keeps a process stop %s consistent', (_when, write, expected) => {
    open().saveBot(WRITER, () => {});
    // Before the commit, the child stops right after the real write that starts with `write`. It reports what it saw,
    // so the test cannot pass without reaching that point.
    const script = `const { writeSync } = await import('node:fs');
      const { DatabaseSync } = await import('node:sqlite');
      const { HostStore } = await import(process.argv[1]);
      const { prepare } = DatabaseSync.prototype;
      const write = process.argv[3];
      if (write) DatabaseSync.prototype.prepare = function (sql) {
        const statement = prepare.call(this, sql);
        if (!sql.startsWith(write)) return statement;
        return { run: (...values) => {
          statement.run(...values);
          const counter = prepare.call(this, "SELECT value FROM meta WHERE key = 'widget_seq'").get().value;
          const widgets = prepare.call(this, 'SELECT count(*) AS n FROM widgets').get().n;
          writeSync(1, JSON.stringify({ inTransaction: this.isTransaction, counter, widgets }));
          process.exit(0);
        } };
      };
      const store = HostStore.open(process.argv[2]);
      const activeTurn = () => ({ id: 't1', botId: 'writer', source: 'user', threadId: process.argv[4] });
      store.writeWidget({ component: 'progress', props: { label: '', value: 1 } }, { activeTurn, inputRoot: () => undefined });
      process.exit(write ? 1 : 0);`;
    const seen = execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script,
      pathToFileURL(path.resolve('src/host/store/store.ts')).href, path.join(root, 'store.sqlite'), write, mainThreadId(WRITER.id)], { encoding: 'utf8' });
    expect(seen).toBe(expected ? JSON.stringify(expected) : '');
    // A stop before the commit keeps neither write.
    const store = open(), kept = expected ? 0 : 1;
    expect(store.widgets(WRITER.id).map(({ item }) => item.id)).toEqual(kept ? ['w1'] : []);
    expect(store.writeWidget(progress(1), turn('t2'))).toEqual({ ok: true, value: { id: `w${kept + 1}`, rev: 1 } });
  });
});

it('treats any parse error as a bad envelope, and the late route answers at once', async () => {
  const unused = () => { throw new Error('A bad envelope goes no further'); };
  const service = new WidgetService({
    server: {} as never, serverUrl: 'http://127.0.0.1:1', daemon: { readTaskMcpObservations: unused, waitForTaskMcpObservations: unused },
    conversation: { widgetCaller: unused }, store: { writeWidget: unused }, changed: unused, composeReport: unused, patchReport: unused, readReport: unused,
  });
  const request = { json: async () => { throw new RangeError('canary'); } } as unknown as Request;
  for (const handle of [service.handle, service.compose, service.patch, service.read]) {
    const answer = await handle(request);
    expect([answer.status, await answer.text()]).toEqual([400, '{"error":"bad_envelope"}']);
  }
  const late = lateWidgetRoute();
  const post = (route: string, method = 'POST') => new Request(new URL(route, 'http://127.0.0.1:1'), { method, body: method === 'POST' ? '{' : null });
  for (const route of [WIDGET_ROUTE, REPORT_ROUTE, REPORT_PATCH_ROUTE, REPORT_READ_ROUTE]) {
    expect(late.matches(post(route))).toBe(true);
    expect((await late.handle(post(route))).status).toBe(503);
  }
  expect([late.matches(post('/desktop/widgets/other')), late.matches(post(REPORT_ROUTE, 'GET'))]).toEqual([false, false]);
  // Once bound, each route reaches its own handler.
  const routed: string[] = [];
  const handler = (tool: string) => async () => { routed.push(tool); return new Response(); };
  late.bind({
    [WIDGET_ROUTE]: handler('render'), [REPORT_ROUTE]: handler('compose'),
    [REPORT_PATCH_ROUTE]: handler('patch'), [REPORT_READ_ROUTE]: handler('read'),
  });
  for (const route of [WIDGET_ROUTE, REPORT_ROUTE, REPORT_PATCH_ROUTE, REPORT_READ_ROUTE]) await late.handle(post(route));
  expect(routed).toEqual(['render', 'compose', 'patch', 'read']);
});

it('declares exactly the context and the four tool grants', () => {
  expect(widgetToolset({ command: '/host', args: ['entry'] }, 'http://127.0.0.1:1')).toEqual({
    exposure: 'direct',
    mcpServers: {
      'byok-desktop-widgets': { command: '/host', args: ['entry', 'http://127.0.0.1:1'], taskContext: true, approveTools: ['render_widget', 'compose_report', 'patch_report', 'read_report'] },
    },
  });
});

it('encodes parsed JSON without changing it', () => {
  const text = `{"__proto__":{"a\\n\\"":[1e999,-1e999,-0,1.5,true,null,{},[]]},"deep":${'['.repeat(12_000)}${']'.repeat(12_000)}}`;
  const encoded = encodeJson(JSON.parse(text));
  expect(encoded).toBe(text);
});
