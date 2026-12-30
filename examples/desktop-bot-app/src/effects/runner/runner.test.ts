/**
 * End to end: the real `byok-effects-runner` role as a child process driving scripted MCP stand-ins for
 * `agent-browser` and `cua-driver mcp`. Verifies tools/list surface checks, session/profile binding, per-site and
 * per-app first-use grants, high-risk always-ask prompts, deny-before-backend, data marking, and screenshot normalization.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { requestTaskAssertion } from '@byok-sdk/device';
import { serveMcpOverStdio } from '@byok-sdk/device/mcp-server';
import { taskAssertion } from '@byok-sdk/wire';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_SESSION, DESKTOP_TOOLSET_ID, EFFECTS_DESKTOP_ROUTE, EFFECTS_TOOLSET_AUDIENCE, OBSERVATION_MAX_BYTES } from '../protocol.ts';
import { runEffectsMcpProxy } from './mcp-proxy.ts';
import { browserConfig, desktopConfig, fakeBackend, HOST_SECRET, removeFakeBackends, Runner, type FakeBackend } from './test/harness.ts';

vi.mock('@byok-sdk/device', async importOriginal => ({
  ...await importOriginal<typeof import('@byok-sdk/device')>(),
  requestTaskAssertion: vi.fn(),
}));
vi.mock('@byok-sdk/device/mcp-server', async importOriginal => ({
  ...await importOriginal<typeof import('@byok-sdk/device/mcp-server')>(),
  serveMcpOverStdio: vi.fn(),
}));

const A = 'https://a.example';
const OTHER = 'https://other.example';
const PAGES = {
  [`${A}/`]: {
    snapshot: '- link "Next" [ref=e1]\n- textbox "Name" [ref=e2]\n- button "Pay $49.00" [ref=e3]\n- button "Delete account" [ref=e4]\n- link "Away" [ref=e5]',
    clicks: { e1: { goto: `${A}/next` }, e5: { goto: `${OTHER}/` } },
  },
  [`${A}/next`]: { snapshot: '- button "Done" [ref=e7]' },
  [`${A}/long`]: { snapshot: '- text "lorem ipsum dolor sit amet"\n'.repeat(1000) },
  [`${OTHER}/`]: { snapshot: '- button "Continue" [ref=e1]' },
};
const browserScenario = (extra: Record<string, unknown> = {}) => ({ server: 'agent-browser', version: '0.45.0', pages: PAGES, ...extra });
const cuaScenario = (extra: Record<string, unknown> = {}) => ({ server: 'cua-driver', version: '0.73.0', ...extra });

const runners: Runner[] = [];
function spawnRunner(args: readonly string[] = [], toolTimeoutMs?: number): Runner {
  const started = new Runner(args, toolTimeoutMs === undefined ? {} : { toolTimeoutMs });
  runners.push(started);
  return started;
}
afterEach(async () => {
  const stopping = runners.splice(0);
  for (const started of stopping) started.child.kill('SIGKILL');
  await Promise.all(stopping.map(started => started.child.exitCode !== null || started.child.signalCode !== null
    ? undefined : new Promise(resolve => started.child.once('exit', resolve))));
});
afterAll(() => removeFakeBackends());

async function openBrowser(scenario = browserScenario(), toolTimeoutMs?: number): Promise<{ runner: Runner; backend: FakeBackend }> {
  const backend = fakeBackend(scenario);
  const started = spawnRunner([], toolTimeoutMs);
  expect(await started.open(browserConfig(backend))).toEqual({ type: 'ready', backend: 'agent-browser', backendVersion: '0.45.0' });
  return { runner: started, backend };
}

async function openDesktop(scenario = cuaScenario(), toolTimeoutMs?: number): Promise<{ runner: Runner; backend: FakeBackend }> {
  const backend = fakeBackend(scenario);
  const started = spawnRunner([], toolTimeoutMs);
  expect(await started.open(desktopConfig(backend))).toEqual({ type: 'ready', backend: 'cua-driver', backendVersion: '0.73.0' });
  return { runner: started, backend };
}

const callNames = (backend: FakeBackend) => backend.calls().map(call => call.name);

/** A runner-side deadline that the fake backend's `delayMs` overruns; the fake ignores `notifications/cancelled`. */
const SHORT_TIMEOUT_MS = 300;
const LATE_MS = 1_000;
const backendAlive = (backend: FakeBackend) => {
  try { process.kill(backend.log().find(entry => entry.kind === 'start')!.pid!, 0); } catch { return false; }
  return true;
};
const repliedTo = (backend: FakeBackend, tool: string) => backend.log().some(entry => entry.kind === 'reply' && entry.name === tool);

it('sends a fresh task assertion with each effects MCP call', async () => {
  const issuer = 'http://127.0.0.1:43123';
  const expiresAt = '2026-12-07T08:01:00.000Z';
  const assertion = taskAssertion.decode({
    schema: taskAssertion.schema,
    algorithm: 'ed25519',
    protected: {
      version: 1, issuer, productId: 'test', deviceId: 'device', audience: EFFECTS_TOOLSET_AUDIENCE,
      jti: 'first-assertion-aaaaaa', issuedAt: '2026-12-07T08:00:00.000Z', expiresAt,
      taskId: 'reader', agentRef: { agentId: 'bot', profileRevision: 'rev' }, toolsetId: DESKTOP_TOOLSET_ID,
    },
    signature: 'A'.repeat(86),
  });
  const nextAssertion = taskAssertion.decode({ ...assertion, protected: { ...assertion.protected, jti: 'second-assertion-aaaaa' } });
  const issue = vi.mocked(requestTaskAssertion)
    .mockResolvedValueOnce({ ok: true, assertion, expiresAt })
    .mockResolvedValueOnce({ ok: true, assertion: nextAssertion, expiresAt });
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true, text: 'ok' }));
  const serving = runEffectsMcpProxy(['desktop', issuer, 'task-context']);
  const mcp = vi.mocked(serveMcpOverStdio).mock.calls[0]![0];
  try {
    const call = { name: 'list_apps', arguments: undefined, signal: new AbortController().signal, progress: () => {} };
    await expect(mcp.callTool(call)).resolves.toMatchObject({ isError: false });
    await expect(mcp.callTool(call)).resolves.toMatchObject({ isError: false });
    expect(issue.mock.calls).toEqual(Array.from({ length: 2 }, () => [{ contextFile: 'task-context', audience: EFFECTS_TOOLSET_AUDIENCE }]));
    expect(fetch.mock.calls.map(([url, init]) => ({
      url: String(url), headers: init?.headers, body: JSON.parse(String(init?.body)),
    }))).toEqual([assertion, nextAssertion].map(assertion => ({
      url: issuer + EFFECTS_DESKTOP_ROUTE,
      headers: { 'content-type': 'application/json' },
      body: { assertion, tool: 'list_apps', arguments: {} },
    })));
  } finally {
    fetch.mockRestore();
    mcp.onClose?.({ kind: 'eof' });
    await expect(serving).resolves.toBe(0);
  }
});

describe.skipIf(process.platform === 'win32')('byok-effects-runner (agent-browser MCP)', () => {
  it('refuses unexpected arguments after the command', async () => {
    const started = spawnRunner(['--session', 'other']);
    expect(await started.exited).toBe(2);
    expect(started.stderr).toContain('takes no arguments');
  });

  it('refuses a browser backend whose tools/list lacks a required tool across pages, calling nothing', async () => {
    const backend = fakeBackend(browserScenario({ omit: ['agent_browser_tab_list'] }));
    const started = spawnRunner();
    const refused = await started.open(browserConfig(backend));
    expect(refused).toMatchObject({ type: 'refused', code: 'tools_mismatch' });
    expect(refused.type === 'refused' && refused.message).toContain('agent_browser_tab_list');
    expect(await started.exited).toBe(1);
    expect(backend.calls()).toEqual([]);
  });

  it('refuses an executable whose serverInfo.name is not agent-browser', async () => {
    const backend = fakeBackend(browserScenario({ name: 'some-other-server' }));
    const started = spawnRunner();
    expect(await started.open(browserConfig(backend))).toMatchObject({ type: 'refused', code: 'tools_mismatch' });
  });

  it('binds session, namespace and profile from botId in config, filters env, and rejects override tool arguments', async () => {
    const { runner: started, backend } = await openBrowser();
    const config = browserConfig(backend);
    const start = backend.log().find(entry => entry.kind === 'start')!;
    const configFile = path.join(config.stateDir, 'browser-config.json');
    expect(start.argv).toEqual(['mcp', '--config', configFile]);
    expect(JSON.parse(readFileSync(configFile, 'utf8'))).toMatchObject({
      session: 'bot-b1', namespace: 'bot-b1', profile: config.profileDir, executablePath: config.chromeExecutable,
      headed: false, autoConnect: false, allowFileAccess: false,
    });
    expect(start.env![HOST_SECRET]).toBeUndefined();

    // Model attempts to override session, namespace, profile, or screenshot path must be rejected without calling backend.
    for (const [tool, badArgs] of [
      ['agent_browser_open', { url: `${A}/`, session: 'bot-other' }],
      ['agent_browser_open', { url: `${A}/`, namespace: 'other' }],
      ['agent_browser_open', { url: `${A}/`, profile: '/tmp/stolen-profile' }],
      ['agent_browser_screenshot', { path: '/tmp/leak.png' }],
      ['agent_browser_eval', { script: 'alert(1)' }],
    ] as const) {
      const { report, prompts } = await started.call(tool, badArgs as Record<string, unknown>);
      expect(report.ok).toBe(false);
      expect(report.code).toBe('invalid_arguments');
      expect(prompts).toEqual([]);
    }
    expect(backend.calls()).toEqual([]);
  });

  it('asks once for a new site origin, passes later routine actions on that origin, and asks again on a new origin', async () => {
    const { runner: started, backend } = await openBrowser();

    // First visit to A asks once with grantScope: 'site'.
    const first = await started.call('agent_browser_open', { url: `${A}/` }, { grants: [] });
    expect(first.report.ok).toBe(true);
    expect(first.prompts).toHaveLength(1);
    expect(first.prompts[0]).toMatchObject({ grantScope: 'site', target: A, highRisk: false });
    expect(first.prompts[0]!.summary).toContain(A);

    // Read tool (snapshot) never asks and marks page text as untrusted external data.
    const snap = await started.call('agent_browser_snapshot', {}, { grants: [A] });
    expect(snap.report.ok).toBe(true);
    expect(snap.report.untrusted).toBe(true);
    expect(snap.prompts).toEqual([]);

    // Routine click on granted origin passes with zero prompts.
    const routine = await started.call('agent_browser_click', { selector: '@e5' }, { grants: [A] });
    expect(routine.report.ok).toBe(true);
    expect(routine.prompts).toEqual([]);

    // @e5 navigated to OTHER; next write sees live origin OTHER (not granted) and asks for OTHER before clicking.
    const crossSite = await started.call('agent_browser_click', { selector: '@e1' }, {
      grants: [A],
      onAuthorize: () => ({ approved: false, reason: 'denied other origin' }),
    });
    expect(crossSite.prompts).toHaveLength(1);
    expect(crossSite.prompts[0]).toMatchObject({ grantScope: 'site', target: OTHER, highRisk: false });
    expect(crossSite.report).toMatchObject({ ok: false, code: 'tool_authorization_denied' });
    // Only the first click (@e5) reached the backend; the denied click on OTHER did not.
    expect(backend.calls().filter(call => call.name === 'agent_browser_click')).toHaveLength(1);
  });

  it('asks every time for irreversible browser actions (payment, delete) even on a granted site, and blocks backend on deny', async () => {
    const { runner: started, backend } = await openBrowser();
    await started.call('agent_browser_open', { url: `${A}/` }, { grants: [A] });
    await started.call('agent_browser_snapshot', {}, { grants: [A] });

    // Payment button asks with highRisk: true and no grantScope (never persisted).
    const payDenied = await started.call('agent_browser_click', { selector: '@e3' }, {
      grants: [A],
      onAuthorize: () => ({ approved: false, reason: 'user declined payment' }),
    });
    expect(payDenied.prompts).toHaveLength(1);
    expect(payDenied.prompts[0]).toMatchObject({ highRisk: true, target: A });
    expect(payDenied.prompts[0]!.grantScope).toBeUndefined();
    expect(payDenied.report).toMatchObject({ ok: false, code: 'tool_authorization_denied' });
    expect(callNames(backend)).not.toContain('agent_browser_click');

    // Second high-risk action (Delete) asks again and succeeds only when approved.
    const deleteApproved = await started.call('agent_browser_click', { selector: '@e4' }, {
      grants: [A],
      onAuthorize: () => ({ approved: true }),
    });
    expect(deleteApproved.prompts).toHaveLength(1);
    expect(deleteApproved.prompts[0]!.highRisk).toBe(true);
    expect(deleteApproved.report.ok).toBe(true);
    expect(callNames(backend)).toContain('agent_browser_click');
  });

  it('normalizes valid screenshots in-runner, rejects SVG screenshots, and bounds snapshot bytes', async () => {
    const { runner: okRunner } = await openBrowser();
    await okRunner.call('agent_browser_open', { url: `${A}/long` }, { grants: [A] });
    const longSnap = await okRunner.call('agent_browser_snapshot', {}, { grants: [A] });
    expect(longSnap.report.ok).toBe(true);
    expect(longSnap.report.truncated).toBe(true);
    expect(longSnap.report.untrusted).toBe(true);
    expect(Buffer.byteLength(longSnap.report.text, 'utf8')).toBeLessThanOrEqual(OBSERVATION_MAX_BYTES);

    const shot = await okRunner.call('agent_browser_screenshot', {}, { grants: [A] });
    expect(shot.report.ok).toBe(true);
    expect(shot.report.shot).toMatchObject({ width: 1, height: 1 });
    expect(shot.report.text).not.toMatch(/iVBOR/);

    // SVG screenshots are never accepted (ADR-058 D6).
    const { runner: svgRunner } = await openBrowser(browserScenario({ shot: 'svg' }));
    const svgShot = await svgRunner.call('agent_browser_screenshot', {}, { grants: [A] });
    expect(svgShot.report.ok).toBe(true);
    expect(svgShot.report.shot).toBeUndefined();
  });

  it('reports outcome_unknown for a write that timed out', async () => {
    const { runner: started } = await openBrowser(browserScenario({ delayMs: { agent_browser_click: LATE_MS } }), SHORT_TIMEOUT_MS);
    await started.call('agent_browser_open', { url: `${A}/` }, { grants: [A] });
    const { report } = await started.call('agent_browser_click', { selector: '@e1' }, { grants: [A] });
    expect(report).toMatchObject({ ok: false, code: 'outcome_unknown', target: A });
    expect(report.text).toContain('Do not retry blindly');
  });

  it('closes the browser session explicitly via agent_browser_close on close and stdin EOF', async () => {
    const { runner: r1, backend: b1 } = await openBrowser();
    await r1.call('agent_browser_open', { url: `${A}/` }, { grants: [A] });
    expect(await r1.close()).toBe(0);
    expect(callNames(b1).at(-1)).toBe('agent_browser_close');

    const { runner: r2, backend: b2 } = await openBrowser();
    await r2.call('agent_browser_open', { url: `${A}/` }, { grants: [A] });
    r2.child.stdin.end();
    expect(await r2.exited).toBe(0);
    expect(callNames(b2).at(-1)).toBe('agent_browser_close');
  });
});

describe.skipIf(process.platform === 'win32')('byok-effects-runner (cua-driver MCP)', () => {
  it.skipIf(process.platform !== 'darwin')('reports missing macOS permissions before running a desktop tool', async () => {
    const { runner, backend } = await openDesktop(cuaScenario({ screenRecording: false }));
    const { report } = await runner.call('get_desktop_state');
    expect(report).toMatchObject({ ok: false, code: 'needs_permission' });
    expect(callNames(backend)).toEqual(['check_permissions']);
  });

  it('starts cua-driver mcp over stdio, checks tools/list, and rejects missing tools or parse_visual_regions', async () => {
    const missing = fakeBackend(cuaScenario({ omit: ['invoke_menu'] }));
    const refusedRunner = spawnRunner();
    const refused = await refusedRunner.open(desktopConfig(missing));
    expect(refused).toMatchObject({ type: 'refused', code: 'tools_mismatch' });
    expect(refused.type === 'refused' && refused.message).toContain('invoke_menu');
    expect(await refusedRunner.exited).toBe(1);
    expect(missing.calls()).toEqual([]);

    const { runner: started, backend } = await openDesktop();
    expect(backend.log()[0]!.argv).toEqual(process.platform === 'darwin' ? ['mcp', '--direct'] : ['mcp']);
    expect(backend.log()[0]!.env![HOST_SECRET]).toBeUndefined();

    // AGPL cua-perception tool and forbidden session/file-output overrides are refused before calling backend.
    for (const [tool, badArgs] of [
      ['parse_visual_regions', { capture_id: 'c1' }],
      ['click', { pid: 101, session: 'hijack' }],
      ['get_window_state', { pid: 101, window_id: 1, screenshot_out_file: '/tmp/out.png' }],
      ['check_permissions', { prompt: true }],
    ] as const) {
      const { report, prompts } = await started.call(tool, badArgs as Record<string, unknown>);
      expect(report.ok).toBe(false);
      expect(report.code).toBe('invalid_arguments');
      expect(prompts).toEqual([]);
    }
    expect(backend.calls()).toEqual([]);
  });

  it('asks once per app with "will act as you in <app>", passes routine actions when granted, and binds DESKTOP_SESSION', async () => {
    const { runner: started, backend } = await openDesktop();

    // Read tools pass without asking, mark accessibility tree untrusted, strip raw base64, and normalize screenshot.
    const state = await started.call('get_window_state', { pid: 101, window_id: 1 }, { grants: [] });
    expect(state.prompts).toEqual([]);
    expect(state.report.ok).toBe(true);
    expect(state.report.untrusted).toBe(true);
    expect(state.report.shot).toMatchObject({ width: 1, height: 1 });
    expect(state.report.text).not.toContain('screenshot_base64');

    // First write in Notes asks once with "will act as you in Notes".
    const firstClick = await started.call('click', { element_token: 's00000001:1' }, { grants: [] });
    expect(firstClick.report.ok).toBe(true);
    expect(firstClick.prompts).toHaveLength(1);
    expect(firstClick.prompts[0]).toMatchObject({ grantScope: 'app', target: 'Notes', highRisk: false });
    expect(firstClick.prompts[0]!.summary).toContain('will act as you in Notes');

    // Subsequent routine write in granted app Notes passes without asking.
    const secondClick = await started.call('click', { element_token: 's00000001:1' }, { grants: ['Notes'] });
    expect(secondClick.report.ok).toBe(true);
    expect(secondClick.prompts).toEqual([]);

    // Runner bound session: DESKTOP_SESSION on every backend call.
    expect(backend.calls().every(call => call.arguments.session === DESKTOP_SESSION)).toBe(true);
  });

  it('asks every time for irreversible desktop actions (kill_app, delete button, delete menu, cmd+q) and blocks backend on deny', async () => {
    const { runner: started, backend } = await openDesktop();
    await started.call('get_window_state', { pid: 101, window_id: 1 }, { grants: ['Notes'] });

    for (const [tool, args] of [
      ['click', { element_token: 's00000001:2' }], // button "Delete Note"
      ['invoke_menu', { pid: 101, window_id: 1, path: ['File', 'Delete'] }],
      ['hotkey', { pid: 101, keys: ['cmd', 'q'] }],
      ['kill_app', { pid: 101 }],
    ] as const) {
      const denied = await started.call(tool, args as Record<string, unknown>, {
        grants: ['Notes'],
        onAuthorize: () => ({ approved: false, reason: 'owner refused' }),
      });
      expect(denied.prompts).toHaveLength(1);
      expect(denied.prompts[0]).toMatchObject({ highRisk: true, target: 'Notes' });
      expect(denied.prompts[0]!.grantScope).toBeUndefined();
      expect(denied.prompts[0]!.summary).toContain('will act as you in Notes');
      expect(denied.report).toMatchObject({ ok: false, code: 'tool_authorization_denied' });
    }
    expect(callNames(backend).filter(name => name !== 'check_permissions')).toEqual(['get_window_state']);
  });

  it('reports outcome_unknown for a write that timed out, leaves the backend running, and ignores its late reply', async () => {
    const { runner: started, backend } = await openDesktop(cuaScenario({ delayMs: { type_text: LATE_MS } }), SHORT_TIMEOUT_MS);
    const { report } = await started.call('type_text', { pid: 101, text: 'hello' }, { grants: ['Notes'] });
    expect(report).toMatchObject({ ok: false, code: 'outcome_unknown', target: 'Notes' });
    expect(report.text).toContain('Do not retry blindly');
    expect(backendAlive(backend)).toBe(true);

    await vi.waitFor(() => expect(repliedTo(backend, 'type_text')).toBe(true), { timeout: 3_000 });
    const after = await started.call('list_apps');
    expect(after.report).toMatchObject({ ok: true });
    expect(after.report.text).toContain('Calculator');
    // The backend read the cancellation only once it finished, as cua-driver does.
    expect(backend.log().some(entry => entry.message?.method === 'notifications/cancelled')).toBe(true);
  });

  it('keeps tool_failed for a read that timed out', async () => {
    const { runner: started } = await openDesktop(cuaScenario({ delayMs: { list_windows: LATE_MS } }), SHORT_TIMEOUT_MS);
    const { report } = await started.call('list_windows');
    expect(report).toMatchObject({ ok: false, code: 'tool_failed', text: 'list_windows did not answer in time' });
  });

  it('answers aborted for a write cancelled in flight and leaves the backend running', async () => {
    const { runner: started, backend } = await openDesktop(cuaScenario({ delayMs: { type_text: LATE_MS } }));
    started.send({ type: 'call', callId: 'typing', tool: 'type_text', arguments: { pid: 101, text: 'hello' }, grants: ['Notes'] });
    await vi.waitFor(() => expect(callNames(backend)).toContain('type_text'));
    started.send({ type: 'abort', callId: 'typing' });
    expect(await started.next()).toMatchObject({ type: 'result', result: { ok: false, code: 'aborted' } });
    expect(backendAlive(backend)).toBe(true);
  });

  it('drops SVG screenshots from cua-driver while keeping accessibility text', async () => {
    const { runner: started } = await openDesktop(cuaScenario({ shot: 'svg' }));
    const state = await started.call('get_window_state', { pid: 101, window_id: 1 });
    expect(state.report.ok).toBe(true);
    expect(state.report.shot).toBeUndefined();
    expect(state.report.text).toContain('New Note');
  });
});
