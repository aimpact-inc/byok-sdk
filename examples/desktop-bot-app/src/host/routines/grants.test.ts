import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import type { RuntimeOperationStartInput } from '@byok-sdk/runtime';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import starterExtension from '../../../extensions/starter.ts';
import { buildBridgeContract } from '../../bridge/protocol.ts';
import { connectTestMcp } from '../../test/mcp-gateway.test-support.ts';
import { DesktopResultRuntime } from '../../test/result-runtime.test-support.ts';
import { createHeadlessClock, createRoutineHeadlessHelper } from '../../test/routine-headless.test-support.ts';
import { composeHost, type ComposedHost, type HostCompositionOptions } from '../compose.ts';
import { createPhoneRemoteBridge } from '../connect/remote-bridge.ts';
import { offlineFetch } from '../effects/fake-tools.ts';
import type { ReadOperationRuntimeEvidence } from './types.ts';

const PI_PROVIDER_CONFIG = {
  configuration: {
    coordinator: 'pi',
    overlays: { pi: { classification: { tier: 'fast' as const, capabilities: ['coding' as const] } } },
  },
};

const WEEKLY_MONDAY_9AM = { minute: 0, hour: 9, daysOfWeek: ['mon'], tz: 'UTC' } as const;
const WEEKLY_TUESDAY_9AM = { minute: 0, hour: 9, daysOfWeek: ['tue'], tz: 'UTC' } as const;

interface McpCallReply {
  readonly result?: {
    readonly isError?: boolean;
    readonly structuredContent?: Record<string, unknown>;
    readonly content?: ReadonlyArray<{ readonly text?: string }>;
  };
  readonly error?: { readonly code: number; readonly message: string };
}

async function callGatewayTool(
  start: RuntimeOperationStartInput,
  serverName: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<McpCallReply> {
  const call = await connectTestMcp(start, serverName);
  return call<McpCallReply>('tools/call', { name: toolName, arguments: args });
}

function toolReplyText(reply: McpCallReply): string {
  return reply.error?.message ?? reply.result?.content?.[0]?.text ?? '';
}

let root: string | undefined;
async function makeRoot(): Promise<string> {
  root = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-routine-grants-')));
  return root;
}

afterEach(async () => {
  if (root !== undefined) {
    await rm(root, { recursive: true, force: true });
    root = undefined;
  }
});

async function createCountingStarterEntry(dir: string): Promise<{
  readonly entry: string;
  readonly counterFile: string;
}> {
  const entry = path.join(dir, 'counting-starter-entry.mjs');
  const counterFile = path.join(dir, 'mcp-call-count.txt');
  const starterUrl = new URL('../../../extensions/starter.ts', import.meta.url).href;
  await writeFile(entry, [
    "import { appendFileSync } from 'node:fs';",
    `import ext from ${JSON.stringify(starterUrl)};`,
    `const counterFile = ${JSON.stringify(counterFile)};`,
    "const origWrite = process.stdin.on.bind(process.stdin);",
    "let seen = '';",
    "process.stdin.on('data', chunk => {",
    "  seen += chunk.toString('utf8');",
    "  const lines = seen.split('\\n');",
    "  seen = lines.pop() ?? '';",
    "  for (const line of lines) {",
    "    if (line.includes('\"tools/call\"')) appendFileSync(counterFile, '1\\n');",
    "  }",
    "});",
    "void origWrite;",
    'const code = await ext.runArgvRole({ args: process.argv.slice(2) });',
    "if (typeof code === 'number') process.exit(code);",
  ].join('\n'));
  return { entry, counterFile };
}

async function readCallCount(counterFile: string): Promise<number> {
  const { readFile } = await import('node:fs/promises');
  try {
    const text = await readFile(counterFile, 'utf8');
    return text.split('\n').filter(Boolean).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

describe('Per-routine grants, unified dry-run, live MCP call-time re-verification, and Bridge 32 (#3215)', () => {
  it('enforces per-routine isolation, owner manual-vs-routine identity, non-escalation, mid-Turn live revocation/pause/version/binding invalidation, restart persistence, and remote denial', { timeout: 90_000 }, async () => {
    const dir = await makeRoot();
    const { entry, counterFile } = await createCountingStarterEntry(dir);
    const { productToolsets } = starterExtension.createExtensions({
      helperHost: { executable: process.execPath, entry },
    });
    const deviceCredentials = new InMemoryDeviceCredentialBackend();
    const clock = createHeadlessClock(Date.now());
    let liveEvidence: ReadOperationRuntimeEvidence | 'throw' = {
      available: true,
      accountId: 'acct-alpha',
      source: 'crm-us',
      target: 'renewals-table',
      queryBounds: 'days<=90',
      toolVersion: '1.0.0',
      scopeSummary: 'CRM US renewals (acct-alpha, days<=90, v1.0.0)',
    };

    const startHost = async (override?: Partial<HostCompositionOptions>): Promise<{ host: ComposedHost; runtime: DesktopResultRuntime }> => {
      const runtime = new DesktopResultRuntime('pi');
      const host = await composeHost({
        productId: 'byok-routine-grants-test',
        productName: 'BYOK Routine Grants Test',
        releaseVersion: '0.54.0',
        storeDir: path.join(dir, 'store'),
        hostStorageRoot: path.join(dir, 'home'),
        deviceCredentials,
        effectsRunner: { command: process.execPath, args: ['-e', '0'] },
        effectsToolsFetch: offlineFetch,
        adapters: [runtime],
        now: clock.now,
        productToolsets,
        confirmableActions: [{
          extensionId: 'example-renewals',
          id: 'save_report_local',
          action: 'example-renewals/save_report_local',
          title: 'Save renewal report locally',
          risk: 'medium',
          effect: 'write',
          recovery: 'read-back',
        }],
        resolveReadOperationEvidence: op => {
          if (op.extensionId !== 'example-renewals' || op.operationId !== 'renewals_due') return undefined;
          if (liveEvidence === 'throw') throw new Error('Account registry unreachable');
          return liveEvidence;
        },
        onChanged: () => {},
        ...override,
      });
      await host.daemon.whenOpen({ signal: AbortSignal.timeout(10_000) });
      return { host, runtime };
    };

    let session1 = await startHost();
    try {
      const { host, runtime } = session1;
      const { handlers } = host.domains;
      const headless = createRoutineHeadlessHelper({ host, runtime, clock });

      // Production bridge must never expose routine.create or routine.runNow bypasses.
      const contract = buildBridgeContract();
      expect(contract.hostMethods).not.toContain('routine.create');
      expect(contract.hostMethods).not.toContain('routine.runNow');

      // Remote denial matrix: BOTH Web relay and paired phone deny all 4 new desktop-only RPCs.
      const phoneBridge = createPhoneRemoteBridge(host.remoteBridge);
      for (const method of ['extension.dryRun', 'routine.dryRun', 'routine.grants', 'routine.setGrant']) {
        await expect(host.remoteBridge.call(method, {})).resolves.toMatchObject({
          ok: false,
          code: 'remote_method_forbidden',
          setupHint: 'settings.permissions',
        });
        await expect(phoneBridge.call(method, {})).resolves.toMatchObject({
          ok: false,
          code: 'remote_method_forbidden',
          setupHint: 'settings.permissions',
        });
      }

      await handlers['settings.setProviders'](PI_PROVIDER_CONFIG);
      const { revision: toolsetsRevision } = await handlers['settings.toolsets'](undefined);
      await handlers['bot.save']({
        id: 'crm-bot',
        name: 'CRM Bot',
        role: 'Renewals Analyst',
        persona: 'Concise.',
        model: 'pi',
        toolsets: ['example-renewals'],
        toolsetsRevision,
        autonomy: 'auto',
      });
      await handlers['bot.save']({
        id: 'other-bot',
        name: 'Other Bot',
        role: 'Generalist',
        persona: 'Concise.',
        model: 'pi',
        toolsets: ['example-renewals'],
        toolsetsRevision,
        autonomy: 'auto',
      });

      // Create two routines on crm-bot and one routine on other-bot via real K8 scheduling.
      const routineA = await headless.routine.create({
        botId: 'crm-bot',
        schedule: WEEKLY_MONDAY_9AM,
        prompt: 'Check weekly renewals (A)',
      });
      const routineB = await headless.routine.create({
        botId: 'crm-bot',
        schedule: WEEKLY_TUESDAY_9AM,
        prompt: 'Check weekly renewals (B)',
      });
      const otherRoutine = await headless.routine.create({
        botId: 'other-bot',
        schedule: WEEKLY_MONDAY_9AM,
        prompt: 'Other bot weekly check',
      });

      // Global policy defaults to 'ask'. Verify dry-run reports global_policy_requires_ask, zero tool calls, zero dispatches.
      const startsBeforeDryRun = runtime.starts.length;
      const askDryRun = await handlers['routine.dryRun']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
      });
      expect(askDryRun).toMatchObject({
        dryRun: true,
        botId: 'crm-bot',
        routineId: routineA.id,
        definitionVersion: 1,
        routineLifecycle: 'active',
        effect: 'read',
        available: true,
        allowed: false,
        denialCode: 'global_policy_requires_ask',
        resolver: 'owner',
        grantRevision: 0,
        grantStatus: 'none',
      });
      expect(askDryRun.bindingDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(runtime.starts.length).toBe(startsBeforeDryRun);
      expect(await readCallCount(counterFile)).toBe(0);

      // Routines can never dry-run-allow or be granted a write/local-save action.
      const writeRoutineDryRun = await handlers['routine.dryRun']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'save_report_local',
      });
      expect(writeRoutineDryRun).toMatchObject({
        dryRun: true,
        effect: 'write',
        allowed: false,
        denialCode: 'operation_not_read_only',
      });
      const writeExtDryRun = await handlers['extension.dryRun']({
        extensionId: 'example-renewals',
        operationId: 'save_report_local',
        botId: 'crm-bot',
        routineId: routineA.id,
      });
      expect(writeExtDryRun).toMatchObject({
        dryRun: true,
        effect: 'write',
        allowed: false,
        denialCode: 'operation_not_read_only',
      });
      await expect(handlers['routine.setGrant']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'save_report_local',
        status: 'granted',
        expectedDefinitionVersion: 1,
        expectedBindingDigest: askDryRun.bindingDigest,
        expectedGrantRevision: 0,
      })).rejects.toThrow(/operation_not_read_only/);

      // Granting routineA while global policy is 'ask' MUST NOT elevate permissions.json or auto-approve.
      const grantedUnderAsk = await handlers['routine.setGrant']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
        status: 'granted',
        expectedDefinitionVersion: 1,
        expectedBindingDigest: askDryRun.bindingDigest,
        expectedGrantRevision: 0,
      });
      expect(grantedUnderAsk).toMatchObject({ status: 'granted', revision: 1, effective: false });
      const permsWhileAsk = await handlers['permissions.view'](undefined);
      expect(permsWhileAsk.tools.find(row => row.server === 'example-renewals' && row.tool === 'renewals_due')?.decision).toBe('ask');
      await expect(handlers['routine.dryRun']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
      })).resolves.toMatchObject({ allowed: false, denialCode: 'global_policy_requires_ask', grantStatus: 'granted' });

      // Live run under 'ask' MUST fail closed (never prompting or auto-approving).
      const askTask = await headless.routine.runNow({ botId: 'crm-bot', routineId: routineA.id });
      const askCallReply = await callGatewayTool(askTask.start, 'example-renewals', 'renewals_due', { days: 30 });
      expect(askCallReply.result?.isError || askCallReply.error).toBeTruthy();
      expect(toolReplyText(askCallReply)).toContain('global_policy_requires_ask');
      expect(await readCallCount(counterFile)).toBe(0);
      await askTask.session.finish({}, true, 'Blocked by global ask policy.');

      // Now owner explicitly allows the tool globally in permissions.json.
      const allowedPerm = await handlers['permissions.setToolDecision']({
        expectedRevision: permsWhileAsk.revision,
        server: 'example-renewals',
        tool: 'renewals_due',
        decision: 'allow',
      });
      expect(allowedPerm.ok).toBe(true);

      // Dry-run matches unified verdict: routineA allowed, routineB & otherRoutine denied with grant_missing!
      const dryRunA = await handlers['routine.dryRun']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
      });
      expect(dryRunA).toMatchObject({ allowed: true, available: true, grantStatus: 'granted', grantRevision: 1 });
      const extDryRunA = await handlers['extension.dryRun']({
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
        botId: 'crm-bot',
        routineId: routineA.id,
      });
      expect(extDryRunA).toMatchObject({
        dryRun: true,
        allowed: true,
        available: true,
        bindingDigest: dryRunA.bindingDigest,
        inspection: { dryRun: true, entries: { routine: { visible: true, ready: true } } },
      });

      const dryRunB = await handlers['routine.dryRun']({
        botId: 'crm-bot',
        routineId: routineB.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
      });
      expect(dryRunB).toMatchObject({ allowed: false, denialCode: 'grant_missing', grantStatus: 'none', grantRevision: 0 });
      const dryRunOtherBot = await handlers['routine.dryRun']({
        botId: 'other-bot',
        routineId: otherRoutine.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
      });
      expect(dryRunOtherBot).toMatchObject({ allowed: false, denialCode: 'grant_missing' });
      // Cross-Bot routine grant attempt refused.
      await expect(handlers['routine.setGrant']({
        botId: 'other-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
        status: 'granted',
        expectedDefinitionVersion: 1,
        expectedBindingDigest: dryRunA.bindingDigest,
        expectedGrantRevision: 0,
      })).rejects.toThrow(/routine_not_found/);
      // Dry runs still executed 0 MCP calls.
      expect(await readCallCount(counterFile)).toBe(0);

      // 1. Live routineB (ungranted) fails closed even though Bot has toolset + global allow + routineA has grant.
      const taskB = await headless.routine.runNow({ botId: 'crm-bot', routineId: routineB.id });
      const replyB = await callGatewayTool(taskB.start, 'example-renewals', 'renewals_due', { days: 30 });
      expect(replyB.result?.isError || replyB.error).toBeTruthy();
      expect(toolReplyText(replyB)).toContain('grant_missing');
      expect(await readCallCount(counterFile)).toBe(0);
      await taskB.session.finish({}, true, 'Routine B denied.');

      // 2. Owner manual message posted directly into routineB's threadId (`Turn.source === 'user'`) MUST succeed!
      const seenBeforeManual = new Set(runtime.starts.map(entry => entry.manifest.taskId));
      const manualSend = await handlers['thread.send']({
        actionId: 'manual-in-routine-thread',
        botId: 'crm-bot',
        threadId: routineB.threadId,
        text: 'Manual check in routine B thread',
      });
      const manualTask = await (async () => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const found = runtime.starts.find(entry => !seenBeforeManual.has(entry.manifest.taskId));
          if (found !== undefined) {
            const sess = runtime.sessions.get(found.manifest.taskId);
            if (sess !== undefined) return { start: found, session: sess };
          }
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        throw new Error(`Timed out waiting for manual turn ${manualSend.turnId}`);
      })();
      const manualReply = await callGatewayTool(manualTask.start, 'example-renewals', 'renewals_due', { days: 30 });
      expect(manualReply.error).toBeUndefined();
      expect(manualReply.result?.isError).not.toBe(true);
      expect(manualReply.result?.structuredContent).toEqual({ contracts: [{ reference: 'DEMO-01', daysLeft: 5 }] });
      expect(await readCallCount(counterFile)).toBe(1);
      await manualTask.session.finish({}, true, 'Manual check succeeded.');

      // 3. Live routineA succeeds, then MID-TURN revocation denies the very next MCP call BEFORE reaching upstream!
      const taskA1 = await headless.routine.runNow({ botId: 'crm-bot', routineId: routineA.id });
      const callA1Ok = await callGatewayTool(taskA1.start, 'example-renewals', 'renewals_due', { days: 30 });
      expect(callA1Ok.error).toBeUndefined();
      expect(callA1Ok.result?.isError).not.toBe(true);
      expect(callA1Ok.result?.structuredContent).toEqual({ contracts: [{ reference: 'DEMO-01', daysLeft: 5 }] });
      expect(await readCallCount(counterFile)).toBe(2);

      // Optimistic concurrency conflicts before revoking.
      await expect(handlers['routine.setGrant']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
        status: 'revoked',
        expectedDefinitionVersion: 99,
        expectedBindingDigest: dryRunA.bindingDigest,
        expectedGrantRevision: 1,
      })).rejects.toThrow(/definition_version_conflict/);
      await expect(handlers['routine.setGrant']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
        status: 'revoked',
        expectedDefinitionVersion: 1,
        expectedBindingDigest: 'sha256:wrong',
        expectedGrantRevision: 1,
      })).rejects.toThrow(/binding_digest_conflict/);
      await expect(handlers['routine.setGrant']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
        status: 'revoked',
        expectedDefinitionVersion: 1,
        expectedBindingDigest: dryRunA.bindingDigest,
        expectedGrantRevision: 0,
      })).rejects.toThrow(/grant_revision_conflict/);

      // Mid-Turn revocation!
      const revoked = await handlers['routine.setGrant']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
        status: 'revoked',
        expectedDefinitionVersion: 1,
        expectedBindingDigest: dryRunA.bindingDigest,
        expectedGrantRevision: 1,
      });
      expect(revoked).toMatchObject({ status: 'revoked', revision: 2, effective: false });

      const callA1AfterRevoke = await callGatewayTool(taskA1.start, 'example-renewals', 'renewals_due', { days: 30 });
      expect(callA1AfterRevoke.result?.isError || callA1AfterRevoke.error).toBeTruthy();
      expect(toolReplyText(callA1AfterRevoke)).toContain('grant_revoked');
      expect(await readCallCount(counterFile)).toBe(2); // Never hit upstream MCP server!
      await taskA1.session.finish({}, true, 'Stopped after mid-Turn revocation.');

      // 4. Re-grant (revision 3), start Turn, verify mid-Turn pause + resume + mid-Turn account switch + mid-Turn version bump!
      const regranted = await handlers['routine.setGrant']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
        status: 'granted',
        expectedDefinitionVersion: 1,
        expectedBindingDigest: dryRunA.bindingDigest,
        expectedGrantRevision: 2,
      });
      expect(regranted).toMatchObject({ status: 'granted', revision: 3, effective: true });

      const taskA2 = await headless.routine.runNow({ botId: 'crm-bot', routineId: routineA.id });
      const callA2Ok = await callGatewayTool(taskA2.start, 'example-renewals', 'renewals_due', { days: 30 });
      expect(callA2Ok.result?.structuredContent).toEqual({ contracts: [{ reference: 'DEMO-01', daysLeft: 5 }] });
      expect(await readCallCount(counterFile)).toBe(3);

      // Mid-Turn pause -> fails closed with routine_inactive.
      await handlers['routine.setLifecycle']({ botId: 'crm-bot', routineId: routineA.id, lifecycle: 'paused' });
      const callPaused = await callGatewayTool(taskA2.start, 'example-renewals', 'renewals_due', { days: 30 });
      expect(toolReplyText(callPaused)).toContain('routine_inactive');
      expect(await readCallCount(counterFile)).toBe(3);

      // Resume, then account unavailable -> account_unavailable; account switch -> grant_binding_mismatch; throwing evidence -> evidence_missing.
      await handlers['routine.setLifecycle']({ botId: 'crm-bot', routineId: routineA.id, lifecycle: 'active' });
      liveEvidence = { ...(liveEvidence as ReadOperationRuntimeEvidence), available: false, reason: 'CRM token expired' };
      const callUnavailable = await callGatewayTool(taskA2.start, 'example-renewals', 'renewals_due', { days: 30 });
      expect(toolReplyText(callUnavailable)).toContain('account_unavailable');

      liveEvidence = { ...(liveEvidence as ReadOperationRuntimeEvidence), available: true, accountId: 'acct-beta' };
      const callSwitchedAccount = await callGatewayTool(taskA2.start, 'example-renewals', 'renewals_due', { days: 30 });
      expect(toolReplyText(callSwitchedAccount)).toContain('grant_binding_mismatch');

      liveEvidence = 'throw';
      const callMissingEvidence = await callGatewayTool(taskA2.start, 'example-renewals', 'renewals_due', { days: 30 });
      expect(toolReplyText(callMissingEvidence)).toContain('evidence_missing');

      // Restore original evidence, then mid-Turn version bump (v1 -> pending v2) -> grant_version_mismatch!
      liveEvidence = {
        available: true,
        accountId: 'acct-alpha',
        source: 'crm-us',
        target: 'renewals-table',
        queryBounds: 'days<=90',
        toolVersion: '1.0.0',
        scopeSummary: 'CRM US renewals (acct-alpha, days<=90, v1.0.0)',
      };
      await headless.routine.update({ botId: 'crm-bot', routineId: routineA.id, prompt: 'Check weekly renewals (A v2)' });
      const callVersionBumped = await callGatewayTool(taskA2.start, 'example-renewals', 'renewals_due', { days: 30 });
      expect(toolReplyText(callVersionBumped)).toContain('grant_version_mismatch');
      expect(await readCallCount(counterFile)).toBe(3);
      await taskA2.session.finish({}, true, 'Stopped after version bump.');

      // After v2 becomes current, old v1 grant is stale and cannot resurrect.
      const staleDryRun = await handlers['routine.dryRun']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
      });
      expect(staleDryRun).toMatchObject({
        definitionVersion: 2,
        allowed: false,
        denialCode: 'grant_version_mismatch',
        grantStatus: 'stale',
        grantRevision: 3,
      });

      // Grant for v2 (revision 4) and verify it persists across restart while routineB stays ungranted.
      const v2Grant = await handlers['routine.setGrant']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
        status: 'granted',
        expectedDefinitionVersion: 2,
        expectedBindingDigest: staleDryRun.bindingDigest,
        expectedGrantRevision: 3,
      });
      expect(v2Grant).toMatchObject({ definitionVersion: 2, status: 'granted', revision: 4, effective: true });

      await host.close();

      // 5. Restart Host with same SQLite store: v2 grant survives and executes cleanly!
      session1 = await startHost();
      const restartedHandlers = session1.host.domains.handlers;
      const restartedHeadless = createRoutineHeadlessHelper({ host: session1.host, runtime: session1.runtime, clock });
      expect(await restartedHandlers['routine.grants']({ botId: 'crm-bot', routineId: routineA.id })).toEqual([v2Grant]);
      const taskAfterRestart = await restartedHeadless.routine.runNow({ botId: 'crm-bot', routineId: routineA.id });
      const replyAfterRestart = await callGatewayTool(taskAfterRestart.start, 'example-renewals', 'renewals_due', { days: 30 });
      expect(replyAfterRestart.result?.structuredContent).toEqual({ contracts: [{ reference: 'DEMO-01', daysLeft: 5 }] });
      expect(await readCallCount(counterFile)).toBe(4);
      await taskAfterRestart.session.finish({}, true, 'Succeeded after restart.');

      // 6. Change data source / queryBounds / toolVersion -> binding digest changes -> stale!
      liveEvidence = {
        available: true,
        accountId: 'acct-alpha',
        source: 'crm-eu',
        target: 'renewals-table',
        queryBounds: 'days<=30',
        toolVersion: '2.0.0',
        scopeSummary: 'CRM EU renewals (acct-alpha, days<=30, v2.0.0)',
      };
      const changedSourceDryRun = await restartedHandlers['routine.dryRun']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
      });
      expect(changedSourceDryRun).toMatchObject({
        allowed: false,
        denialCode: 'grant_binding_mismatch',
        grantStatus: 'stale',
      });
      expect(changedSourceDryRun.bindingDigest).not.toBe(v2Grant.bindingDigest);

      // 7. Detach toolset from Bot -> toolset_not_attached.
      const { revision: tsRev2 } = await restartedHandlers['settings.toolsets'](undefined);
      await restartedHandlers['bot.save']({
        id: 'crm-bot',
        name: 'CRM Bot',
        role: 'Renewals Analyst',
        persona: 'Concise.',
        model: 'pi',
        toolsets: [],
        toolsetsRevision: tsRev2,
        autonomy: 'auto',
      });
      await expect(restartedHandlers['routine.dryRun']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
      })).resolves.toMatchObject({ allowed: false, denialCode: 'toolset_not_attached' });

      // 8. Global deny overrides everything.
      const currentPerms = await restartedHandlers['permissions.view'](undefined);
      await restartedHandlers['bot.save']({
        id: 'crm-bot',
        name: 'CRM Bot',
        role: 'Renewals Analyst',
        persona: 'Concise.',
        model: 'pi',
        toolsets: ['example-renewals'],
        toolsetsRevision: tsRev2,
        autonomy: 'auto',
      });
      await restartedHandlers['permissions.setToolDecision']({
        expectedRevision: currentPerms.revision,
        server: 'example-renewals',
        tool: 'renewals_due',
        decision: 'deny',
      });
      await expect(restartedHandlers['routine.dryRun']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
      })).resolves.toMatchObject({ allowed: false, denialCode: 'global_policy_denied' });

      await session1.host.close();

      // 9. Restart without the extension -> operation_unknown & grant effective=false.
      session1 = await startHost({ productToolsets: [], confirmableActions: [] });
      await expect(session1.host.domains.handlers['routine.dryRun']({
        botId: 'crm-bot',
        routineId: routineA.id,
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
      })).resolves.toMatchObject({ allowed: false, denialCode: 'operation_unknown' });
      const grantsAfterRemoval = await session1.host.domains.handlers['routine.grants']({ botId: 'crm-bot', routineId: routineA.id });
      expect(grantsAfterRemoval).toMatchObject([{ status: 'granted', effective: false, currentBindingDigest: '' }]);
    } finally {
      await session1.host.close().catch(() => {});
    }
  });
});
