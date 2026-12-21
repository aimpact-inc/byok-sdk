import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdkClient from '@byok-sdk/client';
import * as runtimeAdapters from '@byok-sdk/client/adapters';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import { connectTestMcp } from '../../test/mcp-gateway.test-support.ts';
import { DesktopResultRuntime } from '../../test/result-runtime.test-support.ts';
import { composeHost } from '../compose.ts';
import { offlineFetch } from '../effects/fake-tools.ts';
import { withDevAssembly } from '../genui/dev-assembly.ts';
import { Conversation } from '../k8/conversation.ts';
import { defaultReportExtensions } from '../reports/defaults.ts';
import { CREATOR_STAGING_DIR, creatorSessionId, type DraftAnswer } from './drafts.ts';
import type { UiSlotsAnswer } from './inspect.ts';
import { CREATOR_DRAFTS_ROLE, CREATOR_INSPECT_ROLE, CREATOR_PREVIEW_ROLE, CREATOR_ROLES, CREATOR_TOOLSET_ID } from './protocol.ts';

const MAKER = { id: 'maker', name: 'Maker', role: 'Builds plugins', persona: 'Concise.', model: 'pi' };
const PILOT_MANIFEST = new URL('../../../plugins/contract-renewals/byok.plugin.json', import.meta.url);

/** The Host executable stand-in: each Creator role's argv command selects its server, as `launch.ts` does. */
function creatorTestServer() {
  const child = [
    `import { runCreatorMcpServer } from ${JSON.stringify(new URL('./mcp-server.ts', import.meta.url).href)};`,
    `import { CREATOR_ROLES } from ${JSON.stringify(new URL('./protocol.ts', import.meta.url).href)};`,
    'const [command, ...rest] = process.argv.slice(1);',
    'const role = CREATOR_ROLES.find(entry => entry.command === command);',
    'process.exit(role === undefined ? 1 : await runCreatorMcpServer(role, rest));',
  ].join(' ');
  return { command: process.execPath, args: ['--input-type=module', '-e', child] };
}

interface McpReply {
  result?: { tools?: { name: string }[]; content?: { text: string }[]; structuredContent?: unknown; isError?: boolean };
  error?: { code: number; message: string };
}

let root: string;
const cleanups: (() => unknown)[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-cr-')));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('Creator toolset in the composed Host', { timeout: 60_000 }, () => {
  it('offers byok_creator as a selectable toolset on no Bot, and answers a selecting Bot\'s task from the Host runtime', async () => {
    const adapter = new DesktopResultRuntime();
    vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([adapter]);
    const openConversation = vi.spyOn(Conversation, 'open');
    const createDaemon = vi.spyOn(sdkClient, 'createDaemonWithAdapters');
    const host = await composeHost({
      productId: 'byok-creator-test',
      productName: 'BYOK Creator Test',
      releaseVersion: '0.57.0',
      storeDir: path.join(root, 'store'),
      hostStorageRoot: path.join(root, 'home'),
      deviceCredentials: new InMemoryDeviceCredentialBackend(),
      creatorServer: creatorTestServer(),
      reportExtensions: withDevAssembly(defaultReportExtensions),
      effectsRunner: { command: process.execPath, args: ['-e', '0'] },
      effectsToolsFetch: offlineFetch,
      onChanged: vi.fn(),
    });
    cleanups.push(() => host.close());
    await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
    const { handlers } = host.domains;
    const conversation = await (openConversation.mock.results[0]!.value as Promise<Conversation>);
    const daemonConfig = createDaemon.mock.calls[0]![0];

    expect(daemonConfig.deviceAssertion?.audiences).toEqual(expect.arrayContaining(CREATOR_ROLES.map(role => role.audience)));
    expect(Object.keys(daemonConfig.hostReservedToolsets?.[CREATOR_TOOLSET_ID]?.mcpServers ?? {}))
      .toEqual([CREATOR_INSPECT_ROLE.server, CREATOR_DRAFTS_ROLE.server, CREATOR_PREVIEW_ROLE.server]);
    const rules = daemonConfig.resolveOfferOptions?.({} as never)?.mcpToolRules ?? [];
    expect(rules.filter(rule => rule.server === CREATOR_INSPECT_ROLE.server)).toEqual(
      CREATOR_INSPECT_ROLE.tools.map(tool => ({ server: CREATOR_INSPECT_ROLE.server, tool: tool.name, access: 'read', decision: 'allow' })),
    );
    expect(rules.filter(rule => rule.server === CREATOR_DRAFTS_ROLE.server).map(rule => [rule.tool, rule.access])).toEqual([
      ['write_draft_file', 'write'], ['delete_draft_file', 'write'], ['read_draft_file', 'read'], ['check_draft', 'read'], ['list_drafts', 'read'],
    ]);
    expect(rules.filter(rule => rule.server === CREATOR_PREVIEW_ROLE.server).map(rule => [rule.tool, rule.access, rule.decision])).toEqual([
      ['start_preview', 'write', 'allow'], ['call_draft_tool', 'read', 'allow'], ['request_live_reads', 'read', 'allow'],
      ['preview_status', 'read', 'allow'], ['end_preview', 'write', 'allow'], ['request_install', 'write', 'allow'],
    ]);

    await handlers['settings.setProviders']({
      configuration: { coordinator: 'pi', overlays: { pi: { classification: { tier: 'fast', capabilities: ['coding'] } } } },
    });
    await handlers['bot.save']({ ...MAKER, autonomy: 'auto' });
    const registry = await handlers['settings.toolsets'](undefined);
    expect(registry.productToolsets).toEqual([{ id: CREATOR_TOOLSET_ID, label: 'Creator', description: expect.any(String) }]);
    const board = await handlers['board.view']({ botId: null, threadId: null });
    expect(board.bots.find(bot => bot.id === MAKER.id)?.toolsets ?? []).toEqual([]);

    expect(await handlers['bot.save']({ ...MAKER, autonomy: 'auto', toolsets: [CREATOR_TOOLSET_ID], toolsetsRevision: registry.revision })).toBeNull();
    const { threadId } = await handlers['thread.open']({ requestId: 'creator-t1', botId: MAKER.id, title: 'Plugin', provider: 'pi' });
    const { turnId } = await handlers['thread.send']({ actionId: 'creator-1', botId: MAKER.id, threadId, text: 'Draft a plugin' });
    const start = await vi.waitFor(() => {
      const taskId = conversation.bot.core.intent(turnId)?.taskId;
      const found = adapter.starts.find(input => input.manifest.taskId === taskId);
      if (!found) throw new Error(`Turn ${turnId} not started yet`);
      return found;
    }, { timeout: 15_000 });
    const request = await connectTestMcp(start, CREATOR_INSPECT_ROLE.server);
    const listed = await request<McpReply>('tools/list');
    expect(listed.result?.tools?.map(tool => tool.name)).toEqual(CREATOR_INSPECT_ROLE.tools.map(tool => tool.name));

    const slots = await request<McpReply>('tools/call', { name: 'list_ui_slots', arguments: {} });
    expect(slots.result?.isError).toBeUndefined();
    const answer = slots.result?.structuredContent as UiSlotsAnswer;
    expect(answer.slots.filter(slot => slot.shownNow).map(slot => slot.slot)).toEqual(['chat.toolview']);

    const search = await request<McpReply>('tools/call', { name: 'search_nsh_catalog', arguments: { query: 'StructuredDetails' } });
    expect(search.result?.structuredContent).toMatchObject({
      results: [{ catalogId: 'aimpact-inc/nsh-dev-ui/dev/v1', component: 'StructuredDetails', leaf: true }],
    });
    const refused = await request<McpReply>('tools/call', { name: 'describe_tool_runtime', arguments: { path: '/tmp' } });
    expect(refused.result?.isError).toBe(true);

    // The drafts role writes into the workspace of this Turn's own thread.
    const drafts = await connectTestMcp(start, CREATOR_DRAFTS_ROLE.server);
    expect((await drafts<McpReply>('tools/list')).result?.tools?.map(tool => tool.name)).toEqual(CREATOR_DRAFTS_ROLE.tools.map(tool => tool.name));
    const manifest = await readFile(PILOT_MANIFEST, 'utf8');
    const written = await drafts<McpReply>('tools/call', {
      name: 'write_draft_file', arguments: { pluginId: 'local.creator.contract-renewals', path: 'byok.plugin.json', content: manifest },
    });
    expect(written.result?.isError).toBeUndefined();
    const draft = written.result?.structuredContent as DraftAnswer;
    expect(draft.diagnostics.map(diagnostic => diagnostic.pointer)).toEqual(['/skills/0/path']);
    const staged = path.join(root, 'home', CREATOR_STAGING_DIR, creatorSessionId(MAKER.id, threadId), 'local.creator.contract-renewals', 'byok.plugin.json');
    expect(await readFile(staged, 'utf8')).toBe(manifest);

    // The preview role reaches the same thread's drafts, and runs only a draft that passes its checks.
    const preview = await connectTestMcp(start, CREATOR_PREVIEW_ROLE.server);
    expect((await preview<McpReply>('tools/list')).result?.tools?.map(tool => tool.name)).toEqual(CREATOR_PREVIEW_ROLE.tools.map(tool => tool.name));
    const unchecked = await preview<McpReply>('tools/call', { name: 'start_preview', arguments: { pluginId: 'local.creator.contract-renewals' } });
    expect(unchecked.result?.isError).toBe(true);
    expect(JSON.stringify(unchecked.result?.content)).toContain('does not pass check_draft yet');
  });
});
