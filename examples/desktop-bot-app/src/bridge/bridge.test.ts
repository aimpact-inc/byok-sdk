import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createRemoteBridge } from '../host/connect/remote-bridge.ts';
import { BridgeClient, type HostChild } from './client.ts';
import { BRIDGE_VERSION, BridgeError, buildBridgeContract, decodeHostMessage, encodeMessage, type HostBridgeEvent } from './protocol.ts';
import { serveBridge } from './server.ts';

it('refuses every desktop-only method with a setup hint before dispatch', async () => {
  const call = vi.fn();
  const status = () => ({ state: 'running', pid: 1, activeWork: 0 } as const);
  const handlers = new Proxy({}, { get: () => call }) as Parameters<typeof createRemoteBridge>[0];
  const { host } = createRemoteBridge(handlers, status, new AbortController().signal);
  const { coreMethods, mainMethods, hostMethods } = buildBridgeContract();
  const allowed = new Set<string>(host.allowedMethods);
  for (const method of [...new Set([...coreMethods, ...mainMethods, ...hostMethods])]) {
    if (!allowed.has(method)) await expect(host.call(method, undefined)).resolves.toMatchObject({
      ok: false, code: 'remote_method_forbidden', setupHint: expect.stringMatching(/^(desktop|settings|bot)\b/),
    });
  }
  await expect(host.call('agents.signInStart', {})).resolves.toMatchObject({ setupHint: 'settings.accounts' });
  await expect(host.call('bot.linkFolder', {})).resolves.toMatchObject({ setupHint: 'bot.resources' });
  for (const method of ['extension.dryRun', 'routine.dryRun', 'routine.grants', 'routine.setGrant']) {
    await expect(host.call(method, {})).resolves.toMatchObject({
      ok: false, code: 'remote_method_forbidden', setupHint: 'settings.permissions',
    });
  }
  await expect(host.call('constructor', undefined)).resolves.toMatchObject({ ok: false, code: 'unknown_method' });
  expect(call).not.toHaveBeenCalled();
});

it('drops a failing remote subscriber without failing the Host operation that emitted', () => {
  const status = () => ({ state: 'running', pid: 1, activeWork: 0 } as const);
  const bridge = createRemoteBridge({} as Parameters<typeof createRemoteBridge>[0], status, new AbortController().signal);
  const seen: string[] = [];
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  bridge.host.subscribe(event => { if (event.kind === 'changed') throw new Error('socket closed'); });
  bridge.host.subscribe(event => seen.push(event.kind));
  expect(() => bridge.changed()).not.toThrow();
  bridge.changed();
  expect(seen).toEqual(['state', 'changed', 'changed']);
  expect(error).toHaveBeenCalledOnce();
  error.mockRestore();
});

/** A domain as a `src/bridge/domains/` module declares one. */
interface TestMethods {
  'test.echo': { params: { text: string }; result: { text: string } };
  'test.reset': { params: undefined; result: null };
  'test.boom': { params: undefined; result: null };
}

// Dev mode: the Host child runs under plain Node.
const stubHost = (): HostChild =>
  spawn(process.execPath, [fileURLToPath(new URL('./stub-host.ts', import.meta.url))], { stdio: ['pipe', 'pipe', 'ignore'] });

describe('desktop bridge', () => {
  it('connects to the dev Host under Node, reads status and shuts it down cleanly', async () => {
    const child = stubHost();
    const host = await BridgeClient.connect(child);
    expect(await host.call('status', undefined)).toEqual({ state: 'running', pid: child.pid, activeWork: 0 });
    expect(await host.call('shutdown', undefined)).toBeNull();
    expect(await host.exited).toBe(0);
  });

  it('fails closed on a previous or next bridge version from either side', async () => {
    for (const badVersion of [BRIDGE_VERSION - 1, BRIDGE_VERSION + 1]) {
      const host = stubHost();
      host.stdin.write(encodeMessage({ id: 1, method: 'hello', params: { bridgeVersion: badVersion } }));
      const [line] = await once(createInterface({ input: host.stdout }), 'line') as [string];
      expect(JSON.parse(line)).toMatchObject({ id: 1, error: { code: 'bridge_version_mismatch' } });
      expect((await once(host, 'exit'))[0]).toBe(1);

      const script = `require('node:readline').createInterface({ input: process.stdin }).on('line', line => process.stdout.write(
        JSON.stringify({ id: JSON.parse(line).id, result: { bridgeVersion: ${badVersion} } }) + '\\n'))`;
      const shell = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'ignore'] });
      const exited = once(shell, 'exit');
      await expect(BridgeClient.connect(shell)).rejects.toMatchObject({ code: 'bridge_version_mismatch' });
      expect((await exited)[1]).toBe('SIGTERM');
    }
  });

  it('decodes and forwards watch.auth device-code bridge events (ADR-058 D5)', () => {
    const event: HostBridgeEvent = {
      event: 'watch.auth',
      auth: { state: 'challenge', mode: 'device-code', verificationUrl: 'https://dash.cloudflare.com/oauth2/device', userCode: 'ABCD-1234' },
    };
    expect(decodeHostMessage(encodeMessage(event).trim())).toEqual(event);
    expect(() => decodeHostMessage(JSON.stringify({ event: 'unknown', payload: {} }))).toThrow(BridgeError);
  });

  it('decodes Google auth pushes', () => {
    const event: HostBridgeEvent = {
      event: 'google.auth',
      auth: { state: 'challenge', verificationUrl: 'https://www.google.com/device', userCode: 'ABCD-1234' },
    };
    expect(decodeHostMessage(encodeMessage(event).trim())).toEqual(event);
  });

  it('decodes Microsoft auth pushes with the shared OAuth challenge shape', () => {
    const event: HostBridgeEvent = {
      event: 'microsoft.auth',
      auth: { state: 'challenge', verificationUrl: 'https://microsoft.com/devicelogin', userCode: 'MSFT-1234' },
    };
    expect(decodeHostMessage(encodeMessage(event).trim())).toEqual(event);
  });

  it('forwards CLI connector auth pushes with their step', () => {
    for (const event of ['feishu.auth', 'dingtalk.auth'] as const) {
      const message: HostBridgeEvent = { event, auth: { state: 'starting', step: 'authorize', mode: 'device-code' } };
      expect(decodeHostMessage(encodeMessage(message).trim())).toEqual(message);
      expect(() => decodeHostMessage(JSON.stringify({ event, auth: { state: 'starting' } }))).toThrow(BridgeError);
    }
  });

  it('decodes Notion auth progress and refuses a malformed challenge', () => {
    const event: HostBridgeEvent = {
      event: 'notion.auth',
      auth: { state: 'challenge', authorizationUrl: 'https://mcp.notion.com/authorize' },
    };
    expect(decodeHostMessage(encodeMessage(event).trim())).toEqual(event);
    expect(() => decodeHostMessage(JSON.stringify({ event: 'notion.auth', auth: { state: 'challenge' } }))).toThrow(BridgeError);
  });

  it('decodes WeChat auth progress and refuses malformed payloads', () => {
    const events: HostBridgeEvent[] = [
      { event: 'wechat.auth', auth: { state: 'challenge', qrUrl: 'https://liteapp.weixin.qq.com/q/1' } },
      { event: 'wechat.auth', auth: { state: 'scanned' } },
      { event: 'wechat.auth', auth: { state: 'succeeded' } },
      { event: 'wechat.auth', auth: { state: 'failed', code: 'sign_in_expired' } },
      { event: 'wechat.auth', auth: { state: 'failed', code: 'sign_in_failed' } },
    ];
    for (const event of events) {
      expect(decodeHostMessage(encodeMessage(event).trim())).toEqual(event);
    }
    expect(() => decodeHostMessage(JSON.stringify({ event: 'wechat.auth', auth: { state: 'challenge' } }))).toThrow(BridgeError);
    expect(() => decodeHostMessage(JSON.stringify({ event: 'wechat.auth', auth: { state: 'failed', code: 'other' } }))).toThrow(BridgeError);
  });

  it('decodes DingTalk enterprise robot auth progress and refuses malformed payloads (#3223)', () => {
    const events: HostBridgeEvent[] = [
      { event: 'dingtalkRobot.auth', auth: { state: 'starting' } },
      { event: 'dingtalkRobot.auth', auth: { state: 'challenge', verificationUrl: 'https://login.dingtalk.com/app-reg?code=1', userCode: 'DT-1' } },
      { event: 'dingtalkRobot.auth', auth: { state: 'verifying' } },
      { event: 'dingtalkRobot.auth', auth: { state: 'waiting_hello' } },
      { event: 'dingtalkRobot.auth', auth: { state: 'needs_admin' } },
      { event: 'dingtalkRobot.auth', auth: { state: 'succeeded' } },
      { event: 'dingtalkRobot.auth', auth: { state: 'cancelled' } },
      { event: 'dingtalkRobot.auth', auth: { state: 'failed', code: 'probe_failed' } },
    ];
    for (const event of events) {
      expect(decodeHostMessage(encodeMessage(event).trim())).toEqual(event);
    }
    expect(() => decodeHostMessage(JSON.stringify({ event: 'dingtalkRobot.auth', auth: { state: 'challenge' } }))).toThrow(BridgeError);
    expect(() => decodeHostMessage(JSON.stringify({ event: 'dingtalkRobot.auth', auth: { state: 'failed', code: 'other' } }))).toThrow(BridgeError);
  });

  it('decodes WeCom intelligent robot auth progress and refuses malformed payloads (#3223)', () => {
    const events: HostBridgeEvent[] = [
      { event: 'wecomRobot.auth', auth: { state: 'starting' } },
      { event: 'wecomRobot.auth', auth: { state: 'challenge', qrUrl: 'https://work.weixin.qq.com/ai/qc/a', pageUrl: 'https://work.weixin.qq.com/ai/qc/gen?scode=1' } },
      { event: 'wecomRobot.auth', auth: { state: 'verifying' } },
      { event: 'wecomRobot.auth', auth: { state: 'waiting_hello' } },
      { event: 'wecomRobot.auth', auth: { state: 'needs_admin' } },
      { event: 'wecomRobot.auth', auth: { state: 'used_elsewhere' } },
      { event: 'wecomRobot.auth', auth: { state: 'succeeded' } },
      { event: 'wecomRobot.auth', auth: { state: 'cancelled' } },
      { event: 'wecomRobot.auth', auth: { state: 'failed', code: 'probe_failed' } },
    ];
    for (const event of events) {
      expect(decodeHostMessage(encodeMessage(event).trim())).toEqual(event);
    }
    expect(() => decodeHostMessage(JSON.stringify({ event: 'wecomRobot.auth', auth: { state: 'challenge', qrUrl: 'https://work.weixin.qq.com/a' } }))).toThrow(BridgeError);
    expect(() => decodeHostMessage(JSON.stringify({ event: 'wecomRobot.auth', auth: { state: 'failed', code: 'other' } }))).toThrow(BridgeError);
  });

  it('decodes thread.prepared and refuses a payload without its strings (#3291)', () => {
    const event: HostBridgeEvent = { event: 'thread.prepared', botId: 'bot-1', threadId: 'thread-1', text: 'Draft', sent: false };
    expect(decodeHostMessage(encodeMessage(event).trim())).toEqual(event);
    expect(() => decodeHostMessage(JSON.stringify({ event: 'thread.prepared', botId: 'bot-1', threadId: 'thread-1', text: 'Draft' }))).toThrow(BridgeError);
    expect(() => decodeHostMessage(JSON.stringify({ event: 'thread.prepared', botId: 'bot-1', threadId: 'thread-1', sent: false }))).toThrow(BridgeError);
  });

  it('answers a domain method through the Host bridge; a refused param or a failing handler answers only that call', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const replies = createInterface({ input: output })[Symbol.asyncIterator]();
    const next = async () => JSON.parse((await replies.next()).value as string) as unknown;
    const served = serveBridge<TestMethods>({
      greeted: () => {},
      shutdown: async () => {},
      methods: {
        'test.echo': params => {
          const text = (params as { text?: unknown } | undefined)?.text;
          if (typeof text !== 'string') throw new BridgeError('invalid_params', 'test.echo needs a text');
          return { text };
        },
        'test.reset': () => null,
        'test.boom': () => { throw new Error('boom'); },
      },
    }, { input, output });

    input.write(encodeMessage({ id: 1, method: 'hello', params: { bridgeVersion: BRIDGE_VERSION } }));
    expect(await next()).toEqual({ id: 1, result: { bridgeVersion: BRIDGE_VERSION } });
    input.write(encodeMessage({ id: 2, method: 'test.echo', params: { text: 'hi' } }));
    expect(await next()).toEqual({ id: 2, result: { text: 'hi' } });
    input.write(encodeMessage({ id: 3, method: 'test.echo', params: {} }));
    expect(await next()).toEqual({ id: 3, error: { code: 'invalid_params', message: 'test.echo needs a text' } });
    input.write(encodeMessage({ id: 6, method: 'test.boom' }));
    expect(await next()).toEqual({ id: 6, error: { code: 'method_failed', message: 'boom' } });
    input.write(encodeMessage({ id: 4, method: 'test.other' }));
    expect(await next()).toMatchObject({ id: 4, error: { code: 'unknown_method' } });
    input.write(encodeMessage({ id: 5, method: 'shutdown' }));
    expect(await next()).toEqual({ id: 5, result: null });
    await served;
  });

  it('replies method_failed and stops the bridge when shutdown rejects with a plain Error', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const replies = createInterface({ input: output })[Symbol.asyncIterator]();
    const next = async () => JSON.parse((await replies.next()).value as string) as unknown;
    const served = serveBridge<TestMethods>({
      greeted: () => {},
      shutdown: async () => { throw new Error('close failed'); },
      methods: {
        'test.echo': () => ({ text: '' }),
        'test.reset': () => null,
        'test.boom': () => null,
      },
    }, { input, output });
    const outcome = served.then(
      () => { throw new Error('expected serveBridge to reject'); },
      error => error,
    );

    input.write(encodeMessage({ id: 1, method: 'hello', params: { bridgeVersion: BRIDGE_VERSION } }));
    expect(await next()).toEqual({ id: 1, result: { bridgeVersion: BRIDGE_VERSION } });
    input.write(encodeMessage({ id: 2, method: 'shutdown' }));
    expect(await next()).toEqual({ id: 2, error: { code: 'method_failed', message: 'close failed' } });
    const failure = await outcome;
    expect(failure).toBeInstanceOf(BridgeError);
    expect(failure).toMatchObject({ code: 'method_failed', message: 'close failed' });
    expect(input.destroyed).toBe(true);
  });

  it('keeps committed bridge-contract.json aligned with buildBridgeContract() (S2)', () => {
    const file = fileURLToPath(new URL('./bridge-contract.json', import.meta.url));
    const committed = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const contract = buildBridgeContract();
    expect(committed).toBe(`${JSON.stringify(contract, null, 2)}\n`);
    expect(contract.schemaVersion).toBe(3);
    expect(contract.rendererMethods).toEqual(expect.arrayContaining([
      'settings.providers', 'settings.setProviders', 'settings.clearProviderExhaustion',
      'thread.rename', 'watch.login', 'watch.cancelLogin', 'watch.logout', 'watch.deleteSecret',
      'agents.view', 'agents.signInStart', 'agents.signInCancel', 'agents.signInSubmitCode', 'agents.rename', 'agents.setPaused', 'agents.remove',
      'tools.scan', 'tools.import', 'tools.prepareAddress', 'tools.connect', 'tools.cancelConnect', 'tools.catalog', 'tools.add', 'tools.install', 'tools.installCancel', 'tools.installed', 'tools.uninstall',
      'plugins.list', 'plugins.addFolder', 'plugins.setEnabled', 'plugins.remove', 'plugins.prepareServer',
    ]));
    expect(contract.hostMethods).toEqual(expect.arrayContaining([
      'settings.providers', 'settings.setProviders', 'settings.clearProviderExhaustion',
      'thread.rename', 'watch.login', 'watch.cancelLogin', 'watch.logout', 'watch.deleteSecret',
      'agents.view', 'agents.signInStart', 'agents.signInCancel', 'agents.signInSubmitCode', 'tools.scan', 'tools.import', 'tools.connect', 'tools.cancelConnect', 'tools.catalog', 'tools.add',
      'tools.install', 'tools.installCancel', 'tools.installed', 'tools.uninstall',
      'plugins.list', 'plugins.addFolder', 'plugins.setEnabled', 'plugins.remove', 'plugins.prepareServer',
    ]));
    expect(contract.rendererMethods).not.toContain('watch.verifyEditor');
    expect(contract.hostMethods).not.toContain('watch.verifyEditor');
    expect(contract.rendererMethods).toContain('bot.library');
    expect(contract.hostMethods).toContain('bot.library');
    expect(contract.mainMethods).not.toContain('bot.library');
    for (const method of ['bot.connectors', 'bot.setConnector']) {
      expect(contract.rendererMethods).toContain(method);
      expect(contract.hostMethods).toContain(method);
    }
    const toolsetMethods = ['settings.toolsets', 'settings.removeToolset', 'settings.reloadToolsets'];
    expect(contract.rendererMethods).toEqual(expect.arrayContaining([...toolsetMethods, 'shell.pickFile']));
    expect(contract.hostMethods).toEqual(expect.arrayContaining(toolsetMethods));
    expect(contract.mainMethods).toContain('shell.pickFile');
    expect(contract.hostMethods).not.toContain('shell.pickFile');
    const skillMethods = ['settings.skills', 'settings.addSkillFolder', 'settings.locateSkill', 'settings.removeSkill', 'settings.reloadSkills'];
    expect(contract.rendererMethods).toEqual(expect.arrayContaining([...skillMethods, 'shell.pickFolder']));
    expect(contract.hostMethods).toEqual(expect.arrayContaining(skillMethods));
    expect(contract.mainMethods).toContain('shell.pickFolder');
    expect(contract.hostMethods).not.toContain('shell.pickFolder');
    expect(contract.rendererMethods).toContain('thread.act');
    expect(contract.hostMethods).toContain('thread.act');
    expect(contract.rendererMethods).not.toContain('thread.react');
    expect(contract.hostMethods).not.toContain('thread.react');
    expect(contract.mainMethods).not.toContain('thread.react');
    expect(contract.rendererMethods).not.toContain('k8.answer');
    expect(contract.hostMethods).not.toContain('k8.answer');
    expect(contract.rendererMethods).toContain('bot.memory');
    expect(contract.hostMethods).toContain('bot.memory');
    expect(contract.mainMethods).not.toContain('bot.memory');
    const effectsMethods = ['effects.settings', 'effects.setEnabled', 'effects.retryInstall', 'effects.closeSession', 'effects.shot', 'thread.cancelCard'];
    expect(contract.rendererMethods).toEqual(expect.arrayContaining(effectsMethods));
    expect(contract.hostMethods).toEqual(expect.arrayContaining(effectsMethods));
    expect(contract.mainMethods.filter(method => effectsMethods.includes(method))).toEqual([]);
    // ADR-056 D7: the renderer reads a report and retries one of its blocks through the Host.
    for (const method of ['thread.report', 'thread.retryReportBlock']) {
      expect(contract.rendererMethods).toContain(method);
      expect(contract.hostMethods).toContain(method);
      expect(contract.mainMethods).not.toContain(method);
    }
    expect(contract.shellToHostMethods).toEqual(['bot.memoryFile', 'bot.pageFile', 'keys.profilesChanged']);
    expect(contract.hostMethods).toContain('bot.pageFile');
    expect(contract.rendererMethods).not.toContain('bot.pageFile');
    expect(contract.mainMethods).not.toContain('bot.pageFile');
    for (const method of ['shell.openPage', 'shell.savePage']) {
      expect(contract.rendererMethods).toContain(method);
      expect(contract.mainMethods).toContain(method);
      expect(contract.hostMethods).not.toContain(method);
    }
    expect(contract.hostMethods).toContain('keys.profilesChanged');
    expect(contract.rendererMethods).not.toContain('keys.profilesChanged');
    expect(contract.mainMethods).not.toContain('keys.profilesChanged');
    expect(contract.rendererMethods).toContain('topic.setBudget');
    expect(contract.hostMethods).toContain('topic.setBudget');
    expect(contract.mainMethods).not.toContain('topic.setBudget');
    for (const method of ['extension.dryRun', 'routine.dryRun', 'routine.grants', 'routine.setGrant']) {
      expect(contract.rendererMethods).toContain(method);
      expect(contract.hostMethods).toContain(method);
      expect(contract.mainMethods).not.toContain(method);
      expect(contract.shellToHostMethods).not.toContain(method);
    }
    for (const bypass of ['routine.create', 'routine.runNow', 'dingtalk.sendToSelf']) {
      expect(contract.rendererMethods).not.toContain(bypass);
      expect(contract.hostMethods).not.toContain(bypass);
      expect(contract.shellToHostMethods).not.toContain(bypass);
    }
    for (const method of [
      'feishu.sendToSelf',
      'dingtalkRobot.view', 'dingtalkRobot.connect', 'dingtalkRobot.probe', 'dingtalkRobot.cancel', 'dingtalkRobot.disconnect', 'dingtalkRobot.sendToSelf',
      'wecomRobot.view', 'wecomRobot.connect', 'wecomRobot.probe', 'wecomRobot.cancel', 'wecomRobot.disconnect', 'wecomRobot.sendToSelf',
      'imPush.view', 'imPush.enable', 'imPush.revoke', 'imPush.resend',
    ]) {
      expect(contract.rendererMethods).toContain(method);
      expect(contract.hostMethods).toContain(method);
      expect(contract.mainMethods).not.toContain(method);
    }
  });
});
