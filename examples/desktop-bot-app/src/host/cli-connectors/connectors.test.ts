import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliConnectorId, CliSaveParams } from '../../bridge/domains/cli-connectors.ts';
import type { HostBridgeEvent } from '../../bridge/protocol.ts';
import { connectorInstallArgs, managedCli } from './cli.ts';
import { createCliConnectorDomain, createCliConnectors } from './domain.ts';
import pins from './pins.json' with { type: 'json' };
import { CliAutoSaveSkipped, CliConnectorService, type StoredCliArtifact } from './service.ts';
import { feishuIdempotencyKey } from '../im-adapter/feishu-port.ts';
import { ImPushOutbox } from '../im-adapter/outbox.ts';

const fake = String.raw`const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const lark = process.argv[1].endsWith('lark-cli');
const prefix = path.dirname(lark ? process.env.LARKSUITE_CLI_CONFIG_DIR : process.env.DWS_CONFIG_DIR);
const flag = name => path.join(prefix, name);
const has = name => fs.existsSync(flag(name));
const mark = name => fs.writeFileSync(flag(name), '');
const json = data => console.log(JSON.stringify(data));
const option = name => args[args.indexOf(name) + 1];
const fail = () => { console.error('/private/local-path vendor command private-device'); process.exit(1); };
const [area, verb] = args;
fs.appendFileSync(flag('calls'), JSON.stringify(args) + '\n');
if (area === 'auth' && verb === 'status') {
  if (lark && !has('configured')) {
    console.error(JSON.stringify({ok:false,error:{type:'config',subtype:'not_configured'}}));
    process.exit(3);
  }
  if (lark) json({appId:'app1',identities:{user:has('signed-in')
    ? {available:true,status:'ready',openId:'ou_owner'} : {available:false,status:'missing'}}});
  else json(has('signed-in') ? {success:true,authenticated:true,corp_id:'corp1',user_id:'008'}
    : {success:true,authenticated:false,message:'未登录'});
} else if (area === 'profile' && verb === 'list') {
  json({success:true,profiles:has('expired') ? [{isCurrent:true,status:'expired'}] : []});
} else if (area === 'config' && verb === 'init') {
  process.stderr.write('  https://open.feishu.cn/page/');
  process.stderr.write('cli?user_code=CREATE-APP\n');
  if (has('init-fail-no-config')) {
    console.error(JSON.stringify({ok:false,error:{type:'authentication',subtype:'unknown',message:'app registration failed'}}));
    process.exit(1);
  }
  mark('configured');
  json({appId:'app1',appSecret:'****',brand:'feishu'});
  if (has('init-exit-after-save')) {
    console.error(JSON.stringify({ok:false,error:{type:'api',subtype:'unknown',message:'post-save probe failed'}}));
    process.exit(1);
  }
} else if (area === 'auth' && verb === 'login') {
  if (lark && args.includes('--no-wait')) {
    if (has('start-policy-21001')) {
      console.error('[lark-cli] [WARN] device-flow: tenant policy check');
      console.error(JSON.stringify({ok:false,error:{type:'policy',subtype:'access_denied',code:21001,message:'The requested scope is blocked by data security policy.'}}));
      process.exit(6);
    }
    json({verification_url:'https://accounts.feishu.cn/device?user_code=AUTH-CODE',device_code:'private-device',expires_in:120});
  } else {
    if (lark && option('--device-code') !== 'private-device') fail();
    if (lark && has('poll-expired')) {
      console.error('[lark-cli] [WARN] device-flow: slow_down, interval increased to 10s');
      console.error(JSON.stringify({ok:false,error:{type:'authentication',subtype:'unknown',message:'authorization failed: Device code expired, please try again'}}));
      process.exit(4);
    }
    if (lark && has('poll-denied')) {
      console.error(JSON.stringify({ok:false,error:{type:'authentication',subtype:'unknown',message:'authorization failed: Authorization denied by user'}}));
      process.exit(4);
    }
    if (lark && has('poll-policy-org')) {
      console.error(JSON.stringify({ok:false,error:{type:'authentication',subtype:'unknown',message:"authorization failed: Unable to authorize. These permissions are restricted by your organization's security policy."}}));
      process.exit(4);
    }
    if (!lark) {
      if (args.includes('--device')) {
        console.error('  授权码: ABCD-5678');
        console.error('  授权链接（已填入授权码）：\nhttps://login.dingtalk.com/device?code=ABCD-5678');
      } else console.error('如果浏览器未自动打开，请手动访问:\n  https://login.dingtalk.com/oauth');
      if (has('needs-admin')) {
        console.error('⚠️  该组织尚未开启CLI数据访问权限');
        process.exit(1);
      }
    }
    const timer = setInterval(() => {
      if (!has('continue')) return;
      clearInterval(timer);
      mark('signed-in');
      json({ok:true,success:true});
    }, 10);
  }
} else if (area === 'auth' && verb === 'logout') {
  fs.rmSync(flag('signed-in'), {force:true});
  fs.rmSync(flag('expired'), {force:true});
  json({ok:true,loggedOut:true});
} else if (area === 'docs' || area === 'doc') {
  fs.writeFileSync(flag('document-body'), fs.readFileSync(0));
  if (verb === '+update' && option(lark ? '--doc' : '--node') !== 'doc1') fail();
  if (lark) json({ok:true,data:{document:{document_id:'doc1',url:'https://example.com/doc1'}}});
  else json({ok:true,complete:true,data:{nodeId:'doc1',result:{docUrl:'https://example.com/doc1'}}});
} else if (area === 'drive') {
  fs.writeFileSync(flag('uploaded-body'), fs.readFileSync(option('--file')));
  if (has('fail-upload')) fail();
  const id = option(lark ? '--file-token' : '--node');
  if (args.includes(lark ? '--file-token' : '--node') && id !== 'file1') fail();
  if (lark) json({ok:true,data:{file_token:'file1',url:'https://example.com/file1'}});
  else json({success:true,nodeId:'file1',file:{docUrl:'https://example.com/file1'}});
} else if (area === 'im') {
  if (lark) {
    if (option('--as') !== 'bot' || option('--user-id') !== 'ou_owner' || !option('--idempotency-key')) fail();
    fs.writeFileSync(flag('message-body'), fs.readFileSync(0));
    fs.writeFileSync(flag('idempotency-key'), option('--idempotency-key'));
    json({ok:true,data:{message_id:'om_1'}});
  } else fail();
} else fail();
`;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(id: CliConnectorId) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'byok-cli-connector-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const pin = pins[id];
  const prefix = path.join(root, 'host', 'tools', pin.binary);
  const pkg = path.join(prefix, 'lib', 'node_modules', pin.package);
  await mkdir(path.join(pkg, pin.nativeDirectory), { recursive: true });
  await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ version: pin.version }));
  await writeFile(path.join(pkg, pin.nativeDirectory, pin.binary), `#!${process.execPath}\n${fake}`, { mode: 0o700 });
  const events: HostBridgeEvent[] = [];
  const artifactKey = (connector: string, account: string, artifact: Pick<CliSaveParams, 'artifactId' | 'format'>) =>
    JSON.stringify([connector, account, artifact.artifactId, artifact.format]);
  const mapping = new Map<string, StoredCliArtifact>();
  const imPush = new ImPushOutbox({ file: path.join(root, 'host', 'im-push-outbox.json') });
  await imPush.open();
  cleanups.push(() => imPush.close());
  const cliConnectors = createCliConnectors(root, {
    cliArtifactSave: (connector, account, artifact) => mapping.get(artifactKey(connector, account, artifact)),
    putCliArtifactSave: (connector, account, artifact, remote) => { mapping.set(artifactKey(connector, account, artifact), remote); },
  }, event => events.push(event), undefined, undefined, async disconnected => {
    if (disconnected === 'feishu') await imPush.revokeChannelRoutes('feishu');
  });
  const domain = await createCliConnectorDomain({ cliConnectors, imPush });
  cleanups.push(() => domain.close!());
  return {
    root, events, domain, cliConnectors, imPush,
    mark: (name: string) => writeFile(path.join(prefix, name), ''),
    read: (name: string) => readFile(path.join(prefix, name), 'utf8'),
    calls: async () => (await readFile(path.join(prefix, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]),
  };
}

// The installed Go executables use a native .exe on Windows, where a shebang fixture cannot stand in for one.
describe.skipIf(process.platform === 'win32')('official CLI connectors', () => {
  it('creates a Feishu app once, publishes the two challenges and reuses the app after logout', async () => {
    const f = await fixture('feishu');
    const h = f.domain.handlers;
    expect(await h['feishu.view'](undefined)).toEqual({ state: 'none' });
    expect(await h['feishu.connect'](undefined)).toEqual({ state: 'signing_in' });
    await expect.poll(() => f.events.filter(event => event.event === 'feishu.auth' && event.auth.state === 'challenge'), { timeout: 10_000 }).toEqual([
      { event: 'feishu.auth', auth: { state: 'challenge', step: 'create_app', mode: 'device-code', verificationUrl: 'https://open.feishu.cn/page/cli?user_code=CREATE-APP', userCode: 'CREATE-APP' } },
      { event: 'feishu.auth', auth: { state: 'challenge', step: 'authorize', mode: 'device-code', verificationUrl: 'https://accounts.feishu.cn/device?user_code=AUTH-CODE', userCode: 'AUTH-CODE' } },
    ]);
    expect(JSON.stringify(await h['feishu.view'](undefined))).not.toContain('private-device');
    await f.mark('continue');
    await expect.poll(() => h['feishu.view'](undefined), { timeout: 10_000 }).toEqual({ state: 'connected' });
    expect(await h['feishu.disconnect'](undefined)).toEqual({ state: 'none' });
    await h['feishu.connect'](undefined);
    await expect.poll(() => h['feishu.view'](undefined), { timeout: 10_000 }).toEqual({ state: 'connected' });
    expect((await f.calls()).filter(args => args[0] === 'config')).toEqual([['config', 'init', '--new', '--brand', 'feishu', '--lang', 'en']]);
    expect(await f.calls()).toContainEqual(['auth', 'login', '--domain', 'docs,drive', '--no-wait', '--json']);
    expect((await f.calls()).some(args => args.includes('--recommend'))).toBe(false);
  }, 20_000);

  it('provisions pinned CLIs with package-scoped --allow-scripts and fails closed if the binary is absent (#3166 §7)', async () => {
    for (const id of ['feishu', 'dingtalk'] as const) {
      const pin = pins[id];
      const spec = `${pin.package}@${pin.version}`;
      const args = connectorInstallArgs('/tmp/prefix', pin);
      expect(args).toContain(`--allow-scripts=${spec}`);
      expect(args).toContain(spec);
      expect(args).not.toContain('--dangerously-allow-all-scripts');
      expect(args).not.toContain('--ignore-scripts=false');

      const root = await mkdtemp(path.join(os.tmpdir(), `byok-cli-provision-${id}-`));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const npmCallsFile = path.join(root, 'npm-args.json');
      const fakeNpm = path.join(root, 'fake-npm.cjs');
      await writeFile(fakeNpm, String.raw`
        const fs = require('node:fs');
        const path = require('node:path');
        const argv = process.argv.slice(2);
        fs.writeFileSync(${JSON.stringify(npmCallsFile)}, JSON.stringify(argv));
        if (process.env.SKIP_BINARY === '1') process.exit(0);
        const prefix = argv[argv.indexOf('--prefix') + 1];
        const pkg = path.join(prefix, 'lib', 'node_modules', ${JSON.stringify(pin.package)});
        fs.mkdirSync(path.join(pkg, ${JSON.stringify(pin.nativeDirectory)}), { recursive: true });
        fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: ${JSON.stringify(pin.version)} }));
        fs.writeFileSync(path.join(pkg, ${JSON.stringify(pin.nativeDirectory)}, ${JSON.stringify(pin.binary)}), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      `);

      // Negative: if npm exits 0 without installing the pinned native binary, provision fails closed.
      process.env.SKIP_BINARY = '1';
      try {
        const cliFail = managedCli(root, id, { npm: () => ({ command: process.execPath, args: [fakeNpm] }) });
        await expect(cliFail.provision(AbortSignal.timeout(5_000))).rejects.toThrow('Connector installation failed');
      } finally {
        delete process.env.SKIP_BINARY;
      }

      // Positive: fake npm receives exact --allow-scripts=<pkg>@<version> and installs the binary + SKILL.md.
      const cliOk = managedCli(root, id, { npm: () => ({ command: process.execPath, args: [fakeNpm] }) });
      await cliOk.provision(AbortSignal.timeout(5_000));
      expect(await cliOk.present()).toBe(true);
      const recorded = JSON.parse(await readFile(npmCallsFile, 'utf8')) as string[];
      expect(recorded).toContain(`--allow-scripts=${spec}`);
    }
  });

  it('recovers when Feishu config init --new exits non-zero after persisting config.json, and fails closed when unconfigured (#3166 §7)', async () => {
    const ok = await fixture('feishu');
    await ok.mark('init-exit-after-save');
    await ok.mark('continue');
    await ok.domain.handlers['feishu.connect'](undefined);
    await expect.poll(() => ok.domain.handlers['feishu.view'](undefined), { timeout: 10_000 }).toEqual({ state: 'connected' });
    expect(ok.events.at(-1)).toEqual({ event: 'feishu.auth', auth: { state: 'succeeded', step: 'authorize' } });

    const fail = await fixture('feishu');
    await fail.mark('init-fail-no-config');
    await fail.domain.handlers['feishu.connect'](undefined);
    await expect.poll(() => fail.events.at(-1), { timeout: 10_000 }).toEqual({
      event: 'feishu.auth', auth: { state: 'failed', step: 'create_app', code: 'sign_in_failed' },
    });
    expect(await fail.domain.handlers['feishu.view'](undefined)).toEqual({ state: 'none' });
  }, 15_000);

  it('maps Feishu Step 2 server-side expiry to sign_in_expired without misclassifying user denial (#3166 §7)', async () => {
    const expired = await fixture('feishu');
    await expired.mark('configured');
    await expired.mark('poll-expired');
    await expired.domain.handlers['feishu.connect'](undefined);
    await expect.poll(() => expired.events.at(-1), { timeout: 10_000 }).toEqual({
      event: 'feishu.auth', auth: { state: 'failed', step: 'authorize', code: 'sign_in_expired' },
    });
    expect(await expired.domain.handlers['feishu.view'](undefined)).toEqual({ state: 'none' });

    const denied = await fixture('feishu');
    await denied.mark('configured');
    await denied.mark('poll-denied');
    await denied.domain.handlers['feishu.connect'](undefined);
    await expect.poll(() => denied.events.at(-1), { timeout: 10_000 }).toEqual({
      event: 'feishu.auth', auth: { state: 'failed', step: 'authorize', code: 'sign_in_failed' },
    });
    expect(await denied.domain.handlers['feishu.view'](undefined)).toEqual({ state: 'none' });
  }, 15_000);

  it('classifies Feishu tenant security policy refusals (code 21001 and org policy poll error) as needs_admin (#3166 §7)', async () => {
    const byCode = await fixture('feishu');
    await byCode.mark('configured');
    await byCode.mark('start-policy-21001');
    await byCode.domain.handlers['feishu.connect'](undefined);
    await expect.poll(() => byCode.domain.handlers['feishu.view'](undefined), { timeout: 10_000 }).toEqual({ state: 'needs_admin' });
    expect(byCode.events).toEqual([
      { event: 'feishu.auth', auth: { state: 'starting', step: 'authorize', mode: 'device-code' } },
      { event: 'feishu.auth', auth: { state: 'needs_admin', step: 'authorize' } },
    ]);

    const byPoll = await fixture('feishu');
    await byPoll.mark('configured');
    await byPoll.mark('poll-policy-org');
    await byPoll.domain.handlers['feishu.connect'](undefined);
    await expect.poll(() => byPoll.domain.handlers['feishu.view'](undefined), { timeout: 10_000 }).toEqual({ state: 'needs_admin' });
    expect(byPoll.events.at(-1)).toEqual({ event: 'feishu.auth', auth: { state: 'needs_admin', step: 'authorize' } });
  }, 15_000);

  it('surfaces DingTalk device login and the vendor admin denial', async () => {
    const f = await fixture('dingtalk');
    await f.mark('needs-admin');
    const h = f.domain.handlers;
    await h['dingtalk.connect'](undefined);
    await expect.poll(() => h['dingtalk.view'](undefined), { timeout: 10_000 }).toMatchObject({ state: 'needs_admin' });
    expect(f.events).toEqual([
      { event: 'dingtalk.auth', auth: { state: 'starting', step: 'authorize', mode: 'device-code' } },
      { event: 'dingtalk.auth', auth: { state: 'challenge', step: 'authorize', mode: 'device-code', verificationUrl: 'https://login.dingtalk.com/device?code=ABCD-5678', userCode: 'ABCD-5678' } },
      { event: 'dingtalk.auth', auth: { state: 'needs_admin', step: 'authorize' } },
    ]);
    expect(await f.calls()).toContainEqual(['auth', 'login', '--device', '--no-browser', '--format', 'json']);
  }, 15_000);

  it('cancels browser polling and permits a fresh DingTalk sign-in', async () => {
    const f = await fixture('dingtalk');
    const h = f.domain.handlers;
    await h['dingtalk.connect']({ mode: 'browser' });
    await expect.poll(() => f.events.at(-1), { timeout: 10_000 }).toEqual({
      event: 'dingtalk.auth', auth: { state: 'challenge', step: 'authorize', mode: 'browser', verificationUrl: 'https://login.dingtalk.com/oauth' },
    });
    expect(await h['dingtalk.cancel'](undefined)).toEqual({ state: 'none' });
    expect(f.events.at(-1)).toEqual({ event: 'dingtalk.auth', auth: { state: 'cancelled', step: 'authorize' } });
    await f.mark('continue');
    expect(await h['dingtalk.view'](undefined)).toEqual({ state: 'none' });
    await h['dingtalk.connect']({ mode: 'browser' });
    await expect.poll(() => h['dingtalk.view'](undefined), { timeout: 10_000 }).toEqual({ state: 'connected' });
    expect(await f.calls()).toContainEqual(['auth', 'login', '--format', 'json']);
  }, 20_000);

  it('reports an expired DingTalk profile on Host startup', async () => {
    const f = await fixture('dingtalk');
    await f.mark('expired');
    expect(await f.domain.handlers['dingtalk.view'](undefined)).toEqual({ state: 'expired' });
  });

  it.each(['feishu', 'dingtalk'] as const)('saves and updates %s artifacts in place, then sends only to the signed-in user', async id => {
    const f = await fixture(id);
    await f.mark('configured');
    await f.mark('signed-in');
    const h = f.domain.handlers;
    const payload = { artifactId: 'r1', format: 'markdown', title: 'Weekly report' } as const;
    expect(await h[`${id}.saved`]({ artifactId: 'r1', format: 'markdown' })).toBeNull();
    expect(await Promise.all([
      h[`${id}.save`]({ ...payload, content: '# First', rev: 1 }),
      h[`${id}.save`]({ ...payload, content: '# Second', rev: 2 }),
    ])).toEqual([{ url: 'https://example.com/doc1', rev: 1 }, { url: 'https://example.com/doc1', rev: 2 }]);
    expect(await h[`${id}.saved`]({ artifactId: 'r1', format: 'markdown' })).toEqual({ url: 'https://example.com/doc1', rev: 2 });
    expect(await f.read('document-body')).toBe('# Second');

    const file = { artifactId: 'w2', format: id === 'feishu' ? 'html' : 'pdf', title: 'Page' } as const;
    const bytes = file.format === 'html' ? '<!doctype html><p>Page</p>' : '%PDF-1.4\n%%EOF';
    const content = file.format === 'html' ? bytes : Buffer.from(bytes).toString('base64');
    expect(await h[`${id}.save`]({ ...file, content, rev: 1 })).toEqual({ url: 'https://example.com/file1', rev: 1 });
    expect(await h[`${id}.save`]({ ...file, content, rev: 3 })).toEqual({ url: 'https://example.com/file1', rev: 3 });
    expect(await f.read('uploaded-body')).toBe(bytes);
    expect(await h[`${id}.saved`]({ artifactId: 'w2', format: file.format })).toEqual({ url: 'https://example.com/file1', rev: 3 });
    expect(await readdir(path.join(f.root, 'host', 'connector-staging'))).toEqual([]);

    const text = '@literal ![local](./file.png)';
    if (id === 'feishu') {
      // Push is off by default (R1) until owner enables the Feishu push route.
      expect(await h['feishu.sendToSelf']({ deliveryId: 'notif-1', text })).toEqual({
        deliveryId: 'notif-1', state: 'rejected', attempts: 0, code: 'no_push_route',
      });
      await f.imPush.enablePushRoute('feishu');
      expect(await h['feishu.sendToSelf']({ deliveryId: 'notif-2', text })).toEqual({
        deliveryId: 'notif-2', state: 'accepted', attempts: 1, platformMessageId: 'om_1',
      });
      expect(await f.read('message-body')).toBe(text);
      expect(await f.read('idempotency-key')).toBe(feishuIdempotencyKey('notif-2'));
    } else {
      // DingTalk `dws` self-message push path is completely removed (#3223); enterprise robot push lives under `dingtalkRobot.*`.
      expect('dingtalk.sendToSelf' in h).toBe(false);
    }
    const calls = await f.calls();
    expect(calls.filter(args => args[1] === '+create')).toHaveLength(1);
    expect(calls.find(args => args[1] === '+update')).toContain('doc1');
    expect(calls.filter(args => args[1] === '+upload').map(args => args.includes('file1'))).toEqual([false, true]);
  });

  it('returns a safe bridge error and cleans staging when upload fails', async () => {
    const f = await fixture('feishu');
    await f.mark('configured');
    await f.mark('signed-in');
    await f.mark('fail-upload');
    const h = f.domain.handlers;
    const artifact = { artifactId: 'w1', format: 'html' };
    await expect(h['feishu.save']({ ...artifact, title: 'Page', content: '<p>body</p>', rev: 1 })).rejects.toMatchObject({
      code: 'method_failed', message: 'The connector could not complete this request.',
    });
    expect(await h['feishu.saved'](artifact)).toBeNull();
    expect(await readdir(path.join(f.root, 'host', 'connector-staging'))).toEqual([]);
    expect(() => h['feishu.save']({ ...artifact, title: 'Page', path: '/test/private' })).toThrow('Invalid connector request.');
  });

  it.each(['feishu', 'dingtalk'] as const)('aborts %s save before remote write when expectedAccount mismatches or enabled() is false', async id => {
    const f = await fixture(id);
    await f.mark('configured');
    await f.mark('signed-in');
    const payload = { artifactId: 'r1', format: 'markdown', title: 'Report', content: 'body', rev: 1 } as const;

    await expect(f.cliConnectors[id].save(payload, { expectedAccount: 'stale-account' })).rejects.toThrow(CliAutoSaveSkipped);
    const active = await f.cliConnectors[id].connectedAccount();
    expect(active).toBeTruthy();
    await expect(f.cliConnectors[id].save(payload, { expectedAccount: active!, enabled: () => false })).rejects.toThrow(CliAutoSaveSkipped);

    const calls = await f.calls();
    expect(calls.filter(args => args[0] === 'docs' || args[0] === 'doc' || args[0] === 'drive')).toEqual([]);
    expect(await f.domain.handlers[`${id}.saved`]({ artifactId: 'r1', format: 'markdown' })).toBeNull();
  });

  it('keeps the receipt of a completed write under its own account if the account switches mid-flight', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'byok-cli-midflight-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const pin = pins.feishu;
    const pkg = path.join(root, 'host', 'tools', pin.binary, 'lib', 'node_modules', pin.package);
    await mkdir(path.join(pkg, pin.nativeDirectory), { recursive: true });
    await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ version: pin.version }));
    await writeFile(path.join(pkg, pin.nativeDirectory, pin.binary), '#!/bin/sh\nexit 0\n', { mode: 0o700 });

    let activeAccount = { key: 'acct-a', recipient: 'ou_a' };
    const put = vi.fn();
    const service = new CliConnectorService(
      managedCli(root, 'feishu'),
      {
        status: async () => ({ state: 'connected', account: activeAccount }),
        login: async () => 'done',
        logout: async () => {},
        document: async () => {
          activeAccount = { key: 'acct-b', recipient: 'ou_b' };
          return { id: 'doc-1', url: 'https://example.com/doc-1' };
        },
        upload: async () => ({ id: 'file-1', url: 'https://example.com/file-1' }),
      },
      { get: () => undefined, put },
      path.join(root, 'host', 'connector-staging'),
      () => {},
    );
    cleanups.push(() => service.close());

    const input = { artifactId: 'r1', format: 'markdown', title: 'Race', content: 'hello', rev: 1 } as const;
    const receipt = { id: 'doc-1', url: 'https://example.com/doc-1', rev: 1 };
    await expect(service.save(input, { expectedAccount: 'acct-a' })).resolves.toEqual(receipt);
    expect(put.mock.calls).toEqual([['acct-a', input, receipt]]);
  });
});
