import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as runtimeAdapters from '@byok-sdk/worker';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { fakeRuntimeAdapter } from '@byok-sdk/worker/testing';
import { botId } from '@byok-sdk/bot-collaboration/next';
import type { HostBridgeEvent } from '../../bridge/protocol.ts';
import { mainThread } from '../bots/contract.ts';
import { composeHost, type HostCompositionOptions } from '../compose.ts';
import { RemoteMethodForbiddenError, runWithBridgeCallerOrigin } from '../connect/caller-origin.ts';
import { offlineFetch } from '../effects/fake-tools.ts';
import { validateProductMethods, type ProductMethodsExtension } from './types.ts';

const MAIN = mainThread(botId('writer'));
const PRODUCT_METHODS: readonly ProductMethodsExtension[] = [{
  extensionId: 'acme-skills',
  methods: {
    echo: { handler: params => ({ echoed: params ?? null }) },
    boom: { handler: () => { throw new Error('No such skill'); } },
    draftReview: {
      remote: true,
      handler: async (params, context) => {
        const { botId } = params as { botId: string };
        const prepared = await context.prepareConversation({ requestId: 'review-1', botId, newThreadTitle: 'Skill review', text: 'Review my skill' });
        return { ...prepared, caller: context.caller };
      },
    },
  },
}];

async function host(events: HostBridgeEvent[]) {
  const root = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-prod-')));
  const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([fakeRuntimeAdapter('pi')]);
  onTestFinished(() => adapters.mockRestore());
  const options: HostCompositionOptions = {
    productId: 'byok-desktop-test', productName: 'BYOK Desktop Test', releaseVersion: '0.0.1',
    storeDir: path.join(root, 'store'), hostStorageRoot: path.join(root, 'home'), deviceCredentials: new InMemoryDeviceCredentialBackend(),
    effectsRunner: { command: process.execPath, args: ['-e', '0'] }, effectsToolsFetch: offlineFetch, onChanged: () => {},
    onEvent: event => events.push(event),
    productMethods: PRODUCT_METHODS,
  };
  const composed = await composeHost(options);
  onTestFinished(async () => {
    await composed.close();
    await rm(root, { recursive: true, force: true });
  });
  await composed.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
  const { handlers } = composed.domains;
  await handlers['settings.setProviders']({ configuration: { coordinator: 'pi', overlays: { pi: { classification: { tier: 'fast', capabilities: ['coding'] } } } } });
  await handlers['bot.save']({ id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Short answers.', model: 'pi', autonomy: 'auto' });
  return handlers;
}

describe('thread.prepare (#3291, ADR-0091 D1)', () => {
  it('pushes thread.prepared for main, an existing thread or a new one, and refuses another Bot\'s thread', async () => {
    const events: HostBridgeEvent[] = [];
    const handlers = await host(events);
    const prepared = () => events.filter(event => event.event === 'thread.prepared');

    expect(await handlers['thread.prepare']({ requestId: 'p1', botId: 'writer', text: 'Hello' }))
      .toEqual({ threadId: MAIN, turnId: null });
    const opened = await handlers['thread.prepare']({ requestId: 'p2', botId: 'writer', newThreadTitle: 'Plans', text: 'Plan it' });
    expect(opened.turnId).toBeNull();
    // Retrying the same request opens no second thread.
    expect(await handlers['thread.prepare']({ requestId: 'p2', botId: 'writer', newThreadTitle: 'Plans', text: 'Plan it' })).toEqual(opened);
    expect(await handlers['thread.prepare']({ requestId: 'p3', botId: 'writer', threadId: opened.threadId, text: 'More' }))
      .toEqual({ threadId: opened.threadId, turnId: null });
    expect(prepared()).toEqual([
      { event: 'thread.prepared', botId: 'writer', threadId: MAIN, text: 'Hello', sent: false },
      { event: 'thread.prepared', botId: 'writer', threadId: opened.threadId, text: 'Plan it', sent: false },
      { event: 'thread.prepared', botId: 'writer', threadId: opened.threadId, text: 'Plan it', sent: false },
      { event: 'thread.prepared', botId: 'writer', threadId: opened.threadId, text: 'More', sent: false },
    ]);

    await handlers['bot.save']({ id: 'reader', name: 'Reader', role: 'Reviews', persona: 'Clear.', model: 'pi', autonomy: 'auto' });
    await expect(handlers['thread.prepare']({ requestId: 'p4', botId: 'reader', threadId: opened.threadId, text: 'x' }))
      .rejects.toMatchObject({ code: 'invalid_params' });
    await expect(handlers['thread.prepare']({ requestId: 'p5', botId: 'writer', threadId: opened.threadId, newThreadTitle: 'Both', text: 'x' }))
      .rejects.toMatchObject({ code: 'invalid_params' });
    await expect(handlers['thread.prepare']({ requestId: 'p6', botId: 'writer', text: '' }))
      .rejects.toMatchObject({ code: 'invalid_params' });
    expect(prepared()).toHaveLength(4);
  });

  it('sends at once with send: true and still brings the thread forward', async () => {
    const events: HostBridgeEvent[] = [];
    const handlers = await host(events);
    const sent = await handlers['thread.prepare']({ requestId: 's1', botId: 'writer', text: 'Go', send: true });
    expect(sent.threadId).toBe(MAIN);
    expect(sent.turnId).toEqual(expect.any(String));
    expect(events.filter(event => event.event === 'thread.prepared')).toEqual([
      { event: 'thread.prepared', botId: 'writer', threadId: MAIN, text: 'Go', sent: true },
    ]);
  });
});

describe('product.call (#3290, ADR-0091 D2)', () => {
  it('runs a declared method, refuses an undeclared one and answers a throw as method_failed', async () => {
    const handlers = await host([]);
    expect(await handlers['product.call']({ extensionId: 'acme-skills', method: 'echo', params: { a: 1 } })).toEqual({ echoed: { a: 1 } });
    expect(await handlers['product.call']({ extensionId: 'acme-skills', method: 'echo' })).toEqual({ echoed: null });
    await expect(handlers['product.call']({ extensionId: 'acme-skills', method: 'missing' })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(handlers['product.call']({ extensionId: 'acme-skills', method: 'boom' })).rejects.toThrow('No such skill');
  });

  it('lets a remote web client reach only methods declared remote, which can prepare a conversation', async () => {
    const events: HostBridgeEvent[] = [];
    const handlers = await host(events);
    await expect(runWithBridgeCallerOrigin('web', () => handlers['product.call']({ extensionId: 'acme-skills', method: 'echo' })))
      .rejects.toBeInstanceOf(RemoteMethodForbiddenError);
    const answer = await runWithBridgeCallerOrigin('web', () => handlers['product.call']({ extensionId: 'acme-skills', method: 'draftReview', params: { botId: 'writer' } })) as { threadId: string; turnId: null; caller: string };
    expect(answer).toMatchObject({ turnId: null, caller: 'web' });
    expect(events).toContainEqual({ event: 'thread.prepared', botId: 'writer', threadId: answer.threadId, text: 'Review my skill', sent: false });
  });
});

describe('validateProductMethods', () => {
  const method = { handler: () => null };
  it.each([
    [[{ extensionId: 'Acme', methods: { a: method } }], 'invalid extensionId'],
    [[{ extensionId: 'host-tools', methods: { a: method } }], 'reserved prefix'],
    [[{ extensionId: 'acme', methods: { a: method } }, { extensionId: 'acme', methods: { b: method } }], 'declared twice'],
    [[{ extensionId: 'acme', methods: {} }], 'declares no method'],
    [[{ extensionId: 'acme', methods: { 'do-it': method } }], 'invalid method name'],
    [[{ extensionId: 'acme', methods: { a: {} } }], 'needs a handler'],
    [[{ extensionId: 'acme', methods: { a: { ...method, remote: 'yes' } } }], 'remote must be a boolean'],
  ])('refuses %j', (extensions, message) => {
    expect(() => validateProductMethods(extensions as unknown as readonly ProductMethodsExtension[])).toThrow(message);
  });
});
