import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserSessionConfig } from '../protocol.ts';
import type { McpToolResult } from './mcp-client.ts';
import { BROWSER_TOOLS, startBrowserSession } from './browser.ts';
import { findBrowserSnapshotTarget, truncateUtf8 } from './observations.ts';
import {
  canonicalOrigin, detectIrreversibleAction, formatAppGrantSummary, formatSiteGrantSummary,
  hasGrant, isHighRiskDesktopHotkey,
} from './permissions.ts';
import type { ToolCallControl } from './session.ts';

interface RecordedCall { readonly name: string; readonly args: Readonly<Record<string, unknown>>; readonly timeoutMs: number }
type ToolHandler = (call: RecordedCall) => Promise<McpToolResult> | McpToolResult;
let browserHandler: ToolHandler | undefined;
const browserCalls: RecordedCall[] = [];

vi.mock('./mcp-client.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('./mcp-client.ts')>();
  class StubMcpStdioClient {
    async initialize() {
      return { serverInfo: { name: 'agent-browser', version: '0.45.0' }, tools: Object.values(BROWSER_TOOLS).map(name => ({ name })) };
    }
    async callTool(name: string, args: Readonly<Record<string, unknown>>, timeoutMs: number): Promise<McpToolResult> {
      const call = { name, args, timeoutMs };
      browserCalls.push(call);
      if (!browserHandler) throw new Error(`unexpected MCP tool call: ${name}`);
      return browserHandler(call);
    }
    async close() {}
  }
  return { ...actual, McpStdioClient: StubMcpStdioClient };
});

describe('observations & permissions', () => {
  it('truncates UTF-8 on a code point boundary', () => {
    expect(truncateUtf8('aé€😀', 4)).toEqual({ text: 'aé', truncated: true });
    expect(truncateUtf8('aé€😀', 6)).toEqual({ text: 'aé€', truncated: true });
    expect(truncateUtf8('abc', 3)).toEqual({ text: 'abc', truncated: false });
  });

  it('finds browser snapshot targets by ref selector', () => {
    const snap = '- link "Next" [ref=e1]\n- button "Pay \\"now\\"" [checked=false, ref=e2]';
    expect(findBrowserSnapshotTarget(snap, '@e2')).toEqual({ role: 'button', name: 'Pay "now"' });
    expect(findBrowserSnapshotTarget(snap, '@e9')).toBeUndefined();
  });

  it('canonicalizes http/https origins, rejects credentials and non-web schemes, and detects high-risk actions', () => {
    expect(canonicalOrigin('https://Example.COM:443/path')).toBe('https://example.com');
    expect(canonicalOrigin('http://localhost:3000/app')).toBe('http://localhost:3000');
    expect(canonicalOrigin('https://user:pass@example.com/')).toBeUndefined();
    expect(canonicalOrigin('file:///etc/passwd')).toBeUndefined();
    expect(canonicalOrigin('javascript:alert(1)')).toBeUndefined();

    expect(hasGrant(['https://example.com'], 'https://example.com/page', 'site')).toBe(true);
    expect(hasGrant(['Notes'], 'notes', 'app')).toBe(true);

    expect(detectIrreversibleAction('button "Pay $49"')).toBe('payment');
    expect(detectIrreversibleAction('button "Submit order"')).toBe('submit');
    expect(detectIrreversibleAction('button "Publish post"')).toBe('publish');
    expect(detectIrreversibleAction('button "Delete item"')).toBe('delete');
    expect(detectIrreversibleAction('link "Next page"')).toBeUndefined();

    expect(isHighRiskDesktopHotkey(['cmd', 'q'])).toBe('quit');
    expect(isHighRiskDesktopHotkey(['cmd', 'c'])).toBeUndefined();
    expect(formatSiteGrantSummary('https://example.com', 'agent_browser_open')).toContain('https://example.com');
    expect(formatAppGrantSummary('Notes', 'click')).toContain('will act as you in Notes');
  });
});

describe('BrowserSession', () => {
  const tempDirs: string[] = [];
  const allowAll: ToolCallControl = {
    signal: new AbortController().signal,
    requestAuthorization: async () => ({ approved: true }),
  };

  afterEach(() => {
    browserHandler = undefined;
    browserCalls.length = 0;
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function openWindowsSession(handler: ToolHandler) {
    browserHandler = handler;
    browserCalls.length = 0;
    const root = mkdtempSync(path.join(tmpdir(), 'byok-win-browser-'));
    tempDirs.push(root);
    const stateDir = path.join(root, 'run');
    mkdirSync(stateDir, { recursive: true });
    const config: BrowserSessionConfig = {
      backend: 'agent-browser',
      executable: 'C:\\tools\\agent-browser-win32-x64.exe',
      chromeExecutable: 'C:\\tools\\chrome.exe',
      session: 'b0123456789abcdef',
      profileDir: path.join(root, 'profile'),
      stateDir,
      runtimeDir: path.join(stateDir, 'rt'),
    };
    const started = await startBrowserSession(config, 'win32');
    if ('code' in started) throw new Error(`startBrowserSession refused: ${started.code}: ${started.message}`);
    return started;
  }

  const okResult = (data: Record<string, unknown>): McpToolResult => ({
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: { exitCode: 0, stderr: '', response: { success: true, error: null, data } },
    isError: false,
  });

  it('selects the Host target and refuses before the backend action when the person took over', async () => {
    const session = await openWindowsSession(({ name }) => {
      if (name === BROWSER_TOOLS.tabSwitch || name === BROWSER_TOOLS.close) return okResult({});
      throw new Error(`unexpected backend action: ${name}`);
    });
    try {
      const result = await session.call('c1', BROWSER_TOOLS.getUrl, {}, [], {
        ...allowAll, targetId: 'target-a',
        beforeBrowserDispatch: async () => 'person_in_control',
      });
      expect(browserCalls.map(call => [call.name, call.args.tab])).toEqual([[BROWSER_TOOLS.tabSwitch, 'target-a']]);
      expect(result).toMatchObject({
        ok: false, code: 'person_in_control',
        text: 'The person is using this page. Wait for them, or ask them in chat.',
      });
    } finally { await session.close(); }
  });

  it('launches Chrome via get_url with a 60s launch budget before the first open and reuses the launched browser', async () => {
    let currentUrl = 'about:blank';
    const session = await openWindowsSession(({ name, args }) => {
      if (name === BROWSER_TOOLS.getUrl) return okResult({ url: currentUrl });
      if (name === BROWSER_TOOLS.open) {
        currentUrl = `${String(args.url).replace(/\/$/, '')}/`;
        return okResult({ url: currentUrl, title: 'Example Domain' });
      }
      return okResult({});
    });

    const first = await session.call('c1', BROWSER_TOOLS.open, { url: 'https://example.com' }, ['https://example.com'], allowAll);
    expect(first.ok).toBe(true);
    expect(browserCalls[0]!.name).toBe(BROWSER_TOOLS.getUrl);
    expect(Number(browserCalls[0]!.args.timeoutMs)).toBeGreaterThanOrEqual(60_000);
    expect(browserCalls[0]!.timeoutMs).toBeGreaterThan(Number(browserCalls[0]!.args.timeoutMs));
    expect(browserCalls[1]!.name).toBe(BROWSER_TOOLS.open);

    const beforeSecond = browserCalls.length;
    const second = await session.call('c2', BROWSER_TOOLS.open, { url: 'https://example.com/a' }, ['https://example.com'], allowAll);
    expect(second.ok).toBe(true);
    expect(browserCalls[beforeSecond]!.name).toBe(BROWSER_TOOLS.open);
  });

  it.each([
    { failure: 'an MCP tool error', isError: true, success: true, hasUrl: true },
    { failure: 'success: false', isError: false, success: false, hasUrl: true },
    { failure: 'a missing URL', isError: false, success: true, hasUrl: false },
  ])('blocks a write after a cross-origin navigation when get_url returns $failure', async ({ isError, success, hasUrl }) => {
    const grantedOrigin = 'https://example.com';
    const redirectedUrl = 'https://example.org/redirected';
    let currentUrl = 'about:blank';
    const session = await openWindowsSession(({ name, args }) => {
      if (name === BROWSER_TOOLS.open) currentUrl = String(args.url);
      if (name === BROWSER_TOOLS.getUrl && currentUrl === redirectedUrl) {
        return {
          content: [],
          isError,
          structuredContent: { response: { success, data: hasUrl ? { url: currentUrl } : {} } },
        };
      }
      return okResult({ url: currentUrl });
    });
    const grants = [grantedOrigin];
    const opened = await session.call('open', BROWSER_TOOLS.open, { url: grantedOrigin }, grants, allowAll);
    expect(opened).toMatchObject({ ok: true, target: grantedOrigin });

    currentUrl = redirectedUrl;
    const beforeClick = browserCalls.length;
    const requestAuthorization = vi.fn(allowAll.requestAuthorization);
    const report = await session.call('click', BROWSER_TOOLS.click, { selector: '#next' }, grants, { ...allowAll, requestAuthorization });

    expect(report).toMatchObject({ callId: 'click', ok: false, code: 'tool_failed' });
    expect(report).not.toHaveProperty('target');
    expect(requestAuthorization).not.toHaveBeenCalled();
    expect(browserCalls.slice(beforeClick).map(call => call.name)).toEqual([BROWSER_TOOLS.getUrl]);
  });
});
