import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { BRIDGE_VERSION, buildBridgeContract } from '../../bridge/protocol.ts';
import type { BoardView } from '../conversation/types.ts';
import type { ThreadSummary } from '../threads/project.ts';
import { currentBridgeCallerOrigin, RemoteMethodForbiddenError } from './caller-origin.ts';
import * as phoneContract from './phone-contract.ts';
import {
  PHONE_REMOTE_METHODS,
  PHONE_RESULT_PROJECTORS,
  REMOTE_BRIDGE_METHODS,
  createPhoneRemoteBridge,
  createRemoteBridge,
  sanitizePhoneBridgeEvent,
  sanitizePhoneCallResult,
  scopeRemoteBridgeHost,
  type RemoteBridgeEvent,
} from './remote-bridge.ts';

const runningStatus = () => ({ state: 'running', pid: 1, activeWork: 0 }) as const;

describe('remote bridge lifetime & per-caller abort', () => {
  it('cancels only the aborted caller in-flight call without affecting sibling callers', async () => {
    let resolveA!: (value: { threadId: string }) => void;
    let resolveB!: (value: { threadId: string }) => void;
    const call = vi.fn((params: unknown) => {
      const requestId = (params as { requestId: string }).requestId;
      return new Promise<{ threadId: string }>(resolve => {
        if (requestId === 'a') resolveA = resolve;
        else resolveB = resolve;
      });
    });
    const handlers = new Proxy({}, { get: () => call }) as Parameters<typeof createRemoteBridge>[0];
    const hostShutdown = new AbortController();
    const { host, drain } = createRemoteBridge(handlers, runningStatus, hostShutdown.signal);

    const callerA = new AbortController();
    const callerB = new AbortController();
    const pendingA = host.call('thread.open', { requestId: 'a', botId: 'b1', title: 'A' }, { signal: callerA.signal });
    const pendingB = host.call('thread.open', { requestId: 'b', botId: 'b1', title: 'B' }, { signal: callerB.signal });

    callerA.abort(new Error('caller A detached'));
    await expect(pendingA).resolves.toMatchObject({ ok: false, code: 'method_failed', message: 'caller A detached' });

    resolveB({ threadId: 't-b' });
    await expect(pendingB).resolves.toEqual({ ok: true, result: { threadId: 't-b' } });

    resolveA({ threadId: 't-a' });
    await drain();
  });

  it('isolates scoped consumers so detaching one drops only its listener and calls until Host shutdown', async () => {
    let resolveAdapter!: (value: { turnId: string }) => void;
    const handler = vi.fn((params: unknown) => {
      const actionId = (params as { actionId?: string } | undefined)?.actionId;
      if (actionId === 'adapter') {
        return new Promise<{ turnId: string }>(resolve => { resolveAdapter = resolve; });
      }
      return { turnId: 'ok' };
    });
    const handlers = new Proxy({}, { get: () => handler }) as Parameters<typeof createRemoteBridge>[0];
    const hostShutdown = new AbortController();
    const bridge = createRemoteBridge(handlers, runningStatus, hostShutdown.signal);

    const adapterDetach = new AbortController();
    const adapterHost = scopeRemoteBridgeHost(bridge.host, AbortSignal.any([hostShutdown.signal, adapterDetach.signal]));
    const mobileHost = scopeRemoteBridgeHost(bridge.host, hostShutdown.signal);

    const adapterEvents: RemoteBridgeEvent[] = [];
    const mobileEvents: RemoteBridgeEvent[] = [];
    adapterHost.subscribe(event => adapterEvents.push(event));
    mobileHost.subscribe(event => mobileEvents.push(event));

    const adapterCall = adapterHost.call('thread.send', { actionId: 'adapter', botId: 'b', threadId: 't', text: 'hi' });
    adapterDetach.abort(new Error('adapter failed'));
    await expect(adapterCall).resolves.toMatchObject({ ok: false, code: 'method_failed', message: 'adapter failed' });
    await expect(adapterHost.call('status', undefined)).resolves.toMatchObject({ ok: false, code: 'method_failed' });

    bridge.changed();
    expect(adapterEvents).toHaveLength(1);
    expect(mobileEvents.map(event => event.kind)).toEqual(['state', 'changed']);
    await expect(mobileHost.call('thread.send', { actionId: 'mobile', botId: 'b', threadId: 't', text: 'hi' }))
      .resolves.toEqual({ ok: true, result: { turnId: 'ok' } });

    hostShutdown.abort();
    await expect(mobileHost.call('status', undefined)).resolves.toMatchObject({ ok: false, code: 'method_failed' });
    bridge.changed();
    expect(mobileEvents).toHaveLength(2);

    resolveAdapter({ turnId: 'late' });
    await bridge.drain();
  });

  it('enforces fail-closed isAllowed gate on calls, in-flight completions, and pushed events while preserving abort precedence', async () => {
    let allowed = true;
    let resolveInflight!: (value: { turnId: string }) => void;
    const handler = vi.fn((params: unknown) => {
      if ((params as { actionId?: string } | undefined)?.actionId === 'inflight') {
        return new Promise<{ turnId: string }>(resolve => { resolveInflight = resolve; });
      }
      return { turnId: 'ok' };
    });
    const handlers = new Proxy({}, { get: () => handler }) as Parameters<typeof createRemoteBridge>[0];
    const hostShutdown = new AbortController();
    const bridge = createRemoteBridge(handlers, runningStatus, hostShutdown.signal);
    const adapterDetach = new AbortController();

    const scoped = scopeRemoteBridgeHost(bridge.host, AbortSignal.any([hostShutdown.signal, adapterDetach.signal]), {
      isAllowed: () => allowed,
      deniedMessage: 'Connection closed by product adapter.',
    });
    const siblingEvents: RemoteBridgeEvent[] = [];
    const scopedEvents: RemoteBridgeEvent[] = [];
    bridge.host.subscribe(event => siblingEvents.push(event));
    scoped.subscribe(event => scopedEvents.push(event));
    expect(scopedEvents).toEqual([{ kind: 'state', state: runningStatus() }]);

    await expect(scoped.call('thread.send', { actionId: 'allowed', botId: 'b', threadId: 't', text: 'hi' }))
      .resolves.toEqual({ ok: true, result: { turnId: 'ok' } });
    expect(handler).toHaveBeenCalledTimes(1);

    // Start an in-flight call while allowed, then revoke before completion: result must not leak.
    const inflight = scoped.call('thread.send', { actionId: 'inflight', botId: 'b', threadId: 't', text: 'race' });
    await vi.waitFor(() => expect(resolveInflight).toBeDefined());
    allowed = false;

    // Subsequent calls fail closed before touching the underlying handler, and pushed events are suppressed.
    await expect(scoped.call('thread.send', { actionId: 'blocked', botId: 'b', threadId: 't', text: 'no' })).resolves.toEqual({
      ok: false,
      code: 'method_failed',
      message: 'Connection closed by product adapter.',
    });
    expect(handler).toHaveBeenCalledTimes(2);

    bridge.changed();
    bridge.emit({
      kind: 'draft',
      botId: 'b',
      threadId: 't',
      turnId: 'turn-1',
      revision: 1,
      draft: { text: 'private local draft', state: 'open' },
    });
    expect(scopedEvents).toHaveLength(1);
    expect(siblingEvents.map(event => event.kind)).toEqual(['state', 'changed', 'draft']);

    resolveInflight({ turnId: 'should-not-leak' });
    await expect(inflight).resolves.toEqual({
      ok: false,
      code: 'method_failed',
      message: 'Connection closed by product adapter.',
    });

    // Throwing isAllowed fails closed with the default message and suppresses initial subscribe state.
    const throwingEvents: RemoteBridgeEvent[] = [];
    const throwingScoped = scopeRemoteBridgeHost(bridge.host, hostShutdown.signal, {
      isAllowed: () => { throw new Error('status crashed'); },
    });
    throwingScoped.subscribe(event => throwingEvents.push(event));
    expect(throwingEvents).toEqual([]);
    await expect(throwingScoped.call('thread.send', { actionId: 'throw', botId: 'b', threadId: 't', text: 'no' })).resolves.toEqual({
      ok: false,
      code: 'method_failed',
      message: 'Product account connection is not active.',
    });
    expect(handler).toHaveBeenCalledTimes(2);

    // Re-allowing resumes live events on the existing subscription without re-attaching.
    allowed = true;
    bridge.changed();
    expect(scopedEvents.map(event => event.kind)).toEqual(['state', 'changed']);

    // Aborted signal precedes isAllowed so existing abort reason semantics stay intact.
    allowed = false;
    adapterDetach.abort(new Error('adapter failed'));
    await expect(scoped.call('status', undefined)).resolves.toMatchObject({
      ok: false,
      code: 'method_failed',
      message: 'adapter failed',
    });

    await bridge.drain();
  });
});

describe('PHONE_REMOTE_METHODS gate & thread.act restriction', () => {
  it('enforces the exact 13 PHONE_REMOTE_METHODS and denies all other bridge methods with setupHint', async () => {
    expect(PHONE_REMOTE_METHODS).toEqual([
      'status', 'board.view',
      'thread.report', 'thread.markViewed',
      'activity.cards', 'activity.card',
      'thread.open', 'thread.send', 'thread.cancel',
      'thread.decideCard', 'activity.approve', 'activity.reject',
      'thread.act',
    ]);
    expect(PHONE_REMOTE_METHODS).toHaveLength(13);

    const handler = vi.fn(async () => null);
    const handlers = new Proxy({}, { get: () => handler }) as Parameters<typeof createRemoteBridge>[0];
    const { host } = createRemoteBridge(handlers, runningStatus, new AbortController().signal);
    const phone = createPhoneRemoteBridge(host);

    const { coreMethods, mainMethods, hostMethods } = buildBridgeContract();
    const phoneAllowed = new Set<string>(PHONE_REMOTE_METHODS);
    for (const method of [...new Set([...coreMethods, ...mainMethods, ...hostMethods])]) {
      if (!phoneAllowed.has(method)) {
        await expect(phone.call(method, undefined)).resolves.toMatchObject({
          ok: false,
          code: 'remote_method_forbidden',
          setupHint: expect.stringMatching(/^(desktop|settings|bot)\b/),
        });
      }
    }

    for (const excluded of [
      'thread.cancelCard', 'bot.save', 'bot.setDreaming', 'bot.setAutonomy', 'bot.archive',
      'routine.list', 'routine.setLifecycle',
      'extension.dryRun', 'routine.dryRun', 'routine.grants', 'routine.setGrant',
      'channel.list', 'channel.save', 'topic.setBudget',
      'watch.view', 'watch.setState',
      'usage.view',
      'thread.clear', 'thread.rename', 'thread.close', 'thread.reopen', 'thread.review', 'thread.forward', 'thread.retryReportBlock',
      'keys.submit', 'keys.list', 'settings.get', 'settings.device',
      'plugins.list', 'plugins.addFolder', 'plugins.setEnabled', 'plugins.remove', 'plugins.prepareServer',
    ]) {
      await expect(phone.call(excluded, {})).resolves.toMatchObject({
        ok: false,
        code: 'remote_method_forbidden',
        setupHint: expect.any(String),
      });
    }
    for (const pluginMethod of [
      'plugins.list', 'plugins.addFolder', 'plugins.setEnabled', 'plugins.remove', 'plugins.prepareServer',
    ]) {
      await expect(host.call(pluginMethod, {})).resolves.toMatchObject({
        ok: false,
        code: 'remote_method_forbidden',
        setupHint: 'settings.tools',
      });
    }
    expect(REMOTE_BRIDGE_METHODS.filter(method => !phoneAllowed.has(method))).toHaveLength(32);
    await expect(phone.call('constructor', undefined)).resolves.toMatchObject({ ok: false, code: 'unknown_method' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('restricts thread.act on phones to Ask answers and refuses widget actions with remote_method_forbidden', async () => {
    const actHandler = vi.fn(async () => null);
    const handlers = new Proxy({}, { get: () => actHandler }) as Parameters<typeof createRemoteBridge>[0];
    const { host } = createRemoteBridge(handlers, runningStatus, new AbortController().signal);
    const phone = createPhoneRemoteBridge(host);

    await expect(phone.call('thread.act', {
      botId: 'writer', itemKey: 'w1', action: 'submit', actionKey: 'k1', values: { ok: true },
    })).resolves.toMatchObject({ ok: false, code: 'remote_method_forbidden', setupHint: 'desktop' });
    await expect(phone.call('thread.act', {
      botId: 'writer', itemKey: 'q1', action: 'custom', actionKey: 'k2', values: {},
    })).resolves.toMatchObject({ ok: false, code: 'remote_method_forbidden', setupHint: 'desktop' });
    expect(actHandler).not.toHaveBeenCalled();

    const askParams = {
      botId: 'writer', itemKey: 'q1', action: 'answer', actionKey: 'k3', values: { answer: 'Proceed' },
    };
    await expect(phone.call('thread.act', askParams)).resolves.toEqual({ ok: true, result: null });
    expect(actHandler).toHaveBeenCalledExactlyOnceWith(askParams);
  });
});

describe('outbound phone sanitizer', () => {
  it('drops unlisted fields on projected results and maps Host error strings to fixed labels', () => {
    expect(Object.keys(PHONE_RESULT_PROJECTORS).sort()).toEqual([...PHONE_REMOTE_METHODS].sort());

    const openReply = sanitizePhoneCallResult('thread.open', {
      ok: true,
      result: {
        threadId: 't1',
        authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=123',
        code: 'oauth-code',
        codeVerifier: 'pkce-verifier',
        'x-api-key': 'secret-api-key',
        cfApiToken: 'cf-api-token',
        localPath: '/Users/alice/.byok/keys.db',
        verificationUrl: 'https://microsoft.com/devicelogin',
        userCode: 'DEV-CODE-99',
      } as never,
    });
    expect(openReply).toEqual({ ok: true, result: { threadId: 't1' } });

    const stoppedStatus = sanitizePhoneCallResult('status', {
      ok: true,
      result: {
        state: 'stopped',
        pid: 42,
        reason: 'SQLite failed at /Users/alice/.byok/store.sqlite with token cfApiToken=secret',
        storeRefused: true,
        localPath: '/Users/alice/private',
      } as never,
    });
    expect(stoppedStatus).toEqual({
      ok: true,
      result: { state: 'stopped', pid: 42, reason: 'store_refused', storeRefused: true },
    });

    const failedReply = sanitizePhoneCallResult('thread.send', {
      ok: false,
      code: 'method_failed',
      message: 'Failed at /Users/alice/secret with https://microsoft.com/devicelogin code=ABCD-1234',
    });
    expect(failedReply).toEqual({ ok: false, code: 'method_failed', message: 'Request failed' });

    const boardWithErrors = sanitizePhoneCallResult('board.view', {
      ok: true,
      result: {
        bots: [{
          id: 'b1',
          name: 'Writer',
          role: 'Writes',
          persona: 'Concise.',
          model: 'pi',
          archived: false,
          state: 'runtime_unavailable',
          reason: 'Auth failed at /Users/alice/.codex/auth.json: Bearer tok-secret',
          pendingApprovals: 0,
          mainThreadId: 't1',
        }],
        roles: [],
        models: [],
        groups: [],
        needsYou: 0,
        topicNeedsYou: [],
        thread: {
          botId: 'b1',
          threadId: 't1',
          thread: {
            id: 't1',
            botId: 'b1',
            origin: 'main',
            title: null,
            state: 'open',
            status: 'needs_you',
            reason: { kind: 'failed', turnId: 'turn-1', conclusion: 'failed', reason: 'Raw error /Users/alice/secret' },
            approvals: [],
            at: 100,
          },
          items: [
            { kind: 'working', key: 't-open', turnId: 'turn-open', blocked: 'Raw blocked reason /tmp/secret' },
            { kind: 'ended', key: 't-end', folded: false, end: { turnId: 'turn-1', conclusion: 'failed', reason: 'Raw turn failure /tmp/x' } },
            { kind: 'card', key: 'k1', id: 'c1', folded: false, subject: { kind: 'secret', name: 'API_KEY' }, undoability: 'not-undoable', summary: 'Save secret', phase: 'failed', expiresAt: 200, error: 'Raw connector error https://microsoft.com/devicelogin' },
          ],
          artifacts: [],
          cancellable: [],
          forwardTargets: [],
        },
        busy: false,
        deviceName: 'Mac',
      } as unknown as BoardView,
    });
    expect(boardWithErrors.ok).toBe(true);
    const serialized = JSON.stringify(boardWithErrors);
    expect(serialized).not.toContain('/Users/alice');
    expect(serialized).not.toContain('/tmp/secret');
    expect(serialized).not.toContain('tok-secret');
    expect(serialized).not.toContain('microsoft.com/devicelogin');
    if (boardWithErrors.ok) {
      expect(boardWithErrors.result.bots[0]!.reason).toBe('runtime_unavailable');
      expect(boardWithErrors.result.thread!.thread.reason).toEqual({ kind: 'failed', turnId: 'turn-1', conclusion: 'failed', reason: 'turn_failed' });
      expect(boardWithErrors.result.thread!.items[0]).toMatchObject({ kind: 'working', blocked: 'blocked' });
      expect(boardWithErrors.result.thread!.items[1]).toMatchObject({ kind: 'ended', end: { turnId: 'turn-1', conclusion: 'failed', reason: 'turn_ended' } });
      expect(boardWithErrors.result.thread!.items[2]).toMatchObject({ kind: 'card', error: 'Card action failed' });
    }
  });

  it('drops ToolTimelineItem input/output and maps ErrorTimelineItem message on activity.card', () => {
    const reply = sanitizePhoneCallResult('activity.card', {
      ok: true,
      result: {
        taskId: 'task-1',
        summary: { tools: 1, failures: 1, pendingApprovals: 0 },
        approvals: null,
        timeline: {
          taskId: 'task-1',
          dropped: 0,
          gaps: [],
          items: [
            {
              kind: 'tool',
              tool: 'bash',
              toolCallId: 'call-1',
              state: 'output-available',
              eventKeys: [{ sourceEnvelopeId: 'env-1', eventIndex: 0 }],
              orderKey: { taskId: 'task-1', revision: 1, offset: 0 },
              input: { command: 'cat /Users/alice/.ssh/id_rsa', cfApiToken: 'secret-cf-token' },
              output: { stdout: 'https://accounts.google.com/o/oauth2/v2/auth?code=leak' },
              inputSpill: {
                field: 'input',
                totalBytes: 1024,
                omittedBytes: 512,
                contentType: 'application/json',
                blob: {
                  blobId: 'b1',
                  contentHash: `sha256:${'a'.repeat(64)}`,
                  size: 1024,
                  contentType: 'application/json',
                  url: 'https://storage.example.com/presigned?X-Amz-Signature=secret-sig',
                },
              },
              outputSpill: {
                field: 'output',
                totalBytes: 2048,
                omittedBytes: 1024,
                contentType: 'application/json',
                unstoredReason: 'Failed writing /Users/alice/tmp/spill.json',
              },
            },
            {
              kind: 'error',
              eventKeys: [{ sourceEnvelopeId: 'env-1', eventIndex: 1 }],
              orderKey: { taskId: 'task-1', revision: 1, offset: 1 },
              message: 'Runtime crashed at /Users/alice/secret with x-api-key=secret',
            },
          ],
        },
      },
    });
    expect(reply.ok).toBe(true);
    const serialized = JSON.stringify(reply);
    expect(serialized).not.toContain('secret-cf-token');
    expect(serialized).not.toContain('/Users/alice');
    expect(serialized).not.toContain('oauth2/v2/auth');
    expect(serialized).not.toContain('secret-sig');
    expect(serialized).not.toContain('x-api-key');
    if (reply.ok) {
      const toolItem = reply.result.timeline!.items[0]!;
      expect('input' in toolItem).toBe(false);
      expect('output' in toolItem).toBe(false);
      expect(toolItem).toMatchObject({ kind: 'tool', tool: 'bash', state: 'output-available' });
      expect(reply.result.timeline!.items[1]).toMatchObject({ kind: 'error', message: 'Task error' });
    }
  });

  it('clips extension and unknown card subjects, drops raw draft/output/local paths, and maps errors to generic labels', () => {
    const reply = sanitizePhoneCallResult('board.view', {
      ok: true,
      result: {
        bots: [],
        roles: [],
        models: [],
        groups: [],
        needsYou: 1,
        topicNeedsYou: [],
        thread: {
          botId: 'b1',
          threadId: 't1',
          thread: {
            id: 't1',
            botId: 'b1',
            origin: 'main',
            title: null,
            state: 'open',
            status: 'needs_you',
            reason: { kind: 'action', subject: 'extension', target: 'r1-rev2-0123456789abcdef.md' },
            approvals: [],
            at: 100,
          },
          items: [
            {
              kind: 'card',
              key: 'k1',
              id: 'c1',
              folded: false,
              subject: {
                kind: 'unknown',
                action: 'removed-ext/custom_connect',
                draft: {
                  authUrl: 'https://microsoft.com/devicelogin',
                  codeVerifier: 'secret-verifier',
                  localPath: '/Users/alice/secret',
                },
              },
              undoability: 'unknown',
              summary: 'Connect service',
              phase: 'pending',
              expiresAt: 500,
            },
            {
              kind: 'card',
              key: 'k2',
              id: 'c2',
              folded: false,
              subject: {
                kind: 'extension',
                extensionId: 'example-renewals',
                action: 'example-renewals/save_local_report',
                title: 'Save renewal report locally',
                target: 'r1-rev2-0123456789abcdef.md',
                report: { reportId: 'r1', rev: 2 },
                fields: [
                  { label: 'Format', value: 'markdown' },
                  { label: 'Leaked', value: '/Users/alice/private/r1.md' },
                  { label: 'WinLeaked', value: 'C:\\Users\\alice\\r1.md' },
                ],
                risk: 'medium',
                resultSummary: 'Saved to /Users/alice/private/r1.md',
                draft: { secret: 'must-drop' },
                output: 'raw-output-must-drop',
              },
              undoability: 'not-undoable',
              summary: 'Saved to /tmp/secret/r1.md',
              phase: 'failed',
              expiresAt: 500,
              error: 'EACCES: open /Users/alice/private/r1.md',
              result: { rawFile: '/Users/alice/private/r1.md' },
            },
            {
              kind: 'card',
              key: 'kc3',
              id: 'c3',
              folded: false,
              subject: {
                kind: 'plugin_install',
                name: 'demo',
                version: '1.0.0',
                skills: ['alpha', '/Users/alice/bad-skill'],
                servers: [{ name: 'api', host: 'api.example.com' }, { name: 'bad', host: '/Users/alice/sock' }],
                folder: '/Users/alice/.byok/runs/r1/demo',
              },
              undoability: 'not-undoable',
              summary: 'Install from /Users/alice/.byok/runs/r1/demo',
              phase: 'pending',
              expiresAt: 600,
            },
          ],
          artifacts: [],
          cancellable: [],
          forwardTargets: [],
        },
        busy: false,
        deviceName: 'Mac',
      } as unknown as BoardView,
    });
    expect(reply.ok).toBe(true);
    const serialized = JSON.stringify(reply);
    expect(serialized).not.toContain('microsoft.com/devicelogin');
    expect(serialized).not.toContain('secret-verifier');
    expect(serialized).not.toContain('/Users/alice');
    expect(serialized).not.toContain('C:\\Users\\alice');
    expect(serialized).not.toContain('/tmp/secret');
    expect(serialized).not.toContain('must-drop');
    expect(serialized).not.toContain('EACCES');
    if (reply.ok) {
      expect(reply.result.thread!.thread.reason).toEqual({
        kind: 'action',
        subject: 'extension',
        target: 'r1-rev2-0123456789abcdef.md',
      });
      const unknownCard = reply.result.thread!.items[0]!;
      expect(unknownCard.kind).toBe('card');
      if (unknownCard.kind === 'card') {
        expect(unknownCard.subject).toEqual({ kind: 'unknown', action: 'removed-ext/custom_connect' });
        expect('draft' in unknownCard.subject).toBe(false);
      }
      const extCard = reply.result.thread!.items[1]!;
      expect(extCard.kind).toBe('card');
      if (extCard.kind === 'card') {
        expect(extCard.subject).toEqual({
          kind: 'extension',
          extensionId: 'example-renewals',
          action: 'example-renewals/save_local_report',
          title: 'Save renewal report locally',
          target: 'r1-rev2-0123456789abcdef.md',
          report: { reportId: 'r1', rev: 2 },
          fields: [{ label: 'Format', value: 'markdown' }],
          risk: 'medium',
        });
        expect(extCard.summary).toBe('');
        expect(extCard.error).toBe('Card action failed');
        expect('result' in extCard).toBe(false);
      }
      const pluginCard = reply.result.thread!.items[2]!;
      expect(pluginCard.kind).toBe('card');
      if (pluginCard.kind === 'card') {
        expect(pluginCard.subject).toEqual({
          kind: 'plugin_install', name: 'demo', version: '1.0.0', skills: ['alpha'], servers: [{ name: 'api', host: 'api.example.com' }],
        });
        expect('folder' in pluginCard.subject).toBe(false);
        expect(pluginCard.summary).toBe('');
      }
    }
  });

  it('tracks web and phone caller origins and maps RemoteMethodForbiddenError to remote_method_forbidden for both', async () => {
    const origins: string[] = [];
    const handlers = new Proxy({}, {
      get: (_target, prop) => () => {
        origins.push(currentBridgeCallerOrigin());
        if (prop === 'thread.decideCard') throw new RemoteMethodForbiddenError('desktop');
        return null;
      },
    }) as Parameters<typeof createRemoteBridge>[0];
    const { host } = createRemoteBridge(handlers, runningStatus, new AbortController().signal);
    const phone = createPhoneRemoteBridge(host);

    expect(currentBridgeCallerOrigin()).toBe('desktop');
    expect(await host.call('thread.decideCard', { cardId: 'c1', decision: 'confirmed' })).toEqual({
      ok: false,
      code: 'remote_method_forbidden',
      message: 'Use the desktop app for this action.',
      setupHint: 'desktop',
    });
    expect(await phone.call('thread.decideCard', { cardId: 'c1', decision: 'confirmed' })).toEqual({
      ok: false,
      code: 'remote_method_forbidden',
      message: 'Use the desktop app for this action.',
      setupHint: 'desktop',
    });
    expect(origins).toEqual(['web', 'phone']);
  });

  it('exposes only the phone report shape: rev, block counts and ready block references', async () => {
    const report = {
      rev: 2,
      surface: { kind: 'surface', messages: [], bindings: { d1: { snapshotRoot: { private: true } } } },
      spec: { schemaVersion: 'dynamic_report.v2', root: 'root', elements: [{ id: 'root', type: 'report_root', props: { title: 'Spec title' } }], sources: [] },
      summary: { blockCount: 3, readyBlockCount: 2, degradedBlockCount: 1, asOf: '2026-12-01' },
      items: [{ ref: 'd1@fnv1a64:03eec74630ec1a8d' }, { ref: 'd3@fnv1a64:9a1f' }],
    };
    const handlers = new Proxy({}, { get: () => () => report }) as Parameters<typeof createRemoteBridge>[0];
    const { host } = createRemoteBridge(handlers, runningStatus, new AbortController().signal);
    const params = { botId: 'b', itemKey: 'r1' };
    const desktop = await host.call('thread.report', params);
    expect(desktop).toEqual({ ok: true, result: report });
    const phone = createPhoneRemoteBridge(host);
    const reply = await phone.call('thread.report', params);
    expect(reply).toEqual({ ok: true, result: {
      rev: 2, items: [{ ref: 'd1@fnv1a64:03eec74630ec1a8d' }, { ref: 'd3@fnv1a64:9a1f' }],
      summary: { blockCount: 3, readyBlockCount: 2, degradedBlockCount: 1, asOf: '2026-12-01' },
    } });
    if (reply.ok) {
      expectTypeOf(reply.result).toEqualTypeOf<phoneContract.PhoneMethodResult<'thread.report'>>();
      expectTypeOf(reply.result).not.toHaveProperty('surface');
      expect('spec' in reply.result).toBe(false);
    }
    report.summary = { ...report.summary, asOf: 7 as never };
    await expect(phone.call('thread.report', params)).resolves.toMatchObject({ ok: false, code: 'method_failed' });
  });

  it('drops the report surface on thread.report', () => {
    const reply = sanitizePhoneCallResult('thread.report', {
      ok: true,
      result: {
        rev: 3,
        surface: {
          kind: 'surface',
          messages: [{ updateComponents: { components: [{ id: 'n1', component: 'Narrative', markdown: 'Secret report body https://microsoft.com/devicelogin' }] } }],
          bindings: { b_1: { localPath: '/Users/alice/secret.sqlite', xApiKey: 'secret-binding-key' } },
        },
        summary: { blockCount: 1, readyBlockCount: 1, degradedBlockCount: 0, asOf: null },
        items: [{ ref: 'd1@fnv1a64:03eec74630ec1a8d' }],
      } as never,
    });
    expect(reply.ok).toBe(true);
    const serialized = JSON.stringify(reply);
    expect(serialized).not.toContain('secret-binding-key');
    expect(serialized).not.toContain('/Users/alice/secret.sqlite');
    expect(serialized).not.toContain('microsoft.com/devicelogin');
    if (reply.ok) {
      expect(reply.result).toEqual({
        rev: 3, items: [{ ref: 'd1@fnv1a64:03eec74630ec1a8d' }],
        summary: { blockCount: 1, readyBlockCount: 1, degradedBlockCount: 0, asOf: null },
      });
    }
  });

  it('drops widget and report surfaces on board.view, and keeps a report\'s header and summary', () => {
    const envelope = {
      itemId: 'r1', presentation: 'report', rev: 4, digest: 'sha256:abc', blockCount: 2, readyBlockCount: 1, degradedBlockCount: 1, asOf: '2026-12-12',
    };
    const reply = sanitizePhoneCallResult('board.view', {
      ok: true,
      result: {
        bots: [],
        roles: [],
        models: [],
        groups: [],
        needsYou: 0,
        topicNeedsYou: [],
        thread: {
          botId: 'b1',
          threadId: 't1',
          thread: {
            id: 't1',
            botId: 'b1',
            origin: 'main',
            title: null,
            state: 'open',
            status: 'idle',
            approvals: [],
            at: 100,
          },
          items: [{
            kind: 'widget',
            key: 'w1',
            rev: 2,
            component: 'table',
            surface: {
              kind: 'surface',
              messages: [{ updateComponents: { components: [{ id: 'c1', component: 'Table', rows: [{ secret: '/Users/alice/.env cfApiToken=secret-widget-data' }] }] } }],
              bindings: { d1: { snapshotRoot: { leaked: 'secret-snapshot-data' } } },
            },
            actions: { go: { label: 'secret-action-label', destructive: false } },
            acceptedActions: ['go'],
            shown: { as: 'figure' },
            figure: { label: 'Tencent', subject: { code: '0700.HK', name: 'Tencent' }, value: 128.4, kind: 'per_share', currency: 'HKD', asOf: '2026-12-12' },
            folded: false,
          }, {
            kind: 'working', key: 'tt1', turnId: 't1', gathered: 2,
          }, {
            kind: 'brief', key: 'bt1', turnId: 't1', widgets: ['w1'], folded: false,
          }, {
            kind: 'update', key: 'ut2', turnId: 't2', reports: [{ key: 'r1', title: 'Quarterly view' }], folded: false,
          }, {
            kind: 'page', key: 'g1', pageId: 1, title: 'Desktop page', version: 1, versions: [], folded: false,
          }, {
            kind: 'report',
            key: 'r1',
            rev: 4,
            title: 'Quarterly view',
            layout: 'dashboard',
            subjects: ['00700'],
            envelope: { ...envelope, leaked: 'secret-envelope-data' },
            gathering: true,
            folded: true,
          }],
          artifacts: ['r1', 'g1', 'w1', 'w99'],
          cancellable: [],
          forwardTargets: [],
        },
        busy: false,
        deviceName: 'Mac',
      } as unknown as BoardView,
    });
    expect(reply.ok).toBe(true);
    const serialized = JSON.stringify(reply);
    expect(serialized).not.toContain('secret-widget-data');
    expect(serialized).not.toContain('secret-snapshot-data');
    expect(serialized).not.toContain('secret-action-label');
    expect(serialized).not.toContain('secret-envelope-data');
    expect(serialized).not.toContain('/Users/alice/.env');
    expect(serialized).not.toContain('0700.HK');
    if (reply.ok) {
      expect(reply.result.thread!.items).toEqual([
        { kind: 'widget', key: 'w1', rev: 2, component: 'table', folded: false, acceptedActions: ['go'] },
        { kind: 'working', key: 'tt1', turnId: 't1' },
        { kind: 'report', key: 'r1', rev: 4, title: 'Quarterly view', layout: 'dashboard', subjects: ['00700'], envelope, folded: true },
      ]);
      expect(reply.result.thread!.artifacts).toEqual(['r1', 'w1']);
    }
  });

  it('denies desktop-only thread.shareOffer and thread.share on both web-remote and phone bridges (ADR-0090 D7)', async () => {
    const handler = vi.fn(async () => null);
    const handlers = new Proxy({}, { get: () => handler }) as Parameters<typeof createRemoteBridge>[0];
    const { host } = createRemoteBridge(handlers, runningStatus, new AbortController().signal);
    const phone = createPhoneRemoteBridge(host);

    for (const method of ['thread.shareOffer', 'thread.share'] as const) {
      await expect(host.call(method, undefined)).resolves.toMatchObject({
        ok: false,
        code: 'remote_method_forbidden',
        setupHint: 'desktop',
      });
      await expect(phone.call(method, undefined)).resolves.toMatchObject({
        ok: false,
        code: 'remote_method_forbidden',
        setupHint: 'desktop',
      });
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it('projects providerLabels and bot.threadProviders on board.view as closed key/label pairs (#3270)', () => {
    const malformed = [
      { key: 'claude:opus', label: 'opus · Claude Code', note: 'secret-note', email: 'owner@example.com' },
      { key: 'codex' },
      { key: 7, label: 'Seven' },
      'pi',
      null,
    ];
    const reply = sanitizePhoneCallResult('board.view', {
      ok: true,
      result: {
        bots: [], roles: [], models: [], groups: [], needsYou: 0, topicNeedsYou: [], busy: false, deviceName: 'Mac',
        providerLabels: [...malformed, { key: 'pi', label: 'Pi' }] as unknown as BoardView['providerLabels'],
        bot: { botId: 'b1', groups: [], threadProviders: malformed as unknown as BoardView['providerLabels'] },
      },
    });
    expect(reply.ok).toBe(true);
    if (reply.ok) {
      expect(reply.result.providerLabels).toEqual([{ key: 'claude:opus', label: 'opus · Claude Code' }, { key: 'pi', label: 'Pi' }]);
      expect(reply.result.bot?.threadProviders).toEqual([{ key: 'claude:opus', label: 'opus · Claude Code' }]);
    }
    expect(JSON.stringify(reply)).not.toContain('secret-note');
    expect(JSON.stringify(reply)).not.toContain('owner@example.com');
    const missing = sanitizePhoneCallResult('board.view', {
      ok: true,
      result: { bots: [], roles: [], models: [], groups: [], needsYou: 0, topicNeedsYou: [], busy: false, deviceName: 'Mac',
        bot: { botId: 'b1', groups: [] } } as unknown as BoardView,
    });
    expect(missing.ok && missing.result.providerLabels).toEqual([]);
    expect(missing.ok && missing.result.bot?.threadProviders).toEqual([]);
  });

  it('preserves shared acyclic ThreadSummary references across groups, bot.groups, and thread.thread on board.view', () => {
    const sharedThread: ThreadSummary = {
      id: 't-shared',
      botId: 'b1',
      origin: 'main',
      title: null,
      state: 'open',
      status: 'working',
      approvals: [],
      at: 1700000000000,
    };
    const reply = sanitizePhoneCallResult('board.view', {
      ok: true,
      result: {
        bots: [],
        roles: [],
        models: [],
        providerLabels: [],
        groups: [{ status: 'working', threads: [sharedThread], total: 1 }],
        needsYou: 0,
        topicNeedsYou: [],
        bot: {
          botId: 'b1',
          groups: [{ status: 'working', threads: [sharedThread], total: 1 }],
          threadProviders: [],
        },
        thread: {
          botId: 'b1',
          threadId: 't-shared',
          thread: sharedThread,
          items: [],
          artifacts: [],
          cancellable: [],
          forwardTargets: [],
        },
        busy: true,
        deviceName: 'Mac',
      },
    });
    expect(reply.ok).toBe(true);
    if (reply.ok) {
      expect(reply.result.groups[0]!.threads[0]).toEqual(sharedThread);
      expect(reply.result.bot!.groups[0]!.threads[0]).toEqual(sharedThread);
      expect(reply.result.thread!.thread).toEqual(sharedThread);
    }
  });

  it('forwards valid providerFallback on ThreadSummary and drops invalid reasons or extra fields (#3464)', () => {
    const validThread = {
      id: 't-fb', botId: 'b1', origin: 'bot', title: 'Work', state: 'open', status: 'working',
      provider: 'codex:sol',
      providerFallback: { picked: 'claude:haiku', reason: 'provider_exhausted', extra: 'leak' },
      approvals: [], at: 1700000000000,
    };
    const invalidThread = {
      id: 't-bad', botId: 'b1', origin: 'bot', title: 'Bad', state: 'open', status: 'idle',
      provider: 'codex:sol',
      providerFallback: { picked: 'claude:haiku', reason: 'invented_reason' },
      approvals: [], at: 1700000000001,
    };
    const reply = sanitizePhoneCallResult('board.view', {
      ok: true,
      result: {
        bots: [], roles: [], models: [], providerLabels: [],
        groups: [{ status: 'working', threads: [validThread as unknown as ThreadSummary, invalidThread as unknown as ThreadSummary], total: 2 }],
        needsYou: 0, topicNeedsYou: [], busy: false, deviceName: 'Mac',
      },
    });
    expect(reply.ok).toBe(true);
    if (reply.ok) {
      expect(reply.result.groups[0]!.threads[0]?.providerFallback).toEqual({ picked: 'claude:haiku', reason: 'provider_exhausted' });
      expect(reply.result.groups[0]!.threads[1]?.providerFallback).toBeUndefined();
    }
    expect(JSON.stringify(reply)).not.toContain('leak');
  });

  it('says on the phone why a thread waits and how a turn ended, and passes no word that it does not know', () => {
    const base = { botId: 'b1', origin: 'bot', title: 'Work', state: 'open', status: 'waiting', approvals: [], at: 1700000000000 } as const;
    const threads = [
      { ...base, id: 'queued', reason: { kind: 'queued' }, sessionReset: { turnId: 't1', reason: 'opening_changed' } },
      { ...base, id: 'full', reason: { kind: 'concurrency_full', turnId: 't1', scope: 'device' }, sessionReset: { reason: 'cleared' } },
      { ...base, id: 'declined', reason: { kind: 'failed', turnId: 't1', conclusion: 'declined' } },
    ] satisfies readonly ThreadSummary[];
    const unknown = [
      { ...base, id: 'u1', reason: { kind: 'failed', turnId: 't1', conclusion: 'secret-word' } },
      { ...base, id: 'u2', reason: { kind: 'concurrency_full', turnId: 't1', scope: 'secret-word' }, sessionReset: { reason: 'secret-word' } },
    ] as unknown as readonly ThreadSummary[];
    const ended = (conclusion: string) => ({ kind: 'ended', key: `t${conclusion}`, folded: false, end: { turnId: conclusion, conclusion } });
    const reply = sanitizePhoneCallResult('board.view', {
      ok: true,
      result: {
        bots: [], roles: [], models: [], providerLabels: [], needsYou: 0, topicNeedsYou: [], busy: false, deviceName: 'Mac',
        groups: [{ status: 'waiting', threads: [...threads, ...unknown], total: 5 }],
        thread: {
          botId: 'b1', threadId: 'queued', thread: threads[0]!, artifacts: [], cancellable: [], forwardTargets: [],
          items: [ended('no_result'), ended('quota'), ended('secret-word')] as unknown as NonNullable<BoardView['thread']>['items'],
        },
      },
    });
    expect(reply.ok).toBe(true);
    if (reply.ok) {
      expect(reply.result.groups[0]!.threads.slice(0, 3)).toEqual(threads);
      expect(reply.result.thread!.items).toEqual([ended('no_result'), ended('quota')]);
    }
    expect(JSON.stringify(reply)).not.toContain('secret-word');
  });

  it('ADR-0082: preserves QuestionChoice undoable/expiresAt/default, ConversationItem expiresAt/answeredBy/answeredAt, and CardItem decidedAt on board.view', () => {
    const askingThread: ThreadSummary = {
      id: 't-ask',
      botId: 'b1',
      origin: 'main',
      title: null,
      state: 'open',
      status: 'needs_you',
      reason: {
        kind: 'question',
        questionId: 'q1',
        question: 'Ship tonight?',
        choice: {
          options: [{ id: 'ship', label: 'Ship', consequence: 'Deploys live' }, { id: 'hold', label: 'Hold' }],
          recommended: 'hold',
          undoable: false,
          expiresAt: 1700000900000,
          default: 'hold',
        },
      },
      approvals: [],
      at: 1700000000000,
    };
    const resolvedThread: ThreadSummary = {
      id: 't-done',
      botId: 'b1',
      origin: 'owner',
      title: 'Fix bug',
      state: 'closed',
      status: 'resolved',
      approvals: [],
      at: 1700000100000,
    };
    const questionItem = {
      kind: 'question' as const,
      key: 'qq1',
      id: 'q1',
      question: {
        question: 'Ship tonight?',
        answerKind: 'single_choice' as const,
        options: [{ id: 'ship', label: 'Ship', consequence: 'Deploys live' }, { id: 'hold', label: 'Hold' }],
        recommended: 'hold',
        undoable: false,
        expires: { minutes: 15, default: 'hold' },
      },
      expiresAt: 1700000900000,
      answer: 'hold',
      answeredBy: 'expiry' as const,
      answeredAt: 1700000900000,
    };
    const cardItem = {
      kind: 'card' as const,
      key: 'kc1',
      id: 'c1',
      folded: false,
      subject: { kind: 'secret' as const, name: 'API_KEY' },
      undoability: 'not-undoable' as const,
      summary: 'Store key',
      phase: 'succeeded' as const,
      expiresAt: 1700086400000,
      decidedAt: 1700000500000,
    };
    const reply = sanitizePhoneCallResult('board.view', {
      ok: true,
      result: {
        bots: [],
        roles: [],
        models: [],
        providerLabels: [],
        groups: [
          { status: 'needs_you', threads: [askingThread], total: 1 },
          { status: 'resolved', threads: [resolvedThread], total: 1 },
        ],
        needsYou: 1,
        topicNeedsYou: [],
        bot: {
          botId: 'b1',
          groups: [
            { status: 'needs_you', threads: [askingThread], total: 1 },
            { status: 'resolved', threads: [resolvedThread], total: 1 },
          ],
          threadProviders: [],
        },
        thread: {
          botId: 'b1',
          threadId: 't-ask',
          thread: askingThread,
          items: [questionItem, cardItem],
          artifacts: [],
          cancellable: [],
          forwardTargets: [],
        },
        busy: false,
        deviceName: 'Mac',
      },
    });
    expect(reply.ok).toBe(true);
    if (reply.ok) {
      expect(reply.result.groups[0]!.threads[0]).toEqual(askingThread);
      expect(reply.result.groups[1]!.threads[0]).toEqual(resolvedThread);
      expect(reply.result.thread!.items).toEqual([questionItem, cardItem]);
    }
  });

  it('drops auth push events and projects pushed RemoteBridgeEvents', async () => {
    expect(sanitizePhoneBridgeEvent({
      event: 'watch.auth',
      auth: { state: 'challenge', mode: 'device-code', verificationUrl: 'https://dash.cloudflare.com/oauth2/device', userCode: 'ABCD-1234' },
    })).toBeNull();
    expect(sanitizePhoneBridgeEvent({
      event: 'google.auth',
      auth: { state: 'challenge', verificationUrl: 'https://www.google.com/device', userCode: 'ABCD-1234' },
    })).toBeNull();
    expect(sanitizePhoneBridgeEvent({ kind: 'watch.auth', verificationUrl: 'https://dash.cloudflare.com/oauth2/device' })).toBeNull();

    expect(sanitizePhoneBridgeEvent({
      kind: 'state',
      state: { state: 'stopped', pid: 7, reason: 'Raw path /Users/alice/secret', storeRefused: false },
    })).toEqual({
      kind: 'state',
      state: { state: 'stopped', pid: 7, reason: 'host_stopped', storeRefused: false },
    });

    const sanitizedDraft = sanitizePhoneBridgeEvent({
      kind: 'draft',
      botId: 'b1',
      threadId: 't1',
      turnId: 'turn1',
      revision: 1,
      draft: {
        text: 'Draft reply text',
        state: 'failed',
        error: 'Raw failure at /Users/alice/.byok with Bearer secret-bearer-99',
      },
      verificationUrl: 'https://dash.cloudflare.com/oauth2/device',
    });
    expect(sanitizedDraft).toEqual({
      kind: 'draft',
      botId: 'b1',
      threadId: 't1',
      turnId: 'turn1',
      revision: 1,
      draft: {
        text: 'Draft reply text',
        state: 'failed',
        error: 'Draft failed',
      },
    });
    expect(JSON.stringify(sanitizedDraft)).not.toContain('verificationUrl');
    expect(JSON.stringify(sanitizedDraft)).not.toContain('/Users/alice');

    const { host, emit } = createRemoteBridge({} as Parameters<typeof createRemoteBridge>[0], runningStatus, new AbortController().signal);
    const phone = createPhoneRemoteBridge(host);
    const seen: RemoteBridgeEvent[] = [];
    phone.subscribe(event => seen.push(event));
    emit({ event: 'watch.auth', auth: { state: 'challenge', verificationUrl: 'https://dash.cloudflare.com/oauth2/device', userCode: 'ABCD-1234' } } as unknown as RemoteBridgeEvent);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ kind: 'state', state: runningStatus() });
  });
});

describe('Node-free phone contract export', () => {
  it('exports PHONE_REMOTE_METHODS and BRIDGE_VERSION with zero node: builtins in bundle closure', async () => {
    expect(phoneContract.PHONE_REMOTE_METHODS).toBe(PHONE_REMOTE_METHODS);
    expect(phoneContract.BRIDGE_VERSION).toBe(BRIDGE_VERSION);

    // Resolve from another workspace. A relative source import cannot detect a missing package export.
    const consumer = mkdtempSync(join(tmpdir(), 'byok-phone-'));
    const scope = join(consumer, 'node_modules', '@byok-sdk');
    mkdirSync(scope, { recursive: true });
    symlinkSync(fileURLToPath(new URL('../../../', import.meta.url)), join(scope, 'example-desktop-bot-app'), 'junction');
    const result = await build({
      stdin: {
        resolveDir: consumer,
        contents: "export { PHONE_REMOTE_METHODS, BRIDGE_VERSION } from '@byok-sdk/example-desktop-bot-app/phone-contract';",
      },
      bundle: true,
      write: false,
      metafile: true,
      platform: 'neutral',
      format: 'esm',
      mainFields: ['module', 'main'],
    }).finally(() => rmSync(consumer, { recursive: true, force: true }));
    const inputs = Object.keys(result.metafile.inputs);
    expect(inputs.some(file => file.startsWith('node:'))).toBe(false);
    const bundledCode = result.outputFiles[0]!.text;
    expect(bundledCode).not.toMatch(/['"]node:/);
  });
});
