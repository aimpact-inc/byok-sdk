/** Hosts of `openEmbeddedHost` for a test, and devices that talk to them. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type RunId, type TenantId, installationId, runId } from '@byok-sdk/kernel';
import { type Envelope, type HarnessInfo, type MessagesSendResponse, type PairResponse, VERSION, createEnvelope } from '@byok-sdk/wire';
import { type EmbeddedHost, type EmbeddedHostOptions, openEmbeddedHost } from '../embedded.js';
import type { Work } from '../runs/work.js';
import { type DeviceKeys, type PairedDevice, TEST_HARNESSES, createDeviceKeys, offerPayload } from './cloud/support/harness';

export const DAY = 86_400_000;
export const PRODUCT = 'embedded-test';

const hosts: EmbeddedHost[] = [];
const directories: string[] = [];

/** A path for the file of a Host. {@link closeHosts} removes it. */
export function hostFile(): string {
  const directory = mkdtempSync(join(tmpdir(), 'byok-host-'));
  directories.push(directory);
  return join(directory, 'host.sqlite');
}

/** Opens a Host whose first round of the timer is over, so a test can move the clock. */
export async function openHost(options: Partial<EmbeddedHostOptions> = {}): Promise<EmbeddedHost> {
  const host = await openEmbeddedHost({ productId: PRODUCT, path: ':memory:', keepMs: BigInt(7 * DAY), longPollHoldMs: 20, ...options });
  hosts.push(host);
  await host.maintain();
  return host;
}

export async function closeHosts(): Promise<void> {
  for (const host of hosts.splice(0)) await host.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
}

const post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});

export function request(host: EmbeddedHost, path: string, init?: RequestInit): Promise<Response> {
  return host.fetch(new Request(new URL(path, 'http://host.test'), init));
}

export const postJson = (host: EmbeddedHost, path: string, body: unknown, headers?: Record<string, string>): Promise<Response> =>
  request(host, path, post(body, headers));

/** A device that paired and did not say anything yet. */
export async function pair(host: EmbeddedHost, code?: string): Promise<PairedDevice> {
  const keys: DeviceKeys = createDeviceKeys();
  const response = await postJson(host, '/byok/pair', {
    pairingCode: code ?? (await host.createPairingCode()).code, deviceName: 'device', devicePublicKey: keys.publicKeyBase64Url, expectedDeviceDigest: null,
  });
  if (response.status !== 200) throw new Error(`pairing failed: HTTP ${response.status}`);
  const { deviceId, accessToken, tenantId } = await response.json() as PairResponse;
  return { tenant: tenantId as TenantId, deviceId, accessToken, keys, authorization: { authorization: `Bearer ${accessToken}` } };
}

export const hello = (
  { deviceId }: PairedDevice,
  productId: string,
  capabilities: readonly string[] = ['agent-home-contract'],
  harnesses: readonly HarnessInfo[] = TEST_HARNESSES,
): Envelope => createEnvelope('conn.hello', {
  protocolVersions: [VERSION], capabilities: [...capabilities], deviceId, productId, harnesses: [...harnesses],
});

export const send = (host: EmbeddedHost, device: PairedDevice, ...messages: readonly unknown[]): Promise<Response> =>
  postJson(host, '/byok/messages', { messages }, device.authorization);

/** The outcome of each message, with its reason. */
export async function say(host: EmbeddedHost, device: PairedDevice, ...messages: readonly unknown[]): Promise<readonly string[]> {
  const response = await send(host, device, ...messages);
  if (response.status !== 200) throw new Error(`the messages failed: HTTP ${response.status}`);
  const { outcomes } = await response.json() as MessagesSendResponse;
  return outcomes!.map(({ outcome, reason }) => (reason === undefined ? outcome : `${outcome}: ${reason}`));
}

/** A paired device that said what it can do. */
export async function connect(host: EmbeddedHost, capabilities?: readonly string[], harnesses?: readonly HarnessInfo[]): Promise<PairedDevice> {
  const device = await pair(host);
  const { productId } = (await host.app.listDevices(host.tenant)).find(({ deviceId }) => deviceId === device.deviceId)!;
  const [outcome] = await say(host, device, hello(device, productId, capabilities, harnesses));
  if (outcome !== 'accepted') throw new Error(`the hello was ${outcome}`);
  return device;
}

export const poll = (host: EmbeddedHost, device: PairedDevice, cursor = 0): Promise<Response> =>
  request(host, `/byok/events?cursor=${cursor}`, { headers: device.authorization });

export async function eventsAfter(host: EmbeddedHost, device: PairedDevice, cursor = 0): Promise<readonly Envelope[]> {
  const response = await poll(host, device, cursor);
  if (response.status !== 200) throw new Error(`the poll failed: HTTP ${response.status}`);
  return (await response.json() as { events: Envelope[] }).events;
}

/** Gives the device a run whose first attempt is `<run>.1`, the task id that it sees. */
export async function submit(host: EmbeddedHost, device: PairedDevice, run: string, work: Partial<Work> = {}): Promise<string> {
  await host.runs.submit(host.tenant, workFor(device, run, work), BigInt(Date.now()));
  return `${run}.1`;
}

export const workFor = (device: PairedDevice, run: string, work: Partial<Work> = {}): Work => ({
  run: runId(run) as RunId, installation: installationId(device.deviceId), offer: offerPayload(), home: { access: 'writer' },
  wait: BigInt(DAY), retry: { delays: [], failures: false }, ...work,
});
