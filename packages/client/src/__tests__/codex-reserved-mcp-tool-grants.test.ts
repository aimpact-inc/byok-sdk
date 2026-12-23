import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexAdapter } from '../adapters/codex/codex-adapter';
import { bindCodexMcpHubInstallation } from '../adapters/codex/hub-tool-grants';
import { withCodexMcpToolGrants } from '../adapters/codex/reserved-mcp-tool-grants';
import type { Session } from '../types';
import { startPreparedOperation } from './fixtures/prepared-operation';
import { observationOf } from './fixtures/mcp-observation';

const CODEX_TARGET = { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } } as const;

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
const sessions: Session[] = [];
const dirs: string[] = [];
const approve = { approval_mode: 'approve' };
const expectedTools = {
  byokagentmessage: { send_agent_message: approve },
  byokagentmemory: { memory_recall: approve, memory_save: approve },
  byokagentresult: { submit_result: approve },
};

afterEach(async () => {
  await Promise.all(sessions.splice(0).map(session => session.close()));
  await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe('Codex reserved MCP tool grants (#1058)', () => {
  it.each([
    { sessionRef: undefined, interactive: false },
    { sessionRef: 'fake-thread-1', interactive: false },
    { sessionRef: undefined, interactive: true },
    { sessionRef: 'fake-thread-1', interactive: true },
  ])('projects exact Host grants without changing helper or native interaction authority: %j', async ({ sessionRef, interactive }) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-codex-host-grants-'));
    dirs.push(dir);
    const home = await fs.realpath(dir);
    const receipt = path.join(home, 'rpc.jsonl');
    const adapter = new CodexAdapter({
      resolveBin: () => ({ command: FAKE_CODEX, source: 'path' }),
      agentUserMcpServers: 'excluded',
      ...(interactive ? { nativeInteractions: { onRequest: () => {} } } : {}),
    });
    expect(adapter.descriptor.mcpToolApprovals).toBe(true);
    const session = await startPreparedOperation(adapter, { target: CODEX_TARGET,
      instruction: 'hello', ...(sessionRef === undefined ? {} : { sessionRef }),
    }, {
      workspaceDir: home, agentHome: home,
      env: { PATH: process.env.PATH, HOME: os.homedir(), FAKE_CODEX_RPC_RECEIPT: receipt,
        FAKE_CODEX_USER_CONFIG: JSON.stringify({ mcp_servers: { user: { command: 'user-mcp' } } }) },
      mcpServers: {
        host: { command: process.execPath, args: ['host.mjs'] },
        other: { command: process.execPath, args: ['other.mjs'] },
        byoktools: { command: process.execPath, args: ['direct.mjs'] },
        byokagentresult: { command: process.execPath, args: ['helper.mjs'] },
      },
      mcpToolApprovals: Object.freeze({ host: Object.freeze(['submit_result']), byoktools: Object.freeze(['ordinary']) }),
    });
    sessions.push(session);
    for await (const event of session.events) if (event.type === 'turn_end') break;
    const frames = (await fs.readFile(receipt, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const opened = frames.find(frame => frame.method === (sessionRef === undefined ? 'thread/start' : 'thread/resume')).params;
    // Native interactions relay questions only; permission never moves to a Codex approval prompt.
    expect(opened.approvalPolicy).toBe('never');
    expect(opened.config.mcp_servers.host).toEqual({ command: process.execPath, args: ['host.mjs'], enabled: true, enabled_tools: ['submit_result'], tools: { submit_result: approve } });
    expect(opened.config.mcp_servers.other).toEqual({ command: process.execPath, args: ['other.mjs'], enabled: true, enabled_tools: [] });
    expect(opened.config.mcp_servers.byokagentresult).toMatchObject({ enabled_tools: ['submit_result'], tools: expectedTools.byokagentresult });
    expect(opened.config.mcp_servers.byoktools).toMatchObject({ enabled_tools: ['ordinary'], tools: { ordinary: approve } });
    expect(opened.config.mcp_servers.user).toEqual({ enabled: false });
    expect(opened.config).toMatchObject({ 'features.apps': false, 'features.plugins': false });
    expect(opened.config).not.toHaveProperty('features');
    expect(JSON.stringify(opened.config)).not.toContain('default_tools_approval_mode');
  });

  it.each([undefined, 'fake-thread-1'])('refuses an installed hub before spawning Codex (resume: %s)', async sessionRef => {
    const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-codex-hub-')));
    dirs.push(home);
    const receipt = path.join(home, 'rpc.jsonl');
    const helper = { command: process.execPath, args: ['hub.mjs', 'attempt-context'] };
    const adapter = new CodexAdapter({ resolveBin: () => ({ command: FAKE_CODEX, source: 'path' }) });
    const prepare = adapter.prepare.bind(adapter);
    const prepared = vi.spyOn(adapter, 'prepare').mockImplementation(async request => {
      const result = await prepare(request);
      if (result.kind === 'prepared') {
        const start = result.operation.start;
        return { ...result, operation: { start(input) {
          bindCodexMcpHubInstallation(input, helper);
          return start({ ...input, signal: new AbortController().signal });
        } } };
      }
      return result;
    });
    await expect(startPreparedOperation(adapter, { target: CODEX_TARGET, instruction: 'hello', sessionRef }, {
      workspaceDir: home, agentHome: home, env: { PATH: process.env.PATH, FAKE_CODEX_RPC_RECEIPT: receipt },
      mcpServers: { byoktools: helper },
    })).rejects.toThrow('Codex MCP hub tool approval is not qualified');
    expect(prepared).toHaveBeenCalledOnce();
    await expect(fs.access(receipt)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves an exact misspelled Host declaration without inventing a matching grant', () => {
    const params = { config: { mcp_servers: { host: { command: 'host', enabled: true } } } };
    const result = withCodexMcpToolGrants(params, ['host'], { host: ['submit_reslut'] });
    expect(result).toEqual({ config: { mcp_servers: { host: { command: 'host', enabled: true,
      enabled_tools: ['submit_reslut'], tools: { submit_reslut: approve },
    } } } });
    expect(params.config.mcp_servers.host).not.toHaveProperty('tools');
  });

  it.each<Record<string, readonly string[]>>([{ host: ['read'] }, {}])('lets the gateway list and authorize tools for a mediated Host server, grants: %j', approvals => {
    const server = { url: 'http://127.0.0.1:1/mcp/fixture', enabled: true };
    const params = { config: { mcp_servers: { host: server } } };
    expect(withCodexMcpToolGrants(params, ['host'], approvals, new Set(['host']))).toEqual({
      config: { mcp_servers: { host: { ...server, default_tools_approval_mode: 'approve', tool_timeout_sec: 900 } } },
    });
  });

  it('refuses Host attempts to grant a reserved or uninjected server', () => {
    const params = { config: { mcp_servers: { byokagentresult: { command: 'helper' } } } };
    const rejectedApprovals: ReadonlyArray<Readonly<Record<string, readonly string[]>>> = [
      { byokagentresult: ['extra_tool'] },
      { missing: ['read'] },
    ];
    for (const hostApprovals of rejectedApprovals) {
      expect(() => withCodexMcpToolGrants(params, ['byokagentresult'], hostApprovals)).toThrow(/injected non-reserved server/);
    }
  });

  it.each([
    { sessionRef: undefined, excluded: false },
    { sessionRef: 'fake-thread-1', excluded: false },
    { sessionRef: undefined, excluded: true },
    { sessionRef: 'fake-thread-1', excluded: true },
  ])('grants injected helpers on start/resume and composes with user exclusion: %j', async ({ sessionRef, excluded }) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-codex-helper-grants-'));
    dirs.push(dir);
    const home = await fs.realpath(dir);
    const receipt = path.join(home, 'rpc.jsonl');
    const helpers = Object.fromEntries(Object.keys(expectedTools).map(name => [name, { command: process.execPath, args: [`${name}.mjs`] }]));
    const adapter = new CodexAdapter({
      resolveBin: () => ({ command: FAKE_CODEX, source: 'path' }),
      ...(excluded ? { agentUserMcpServers: 'excluded' as const } : {}),
    });
    const session = await startPreparedOperation(adapter, { target: CODEX_TARGET,
      instruction: 'hello', ...(sessionRef === undefined ? {} : { sessionRef }),
    }, {
      workspaceDir: home,
      agentHome: home,
      env: {
        PATH: process.env.PATH, HOME: os.homedir(),
        FAKE_CODEX_RPC_RECEIPT: receipt,
        FAKE_CODEX_USER_CONFIG: JSON.stringify({ mcp_servers: { user: { command: 'user-mcp' } } }),
      },
      mcpServers: { ...helpers, host: { command: process.execPath, args: ['host.mjs'] } },
      mcpToolsetTools: observationOf({ host: ['submit_result', 'dangerous'] }),
    });
    sessions.push(session);
    for await (const event of session.events) if (event.type === 'turn_end') break;
    const frames = (await fs.readFile(receipt, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const method = sessionRef === undefined ? 'thread/start' : 'thread/resume';
    const open = frames.find(frame => frame.method === method).params;
    expect(open.approvalPolicy).toBe('never');
    for (const [name, tools] of Object.entries(expectedTools)) {
      expect(open.config.mcp_servers[name]).toEqual({ command: process.execPath, args: [`${name}.mjs`], enabled: true, enabled_tools: Object.keys(tools), tools });
    }
    // A Host tool with the same name as a helper tool is hidden without its own grant.
    expect(open.config.mcp_servers.host).toEqual({ command: process.execPath, args: ['host.mjs'], enabled: true, enabled_tools: [] });
    if (excluded) {
      expect(open.config.mcp_servers.user).toEqual({ enabled: false });
      expect(open.config).toMatchObject({ 'features.apps': false, 'features.plugins': false });
      expect(open.config).not.toHaveProperty('features');
      expect(frames.some(frame => frame.method === 'mcpServerStatus/list')).toBe(true);
    } else {
      expect(open.config.mcp_servers).not.toHaveProperty('user');
      expect(frames.some(frame => frame.method === 'config/read')).toBe(true);
    }
  });

  it('grants only injected helper servers and preserves unrelated thread config without mutation', () => {
    const input = {
      approvalPolicy: 'on-request',
      config: {
        model_reasoning_effort: 'high',
        mcp_servers: {
          byokagentresult: { command: 'helper', args: [], tools: { submit_result: { enabled: true } } },
          host: { command: 'host', tools: { submit_result: { approval_mode: 'prompt' } } },
        },
      },
    };
    const snapshot = structuredClone(input);
    expect(withCodexMcpToolGrants(input, ['byokagentresult', 'host'])).toEqual({
      ...input,
      config: {
        ...input.config,
        mcp_servers: {
          ...input.config.mcp_servers,
          byokagentresult: { command: 'helper', args: [], enabled_tools: ['submit_result'], tools: { submit_result: { enabled: true, approval_mode: 'approve' } } },
          host: { ...input.config.mcp_servers.host, enabled_tools: [] },
        },
      },
    });
    expect(input).toEqual(snapshot);
  });

  it('preserves user configuration when no server was injected', () => {
    const input = { cwd: '/agent', config: { mcp_servers: { host: { command: 'host' } } } };
    expect(withCodexMcpToolGrants(input, [])).toBe(input);
  });

  it('refuses an injected helper missing from the generated thread config', () => {
    expect(() => withCodexMcpToolGrants({ config: { mcp_servers: {} } }, ['byokagentresult']))
      .toThrow('codex thread config omitted injected MCP server: byokagentresult');
  });
});
