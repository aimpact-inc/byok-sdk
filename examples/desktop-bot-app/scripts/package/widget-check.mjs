// The packaged widget check (#2554 S2a). host-smoke.mjs --widget-check runs it on
// the one Host it starts:
//
// - before the Host starts: a loopback fake model listens, and a new keyless
//   (auth_mode 'none') profile that names it is saved in this Host's keys.db;
// - once the Host runs, and before the check's Bot and Turn exist: a separate widget
//   MCP process, not the Turn's own child, answers tools/list, and its time is kept;
// - then a new Bot on that profile completes one Pi Turn, in which the fake model
//   calls render_widget once, then submit_result once, then replies. board.view must
//   then show exactly the rendered widget, at rev 1 with a renderer surface;
// - then the check logs one line and, on Windows, applies its limit to that time.
//
// Bridge errors, Turn reasons and file system errors can hold a path in the user's
// home directory, so the check's own errors never carry their full text.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveHostLayout } from '@byok-sdk/device/host-layout';
import { SqliteProviderProfileStore } from '@byok-sdk/device';
import brand from '../../brand.config.ts';
import { profileModelId } from '../../src/host/conversation/catalog.ts';
import { RENDER_WIDGET_TOOL, WIDGET_MCP_COMMAND, WIDGET_TOOLSET_ID } from '../../src/host/widgets/protocol.ts';
import { hostEnvironment } from './host-env.mjs';

// The check writes to the real data root of the Host.
if (process.env.CI !== 'true') throw new Error("widget-check.mjs writes to the Host's data root: run it on CI only (CI=true)");

const MODEL = 'widget-check-model';
const REPLY = 'packaged widget check reply';
/** Pi's name of the widget tool, and the SDK result helper's own tool name. */
const RENDER = `mcp__${WIDGET_TOOLSET_ID}__${RENDER_WIDGET_TOOL}`;
const SUBMIT = 'submit_result';
const RENDER_CALL = 'call_render';
const SUBMIT_CALL = 'call_submit';

/**
 * Below K4's first retry of a busy `task.decline` (300 s, DEFAULT_RETRY), so a Turn that was declined and then retried
 * cannot pass. Any other decline ends the Turn as `declined`.
 */
const TURN_LIMIT_MS = 180_000;
const CALL_LIMIT_MS = 30_000;
const PROBE_LIMIT_MS = 30_000;
const PROBE_EXIT_LIMIT_MS = 10_000;
const WINDOWS_PROBE_MAX_MS = 6_000;

/** A failure's code or class, never its message. */
const codeOf = error => error?.code ?? error?.name ?? 'unknown error';

/**
 * An OpenAI-compatible model. Over its whole life it returns at most two tool calls, and only to requests that carry
 * `marker`, the text of this check's Turn. Every other request gets the text reply.
 */
function fakeModel(marker) {
  const state = { widgetId: undefined, failure: undefined };
  let next = RENDER;
  const callFor = ({ messages = [], tools = [] }) => {
    if (!JSON.stringify(messages).includes(marker)) return undefined;
    if (next === RENDER) {
      const missing = [RENDER, SUBMIT].filter(name => !tools.some(tool => tool.function?.name === name));
      if (missing.length > 0) {
        state.failure = `Pi did not offer ${missing.join(' and ')}`;
        return undefined;
      }
      next = SUBMIT;
      return { id: RENDER_CALL, name: RENDER, arguments: { component: 'text', props: { markdown: 'Packaged widget check' } } };
    }
    const result = messages.find(message => message.role === 'tool' && message.tool_call_id === RENDER_CALL);
    if (next !== SUBMIT || result === undefined) return undefined;
    next = undefined;
    try {
      // Pi sends the result's text and then its structuredContent, one JSON line each.
      const { id, error } = JSON.parse(result.content.split('\n', 1)[0]);
      if (typeof id === 'string') state.widgetId = id;
      else state.failure = `render_widget returned no widget ID${typeof error === 'string' && /^[a-z_]+$/.test(error) ? ` (${error})` : ''}`;
    } catch {
      state.failure = 'render_widget did not return its JSON result';
    }
    return { id: SUBMIT_CALL, name: SUBMIT, arguments: {} };
  };
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('end', () => {
      let call;
      try {
        call = callFor(JSON.parse(body));
      } catch {
        response.writeHead(400).end('invalid model request');
        return;
      }
      const base = { id: 'widget-check', object: 'chat.completion.chunk', created: 0, model: MODEL };
      const delta = call
        ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }
        : { role: 'assistant', content: REPLY };
      const chunks = [
        { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } },
      ];
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`${chunks.map(value => `data: ${JSON.stringify(value)}\n\n`).join('')}data: [DONE]\n\n`);
    });
  });
  return { server, state };
}

/** A new row for every run. `enabled: false` leaves every earlier profile as it is, and the Host's catalog does not read `enabled`. */
async function saveProfile(profileRef, baseUrl) {
  const { hostStorageRoot } = resolveHostLayout({ productId: brand.productId, productName: brand.productName });
  // The path of keysDbPath() in src/host/keys/launcher.ts. That module also loads platformSecretStore(), which this check must not use.
  const profiles = new SqliteProviderProfileStore({ path: path.join(hostStorageRoot, 'host', 'keys.db') });
  try {
    const now = new Date().toISOString();
    await profiles.save({
      adapter: 'openai_compatible', auth_mode: 'none', base_url: baseUrl, capabilities: [],
      created_at: now, updated_at: now, display_name: 'Widget check', enabled: false, kind: 'model', model: MODEL,
      profile_ref: profileRef, provider_kind: 'custom',
      // Pi compacts a session within 16,384 tokens of its context window, which would add model requests.
      pi_model: { contextWindow: 128_000, maxTokens: 1024, reasoning: false, thinkingLevel: 'off',
        compat: { supportsStore: false, supportsDeveloperRole: false, supportsUsageInStreaming: true, maxTokensField: 'max_tokens' } },
    });
  } finally {
    await profiles.close();
  }
}

const call = (client, method, params) => client.call(method, params).catch(error => {
  throw new Error(`The widget check's ${method} failed: ${codeOf(error)}`);
});

/** Resolves with the conversation's items once the Turn has completed. */
async function completeTurn(client, botId, marker, state) {
  const { bots } = await call(client, 'board.view', { botId, threadId: null });
  const threadId = bots.find(bot => bot.id === botId).mainThreadId;
  const { turnId } = await call(client, 'thread.send', { actionId: randomUUID(), botId, threadId, text: `Show a widget (${marker})` });
  for (;;) {
    const { thread: conversation } = await call(client, 'board.view', { botId, threadId });
    if (state.failure !== undefined) throw new Error(`The widget check failed: ${state.failure}`);
    const items = conversation?.items ?? [];
    const ended = items.find(item => item.kind === 'ended' && item.end.turnId === turnId);
    if (ended) {
      // Only the plain words before the first colon: the rest of a reason can hold a path.
      const reason = /^[\w" -]+(?=:|$)/.exec(ended.end.reason ?? '')?.[0];
      throw new Error(`The widget check Turn ended as ${ended.end.conclusion}${reason === undefined ? '' : ` (${reason})`}`);
    }
    // The Host writes a reply only for a Turn that concluded `succeeded`, and this new Bot has one Turn.
    if (items.some(item => item.kind === 'reply')) return items;
    await delay(250);
  }
}

/** The time from the start of a widget MCP process without a context path to its first tools/list reply, in ms. */
async function probeToolsList({ command, args }, url, within) {
  const started = performance.now();
  const child = spawn(command, [...args, WIDGET_MCP_COMMAND, url], { stdio: ['pipe', 'pipe', 'inherit'], env: hostEnvironment(), windowsHide: true });
  const exited = new Promise(resolve => { child.once('exit', resolve); });
  const listed = new Promise((resolve, reject) => {
    const fail = what => reject(new Error(`The widget probe ${what} before its tools/list reply`));
    child.once('error', error => fail(`failed to start (${codeOf(error)})`));
    child.once('exit', code => fail(`exited with code ${code}`));
    child.stdin.on('error', error => fail(`closed its input (${codeOf(error)})`));
    const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    createInterface({ input: child.stdout }).on('line', line => {
      let reply;
      try {
        reply = JSON.parse(line);
      } catch {
        fail('wrote a line that is not JSON');
        return;
      }
      if (reply.id === 1) {
        send({ method: 'notifications/initialized' });
        send({ id: 2, method: 'tools/list' });
      } else if (reply.id === 2) {
        resolve({ ms: performance.now() - started, tools: reply.result?.tools ?? [] });
      }
    });
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'widget-check', version: '1' } } });
  });
  try {
    const { ms, tools } = await within(listed, PROBE_LIMIT_MS, 'The widget probe did not answer tools/list');
    if (!tools.some(tool => tool.name === RENDER_WIDGET_TOOL)) throw new Error(`The widget probe did not list ${RENDER_WIDGET_TOOL}`);
    child.stdin.end();
    await within(exited, PROBE_EXIT_LIMIT_MS, 'The widget probe did not exit after its input closed');
    return ms;
  } finally {
    child.kill();
  }
}

/**
 * Starts the fake model and saves its profile; call it before the Host starts. `run` is the check on the running Host,
 * whose `command` and `args` also start the probe. `close` stops the fake model and is safe to call again. `within` is
 * the time limit helper of host-smoke.mjs.
 */
export async function prepareWidgetCheck(within) {
  const marker = randomUUID();
  const profileRef = `widget-check-${marker}`;
  const { server, state } = fakeModel(marker);
  const close = () => {
    server.close();
    server.closeAllConnections();
  };
  let origin;
  try {
    server.listen(0, '127.0.0.1');
    await within(once(server, 'listening'), CALL_LIMIT_MS, 'The fake model did not listen');
    origin = `http://127.0.0.1:${server.address().port}`;
    const saved = saveProfile(profileRef, `${origin}/v1`).catch(error => {
      throw new Error(`The widget check could not save its profile: ${codeOf(error)}`);
    });
    await within(saved, CALL_LIMIT_MS, 'The widget check did not save its profile');
  } catch (error) {
    close();
    throw error;
  }

  const run = async (client, host) => {
    // Before the Turn, which starts widget children of its own: the Windows limit is for the first one.
    const probeMs = await probeToolsList(host, origin, within);

    const botId = randomUUID();
    const refusal = await within(call(client, 'bot.save', {
      id: botId, name: 'Widget check', role: 'Shows one widget', persona: 'Shows one widget.', model: profileModelId(profileRef), autonomy: 'auto',
    }), CALL_LIMIT_MS, 'The widget check did not save its Bot');
    if (refusal !== null) throw new Error(`The Host refused the widget check's Bot: ${refusal.code}`);

    // `then` sends only after `within` has started its timer.
    const turn = Promise.resolve().then(() => completeTurn(client, botId, marker, state));
    const items = await within(turn, TURN_LIMIT_MS, 'The widget check Turn did not complete');
    if (state.widgetId === undefined) throw new Error('The widget check Turn completed without a render_widget result');
    const widgets = items.filter(item => item.kind === 'widget').map(({ key, rev, surface }) => ({ key, rev, surface: surface?.kind }));
    const [widget] = widgets;
    if (widgets.length !== 1 || widget.key !== state.widgetId || widget.rev !== 1 || widget.surface !== 'surface') {
      throw new Error(`board.view shows ${JSON.stringify(widgets)}, not only ${state.widgetId} at rev 1 with a surface`);
    }

    console.log(`[host-smoke] widget check ${JSON.stringify({ platform: `${process.platform}-${process.arch}`,
      widgetId: widget.key, rev: widget.rev, turn: 'completed', probeMs: Math.round(probeMs) })}`);
    if (process.platform === 'win32' && probeMs > WINDOWS_PROBE_MAX_MS) {
      throw new Error(`The widget probe took ${Math.round(probeMs)} ms to answer tools/list; the Windows limit is ${WINDOWS_PROBE_MAX_MS} ms`);
    }
  };
  return { run, close };
}
