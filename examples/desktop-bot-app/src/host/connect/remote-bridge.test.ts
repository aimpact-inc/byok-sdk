import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { BRIDGE_VERSION, buildBridgeContract } from '../../bridge/protocol.ts';
import type { BoardView } from '../conversation/types.ts';
import type { ThreadSummary } from '../threads/project.ts';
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
      'thread.cancelCard', 'bot.save', 'bot.setAutonomy', 'bot.archive',
      'routine.list', 'routine.setLifecycle',
      'group.list', 'group.save', 'topic.setBudget',
      'watch.view', 'watch.setState',
      'usage.view',
      'thread.clear', 'thread.rename', 'thread.close', 'thread.reopen', 'thread.review', 'thread.forward', 'thread.retryReportBlock',
      'keys.submit', 'keys.list', 'settings.get', 'settings.device',
    ]) {
      await expect(phone.call(excluded, {})).resolves.toMatchObject({
        ok: false,
        code: 'remote_method_forbidden',
        setupHint: expect.any(String),
      });
    }
    expect(REMOTE_BRIDGE_METHODS.filter(method => !phoneAllowed.has(method))).toHaveLength(30);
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

  it('drops CardItem.subject other.draft on board.view', () => {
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
            status: 'needs_you',
            approvals: [],
            at: 100,
          },
          items: [{
            kind: 'card',
            key: 'k1',
            id: 'c1',
            folded: false,
            subject: {
              kind: 'other',
              action: 'custom_connect',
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
          }],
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
    expect(serialized).not.toContain('/Users/alice/secret');
    if (reply.ok) {
      const card = reply.result.thread!.items[0]!;
      expect(card.kind).toBe('card');
      if (card.kind === 'card') {
        expect(card.subject).toEqual({ kind: 'other', action: 'custom_connect' });
        expect('draft' in card.subject).toBe(false);
      }
    }
  });

  it('exposes only the phone report shape and counts each latest attempt once', async () => {
    const ready = (asOf: string) => ({ status: 'ready', asOf });
    const report = {
      rev: 2, items: [{ ref: 'w1@1', item: { private: true } }],
      payload: { blocks: [
        { attempts: [ready('2025-01-01'), { status: 'failed' }] },
        { attempts: [ready('2026-12-02')] },
        { attempts: [{ status: 'unavailable' }, ready('2026-12-01')] },
      ] },
    };
    const handlers = new Proxy({}, { get: () => () => report }) as Parameters<typeof createRemoteBridge>[0];
    const { host } = createRemoteBridge(handlers, runningStatus, new AbortController().signal);
    const params = { botId: 'b', itemKey: 'r1' };
    const desktop = await host.call('thread.report', params);
    expect(desktop).toEqual({ ok: true, result: report });
    const phone = createPhoneRemoteBridge(host);
    const reply = await phone.call('thread.report', params);
    expect(reply).toEqual({ ok: true, result: {
      rev: 2, items: [{ ref: 'w1@1' }],
      summary: { blockCount: 3, readyBlockCount: 2, degradedBlockCount: 1, asOf: '2026-12-01' },
    } });
    if (reply.ok) {
      expectTypeOf(reply.result).toEqualTypeOf<phoneContract.PhoneMethodResult<'thread.report'>>();
      expectTypeOf(reply.result).not.toHaveProperty('payload');
      expectTypeOf(reply.result.items[0]!).not.toHaveProperty('item');
    }
    report.payload.blocks[1]!.attempts = [ready('invalid')];
    await expect(phone.call('thread.report', params)).resolves.toMatchObject({ ok: false, code: 'method_failed' });
  });

  it('drops ReportItemCopy.item and report payload on thread.report', () => {
    const reply = sanitizePhoneCallResult('thread.report', {
      ok: true,
      result: {
        rev: 3,
        payload: {
          schemaVersion: 'dynamic_report.v1',
          reportId: 'r1',
          spec: {
            schemaVersion: 'dynamic_report.v1',
            root: 'root',
            elements: [
              { id: 'root', type: 'report_root', props: { title: 'Report', layout: 'report' }, children: ['n1'] },
              { id: 'n1', type: 'narrative', props: { markdown: 'Secret report body https://microsoft.com/devicelogin', citations: ['b_1'] } },
            ],
            blocks: [{ blockId: 'b_1', kind: 'kpi_strip', binding: { localPath: '/Users/alice/secret.sqlite', xApiKey: 'secret-binding-key' } }],
          },
          blocks: [{ blockId: 'b_1', attempts: [{ attemptId: 'a1', status: 'unavailable', code: 'FAILED' }] }],
        },
        items: [{
          ref: 'w1@1',
          item: {
            secretCopyField: 'secret-report-item-copy',
            authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
          },
        }],
      } as never,
    });
    expect(reply.ok).toBe(true);
    const serialized = JSON.stringify(reply);
    expect(serialized).not.toContain('secret-binding-key');
    expect(serialized).not.toContain('/Users/alice/secret.sqlite');
    expect(serialized).not.toContain('microsoft.com/devicelogin');
    expect(serialized).not.toContain('secret-report-item-copy');
    expect(serialized).not.toContain('oauth2/v2/auth');
    if (reply.ok) {
      expect('payload' in reply.result).toBe(false);
      expect(reply.result).toEqual({
        rev: 3, items: [{ ref: 'w1@1' }],
        summary: { blockCount: 1, readyBlockCount: 0, degradedBlockCount: 1, asOf: null },
      });
    }
  });

  it('drops widget data (props and snapshot) on board.view', () => {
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
            specVersion: 1,
            id: 'w1',
            key: 'w1',
            rev: 2,
            component: 'table',
            props: {
              title: 'Private Table',
              columns: [{ key: 'secret', label: 'Secret', type: 'text' }],
              rows: [{ secret: '/Users/alice/.env cfApiToken=secret-widget-data' }],
            },
            snapshot: { asOf: '2026-12-12', leaked: 'secret-snapshot-data' },
            state: 'ready',
            folded: false,
            page: { shown: 1, total: 1 },
          }, {
            kind: 'page', key: 'g1', pageId: 1, title: 'Desktop page', version: 1, versions: [], folded: false,
          }, {
            kind: 'report', key: 'r1', rev: 1, schemaVersion: 'dynamic_report.v1', envelope: null, folded: false,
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
    expect(serialized).not.toContain('/Users/alice/.env');
    if (reply.ok) {
      expect(reply.result.thread!.items.map(item => item.key)).toEqual(['w1', 'r1']);
      expect(reply.result.thread!.artifacts).toEqual(['r1', 'w1']);
      const widget = reply.result.thread!.items[0]!;
      if (widget.kind === 'widget') {
        expectTypeOf(widget).not.toHaveProperty('props');
        expectTypeOf(widget).not.toHaveProperty('snapshot');
      }
      expect('props' in widget).toBe(false);
      expect('snapshot' in widget).toBe(false);
      expect(widget).toEqual({
        kind: 'widget',
        specVersion: 1,
        id: 'w1',
        key: 'w1',
        rev: 2,
        component: 'table',
        state: 'ready',
        folded: false,
        page: { shown: 1, total: 1 },
      });
    }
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
        groups: [{ status: 'working', threads: [sharedThread], total: 1 }],
        needsYou: 0,
        topicNeedsYou: [],
        bot: {
          botId: 'b1',
          groups: [{ status: 'working', threads: [sharedThread], total: 1 }],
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
