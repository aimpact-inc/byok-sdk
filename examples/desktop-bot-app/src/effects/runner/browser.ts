/**
 * Controlled `agent-browser` MCP session inside `byok-effects-runner` (ADR-058 D1, D3, D4, D6).
 *
 * Isolation comes from startup, never from model tool arguments:
 * - Started as `agent-browser mcp --config <stateDir>/browser-config.json`, fixing `session`, `namespace`, `profile`,
 *   `executablePath`, `headed: false`, `autoConnect: false`, `noWebmcp: true`, `allowFileAccess: false`, `idleTimeout`.
 * - Model-supplied `session`, `namespace`, `profile`, `config`, `path`, `extraArgs`, etc. are rejected outright.
 * - Permissions: read tools pass; first write on a new origin asks once; granted origins pass routine writes;
 *   payment, submit, publish, delete and other irreversible actions ask every time.
 * - Page snapshots and responses are bounded and marked `untrusted: true`; screenshots are normalized in-runner to
 *   canonical PNG (<= 1280x800, <= 2 MiB, SVG never).
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  BROWSER_REQUIRED_BACKEND_TOOLS, BROWSER_TOOL_SPECS, FORBIDDEN_BROWSER_ARG_KEYS, OBSERVATION_MAX_BYTES,
  BROWSER_BOOTSTRAP, PERSON_IN_CONTROL, browserClickTargetSchema,
  type BrowserSessionConfig, type EffectToolSpec, type ToolCallReport,
} from '../protocol.ts';
import { browserRuntimePaths, ensurePrivateDir } from '../private-dir.ts';
import { backendEnvironment, stateDirectories } from './environment.ts';
import { McpAbortedError, McpBackendGoneError, McpTimeoutError, type McpStdioClient, type McpToolResult } from './mcp-client.ts';
import { findBrowserSnapshotTarget, truncateUtf8 } from './observations.ts';
import {
  canonicalOrigin, detectIrreversibleAction, formatSiteGrantSummary, formatSiteHighRiskSummary, hasGrant,
} from './permissions.ts';
import {
  diagnostic, failureReport, filterAllowedArgs, mapMcpError, normalizedShotOf, outcomeUnknownReport, startBackend,
  type EffectSession, type StartRefusal, type ToolCallControl,
} from './session.ts';

export const BROWSER_TOOLS = {
  open: 'agent_browser_open',
  snapshot: 'agent_browser_snapshot',
  click: 'agent_browser_click',
  fill: 'agent_browser_fill',
  press: 'agent_browser_press',
  select: 'agent_browser_select',
  scroll: 'agent_browser_scroll',
  back: 'agent_browser_back',
  screenshot: 'agent_browser_screenshot',
  getUrl: 'agent_browser_get_url',
  tabList: 'agent_browser_tab_list',
  tabSwitch: 'agent_browser_tab_switch',
  close: 'agent_browser_close',
} as const;

const CALL_TIMEOUT_MARGIN_MS = 5_000;
const BACKEND_TIMEOUT_MS = 35_000;
const LAUNCH_BACKEND_TIMEOUT_MS = 60_000;
const exec = promisify(execFile);
const SOCKET_PATH_MAX_BYTES = 103;
const SESSION_NAME = /^[\p{L}\p{N}_-]{1,64}$/u;

interface BrowserStructured {
  readonly exitCode?: unknown;
  readonly stderr?: unknown;
  readonly response?: unknown;
}

interface BrowserResponse {
  readonly success?: unknown;
  readonly data?: unknown;
  readonly error?: unknown;
  readonly code?: unknown;
}

function structuredOf(result: McpToolResult): BrowserStructured | undefined {
  return typeof result.structuredContent === 'object' && result.structuredContent !== null
    ? result.structuredContent as BrowserStructured : undefined;
}

function responseOf(result: McpToolResult): BrowserResponse | undefined {
  const response = structuredOf(result)?.response;
  return typeof response === 'object' && response !== null ? response as BrowserResponse : undefined;
}

function responseData(result: McpToolResult): Record<string, unknown> | undefined {
  const data = responseOf(result)?.data;
  return typeof data === 'object' && data !== null ? data as Record<string, unknown> : undefined;
}

function responseError(result: McpToolResult): string {
  const error = responseOf(result)?.error;
  if (typeof error === 'string' && error !== '') return error;
  return result.content.find(item => item.type === 'text')?.text ?? 'browser tool failed';
}

function isUnknownOutcome(result: McpToolResult): boolean {
  const structured = structuredOf(result);
  const response = responseOf(result);
  return response?.code === 'outcome_unknown' || structured?.exitCode === null || response === undefined;
}

/**
 * `callTimeoutMs` replaces every call's runner-side deadline (tests); production keeps each call's backend budget plus
 * {@link CALL_TIMEOUT_MARGIN_MS}.
 */
export async function startBrowserSession(
  config: BrowserSessionConfig,
  platform: NodeJS.Platform = process.platform,
  callTimeoutMs?: number,
): Promise<EffectSession | StartRefusal> {
  if (!SESSION_NAME.test(config.session)) return { code: 'backend_failed', message: 'the session name is not one agent-browser accepts' };
  try { ensurePrivateDir(config.runtimeDir, { platform }); } catch {
    return { code: 'backend_failed', message: 'the managed browser runtime directory is unusable' };
  }
  const { socketDir, tmpDir, socketPath } = browserRuntimePaths(config.runtimeDir, config.session);
  if (platform !== 'win32' && Buffer.byteLength(socketPath) > SOCKET_PATH_MAX_BYTES) {
    return { code: 'backend_failed', message: `the browser socket path would be ${Buffer.byteLength(socketPath)} bytes, over the ${SOCKET_PATH_MAX_BYTES}-byte limit` };
  }
  for (const dir of [config.stateDir, config.profileDir, socketDir, tmpDir, ...stateDirectories(config.stateDir, platform)]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const configFile = path.join(config.stateDir, 'browser-config.json');
  writeFileSync(configFile, `${JSON.stringify({
    session: config.session,
    namespace: config.session,
    profile: config.profileDir,
    executablePath: config.chromeExecutable,
    headed: false,
    autoConnect: false,
    noWebmcp: true,
    allowFileAccess: false,
    idleTimeout: '0',
    pinTab: true,
    screenshotFormat: 'png',
  }, null, 2)}\n`, { mode: 0o600 });
  const cli = {
    command: config.executable,
    cwd: config.stateDir,
    env: backendEnvironment({
      stateDir: config.stateDir,
      platform,
      set: { AGENT_BROWSER_SOCKET_DIR: socketDir, ...(platform === 'win32' ? {} : { TMPDIR: tmpDir }) },
    }),
  };
  const started = await startBackend({
    ...cli,
    args: ['mcp', '--config', configFile],
  }, { name: 'agent-browser', tools: BROWSER_REQUIRED_BACKEND_TOOLS });
  if ('code' in started) return started;
  return new BrowserSession(started.client, started.version, path.join(config.stateDir, 'shot.png'), callTimeoutMs,
    async (args, signal) => {
      const { stdout } = await exec(cli.command, ['--config', configFile, '--json', ...args], {
        cwd: cli.cwd, env: cli.env, signal, timeout: BACKEND_TIMEOUT_MS, maxBuffer: 32 * 1024, windowsHide: true,
      });
      const response = JSON.parse(stdout);
      if (response.success !== true) throw new Error('The browser metadata command failed');
      return response.data;
    });
}

class BrowserSession implements EffectSession {
  readonly backend = 'agent-browser';
  readonly backendVersion: string;
  readonly #client: McpStdioClient;
  readonly #shotPath: string;
  readonly #callTimeoutMs: number | undefined;
  readonly #metadata: (args: readonly string[], signal: AbortSignal) => Promise<unknown>;
  #target: string | undefined;
  readonly #context = new Map<string, { snapshot: string; lastFillHighRisk: boolean; url: string }>();
  #launched = false;
  #currentUrl = '';
  #currentOrigin: string | undefined;
  #latestSnapshot = '';
  #lastFillHighRisk = false;

  constructor(client: McpStdioClient, backendVersion: string, shotPath: string, callTimeoutMs: number | undefined,
    metadata: (args: readonly string[], signal: AbortSignal) => Promise<unknown>,
  ) {
    this.#client = client;
    this.backendVersion = backendVersion;
    this.#shotPath = shotPath;
    this.#callTimeoutMs = callTimeoutMs;
    this.#metadata = metadata;
  }

  async call(
    callId: string,
    tool: string,
    args: Readonly<Record<string, unknown>>,
    grants: readonly string[],
    control: ToolCallControl,
  ): Promise<ToolCallReport> {
    if (tool === BROWSER_BOOTSTRAP) {
      try {
        await this.#ensureLaunched(control.signal);
        const data = await this.#metadata(['get', 'cdp-url'], control.signal) as { cdpUrl?: unknown };
        if (typeof data.cdpUrl !== 'string') throw new Error('Chrome did not report a debugging endpoint');
        return { callId, ok: true, untrusted: false, text: data.cdpUrl };
      } catch {
        return failureReport(callId, 'backend_failed', 'Could not start the shared Chrome session');
      }
    }
    if (tool === 'browser_ask_person') return failureReport(callId, 'invalid_arguments', 'This tool runs in the Host');
    const spec = Object.hasOwn(BROWSER_TOOL_SPECS, tool) ? BROWSER_TOOL_SPECS[tool] : undefined;
    if (spec === undefined) {
      return failureReport(callId, 'invalid_arguments', `Unknown or disallowed browser tool "${tool}"`);
    }
    const checked = filterAllowedArgs(tool, spec, args, FORBIDDEN_BROWSER_ARG_KEYS, 'browser session and profile are bound by the Host');
    if (!checked.ok) return failureReport(callId, 'invalid_arguments', checked.message);
    const filtered = checked.filtered;

    const validated = this.#validateToolArgs(tool, filtered);
    if (validated !== undefined) return failureReport(callId, 'invalid_arguments', validated);

    if (control.targetId !== undefined) {
      try { await this.#selectTarget(control.targetId, control.signal); }
      catch (error) { return mapMcpError(callId, 'select browser tab', error); }
    }

    // Resolve target origin and enforce per-site first-use + irreversible high-risk authorization before write calls.
    let targetOrigin: string | undefined;
    if (spec.access !== 'read') {
      const resolved = await this.#resolveWriteOrigin(callId, tool, filtered, control.signal);
      if ('report' in resolved) return resolved.report;
      targetOrigin = resolved.origin;

      const risk = this.#assessRisk(tool, filtered);
      const needsSiteGrant = !hasGrant(grants, targetOrigin, 'site');
      if (risk !== undefined) {
        const verdict = await control.requestAuthorization({
          target: targetOrigin,
          highRisk: true,
          summary: formatSiteHighRiskSummary(targetOrigin, tool, risk.category, risk.detail),
        });
        if (!verdict.approved) {
          return failureReport(callId, 'tool_authorization_denied', verdict.reason ?? `Authorization declined for ${tool} on ${targetOrigin}`, targetOrigin);
        }
      } else if (needsSiteGrant) {
        const verdict = await control.requestAuthorization({
          grantScope: 'site',
          target: targetOrigin,
          highRisk: false,
          summary: formatSiteGrantSummary(targetOrigin, tool),
        });
        if (!verdict.approved) {
          return failureReport(callId, 'tool_authorization_denied', verdict.reason ?? `Authorization declined for ${targetOrigin}`, targetOrigin);
        }
      }
    }

    if (control.signal.aborted) return failureReport(callId, 'aborted', `${tool} was cancelled`, targetOrigin);

    try {
      if (control.beforeBrowserDispatch) {
        const target = tool === BROWSER_TOOLS.click ? await this.#clickTarget(String(filtered.selector), control.signal) : undefined;
        if (control.signal.aborted) return failureReport(callId, 'aborted', 'The tool call was cancelled');
        const refusal = await control.beforeBrowserDispatch(target);
        if (refusal) return failureReport(callId, refusal, refusal === 'person_in_control'
          ? PERSON_IN_CONTROL : refusal === 'aborted' ? 'The tool call was cancelled' : 'The browser tab is closed');
      }
      return await this.#dispatch(callId, tool, filtered, targetOrigin, spec, control.signal);
    } catch (error) {
      if (error instanceof McpAbortedError || error instanceof McpTimeoutError || error instanceof McpBackendGoneError) {
        this.#launched = false;
      }
      return mapMcpError(callId, tool, error, targetOrigin ?? this.#currentOrigin);
    }
  }

  async close(): Promise<void> {
    await this.#callBackend(BROWSER_TOOLS.close, {}, BACKEND_TIMEOUT_MS).catch(() => undefined);
    await this.#client.close();
  }

  #validateToolArgs(tool: string, args: Record<string, unknown>): string | undefined {
    switch (tool) {
      case BROWSER_TOOLS.open:
        if (typeof args.url !== 'string' || canonicalOrigin(args.url) === undefined) {
          return 'agent_browser_open requires an http:// or https:// URL without embedded credentials';
        }
        return undefined;
      case BROWSER_TOOLS.click:
        if (typeof args.selector !== 'string' || args.selector.trim() === '') return 'agent_browser_click requires a non-empty selector';
        return undefined;
      case BROWSER_TOOLS.fill:
        if (typeof args.selector !== 'string' || args.selector.trim() === '' || typeof args.text !== 'string') {
          return 'agent_browser_fill requires selector and text';
        }
        return undefined;
      case BROWSER_TOOLS.press:
        if (typeof args.key !== 'string' || args.key.trim() === '') return 'agent_browser_press requires a key';
        return undefined;
      case BROWSER_TOOLS.select:
        if (typeof args.selector !== 'string' || args.selector.trim() === ''
          || !Array.isArray(args.values) || args.values.length === 0 || args.values.some(item => typeof item !== 'string')) {
          return 'agent_browser_select requires selector and non-empty string values';
        }
        return undefined;
      case BROWSER_TOOLS.scroll:
        if (typeof args.direction !== 'string' || !['up', 'down', 'left', 'right'].includes(args.direction)) {
          return 'agent_browser_scroll direction must be up, down, left, or right';
        }
        return undefined;
      case BROWSER_TOOLS.snapshot:
        if ((args.interactive !== undefined && typeof args.interactive !== 'boolean')
          || (args.compact !== undefined && typeof args.compact !== 'boolean')) {
          return 'agent_browser_snapshot expects boolean interactive and compact options';
        }
        return undefined;
      default:
        return undefined;
    }
  }

  async #resolveWriteOrigin(
    callId: string,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ readonly origin: string } | { readonly report: ToolCallReport }> {
    if (tool === BROWSER_TOOLS.open) {
      const origin = canonicalOrigin(args.url as string);
      if (origin === undefined) {
        return { report: failureReport(callId, 'invalid_arguments', 'agent_browser_open requires an http:// or https:// URL without embedded credentials') };
      }
      return { origin };
    }
    // Re-read live URL before every non-open write so a page redirect cannot sneak past a per-site grant.
    try {
      const current = await this.#callBackend(BROWSER_TOOLS.getUrl, {}, BACKEND_TIMEOUT_MS, signal);
      const url = !current.isError && responseOf(current)?.success !== false ? responseData(current)?.url : undefined;
      if (typeof url !== 'string') {
        return { report: failureReport(callId, 'tool_failed', `Could not read the live page URL before ${tool}`) };
      }
      this.#noteUrl(url);
    } catch (error) {
      return { report: mapMcpError(callId, tool, error, this.#currentOrigin) };
    }
    if (this.#currentOrigin === undefined) {
      return { report: failureReport(callId, 'invalid_arguments', 'No web page is open; call agent_browser_open first') };
    }
    return { origin: this.#currentOrigin };
  }

  #assessRisk(tool: string, args: Record<string, unknown>): { readonly category: string; readonly detail: string } | undefined {
    if (tool === BROWSER_TOOLS.click || tool === BROWSER_TOOLS.fill || tool === BROWSER_TOOLS.select) {
      const selector = String(args.selector);
      const target = findBrowserSnapshotTarget(this.#latestSnapshot, selector);
      const label = target ? [target.role, target.name].filter(Boolean).join(' ') : selector;
      const category = detectIrreversibleAction(label) ?? detectIrreversibleAction(selector);
      if (category !== undefined) return { category, detail: label };
      return undefined;
    }
    if (tool === BROWSER_TOOLS.press) {
      const key = String(args.key).trim().toLowerCase();
      if ((key === 'enter' || key === 'return') && this.#lastFillHighRisk) {
        return { category: 'submit', detail: `press ${String(args.key)}` };
      }
    }
    return undefined;
  }

  async #dispatch(
    callId: string,
    tool: string,
    args: Record<string, unknown>,
    targetOrigin: string | undefined,
    spec: EffectToolSpec,
    signal: AbortSignal,
  ): Promise<ToolCallReport> {
    if (tool === BROWSER_TOOLS.open) await this.#ensureLaunched(signal);

    const backendArgs: Record<string, unknown> = tool === BROWSER_TOOLS.screenshot
      ? { path: this.#shotPath }
      : tool === BROWSER_TOOLS.snapshot
        ? { interactive: args.interactive ?? true, compact: args.compact ?? true }
        : { ...args };

    let result: McpToolResult;
    try {
      result = await this.#callBackend(tool, backendArgs, BACKEND_TIMEOUT_MS, signal);
    } catch (error) {
      // Every other failure, including a read's timeout, is mapped by `call`.
      if (!(error instanceof McpTimeoutError) || spec.access === 'read') throw error;
      this.#launched = false;
      return outcomeUnknownReport(callId, tool, targetOrigin ?? this.#currentOrigin);
    }
    if (result.isError || responseOf(result)?.success === false) {
      if (isUnknownOutcome(result)) this.#launched = false;
      const message = truncateUtf8(responseError(result), 512).text;
      return failureReport(callId, 'tool_failed', message, targetOrigin ?? this.#currentOrigin);
    }

    let data = responseData(result);
    if (tool === BROWSER_TOOLS.tabList && this.#target !== undefined) {
      const tabs = data?.tabs;
      if (!Array.isArray(tabs)) return failureReport(callId, 'tool_failed', 'The browser did not return tabs');
      data = { tabs: tabs.filter(tab => tab.targetId === this.#target) };
    }
    if (typeof data?.url === 'string') this.#noteUrl(data.url);
    else if (tool === BROWSER_TOOLS.open && typeof args.url === 'string') this.#noteUrl(args.url);

    if (tool === BROWSER_TOOLS.fill) {
      const target = findBrowserSnapshotTarget(this.#latestSnapshot, String(args.selector));
      const hint = [target?.role, target?.name, String(args.selector)].filter(Boolean).join(' ');
      this.#lastFillHighRisk = detectIrreversibleAction(hint) !== undefined || /card|cvv|cvc|iban|routing|account|password|pin/i.test(hint);
    } else if (tool === BROWSER_TOOLS.open || tool === BROWSER_TOOLS.back || tool === BROWSER_TOOLS.click) {
      this.#lastFillHighRisk = false;
    }

    if (tool === BROWSER_TOOLS.screenshot) {
      const shot = normalizedShotOf(result);
      const payload = shot === undefined
        ? { captured: false, reason: 'screenshot unavailable or rejected by normalization' }
        : { captured: true, width: shot.width, height: shot.height };
      return {
        callId,
        ok: true,
        text: JSON.stringify(payload),
        untrusted: false,
        ...(this.#currentOrigin ? { target: this.#currentOrigin } : {}),
        ...(shot === undefined ? {} : { shot }),
      };
    }

    if (tool === BROWSER_TOOLS.snapshot) {
      const rawSnapshot = typeof data?.snapshot === 'string' ? data.snapshot : '';
      const rawUrl = typeof data?.origin === 'string' ? data.origin : this.#currentUrl;
      if (typeof data?.origin === 'string') this.#noteUrl(data.origin);
      const combined = rawUrl ? `url: ${rawUrl}\n${rawSnapshot}` : rawSnapshot;
      const bounded = truncateUtf8(combined, OBSERVATION_MAX_BYTES);
      this.#latestSnapshot = bounded.text;
      return {
        callId,
        ok: true,
        text: bounded.text,
        untrusted: true,
        ...(bounded.truncated ? { truncated: true } : {}),
        ...(this.#currentOrigin ? { target: this.#currentOrigin } : {}),
      };
    }

    const serialized = data !== undefined
      ? JSON.stringify(data)
      : result.content.filter(item => item.type === 'text' && typeof item.text === 'string').map(item => item.text).join('\n') || 'ok';
    const bounded = truncateUtf8(serialized, OBSERVATION_MAX_BYTES);
    return {
      callId,
      ok: true,
      text: bounded.text,
      untrusted: spec.untrustedOutput,
      ...(bounded.truncated ? { truncated: true } : {}),
      ...(targetOrigin ?? this.#currentOrigin ? { target: targetOrigin ?? this.#currentOrigin } : {}),
    };
  }

  async #selectTarget(targetId: string, signal: AbortSignal): Promise<void> {
    if (this.#target === targetId) return;
    const selected = await this.#callBackend(BROWSER_TOOLS.tabSwitch, { tab: targetId }, BACKEND_TIMEOUT_MS, signal);
    if (selected.isError || responseOf(selected)?.success !== true) throw new Error('Could not select the thread’s browser tab');
    if (this.#target !== undefined) {
      this.#context.set(this.#target, { snapshot: this.#latestSnapshot, lastFillHighRisk: this.#lastFillHighRisk, url: this.#currentUrl });
    }
    const context = this.#context.get(targetId);
    this.#target = targetId;
    this.#latestSnapshot = context?.snapshot ?? '';
    this.#lastFillHighRisk = context?.lastFillHighRisk ?? false;
    this.#noteUrl(context?.url ?? '');
  }

  async #clickTarget(selector: string, signal: AbortSignal) {
    try {
      // CLI flags are scanned across argv; never present a model selector that can be parsed as one.
      if (selector.trimStart().startsWith('-')) return undefined;
      const data = await this.#metadata(['get', 'box', selector], signal);
      const node = findBrowserSnapshotTarget(this.#latestSnapshot, selector);
      const label = (node?.name || node?.role || selector).slice(0, 512);
      const result = browserClickTargetSchema.safeParse({ box: data, label });
      return result.success ? result.data : undefined;
    } catch {
      // The tool itself can scroll a target into view even when its current rectangle is unavailable.
      diagnostic('Browser click bounds are unavailable');
      return undefined;
    }
  }

  /**
   * Separates cold daemon + Chrome startup from the first page navigation so slow launches keep their own timeout
   * budget without colliding with `open`.
   */
  async #ensureLaunched(signal: AbortSignal): Promise<void> {
    if (this.#launched) return;
    const result = await this.#callBackend(BROWSER_TOOLS.getUrl, {}, LAUNCH_BACKEND_TIMEOUT_MS, signal);
    if (!result.isError && responseOf(result)?.success !== false) {
      const url = responseData(result)?.url;
      if (typeof url === 'string') this.#noteUrl(url);
      this.#launched = true;
      return;
    }
    diagnostic('browser cold launch get_url failed');
    throw new Error('browser failed to launch');
  }

  #noteUrl(url: string): void {
    this.#currentUrl = url;
    this.#currentOrigin = canonicalOrigin(url);
  }

  #callBackend(
    tool: string,
    args: Record<string, unknown>,
    backendTimeoutMs: number,
    signal?: AbortSignal,
  ): Promise<McpToolResult> {
    const deadline = this.#callTimeoutMs ?? backendTimeoutMs + CALL_TIMEOUT_MARGIN_MS;
    return this.#client.callTool(tool, { ...args, timeoutMs: backendTimeoutMs }, deadline, signal);
  }
}
