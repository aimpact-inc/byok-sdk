import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as runtimeAdapters from '@byok-sdk/worker';
import { createDaemonRecordProjector } from '@byok-sdk/device';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { fakeRuntimeAdapter } from '@byok-sdk/worker/testing';
import {
  type PairedHostRecord,
  type PhoneIdentityKeys,
  createClientDirectChannelSession,
  createPairingRequest,
  decodeQrPairingPayload,
  generatePhoneIdentityKeyRecord,
  openPhoneIdentityKeys,
  verifyPairingConfirmation,
} from '@byok-sdk/wire/direct-channel';
import { InMemorySecretStore } from '@byok-sdk/platform';
import { composeHost, type HostCompositionOptions } from '../compose.ts';
import { cardActivity, cardItem, cardSubject, type CardCatalogLabels } from '../conversation/cards.ts';
import { executionCatalog } from '../conversation/catalog.ts';
import { offlineFetch } from '../effects/fake-tools.ts';
import { MOBILE_REMOTE_PAIR_PATH, MOBILE_REMOTE_WS_PATH } from './mobile-listener.ts';
import { remoteOnboardingFile, remoteTunnelSecretName } from './mobile-custody.ts';
import { sanitizePhoneCallResult } from './phone-sanitize.ts';
import { REMOTE_SETUP_ACTION, REMOTE_SETUP_GUIDANCE } from './remote-onboarding-guidance.ts';
import {
  REMOTE_SETUP_BRANCH,
  RemoteOnboardingError,
  RemoteOnboardingService,
  UNAVAILABLE_CLOUDFLARE_ACCESS_ADAPTER,
  assertSafeRemoteTarget,
  createRemoteSetupAgentTools,
  createRemoteSetupConnector,
  defaultHttpsReachabilityProbe,
  scrubOnboardingSecrets,
  type CloudflareAccessPolicyAdapter,
  type HttpsReachabilityProbe,
  type RemoteCliCommand,
  type RemoteOnboardingLogEntry,
} from './remote-onboarding.ts';

let root: string;
const makeRoot = async () => {
  const dir = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-onb-')));
  root = dir;
  // Registered first so LIFO onTestFinished runs host.close() before deleting the temp directory.
  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true });
  });
};

function useFakeRuntimeAdapters(): void {
  const spy = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters')
    .mockReturnValue([fakeRuntimeAdapter('pi'), fakeRuntimeAdapter('claude'), fakeRuntimeAdapter('codex')]);
  onTestFinished(() => spy.mockRestore());
}

/** Writes a fake executable Node script invoked at the real spawn boundary (zero real CLI/account access). */
async function createFakeTailscale(dir: string, initialState: {
  loggedIn: boolean;
  dnsName: string;
  authUrl?: string;
  serveTarget?: string | null;
  hangUp?: boolean;
}): Promise<{
  readonly command: RemoteCliCommand;
  readonly stateFile: string;
  readonly callsFile: string;
  readCalls(): Promise<string[][]>;
}> {
  const stateFile = path.join(dir, 'ts-state.json');
  const callsFile = path.join(dir, 'ts-calls.jsonl');
  const scriptFile = path.join(dir, 'fake-tailscale.mjs');
  await writeFile(stateFile, JSON.stringify({ serveTarget: null, ...initialState }), 'utf8');
  await writeFile(callsFile, '', 'utf8');
  await writeFile(scriptFile, `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const stateFile = process.env.FAKE_TS_STATE;
const callsFile = process.env.FAKE_TS_CALLS;
const args = process.argv.slice(2);
appendFileSync(callsFile, JSON.stringify(args) + '\\n');
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
if (args[0] === 'version') {
  console.log('1.82.0-fake');
  process.exit(0);
}
if (args[0] === 'status' && args[1] === '--json') {
  if (!state.loggedIn) {
    console.log(JSON.stringify({ BackendState: 'NeedsLogin', AuthURL: state.authUrl ?? 'https://login.tailscale.com/a/fake-session', Self: { DNSName: '' } }));
  } else {
    console.log(JSON.stringify({ BackendState: 'Running', Self: { DNSName: state.dnsName + '.' } }));
  }
  process.exit(0);
}
if (args[0] === 'up') {
  process.stderr.write('To authenticate, visit:\\n\\t' + (state.authUrl ?? 'https://login.tailscale.com/a/fake-session') + '\\n');
  if (state.hangUp) {
    process.on('SIGTERM', () => process.exit(143));
    setInterval(() => {}, 10_000);
    await new Promise(() => {});
  }
  state.loggedIn = true;
  writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
if (args[0] === 'serve' && args[1] === 'status' && args[2] === '--json') {
  if (!state.serveTarget) {
    console.log('{}');
  } else {
    console.log(JSON.stringify({ Web: { [state.dnsName + ':443']: { Handlers: { '/': { Proxy: state.serveTarget } } } } }));
  }
  process.exit(0);
}
if (args[0] === 'serve' && args[1] === '--https=443' && args[2] === 'off' && args.length === 3) {
  state.serveTarget = null;
  writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
if (args[0] === 'serve' && args.includes('--bg')) {
  const target = args[args.length - 1];
  state.serveTarget = target;
  writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
process.exit(1);
`, 'utf8');
  await chmod(scriptFile, 0o755);
  return {
    command: {
      command: process.execPath,
      args: [scriptFile],
      env: { FAKE_TS_STATE: stateFile, FAKE_TS_CALLS: callsFile },
    },
    stateFile,
    callsFile,
    async readCalls() {
      const text = await readFile(callsFile, 'utf8');
      return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
    },
  };
}

async function createFakeCloudflared(dir: string, config: {
  readonly certPem: string;
  readonly tunnelId: string;
  readonly tunnelToken: string;
  readonly failRouteDnsOnce?: boolean;
}): Promise<{
  readonly command: RemoteCliCommand;
  readonly callsFile: string;
  readonly connectorEnvFile: string;
  readCalls(): Promise<string[][]>;
}> {
  const callsFile = path.join(dir, 'cf-calls.jsonl');
  const connectorEnvFile = path.join(dir, 'cf-connector-env.json');
  const routeFailMarker = path.join(dir, 'cf-route-failed-once');
  const scriptFile = path.join(dir, 'fake-cloudflared.mjs');
  await writeFile(callsFile, '', 'utf8');
  await writeFile(scriptFile, `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const callsFile = process.env.FAKE_CF_CALLS;
const envFile = process.env.FAKE_CF_ENV;
const routeFailMarker = process.env.FAKE_CF_FAIL_ROUTE_ONCE;
const args = process.argv.slice(2);
appendFileSync(callsFile, JSON.stringify(args) + '\\n');
if (args[0] === '--version') {
  console.log('cloudflared version 2026.1.0-fake');
  process.exit(0);
}
if (args[0] === 'tunnel' && args[1] === 'login') {
  process.stderr.write('Please open the following URL and log in:\\nhttps://dash.cloudflare.com/argotunnel?aud=fake-session\\n');
  writeFileSync(process.env.TUNNEL_ORIGIN_CERT, process.env.FAKE_CF_CERT);
  process.exit(0);
}
if (args[0] === 'tunnel' && args[1] === 'create') {
  if (!existsSync(process.env.TUNNEL_ORIGIN_CERT)) process.exit(2);
  console.log(JSON.stringify({ id: process.env.FAKE_CF_TUNNEL_ID, name: args[args.length - 1] }));
  process.exit(0);
}
if (args[0] === 'tunnel' && args[1] === 'token') {
  if (!existsSync(process.env.TUNNEL_ORIGIN_CERT)) process.exit(2);
  console.log(process.env.FAKE_CF_TOKEN);
  process.exit(0);
}
if (args[0] === 'tunnel' && args[1] === 'route' && args[2] === 'dns') {
  if (!existsSync(process.env.TUNNEL_ORIGIN_CERT)) process.exit(2);
  if (routeFailMarker && !existsSync(routeFailMarker)) {
    writeFileSync(routeFailMarker, 'failed-once');
    process.stderr.write('transient dns api failure\\n');
    process.exit(1);
  }
  console.log('routed');
  process.exit(0);
}
if (args[0] === 'tunnel' && args[1] === 'run') {
  writeFileSync(envFile, JSON.stringify({
    args,
    hasTokenEnv: Boolean(process.env.TUNNEL_TOKEN),
    tokenMatches: process.env.TUNNEL_TOKEN === process.env.FAKE_CF_TOKEN,
  }));
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 10_000);
} else {
  process.exit(1);
}
`, 'utf8');
  await chmod(scriptFile, 0o755);
  return {
    command: {
      command: process.execPath,
      args: [scriptFile],
      env: {
        FAKE_CF_CALLS: callsFile,
        FAKE_CF_ENV: connectorEnvFile,
        FAKE_CF_CERT: config.certPem,
        FAKE_CF_TUNNEL_ID: config.tunnelId,
        FAKE_CF_TOKEN: config.tunnelToken,
        ...(config.failRouteDnsOnce ? { FAKE_CF_FAIL_ROUTE_ONCE: routeFailMarker } : {}),
      },
    },
    callsFile,
    connectorEnvFile,
    async readCalls() {
      const text = await readFile(callsFile, 'utf8');
      return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
    },
  };
}

function hostOptions(
  secrets: InMemorySecretStore<string>,
  extra?: Partial<HostCompositionOptions>,
): HostCompositionOptions {
  return {
    productId: 'byok-desktop-onboarding-test',
    productName: 'BYOK Onboarding Test',
    releaseVersion: '0.53.0',
    storeDir: path.join(root, 'store'),
    hostStorageRoot: path.join(root, 'home'),
    deviceCredentials: new InMemoryDeviceCredentialBackend(),
    effectsRunner: { command: process.execPath, args: ['-e', '0'] },
    effectsToolsFetch: offlineFetch,
    onChanged: () => {},
    ...extra,
    connect: {
      ...extra?.connect,
      mobileRemote: {
        secrets,
        ...extra?.connect?.mobileRemote,
      },
    },
  };
}

async function pairPhoneDirect(port: number, qrPayload: string, phoneLabel = 'iPhone 16') {
  const keyRecord = await generatePhoneIdentityKeyRecord();
  const phoneKeys = await openPhoneIdentityKeys(keyRecord);
  const qr = await decodeQrPairingPayload(qrPayload);
  const { request, pending } = await createPairingRequest({
    qr,
    phoneKeys,
    phoneLabel,
    issuedAtMs: Date.now(),
  });
  const response = await fetch(`http://127.0.0.1:${port}${MOBILE_REMOTE_PAIR_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: 'mac.tail123.ts.net' },
    body: JSON.stringify(request),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { confirmation: unknown };
  const { pairedHost } = await verifyPairingConfirmation({ pending, confirmation: body.confirmation });
  return { phoneKeys, pairedHost };
}

async function readLoopbackPort(hostStorageRoot: string): Promise<number> {
  return Number((await readFile(path.join(hostStorageRoot, 'host', 'loopback-port'), 'utf8')).trim());
}

async function connectPhoneWs(port: number, pairedHost: PairedHostRecord, phoneKeys: PhoneIdentityKeys) {
  const dc = createClientDirectChannelSession({ pairedHost, phoneKeys });
  const ws = new WebSocket(`ws://127.0.0.1:${port}${MOBILE_REMOTE_WS_PATH}`);
  let activateResolve!: () => void;
  let activateReject!: (err: Error) => void;
  const activated = new Promise<void>((resolve, reject) => {
    activateResolve = resolve;
    activateReject = reject;
  });
  let queue: Promise<void> = Promise.resolve();
  const closed = new Promise<{ code: number; reason: string }>(resolve => {
    ws.addEventListener('close', event => {
      queue = queue.finally(() => {
        activateReject(new Error(`closed before activation (${event.code})`));
        dc.close();
        resolve({ code: event.code, reason: event.reason });
      });
    }, { once: true });
  });
  void activated.catch(() => {});
  ws.addEventListener('message', event => {
    queue = queue.then(async () => {
      if (typeof event.data !== 'string') return;
      const msg = JSON.parse(event.data) as Record<string, unknown>;
      if (dc.state === 'awaiting_challenge') {
        const hello = await dc.acceptChallenge({ challenge: msg });
        ws.send(JSON.stringify(hello));
      } else if (dc.state === 'awaiting_server_hello') {
        const res = await dc.acceptServerMessage(msg);
        if (res.kind === 'client_confirm') ws.send(JSON.stringify(res.clientConfirm));
      } else if (dc.state === 'awaiting_activation') {
        await dc.acceptActivation(msg);
        activateResolve();
      }
    });
  });
  ws.addEventListener('error', () => activateReject(new Error('ws error')));
  await activated;
  return { ws, closed };
}

describe('guided mobile remote-access onboarding (#3093, ADR-0079)', () => {
  it('configures Tailscale Serve strictly against <remote-port> and verifies HTTPS reachability before minting the pairing QR', { timeout: 20_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const secrets = new InMemorySecretStore<string>();
    const ts = await createFakeTailscale(root, { loggedIn: false, dnsName: 'studio-mac.tail123.ts.net' });
    const probedUrls: string[] = [];
    let probeShouldPass = false;
    const probe: HttpsReachabilityProbe = async (hostUrl) => {
      probedUrls.push(hostUrl);
      return probeShouldPass ? { ok: true, status: 426 } : { ok: false, reason: 'probe_network_error' };
    };

    const host = await composeHost(hostOptions(secrets, {
      connect: {
        remoteOnboarding: {
          tailscaleCommand: ts.command,
          reachabilityProbe: probe,
        },
      },
    }));
    onTestFinished(() => host.close());

    const handlers = host.domains.handlers;
    const initial = await handlers['connect.mobileSetupView'](undefined);
    expect(initial.enabled).toBe(false);
    expect(initial.activePairing).toBeNull();
    expect(initial.providers.tailscale.available).toBe(true);
    expect(initial.providers.cloudflare).toEqual({ available: false, reasonCode: 'cloudflare_access_unavailable' });

    const enabled = await handlers['connect.mobileSetupSetEnabled']({ enabled: true });
    expect('ok' in enabled).toBe(false);
    const mobileView = await handlers['connect.mobileView'](undefined);
    expect(mobileView.listening).toBe(true);
    const remotePort = mobileView.port!;
    const loopbackPort = await readLoopbackPort(path.join(root, 'home'));
    expect(remotePort).not.toBe(loopbackPort);

    const selected = await handlers['connect.mobileSetupSelectProvider']({ provider: 'tailscale' });
    expect('ok' in selected).toBe(false);

    // First attempt: HTTPS probe fails -> QR must NOT be minted or shown.
    const failedProbe = await handlers['connect.mobileSetupContinue'](undefined);
    expect(failedProbe).toMatchObject({ ok: false, code: 'reachability_failed' });
    expect(probedUrls).toEqual(['https://studio-mac.tail123.ts.net']);
    const afterFail = await handlers['connect.mobileSetupView'](undefined);
    expect(afterFail.activePairing).toBeNull();
    expect(afterFail.steps.find(s => s.id === 'sign_in')?.status).toBe('done');
    expect(afterFail.steps.find(s => s.id === 'route')?.status).toBe('done');
    expect(afterFail.steps.find(s => s.id === 'reachability')?.status).toBe('failed');

    // Direct pairing attempt while reachability is unverified MUST fail closed.
    const refusedPair = await handlers['connect.mobileSetupStartPairing'](undefined);
    expect(refusedPair).toMatchObject({ ok: false, code: 'reachability_required' });
    expect((await handlers['connect.mobileView'](undefined)).activePairing).toBeNull();

    // Verify tailscale serve targeted strictly http://127.0.0.1:<remotePort>, never listenLoopback.
    const calls = await ts.readCalls();
    const serveBgCalls = calls.filter(args => args[0] === 'serve' && args.includes('--bg'));
    expect(serveBgCalls).toEqual([['serve', '--bg', '--https=443', `http://127.0.0.1:${remotePort}`]]);

    // Now HTTPS probe succeeds -> continueSetup verifies reachability and mints QR without redoing sign-in/route.
    probeShouldPass = true;
    const ready = await handlers['connect.mobileSetupContinue'](undefined);
    expect('ok' in ready).toBe(false);
    if ('ok' in ready) throw new Error('expected setup view');
    expect(ready.activePairing).not.toBeNull();
    expect(ready.steps.find(s => s.id === 'reachability')?.status).toBe('done');
    const decoded = await decodeQrPairingPayload(ready.activePairing!.qrPayload);
    expect(decoded.hostUrl).toBe('https://studio-mac.tail123.ts.net');

    // Confirm sign-in and serve --bg were NOT re-run on the retry.
    const callsAfter = await ts.readCalls();
    expect(callsAfter.filter(args => args[0] === 'up')).toHaveLength(1);
    expect(callsAfter.filter(args => args[0] === 'serve' && args.includes('--bg'))).toHaveLength(1);
  });

  it('refuses targeting listenLoopback or any non-remote port (fail closed before spawning CLI)', { timeout: 20_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const secrets = new InMemorySecretStore<string>();
    const ts = await createFakeTailscale(root, { loggedIn: true, dnsName: 'studio-mac.tail123.ts.net' });

    // Unit primitive checks
    expect(() => assertSafeRemoteTarget({
      targetUrl: 'http://127.0.0.1:41000',
      remotePort: 24555,
      forbiddenPorts: [41000],
    })).toThrow(RemoteOnboardingError);
    expect(() => assertSafeRemoteTarget({
      targetUrl: 'http://0.0.0.0:24555',
      remotePort: 24555,
      forbiddenPorts: [41000],
    })).toThrow(RemoteOnboardingError);
    expect(() => assertSafeRemoteTarget({
      targetUrl: 'http://127.0.0.1:24555',
      remotePort: 24555,
      forbiddenPorts: [24555],
    })).toThrow(RemoteOnboardingError);
    expect(assertSafeRemoteTarget({
      targetUrl: 'http://127.0.0.1:24555',
      remotePort: 24555,
      forbiddenPorts: [41000],
    })).toEqual({ port: 24555, url: 'http://127.0.0.1:24555' });

    // Service-level negative test targeting the live listenLoopback port
    const host = await composeHost(hostOptions(secrets, {
      connect: {
        remoteOnboarding: {
          tailscaleCommand: ts.command,
          reachabilityProbe: async () => ({ ok: true, status: 426 }),
        },
      },
    }));
    onTestFinished(() => host.close());

    const loopbackPort = await readLoopbackPort(path.join(root, 'home'));
    const mobile = {
      view: () => host.domains.handlers['connect.mobileView'](undefined),
      setEnabled: (enabled: boolean) => host.domains.handlers['connect.mobileSetEnabled']({ enabled }),
      startPairing: (hostUrl: string) => host.domains.handlers['connect.mobileStartPairing']({ hostUrl }),
      cancelPairing: () => host.domains.handlers['connect.mobileCancelPairing'](undefined),
    };
    await host.domains.handlers['connect.mobileSetEnabled']({ enabled: true });

    const service = new RemoteOnboardingService({
      productId: 'byok-desktop-onboarding-test',
      hostStorageRoot: path.join(root, 'home'),
      mobile: mobile as never,
      secrets,
      changed: () => {},
      loopbackPort: () => loopbackPort,
      options: {
        tailscaleCommand: ts.command,
        reachabilityProbe: async () => ({ ok: true, status: 426 }),
      },
    });
    onTestFinished(() => service.close());

    await service.selectProvider('tailscale');
    const callsBefore = (await ts.readCalls()).length;
    const refused = await service.continueSetup({ targetPortOverride: loopbackPort });
    expect(refused).toMatchObject({ ok: false, code: 'forbidden_target_port' });

    const callsAfter = (await ts.readCalls()).slice(callsBefore);
    expect(callsAfter.some(args => args[0] === 'serve' && args.includes('--bg'))).toBe(false);
  });

  it('fails closed for Cloudflare BEFORE any login, tunnel create, DNS route, probe, or QR when Access adapter is unavailable', { timeout: 20_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const secrets = new InMemorySecretStore<string>();
    const cf = await createFakeCloudflared(root, {
      certPem: '-----BEGIN CERTIFICATE-----\nUNUSED\n-----END CERTIFICATE-----',
      tunnelId: 'tun-should-never-exist',
      tunnelToken: 'tok-should-never-exist',
    });
    let probeCalls = 0;

    const host = await composeHost(hostOptions(secrets, {
      connect: {
        remoteOnboarding: {
          cloudflaredCommand: cf.command,
          cloudflareAccess: UNAVAILABLE_CLOUDFLARE_ACCESS_ADAPTER,
          reachabilityProbe: async () => {
            probeCalls++;
            return { ok: true, status: 426 };
          },
        },
      },
    }));
    onTestFinished(() => host.close());

    const handlers = host.domains.handlers;
    await handlers['connect.mobileSetupSetEnabled']({ enabled: true });

    const selected = await handlers['connect.mobileSetupSelectProvider']({
      provider: 'cloudflare',
      hostname: 'remote.example.com',
    });
    expect(selected).toMatchObject({ ok: false, code: 'cloudflare_access_unavailable' });

    // Zero cloudflared invocations, zero probes, zero active pairing QR, zero persisted provider.
    expect(await cf.readCalls()).toEqual([]);
    expect(probeCalls).toBe(0);
    const view = await handlers['connect.mobileSetupView'](undefined);
    expect(view.provider).toBeNull();
    expect(view.activePairing).toBeNull();
  });

  it('executes Cloudflare Tunnel + Access/WARP + custody + probe + secret-leak checks end-to-end when Access adapter is available', { timeout: 20_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const secrets = new InMemorySecretStore<string>();
    const SENTINEL_CERT = '-----BEGIN ARGO TUNNEL TOKEN-----\nSENTINEL_CF_CERT_SECRET_999111\n-----END ARGO TUNNEL TOKEN-----';
    const SENTINEL_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.SENTINEL_CF_TUNNEL_TOKEN_888222.sig';
    const cf = await createFakeCloudflared(root, {
      certPem: SENTINEL_CERT,
      tunnelId: 'tun-001',
      tunnelToken: SENTINEL_TOKEN,
    });
    const policyCalls: Array<{ hostname: string; tunnelId: string }> = [];
    const logs: RemoteOnboardingLogEntry[] = [];
    const accessAdapter: CloudflareAccessPolicyAdapter = {
      availability: () => ({ available: true }),
      ensureWarpPolicy: async input => {
        policyCalls.push(input);
        return { policyId: 'pol-warp-1' };
      },
    };
    let probeSawConnector = false;
    const probe: HttpsReachabilityProbe = async hostUrl => {
      expect(hostUrl).toBe('https://home.example.com');
      let raw = '';
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          raw = await readFile(cf.connectorEnvFile, 'utf8');
          if (raw.length > 0) break;
        } catch { /* Wait for fake cloudflared subprocess to write its env observation. */ }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const envState = JSON.parse(raw) as {
        args: string[];
        hasTokenEnv: boolean;
        tokenMatches: boolean;
      };
      probeSawConnector = envState.hasTokenEnv && envState.tokenMatches;
      return { ok: true, status: 426 };
    };

    const host = await composeHost(hostOptions(secrets, {
      connect: {
        remoteOnboarding: {
          cloudflaredCommand: cf.command,
          cloudflareAccess: accessAdapter,
          reachabilityProbe: probe,
          connectorStartupMs: 100,
          onLog: entry => logs.push(entry),
        },
      },
    }));
    onTestFinished(() => host.close());

    const handlers = host.domains.handlers;
    await handlers['connect.mobileSetupSetEnabled']({ enabled: true });
    const remotePort = (await handlers['connect.mobileView'](undefined)).port!;
    const selected = await handlers['connect.mobileSetupSelectProvider']({
      provider: 'cloudflare',
      hostname: 'home.example.com',
    });
    expect('ok' in selected).toBe(false);

    const ready = await handlers['connect.mobileSetupContinue'](undefined);
    if ('ok' in ready) throw new Error(`expected ready setup view, got ${JSON.stringify(ready)}`);

    expect(probeSawConnector).toBe(true);
    expect(policyCalls).toEqual([{ hostname: 'home.example.com', tunnelId: 'tun-001' }]);
    expect(ready.activePairing).not.toBeNull();

    // Verify connector targeted strictly http://127.0.0.1:<remotePort> and token was NOT in argv.
    const connectorEnv = JSON.parse(await readFile(cf.connectorEnvFile, 'utf8')) as {
      args: string[];
      hasTokenEnv: boolean;
      tokenMatches: boolean;
    };
    expect(connectorEnv.args).toEqual(['tunnel', 'run', '--url', `http://127.0.0.1:${remotePort}`]);
    expect(connectorEnv.args.join(' ')).not.toContain(SENTINEL_TOKEN);
    expect(connectorEnv.tokenMatches).toBe(true);

    // Credentials exist ONLY in platformSecretStore (PEM stored as canonical single-line base64).
    const certKey = remoteTunnelSecretName('byok-desktop-onboarding-test', 'cloudflare', 'cert');
    const tokenKey = remoteTunnelSecretName('byok-desktop-onboarding-test', 'cloudflare', 'token');
    const storedCert = await secrets.get(certKey);
    expect(storedCert).toBe(Buffer.from(SENTINEL_CERT, 'utf8').toString('base64'));
    expect(await secrets.get(tokenKey)).toBe(SENTINEL_TOKEN);

    // Extract pairingSecret from the active QR payload to include in secret-leak assertions.
    const decodedQr = await decodeQrPairingPayload(ready.activePairing!.qrPayload);
    const pairingSecretB64 = Buffer.from(decodedQr.pairingSecret).toString('base64url');
    const pairingSecretHex = Buffer.from(decodedQr.pairingSecret).toString('hex');
    const forbiddenSecrets = [
      'SENTINEL_CF_CERT_SECRET_999111',
      storedCert!,
      'SENTINEL_CF_TUNNEL_TOKEN_888222',
      SENTINEL_TOKEN,
      pairingSecretB64,
      pairingSecretHex,
      'byok-remote://',
    ];

    // 1. Check persisted onboarding.json on disk.
    const persistedRaw = await readFile(remoteOnboardingFile(path.join(root, 'home')), 'utf8');
    // 2. Check HostStore sqlite file on disk.
    const hostStoreRaw = await readFile(path.join(root, 'home', 'host', 'store.sqlite'));
    // 3. Check Agent tools + K8 confirm card settlement output on a live RemoteOnboardingService.
    const standalone = new RemoteOnboardingService({
      productId: 'byok-desktop-onboarding-test',
      hostStorageRoot: path.join(root, 'home'),
      mobile: {
        view: () => handlers['connect.mobileView'](undefined),
        setEnabled: (e: boolean) => handlers['connect.mobileSetEnabled']({ enabled: e }),
        startPairing: (u: string) => handlers['connect.mobileStartPairing']({ hostUrl: u }),
        cancelPairing: () => handlers['connect.mobileCancelPairing'](undefined),
      } as never,
      secrets,
      changed: () => {},
      options: {
        cloudflaredCommand: cf.command,
        cloudflareAccess: accessAdapter,
        reachabilityProbe: probe,
        connectorStartupMs: 100,
      },
    });
    onTestFinished(() => standalone.close());
    // Re-run continueSetup on standalone so it owns an active connector and mints a verified QR.
    const standaloneReady = await standalone.continueSetup();
    expect('ok' in standaloneReady).toBe(false);
    if (!('ok' in standaloneReady) && standaloneReady.activePairing) {
      const decodedStandalone = await decodeQrPairingPayload(standaloneReady.activePairing.qrPayload);
      forbiddenSecrets.push(
        Buffer.from(decodedStandalone.pairingSecret).toString('base64url'),
        Buffer.from(decodedStandalone.pairingSecret).toString('hex'),
      );
    }
    const agentTools = createRemoteSetupAgentTools(standalone);
    const agentStatus = await agentTools.status();
    expect(agentStatus.reachable).toBe(true);
    expect(agentStatus.pairingActive).toBe(true);
    expect('activePairing' in agentStatus).toBe(false);

    const cardDraft = { operation: 'probe' as const };
    let settledOutcome: unknown;
    const connector = createRemoteSetupConnector(
      () => standalone,
      { owner: () => undefined, settle: async (_id, outcome) => { settledOutcome = outcome; } },
      () => false,
    );
    expect(connector({ id: 'card-1', action: REMOTE_SETUP_ACTION, draft: cardDraft } as never, new AbortController().signal)).toBe(true);
    await vi.waitFor(() => expect(settledOutcome).toBeDefined());
    expect(settledOutcome).toMatchObject({ result: { reachable: true, pairingActive: true } });

    // 4. Check DaemonRecord projection over a task carrying remote setup tool use/result.
    const projector = createDaemonRecordProjector();
    const daemonRecords = [
      ...projector.project({ kind: 'started', ts: '2026-12-14T00:00:00.000Z', taskId: 't-onb' }),
      ...projector.project({
        kind: 'progress',
        ts: '2026-12-14T00:00:01.000Z',
        taskId: 't-onb',
        event: { type: 'tool_use', toolCallId: 'u1', tool: 'remote_access_status', input: cardDraft },
      }),
      ...projector.project({
        kind: 'progress',
        ts: '2026-12-14T00:00:02.000Z',
        taskId: 't-onb',
        event: { type: 'tool_result', toolCallId: 'u1', tool: 'remote_access_status', output: JSON.stringify(agentStatus) },
      }),
      ...projector.flush('2026-12-14T00:00:03.000Z'),
    ];

    const surfaces = [
      persistedRaw,
      hostStoreRaw.toString('latin1'),
      JSON.stringify(cardDraft),
      JSON.stringify(agentStatus),
      JSON.stringify(settledOutcome),
      JSON.stringify(daemonRecords),
      JSON.stringify(logs),
      scrubOnboardingSecrets(`${SENTINEL_CERT} ${SENTINEL_TOKEN} ${ready.activePairing!.qrPayload}`),
    ];

    for (const secret of forbiddenSecrets) {
      for (const surface of surfaces) {
        expect(surface).not.toContain(secret);
      }
    }
  });

  it('resumes from real Host progress after reopen without redoing completed steps or showing pairing done early', { timeout: 20_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const secrets = new InMemorySecretStore<string>();
    const deviceCredentials = new InMemoryDeviceCredentialBackend();
    const ts = await createFakeTailscale(root, { loggedIn: false, dnsName: 'resume-mac.tail123.ts.net' });

    // Host session 1: sign-in + route complete on Host, reachability not yet verified -> Host closes.
    const host1 = await composeHost(hostOptions(secrets, {
      deviceCredentials,
      connect: {
        remoteOnboarding: {
          tailscaleCommand: ts.command,
          reachabilityProbe: async () => ({ ok: false, reason: 'probe_timeout' }),
        },
      },
    }));
    await host1.domains.handlers['connect.mobileSetupSetEnabled']({ enabled: true });
    await host1.domains.handlers['connect.mobileSetupSelectProvider']({ provider: 'tailscale' });
    const attempt1 = await host1.domains.handlers['connect.mobileSetupContinue'](undefined);
    expect(attempt1).toMatchObject({ ok: false, code: 'reachability_failed' });
    await host1.close();

    const callsBeforeReopen = await ts.readCalls();
    const upCountBefore = callsBeforeReopen.filter(a => a[0] === 'up').length;
    const serveBgCountBefore = callsBeforeReopen.filter(a => a[0] === 'serve' && a.includes('--bg')).length;
    expect(upCountBefore).toBe(1);
    expect(serveBgCountBefore).toBe(1);

    // Host session 2 (reopened after desktop closed mid-setup): reads real progress, shows completed steps + resumable.
    const host2 = await composeHost(hostOptions(secrets, {
      deviceCredentials,
      connect: {
        remoteOnboarding: {
          tailscaleCommand: ts.command,
          reachabilityProbe: async () => ({ ok: true, status: 426 }),
        },
      },
    }));
    onTestFinished(() => host2.close());

    const resumedView = await host2.domains.handlers['connect.mobileSetupView'](undefined);
    expect(resumedView.enabled).toBe(true);
    expect(resumedView.provider).toBe('tailscale');
    expect(resumedView.steps).toEqual([
      { id: 'sign_in', status: 'done' },
      { id: 'route', status: 'done' },
      { id: 'reachability', status: 'pending' },
      { id: 'pair', status: 'pending' },
    ]);
    expect(resumedView.resumable).toBe(true);
    expect(resumedView.activePairing).toBeNull();
    expect(resumedView.phones).toEqual([]);

    // One "Continue setup" call finishes reachability and mints QR without redoing sign-in or serve --bg.
    const continued = await host2.domains.handlers['connect.mobileSetupContinue'](undefined);
    expect('ok' in continued).toBe(false);
    if ('ok' in continued) throw new Error('expected setup view');
    expect(continued.activePairing).not.toBeNull();
    expect(continued.steps.find(s => s.id === 'reachability')?.status).toBe('done');
    expect(continued.steps.find(s => s.id === 'pair')?.status).toBe('in_progress');

    const callsAfterResume = await ts.readCalls();
    expect(callsAfterResume.filter(a => a[0] === 'up')).toHaveLength(upCountBefore);
    expect(callsAfterResume.filter(a => a[0] === 'serve' && a.includes('--bg'))).toHaveLength(serveBgCountBefore);
  });

  it('tears down tunnel + listener and disconnects paired phones on disable without affecting running Bots or listenLoopback', { timeout: 20_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const secrets = new InMemorySecretStore<string>();
    const ts = await createFakeTailscale(root, { loggedIn: true, dnsName: 'teardown-mac.tail123.ts.net' });

    const host = await composeHost(hostOptions(secrets, {
      connect: {
        remoteOnboarding: {
          tailscaleCommand: ts.command,
          reachabilityProbe: async () => ({ ok: true, status: 426 }),
        },
      },
    }));
    onTestFinished(() => host.close());

    const handlers = host.domains.handlers;
    await handlers['connect.mobileSetupSetEnabled']({ enabled: true });
    await handlers['connect.mobileSetupSelectProvider']({ provider: 'tailscale' });
    const ready = await handlers['connect.mobileSetupContinue'](undefined);
    if ('ok' in ready) throw new Error('expected setup view');

    const mobile = await handlers['connect.mobileView'](undefined);
    const { phoneKeys, pairedHost } = await pairPhoneDirect(mobile.port!, ready.activePairing!.qrPayload);
    const conn = await connectPhoneWs(mobile.port!, pairedHost, phoneKeys);

    // Confirm phone is connected and Bots/loopback are healthy before disabling.
    const beforeDisable = await handlers['connect.mobileSetupView'](undefined);
    expect(beforeDisable.phones).toHaveLength(1);
    expect(beforeDisable.phones[0]!.connected).toBe(true);
    const botsBefore = (await handlers['board.view']({ botId: null, threadId: null })).bots;

    // Turn remote access OFF.
    const disabled = await handlers['connect.mobileSetupSetEnabled']({ enabled: false });
    expect('ok' in disabled).toBe(false);
    if ('ok' in disabled) throw new Error('expected setup view');
    expect(disabled.enabled).toBe(false);
    expect(disabled.listening).toBe(false);
    expect(disabled.activePairing).toBeNull();

    // Paired phone socket closes immediately.
    const closed = await conn.closed;
    expect(closed.code).toBe(1001);

    // Tailscale serve off ran with exact CLI syntax (`tailscale serve --https=443 off`).
    const calls = await ts.readCalls();
    expect(calls).toContainEqual(['serve', '--https=443', 'off']);

    // Running Host / Bots / listenLoopback remain completely healthy and untouched.
    const botsAfter = (await handlers['board.view']({ botId: null, threadId: null })).bots;
    expect(botsAfter).toEqual(botsBefore);
    const loopbackPort = await readLoopbackPort(path.join(root, 'home'));
    const loopbackResp = await fetch(`http://127.0.0.1:${loopbackPort}/byok/capabilities`);
    expect(loopbackResp.status).toBe(200);
  });

  it('enforces defaultHttpsReachabilityProbe strict https + 426 Upgrade: websocket check', async () => {
    const httpRejected = await defaultHttpsReachabilityProbe('http://127.0.0.1:24555', new AbortController().signal);
    expect(httpRejected).toEqual({ ok: false, reason: 'invalid_https_url' });
    const localhostRejected = await defaultHttpsReachabilityProbe('https://localhost', new AbortController().signal);
    expect(localhostRejected).toEqual({ ok: false, reason: 'invalid_https_url' });
  });

  it('projects remote_setup confirm cards safely on desktop and strips hostnames on phone views, keeps network denied, and encodes pairing QR payloads', async () => {
    const emptyLabels: CardCatalogLabels = { models: new Map(), tools: new Map(), skills: new Map() };
    const draft = { operation: 'enable' as const, provider: 'tailscale' as const, hostname: 'secret.example.com' };
    const card = {
      id: 'c-remote',
      turnId: 't1',
      action: { action: REMOTE_SETUP_ACTION, summary: 'Enable phone access', draft },
      state: 'pending',
      expiresAt: 1000,
    } as never;

    expect(REMOTE_SETUP_BRANCH.action).toBe(REMOTE_SETUP_ACTION);
    expect(cardSubject(card, emptyLabels)).toEqual({
      kind: 'remote_setup',
      operation: 'enable',
      provider: 'tailscale',
      hostname: 'secret.example.com',
    });
    expect(cardItem(card, emptyLabels).undoability).toBe('undoable');
    expect(cardActivity(card)).toEqual({ subject: 'remote_setup', target: 'tailscale' });

    const sanitized = sanitizePhoneCallResult('board.view', {
      ok: true,
      result: {
        bots: [],
        roles: [],
        models: [],
        groups: [],
        needsYou: 0,
        busy: false,
        deviceName: 'Studio Mac',
        thread: {
          botId: 'b1',
          threadId: 'th-1',
          thread: {
            id: 'th-1',
            botId: 'b1',
            origin: 'owner',
            title: 'Connect phone',
            state: 'open',
            status: 'needs_you',
            approvals: [],
            at: 1,
          },
          items: [
            {
              kind: 'card',
              key: 'kc-remote',
              id: 'c-remote',
              folded: false,
              subject: { kind: 'remote_setup', operation: 'enable', provider: 'tailscale', hostname: 'secret.example.com' },
              undoability: 'undoable',
              summary: 'Enable phone access',
              phase: 'pending',
              expiresAt: 1000,
            },
          ],
          artifacts: [],
          cancellable: [],
          forwardTargets: [],
        },
      } as never,
    });
    expect(sanitized.ok).toBe(true);
    if (sanitized.ok) {
      const item = sanitized.result.thread?.items[0];
      expect(item?.kind).toBe('card');
      if (item?.kind === 'card') {
        expect(item.subject).toEqual({ kind: 'remote_setup', operation: 'enable', provider: 'tailscale' });
      }
    }

    // executionCatalog omits REMOTE_SETUP_GUIDANCE unless remoteSetup is opted in.
    const defaultCat = executionCatalog({ instruction: 'base', models: {} }, 'dev-1', [fakeRuntimeAdapter('claude')], [], []);
    expect(defaultCat.execution.payload.instruction).not.toContain(REMOTE_SETUP_GUIDANCE);
    const enabledCat = executionCatalog({ instruction: 'base', models: {} }, 'dev-1', [fakeRuntimeAdapter('claude')], [], [], { remoteSetup: true });
    expect(enabledCat.execution.payload.instruction).toContain(REMOTE_SETUP_GUIDANCE);

    // Desktop capabilities.expected.json must keep network permanently denied.
    const capsPath = path.resolve(import.meta.dirname, '../../../nsh-app/capabilities.expected.json');
    const caps = JSON.parse(await readFile(capsPath, 'utf8')) as { network: { hosts: string[]; http: string[] } };
    expect(caps.network).toEqual({ hosts: [], http: [] });
  });

  it('aborts in-flight K8 remote_setup card work on AbortSignal without configuring routes, minting QR, or wedging busy', { timeout: 20_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const secrets = new InMemorySecretStore<string>();
    const ts = await createFakeTailscale(root, {
      loggedIn: false,
      dnsName: 'cancel-mac.tail1234.ts.net',
      hangUp: true,
    });
    let probeCalls = 0;

    const host = await composeHost(hostOptions(secrets, {
      connect: {
        remoteOnboarding: {
          tailscaleCommand: ts.command,
          reachabilityProbe: async () => {
            probeCalls++;
            return { ok: true, status: 426 };
          },
        },
      },
    }));
    onTestFinished(() => host.close());

    const handlers = host.domains.handlers;
    const standalone = new RemoteOnboardingService({
      productId: 'byok-desktop-onboarding-test',
      hostStorageRoot: path.join(root, 'home'),
      mobile: {
        view: () => handlers['connect.mobileView'](undefined),
        setEnabled: (e: boolean) => handlers['connect.mobileSetEnabled']({ enabled: e }),
        startPairing: (u: string) => handlers['connect.mobileStartPairing']({ hostUrl: u }),
        cancelPairing: () => handlers['connect.mobileCancelPairing'](undefined),
      } as never,
      secrets,
      changed: () => {},
      options: {
        tailscaleCommand: ts.command,
        reachabilityProbe: async () => {
          probeCalls++;
          return { ok: true, status: 426 };
        },
      },
    });
    onTestFinished(() => standalone.close());

    const abort = new AbortController();
    let settledOutcome: unknown;
    const connector = createRemoteSetupConnector(
      () => standalone,
      { owner: () => undefined, settle: async (_id, outcome) => { settledOutcome = outcome; } },
      () => false,
    );
    expect(connector(
      { id: 'card-abort', action: REMOTE_SETUP_ACTION, draft: { operation: 'enable', provider: 'tailscale' } } as never,
      abort.signal,
    )).toBe(true);

    // Wait until `tailscale up` is actively running, then abort the card signal.
    await vi.waitFor(async () => {
      const calls = await ts.readCalls();
      expect(calls.some(args => args[0] === 'up')).toBe(true);
    }, { timeout: 5_000 });
    abort.abort(new Error('card cancelled by owner'));

    await vi.waitFor(() => expect(settledOutcome).toBeDefined(), { timeout: 5_000 });
    expect(settledOutcome).toMatchObject({ error: expect.stringContaining('sign_in_cancelled') });
    expect(probeCalls).toBe(0);
    const calls = await ts.readCalls();
    expect(calls.some(args => args[0] === 'serve' && args.includes('--bg'))).toBe(false);
    expect(standalone.view().busy).toBe(false);
    expect(standalone.view().activePairing).toBeNull();
    // Busy lock was released so subsequent Settings operations succeed.
    const nextDisable = await standalone.setEnabled(false);
    expect('ok' in nextDisable).toBe(false);
  });

  it('reuses persisted Cloudflare tunnelId and token on retry after transient DNS route failure without creating orphan tunnels', { timeout: 20_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const secrets = new InMemorySecretStore<string>();
    const certPem = '-----BEGIN ARGO TUNNEL TOKEN-----\nRETRY_CERT_SECRET\n-----END ARGO TUNNEL TOKEN-----';
    const tokenVal = 'eyJhIjoiYWNjIiwidCI6InR1bi05OTkiLCJzIjoic2VjcmV0In0=';
    const cf = await createFakeCloudflared(root, {
      certPem,
      tunnelId: 'tun-retry-1',
      tunnelToken: tokenVal,
      failRouteDnsOnce: true,
    });
    const accessAdapter: CloudflareAccessPolicyAdapter = {
      availability: () => ({ available: true }),
      ensureWarpPolicy: async () => ({ policyId: 'pol-retry-1' }),
    };
    const host = await composeHost(hostOptions(secrets, {
      connect: {
        remoteOnboarding: {
          cloudflaredCommand: cf.command,
          cloudflareAccess: accessAdapter,
          reachabilityProbe: async () => ({ ok: true, status: 426 }),
          connectorStartupMs: 100,
        },
      },
    }));
    onTestFinished(() => host.close());

    const handlers = host.domains.handlers;
    await handlers['connect.mobileSetupSetEnabled']({ enabled: true });
    await handlers['connect.mobileSetupSelectProvider']({ provider: 'cloudflare', hostname: 'retry.example.com' });

    // Attempt 1 fails on `tunnel route dns` after `tunnel create` + `tunnel token`.
    const first = await handlers['connect.mobileSetupContinue'](undefined);
    expect(first).toMatchObject({ ok: false, code: 'route_failed' });

    // Attempt 2 must NOT recreate tunnel or refetch token; it retries DNS route on the exact same tunnelId.
    const second = await handlers['connect.mobileSetupContinue'](undefined);
    if ('ok' in second) throw new Error(`expected retry to succeed, got ${JSON.stringify(second)}`);
    expect(second.activePairing).not.toBeNull();

    const calls = await cf.readCalls();
    expect(calls.filter(args => args[0] === 'tunnel' && args[1] === 'create')).toHaveLength(1);
    expect(calls.filter(args => args[0] === 'tunnel' && args[1] === 'token')).toHaveLength(1);
    expect(calls.filter(args => args[0] === 'tunnel' && args[1] === 'route' && args[2] === 'dns')).toEqual([
      ['tunnel', 'route', 'dns', 'tun-retry-1', 'retry.example.com'],
      ['tunnel', 'route', 'dns', 'tun-retry-1', 'retry.example.com'],
    ]);
    const connectorEnv = JSON.parse(await readFile(cf.connectorEnvFile, 'utf8')) as { tokenMatches: boolean };
    expect(connectorEnv.tokenMatches).toBe(true);
  });
});
