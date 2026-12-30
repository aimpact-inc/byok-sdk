/**
 * Deterministic Host/Custody setup and HTTPS reachability probe controller for guided mobile
 * remote-access onboarding (#3093, ADR-0079 D1-D3).
 *
 * Security invariants enforced here:
 * - Tunnels target strictly `http://127.0.0.1:<remote-port>`, never `listenLoopback` or `inbound-mcp`.
 * - Cloudflare checks Access/WARP policy capability BEFORE any side effect (login, tunnel, DNS, probe, QR).
 * - Provider/tunnel credentials live strictly in `platformSecretStore`, never in `HostStore`,
 *   `onboarding.json`, logs, `DaemonRecord`, or Agent tool/card payloads.
 * - Pairing QR is never minted or revealed until HTTPS reachability is verified for the live
 *   `(hostUrl, remotePort)` pair.
 * - Turning remote access off tears down the tunnel/serve route and remote listener and disconnects
 *   paired phones without interrupting running Bots or `listenLoopback`.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ActionDefinition, Call, Outcome } from '@byok-sdk/host/extensions';
import type { KeyStore } from '@byok-sdk/platform';
import { z } from 'zod';
import { parseHostExternalUrl } from '../external-url.ts';
import { notDone } from '../bots/action-registry.ts';
import type { ActionGroupFactory } from '../bots/contract.ts';
import type { CardFailureCode } from '../conversation/card-types.ts';
import { failureText } from '../conversation/cards.ts';
import { inboundMcpPortFile } from './endpoint.ts';
import { remoteOnboardingFile, remoteTunnelSecretName } from './mobile-custody.ts';
import { MOBILE_REMOTE_WS_PATH } from './mobile-listener.ts';
import type { MobileRemoteService } from './mobile-remote.ts';
import {
  MOBILE_REMOTE_PROVIDERS,
  REMOTE_SETUP_ACTION,
  REMOTE_SETUP_GUIDANCE,
  REMOTE_SETUP_OPERATIONS,
  REMOTE_SIGN_IN_ORIGINS,
  type MobileRemoteAgentStatus,
  type MobileRemoteProvider,
  type MobileRemoteSetupView,
  type MobileRemoteSignInView,
  type RemoteOnboardingErrorCode,
  type RemoteOnboardingStepId,
  type RemoteOnboardingStepStatus,
  type RemoteOnboardingStepView,
  type RemoteSetupDraft,
} from './remote-onboarding-guidance.ts';
import type { MobileRemoteChange, MobileRemoteView } from './types.ts';

const CLI_STATUS_TIMEOUT_MS = 10_000;
const CLI_ACTION_TIMEOUT_MS = 60_000;
const CLI_LOGIN_TIMEOUT_MS = 180_000;
const CLI_MAX_BUFFER_BYTES = 256 * 1024;
const PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_CONNECTOR_STARTUP_MS = 250;

export interface RemoteCliCommand {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

export type CloudflareAccessAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly code: 'cloudflare_access_unavailable'; readonly reason: string };

/**
 * Host port for applying a Cloudflare Access policy requiring enrolled Cloudflare One Agent (WARP)
 * device identity on a Cloudflare Tunnel public hostname (ADR-0079 D1(a)).
 */
export interface CloudflareAccessPolicyAdapter {
  availability(): CloudflareAccessAvailability;
  ensureWarpPolicy(
    input: { readonly hostname: string; readonly tunnelId: string },
    signal: AbortSignal,
  ): Promise<{ readonly policyId: string }>;
}

/** Fail-closed default adapter: refuses Cloudflare setup before any login, tunnel, DNS, probe, or QR side effect. */
export const UNAVAILABLE_CLOUDFLARE_ACCESS_ADAPTER: CloudflareAccessPolicyAdapter = {
  availability: () => ({
    available: false,
    code: 'cloudflare_access_unavailable',
    reason: 'Cloudflare Access WARP device policy setup is not available in this build',
  }),
  ensureWarpPolicy: async () => {
    throw new RemoteOnboardingError(
      'cloudflare_access_unavailable',
      'Cloudflare Access WARP device policy setup is not available in this build',
    );
  },
};

export type HttpsReachabilityProbeResult =
  | { readonly ok: true; readonly status: number }
  | { readonly ok: false; readonly reason: string };

export type HttpsReachabilityProbe = (
  hostUrl: string,
  signal: AbortSignal,
) => Promise<HttpsReachabilityProbeResult>;

export interface RemoteOnboardingLogEntry {
  readonly kind: 'remote_onboarding';
  readonly at: number;
  readonly event:
    | 'provider_selected'
    | 'step_started'
    | 'step_completed'
    | 'step_failed'
    | 'probe_passed'
    | 'probe_failed'
    | 'pairing_minted'
    | 'teardown_failed'
    | 'disabled';
  readonly provider: MobileRemoteProvider | null;
  readonly step?: RemoteOnboardingStepId;
  readonly code?: RemoteOnboardingErrorCode;
}

export interface RemoteOnboardingOptions {
  readonly tailscaleCommand?: RemoteCliCommand;
  readonly cloudflaredCommand?: RemoteCliCommand;
  readonly cloudflareAccess?: CloudflareAccessPolicyAdapter;
  readonly reachabilityProbe?: HttpsReachabilityProbe;
  readonly forbiddenPorts?: () => readonly number[];
  readonly connectorStartupMs?: number;
  readonly onLog?: (entry: RemoteOnboardingLogEntry) => void;
  readonly now?: () => number;
}

export interface RemoteOnboardingServiceDeps {
  readonly productId: string;
  readonly hostStorageRoot: string;
  readonly mobile: MobileRemoteService;
  readonly secrets: Pick<KeyStore<string>, 'read' | 'write' | 'delete'>;
  readonly changed: () => void;
  readonly shutdownSignal?: AbortSignal;
  readonly loopbackPort?: () => number | null;
  readonly options?: RemoteOnboardingOptions;
}

export class RemoteOnboardingError extends Error {
  readonly code: RemoteOnboardingErrorCode;
  constructor(code: RemoteOnboardingErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RemoteOnboardingError';
    this.code = code;
  }
}

interface PersistedOnboardingState {
  readonly version: 1;
  readonly provider: MobileRemoteProvider | null;
  readonly hostname: string | null;
  readonly hostUrl: string | null;
  readonly tunnelId: string | null;
  readonly tunnelName: string | null;
  readonly policyId: string | null;
  readonly verifiedHostUrl: string | null;
  readonly verifiedRemotePort: number | null;
  readonly verifiedAt: number | null;
}

const PersistedOnboardingSchema = z.strictObject({
  version: z.literal(1),
  provider: z.enum(MOBILE_REMOTE_PROVIDERS).nullable(),
  hostname: z.string().min(1).max(253).nullable(),
  hostUrl: z.string().min(1).max(1024).nullable(),
  tunnelId: z.string().min(1).max(128).nullable(),
  tunnelName: z.string().min(1).max(128).nullable(),
  policyId: z.string().min(1).max(128).nullable(),
  verifiedHostUrl: z.string().min(1).max(1024).nullable(),
  verifiedRemotePort: z.number().int().min(1).max(65535).nullable(),
  verifiedAt: z.number().int().nonnegative().nullable(),
});

const EMPTY_PERSISTED: PersistedOnboardingState = {
  version: 1,
  provider: null,
  hostname: null,
  hostUrl: null,
  tunnelId: null,
  tunnelName: null,
  policyId: null,
  verifiedHostUrl: null,
  verifiedRemotePort: null,
  verifiedAt: null,
};

interface CliOutput {
  readonly ok: boolean;
  readonly code: number | null;
  readonly errnoCode?: string;
  readonly stdout: string;
  readonly stderr: string;
}

interface ManagedConnector {
  readonly port: number;
  readonly child: ChildProcess;
  running: boolean;
  stop(): Promise<void>;
}

const ANSI_ESCAPE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const URL_IN_LINE = /https:\/\/[^\s"'<>()]+/g;
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g;
const JWT_LIKE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\b/g;
// Cloudflared tunnel tokens are base64-encoded JSON objects (starting with `eyJ` without dots).
const BASE64_JSON_TOKEN = /\beyJ[A-Za-z0-9+/_-]{24,}={0,2}\b/g;
const PAIRING_URI = /byok-remote:\/\/[^\s"'<>]+/g;
const SECRET_PARAM = /([?&](?:p|token|secret|key|auth|code)=)[^&\s"'<>]+/gi;
const BEARER_HEADER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;

// KeyStore forbids newline/control characters across OS keychains; store multi-line PEM as canonical single-line base64.
function encodePemForSecretStore(pem: string): string {
  return Buffer.from(pem, 'utf8').toString('base64');
}

function decodePemFromSecretStore(encoded: string | undefined): string | null {
  if (typeof encoded !== 'string' || encoded.length === 0 || encoded.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) return null;
  const text = bytes.toString('utf8');
  return text.length > 0 ? text : null;
}

/** Strips tokens, PEM blocks, pairing URIs, and known secret values before text can reach errors or logs. */
export function scrubOnboardingSecrets(text: string, knownSecrets: readonly string[] = []): string {
  let out = text.replace(ANSI_ESCAPE, '');
  for (const secret of knownSecrets) {
    if (secret.length >= 6) out = out.split(secret).join('[REDACTED]');
  }
  out = out
    .replace(PEM_BLOCK, '[REDACTED_CERT]')
    .replace(PAIRING_URI, '[REDACTED_PAIRING_URI]')
    .replace(JWT_LIKE, '[REDACTED_TOKEN]')
    .replace(BASE64_JSON_TOKEN, '[REDACTED_TOKEN]')
    .replace(BEARER_HEADER, 'Bearer [REDACTED]')
    .replace(SECRET_PARAM, '$1[REDACTED]');
  return out;
}

function isIpLiteral(hostname: string): boolean {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return true;
  return hostname.includes(':') || hostname.startsWith('[');
}

/** Validates a public/tailnet DNS hostname (rejects IPs, localhost, whitespace, and malformed labels). */
export function normalizeTunnelHostname(raw: string): string | null {
  const trimmed = raw.trim().replace(/\.+$/u, '').toLowerCase();
  if (trimmed.length < 3 || trimmed.length > 253 || !trimmed.includes('.') || isIpLiteral(trimmed)) return null;
  if (trimmed === 'localhost' || trimmed.endsWith('.localhost') || trimmed.endsWith('.local')) return null;
  const labels = trimmed.split('.');
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return null;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return null;
  }
  return trimmed;
}

function normalizeRemoteHttpsUrl(raw: string): string | null {
  if (raw.length === 0 || raw.length > 1024 || /[\u0000-\u001f\u007f\s]/u.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    return null;
  }
  const hostname = normalizeTunnelHostname(parsed.hostname);
  if (hostname === null) return null;
  const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/u, '');
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Enforces ADR-0079 D2: tunnels may forward ONLY to `http://127.0.0.1:<remote-port>` and must fail closed
 * on `listenLoopback`, `inbound-mcp`, any non-loopback host, or any port other than the live remote port.
 */
export function assertSafeRemoteTarget(input: {
  readonly targetUrl: string;
  readonly remotePort: number;
  readonly forbiddenPorts: readonly number[];
}): { readonly port: number; readonly url: string } {
  if (!Number.isInteger(input.remotePort) || input.remotePort < 1 || input.remotePort > 65535) {
    throw new RemoteOnboardingError('remote_disabled', 'Remote listener is not active');
  }
  if (input.forbiddenPorts.includes(input.remotePort)) {
    throw new RemoteOnboardingError(
      'forbidden_target_port',
      'Refused tunnel target: remote listener port conflicts with a forbidden local port',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(input.targetUrl);
  } catch {
    throw new RemoteOnboardingError('forbidden_target_port', 'Refused tunnel target: invalid loopback URL');
  }
  if (
    parsed.protocol !== 'http:'
    || parsed.hostname !== '127.0.0.1'
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.search !== ''
    || parsed.hash !== ''
    || (parsed.pathname !== '' && parsed.pathname !== '/')
  ) {
    throw new RemoteOnboardingError('forbidden_target_port', 'Refused tunnel target: must be http://127.0.0.1:<remote-port>');
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RemoteOnboardingError('forbidden_target_port', 'Refused tunnel target: missing or invalid port');
  }
  if (input.forbiddenPorts.includes(port)) {
    throw new RemoteOnboardingError(
      'forbidden_target_port',
      'Refused tunnel target: tunnels must never target the Host loopback or MCP port',
    );
  }
  if (port !== input.remotePort) {
    throw new RemoteOnboardingError(
      'forbidden_target_port',
      'Refused tunnel target: tunnels may target only the active remote listener port',
    );
  }
  return { port, url: `http://127.0.0.1:${port}` };
}

/**
 * Default HTTPS reachability probe: sends a non-upgraded `GET <hostUrl>/remote/v1/ws` with
 * `redirect: 'error'` and accepts only `426` + `Upgrade: websocket` from `mobile-listener.ts`.
 */
export async function defaultHttpsReachabilityProbe(
  hostUrl: string,
  signal: AbortSignal,
): Promise<HttpsReachabilityProbeResult> {
  const normalized = normalizeRemoteHttpsUrl(hostUrl);
  if (normalized === null) {
    return { ok: false, reason: 'invalid_https_url' };
  }
  const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
  try {
    const response = await fetch(`${normalized}${MOBILE_REMOTE_WS_PATH}`, {
      method: 'GET',
      redirect: 'error',
      headers: { 'Cache-Control': 'no-store' },
      signal: probeSignal,
    });
    const upgrade = response.headers.get('upgrade')?.toLowerCase() ?? '';
    await response.body?.cancel().catch(() => {});
    if (response.status === 426 && upgrade === 'websocket') {
      return { ok: true, status: response.status };
    }
    return { ok: false, reason: `unexpected_http_status_${response.status}` };
  } catch (error) {
    if (signal.aborted) return { ok: false, reason: 'probe_cancelled' };
    if (error instanceof Error && error.name === 'TimeoutError') return { ok: false, reason: 'probe_timeout' };
    return { ok: false, reason: 'probe_network_error' };
  }
}

async function readPortFileIfPresent(file: string): Promise<number | null> {
  try {
    const raw = (await readFile(file, 'utf8')).trim();
    if (!/^\d+$/.test(raw)) return null;
    const port = Number(raw);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

function runCli(
  spec: RemoteCliCommand,
  args: readonly string[],
  options: {
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
    readonly extraEnv?: NodeJS.ProcessEnv;
    readonly onLine?: (line: string) => void;
  },
): Promise<CliOutput> {
  const combined = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]);
  const fullArgs = [...(spec.args ?? []), ...args];
  const env: NodeJS.ProcessEnv = { ...process.env, ...spec.env, ...options.extraEnv };

  return new Promise((resolve, reject) => {
    let result: CliOutput = { ok: false, code: null, stdout: '', stderr: '' };
    const child = execFile(
      spec.command,
      fullArgs,
      {
        env,
        signal: combined,
        windowsHide: true,
        maxBuffer: CLI_MAX_BUFFER_BYTES,
      },
      (error, stdout, stderr) => {
        const err = error as (NodeJS.ErrnoException & { code?: number | string }) | null;
        result = {
          ok: err === null,
          code: typeof err?.code === 'number' ? err.code : err === null ? 0 : null,
          ...(typeof err?.code === 'string' ? { errnoCode: err.code } : {}),
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        };
      },
    );
    const wireLines = (stream: NodeJS.ReadableStream | null) => {
      if (!stream || !options.onLine) return;
      let pending = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        pending += chunk;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? '';
        for (const line of lines) options.onLine!(line.replace(ANSI_ESCAPE, '').trim());
      });
      stream.on('end', () => {
        if (pending.trim().length > 0) options.onLine!(pending.replace(ANSI_ESCAPE, '').trim());
      });
    };
    wireLines(child.stdout);
    wireLines(child.stderr);
    child.once('error', (error: NodeJS.ErrnoException) => {
      result = {
        ok: false,
        code: null,
        ...(typeof error.code === 'string' ? { errnoCode: error.code } : {}),
        stdout: result.stdout,
        stderr: result.stderr,
      };
    });
    // Wait for child close even on abort so the CLI stops writing login/config state before Host continues.
    child.once('close', () => {
      if (options.signal.aborted) {
        reject(options.signal.reason ?? new Error('aborted'));
        return;
      }
      resolve(result);
    });
    child.stdin?.end();
  });
}

async function startManagedConnector(
  spec: RemoteCliCommand,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  port: number,
  startupWaitMs: number,
  signal: AbortSignal,
): Promise<ManagedConnector> {
  signal.throwIfAborted();
  const child = spawn(spec.command, [...(spec.args ?? []), ...args], {
    env: { ...process.env, ...spec.env, ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });

  let exited = false;
  let exitCode: number | null = null;
  let spawnErrno: string | undefined;
  let stderrTail = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-1024);
  });

  const closed = new Promise<void>(resolve => {
    child.once('error', (err: NodeJS.ErrnoException) => {
      spawnErrno = err.code;
      exited = true;
      resolve();
    });
    child.once('close', code => {
      exited = true;
      exitCode = code;
      resolve();
    });
  });

  const stop = async (): Promise<void> => {
    if (exited) return;
    child.kill('SIGTERM');
    const forceTimer = setTimeout(() => {
      if (!exited) child.kill('SIGKILL');
    }, 2_000);
    forceTimer.unref();
    try {
      await closed;
    } finally {
      clearTimeout(forceTimer);
    }
  };

  const connector: ManagedConnector = {
    port,
    child,
    running: true,
    stop,
  };
  void closed.then(() => {
    connector.running = false;
  });

  await new Promise<void>(resolve => {
    const timer = setTimeout(resolve, startupWaitMs);
    timer.unref();
    void closed.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });

  if (signal.aborted) {
    await stop();
    throw signal.reason ?? new Error('aborted');
  }
  if (exited) {
    if (spawnErrno === 'ENOENT') {
      throw new RemoteOnboardingError('cli_missing', 'cloudflared executable was not found');
    }
    const clean = scrubOnboardingSecrets(stderrTail);
    throw new RemoteOnboardingError(
      'route_failed',
      `Tunnel connector exited early (code ${exitCode ?? 'unknown'})${clean ? `: ${clean.slice(0, 120)}` : ''}`,
    );
  }
  return connector;
}

function extractAllowedSignInUrl(line: string, provider: MobileRemoteProvider): string | null {
  const matches = line.match(URL_IN_LINE);
  if (!matches) return null;
  const origins = REMOTE_SIGN_IN_ORIGINS[provider];
  for (const candidate of matches) {
    const cleaned = candidate.replace(/[.,;!?]+$/u, '');
    const allowed = parseHostExternalUrl(cleaned, origins);
    if (allowed !== null) return allowed;
  }
  return null;
}

interface TailscaleLiveStatus {
  readonly backendState: string;
  readonly dnsName: string | null;
  readonly authUrl: string | null;
}

function parseTailscaleStatusJson(stdout: string): TailscaleLiveStatus | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const backendState = typeof obj.BackendState === 'string' ? obj.BackendState : 'Unknown';
  const selfObj = typeof obj.Self === 'object' && obj.Self !== null && !Array.isArray(obj.Self)
    ? (obj.Self as Record<string, unknown>)
    : null;
  const rawDns = typeof selfObj?.DNSName === 'string' ? selfObj.DNSName : null;
  const dnsName = rawDns === null ? null : normalizeTunnelHostname(rawDns);
  const rawAuth = typeof obj.AuthURL === 'string' && obj.AuthURL.length > 0 ? obj.AuthURL : null;
  const authUrl = rawAuth === null ? null : parseHostExternalUrl(rawAuth, REMOTE_SIGN_IN_ORIGINS.tailscale);
  return { backendState, dnsName, authUrl };
}

function tailscaleServeMatchesTarget(stdout: string, dnsName: string, expectedTargetUrl: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
  const web = (parsed as Record<string, unknown>).Web;
  if (typeof web !== 'object' || web === null || Array.isArray(web)) return false;
  const targetKey = `${dnsName.toLowerCase()}:443`;
  for (const [hostPort, entry] of Object.entries(web as Record<string, unknown>)) {
    if (hostPort.toLowerCase() !== targetKey) continue;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const handlers = (entry as Record<string, unknown>).Handlers;
    if (typeof handlers !== 'object' || handlers === null || Array.isArray(handlers)) continue;
    const root = (handlers as Record<string, unknown>)['/'];
    if (typeof root !== 'object' || root === null || Array.isArray(root)) continue;
    const proxy = (root as Record<string, unknown>).Proxy;
    if (typeof proxy === 'string' && proxy.replace(/\/+$/u, '') === expectedTargetUrl) {
      return true;
    }
  }
  return false;
}

/** Projects a desktop `MobileRemoteSetupView` into a strictly non-secret Agent view. */
export function toAgentRemoteSetupView(view: MobileRemoteSetupView): MobileRemoteAgentStatus {
  const reachabilityStep = view.steps.find(step => step.id === 'reachability');
  return {
    enabled: view.enabled,
    listening: view.listening,
    provider: view.provider,
    providers: view.providers,
    hostUrl: view.hostUrl,
    steps: view.steps,
    nextStep: view.nextStep,
    resumable: view.resumable,
    reachable: reachabilityStep?.status === 'done',
    pairingActive: view.activePairing !== null,
    pairedPhoneCount: view.phones.length,
    lastErrorCode: view.lastError?.code ?? null,
  };
}

/** The draft takes no port and no secret. */
export const REMOTE_SETUP: ActionDefinition = {
  about: {
    name: REMOTE_SETUP_ACTION,
    description: 'Lets the phone of the owner reach this computer. "enable" turns it on and sets it up with a provider, "continue" goes on with the setup, "probe" checks the connection, and "disable" turns it off.',
    inputSchema: JSON.stringify({
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: [...REMOTE_SETUP_OPERATIONS] },
        provider: { type: 'string', enum: [...MOBILE_REMOTE_PROVIDERS] },
        hostname: { type: 'string', minLength: 1, maxLength: 253 },
      },
    }),
  },
  connector: null,
  repeatable: false,
  limitMs: 120_000,
};

export interface RemoteSetupAgentTools {
  readonly status: () => Promise<MobileRemoteAgentStatus>;
  readonly checkReachability: () => Promise<MobileRemoteAgentStatus>;
}

/** Non-secret Agent tool facade: never exposes `qrPayload`, `pairingSecret`, local ports, or provider credentials. */
export function createRemoteSetupAgentTools(onboarding: RemoteOnboardingService): RemoteSetupAgentTools {
  return {
    status: async () => toAgentRemoteSetupView(await onboarding.reconcileAndView()),
    checkReachability: async () => {
      const result = await onboarding.probeReachability();
      if (isRefusal(result)) {
        return toAgentRemoteSetupView(onboarding.view());
      }
      return toAgentRemoteSetupView(result);
    },
  };
}

function isRefusal<T>(value: MobileRemoteChange<T>): value is Extract<MobileRemoteChange<T>, { readonly ok: false }> {
  return typeof value === 'object' && value !== null && 'ok' in value && (value as { ok?: unknown }).ok === false;
}

export interface RemoteSetupDeps {
  /** `undefined` while the phone access is not there, for example before the Host is up. */
  readonly onboarding: () => RemoteOnboardingService | undefined;
}

/** A Bot proposes a step of the remote access. Its receipt is a {@link MobileRemoteAgentStatus}, which has no secret. */
export const remoteSetupActions: ActionGroupFactory<RemoteSetupDeps> = ({ onboarding }) => {
  const check = (input: string): string | null => {
    const service = onboarding();
    return service === undefined ? 'Remote access is not ready on this computer yet. Try again later.' : service.refusalOf(JSON.parse(input) as RemoteSetupDraft)?.message ?? null;
  };
  const guarded = async (work: () => Promise<Outcome>): Promise<Outcome> => {
    try {
      return await work();
    } catch (error) {
      return { kind: 'unknown', why: failureText('the setup of the remote access failed', error) };
    }
  };
  return {
    actions: [{
      definition: REMOTE_SETUP,
      check,
      run: ({ input, signal }: Call) => guarded(async () => {
        const service = onboarding();
        if (service === undefined) return notDone('remote_not_ready', 'Remote access is not ready on this computer yet.');
        return service.runAgentOperation(JSON.parse(input) as RemoteSetupDraft, signal);
      }),
      find: ({ input, signal }: Call) => guarded(async () => {
        const service = onboarding();
        return service === undefined
          ? { kind: 'unknown', why: 'remote access is not ready yet' }
          : service.findAgentOperation(JSON.parse(input) as RemoteSetupDraft, signal);
      }),
    }],
    offer: () => onboarding() === undefined ? { names: [], draftChoices: {} } : { names: [REMOTE_SETUP_ACTION], draftChoices: {} },
    face: ({ proposal }) => {
      if (proposal.kind !== 'action' || proposal.action.name !== REMOTE_SETUP_ACTION) return null;
      const { operation, provider, hostname } = JSON.parse(proposal.draft) as RemoteSetupDraft;
      return {
        subject: { kind: 'remote_setup', operation, ...(provider === undefined ? {} : { provider }), ...(hostname === undefined ? {} : { hostname }) },
        undoability: 'undoable',
      };
    },
    guidance: REMOTE_SETUP_GUIDANCE,
  };
};

interface Refused {
  readonly code: CardFailureCode;
  readonly message: string;
}
/** What a Bot and the owner read about a refusal. The words of the listener can name a file. */
const wordsOf = ({ code, message }: Refused): string => code.startsWith('mobile_') ? 'Remote access does not work on this computer now' : message;

export class RemoteOnboardingService {
  readonly #deps: RemoteOnboardingServiceDeps;
  readonly #tailscale: RemoteCliCommand;
  readonly #cloudflared: RemoteCliCommand;
  readonly #cloudflareAccess: CloudflareAccessPolicyAdapter;
  readonly #probe: HttpsReachabilityProbe;
  readonly #now: () => number;
  readonly #connectorStartupMs: number;

  #persisted: PersistedOnboardingState = EMPTY_PERSISTED;
  #loaded = false;
  #busy = false;
  #activeStep: RemoteOnboardingStepId | null = null;
  #signIn: MobileRemoteSignInView | null = null;
  #signInAbort: AbortController | null = null;
  #liveSignInDone = false;
  #liveRouteDone = false;
  #connector: ManagedConnector | undefined;
  #lastError: { readonly code: RemoteOnboardingErrorCode; readonly message: string } | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #closed = false;

  constructor(deps: RemoteOnboardingServiceDeps) {
    this.#deps = deps;
    this.#tailscale = deps.options?.tailscaleCommand ?? { command: 'tailscale' };
    this.#cloudflared = deps.options?.cloudflaredCommand ?? { command: 'cloudflared' };
    this.#cloudflareAccess = deps.options?.cloudflareAccess ?? UNAVAILABLE_CLOUDFLARE_ACCESS_ADAPTER;
    this.#probe = deps.options?.reachabilityProbe ?? defaultHttpsReachabilityProbe;
    this.#now = deps.options?.now ?? Date.now;
    this.#connectorStartupMs = deps.options?.connectorStartupMs ?? DEFAULT_CONNECTOR_STARTUP_MS;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#signInAbort?.abort(new Error('Host shutting down'));
    this.#signInAbort = null;
    this.#signIn = null;
    await this.#queue;
    await this.#stopConnector();
  }

  view(): MobileRemoteSetupView {
    return this.#buildView(this.#deps.mobile.view());
  }

  /** Reconciles persisted onboarding metadata against real Host & provider state, then returns the view. */
  async reconcileAndView(): Promise<MobileRemoteSetupView> {
    if (this.#busy) {
      return this.view();
    }
    const work = this.#queue.then(async () => {
      if (this.#closed) return this.view();
      await this.#loadPersisted();
      await this.#reconcileLiveState(this.#opSignal());
      return this.view();
    });
    this.#queue = work.then(() => {}, () => {});
    return work;
  }

  /** Tears down tunnel state when `connect.mobileSetEnabled({ enabled: false })` disables the listener directly. */
  async teardownBeforeMobileDisable(previousPort: number | null): Promise<void> {
    this.#signInAbort?.abort(new RemoteOnboardingError('sign_in_cancelled', 'Remote access turned off'));
    const work = this.#queue.then(async () => {
      if (this.#closed) return;
      await this.#loadPersisted();
      await this.#teardownTunnel(previousPort, this.#opSignal());
      this.#clearVerification();
      this.#liveRouteDone = false;
      this.#lastError = null;
      await this.#savePersisted();
      this.#log({ event: 'disabled', provider: this.#persisted.provider });
    });
    this.#queue = work.then(() => {}, () => {});
    await work;
  }

  /** Turns remote access on or off, tearing down tunnels and disconnecting phones cleanly when turning off. */
  async setEnabled(enabled: boolean, callerSignal?: AbortSignal): Promise<MobileRemoteChange<MobileRemoteSetupView>> {
    if (!enabled) {
      this.#signInAbort?.abort(new RemoteOnboardingError('sign_in_cancelled', 'Remote access turned off'));
    }
    return this.#runExclusive(async signal => {
      await this.#loadPersisted();
      if (signal.aborted) return this.#fail('sign_in_cancelled', 'Remote setup was cancelled');
      if (!enabled) {
        const prevPort = this.#deps.mobile.view().port;
        await this.#teardownTunnel(prevPort, signal);
        this.#clearVerification();
        this.#liveRouteDone = false;
        this.#lastError = null;
        await this.#savePersisted();
        const disabled = await this.#deps.mobile.setEnabled(false);
        if (isRefusal(disabled)) return disabled;
        this.#log({ event: 'disabled', provider: this.#persisted.provider });
        this.#deps.changed();
        return this.#buildView(disabled);
      }
      const started = await this.#deps.mobile.setEnabled(true);
      if (isRefusal(started)) return started;
      await this.#reconcileLiveState(signal);
      this.#lastError = null;
      this.#deps.changed();
      return this.#buildView(started);
    }, callerSignal);
  }

  /** Selects a tunnel provider. Fails closed for Cloudflare BEFORE any side effect if Access policy adapter is unavailable. */
  async selectProvider(
    provider: MobileRemoteProvider,
    hostname?: string,
    callerSignal?: AbortSignal,
  ): Promise<MobileRemoteChange<MobileRemoteSetupView>> {
    return this.#runExclusive(async signal => {
      await this.#loadPersisted();
      if (signal.aborted) return this.#fail('sign_in_cancelled', 'Remote setup was cancelled');
      const mobile = this.#deps.mobile.view();
      if (!mobile.enabled || !mobile.listening) {
        return this.#fail('remote_disabled', 'Turn on mobile remote access first');
      }
      if (provider === 'cloudflare') {
        const access = this.#cloudflareAccess.availability();
        if (!access.available) {
          return this.#fail(access.code, access.reason);
        }
      }
      let normalizedHostname: string | null = null;
      if (hostname !== undefined && hostname.trim().length > 0) {
        normalizedHostname = normalizeTunnelHostname(hostname);
        if (normalizedHostname === null) {
          return this.#fail('hostname_invalid', 'Enter a valid public hostname');
        }
      }

      const providerChanged = this.#persisted.provider !== provider;
      const hostnameChanged = provider === 'cloudflare' && normalizedHostname !== null && this.#persisted.hostname !== normalizedHostname;
      if (providerChanged || hostnameChanged) {
        await this.#stopConnector();
        await this.#deps.mobile.cancelPairing();
        if (this.#persisted.tunnelId !== null) {
          await this.#deps.secrets.delete(remoteTunnelSecretName(this.#deps.productId, 'cloudflare', 'token'));
        }
        this.#liveSignInDone = false;
        this.#liveRouteDone = false;
        this.#persisted = {
          ...EMPTY_PERSISTED,
          provider,
          hostname: provider === 'cloudflare' ? normalizedHostname : null,
          // Keep hostUrl null for Cloudflare until `tunnel route dns` actually succeeds.
          hostUrl: null,
        };
        await this.#savePersisted();
      } else if (this.#persisted.provider === null) {
        this.#persisted = {
          ...this.#persisted,
          provider,
          ...(provider === 'cloudflare' && normalizedHostname !== null
            ? { hostname: normalizedHostname, hostUrl: null }
            : {}),
        };
        await this.#savePersisted();
      }

      this.#lastError = null;
      await this.#reconcileLiveState(signal);
      this.#log({ event: 'provider_selected', provider });
      this.#deps.changed();
      return this.view();
    }, callerSignal);
  }

  /** Cancels an active browser sign-in flow. */
  async cancelSignIn(): Promise<MobileRemoteChange<MobileRemoteSetupView>> {
    if (this.#signInAbort) {
      this.#signInAbort.abort(new RemoteOnboardingError('sign_in_cancelled', 'Sign-in was cancelled'));
    }
    await this.#queue;
    this.#signIn = null;
    this.#deps.changed();
    return this.view();
  }

  /**
   * Idempotently advances guided setup from the next incomplete step without redoing completed steps.
   * Never mints a pairing QR until HTTPS reachability succeeds for the live `(hostUrl, remotePort)`.
   */
  async continueSetup(options?: { readonly targetPortOverride?: number; readonly signal?: AbortSignal }): Promise<MobileRemoteChange<MobileRemoteSetupView>> {
    return this.#runExclusive(async signal => {
      await this.#loadPersisted();
      if (signal.aborted) return this.#fail('sign_in_cancelled', 'Remote setup was cancelled');
      let mobile = this.#deps.mobile.view();
      if (!mobile.enabled || !mobile.listening) {
        const started = await this.#deps.mobile.setEnabled(true);
        if (isRefusal(started)) return started;
        mobile = started;
      }
      const provider = this.#persisted.provider;
      if (provider === null) {
        return this.#fail('provider_required', 'Choose Tailscale or Cloudflare to continue setup');
      }
      if (provider === 'cloudflare') {
        const access = this.#cloudflareAccess.availability();
        if (!access.available) {
          return this.#fail(access.code, access.reason);
        }
      }

      // Reconcile live Host & provider progress first so completed steps are never repeated.
      await this.#reconcileLiveState(signal);
      if (signal.aborted) return this.#fail('sign_in_cancelled', 'Remote setup was cancelled');
      this.#lastError = null;

      // Step 1: Sign in (skipped if already signed in).
      if (!this.#liveSignInDone) {
        this.#activeStep = 'sign_in';
        this.#log({ event: 'step_started', provider, step: 'sign_in' });
        this.#deps.changed();
        try {
          await this.#runSignIn(provider, signal);
          if (signal.aborted) throw new RemoteOnboardingError('sign_in_cancelled', 'Remote setup was cancelled');
          this.#liveSignInDone = true;
          this.#log({ event: 'step_completed', provider, step: 'sign_in' });
        } catch (error) {
          return this.#handleStepError('sign_in', provider, error, signal);
        } finally {
          this.#activeStep = null;
          this.#signIn = null;
          this.#signInAbort = null;
        }
      }

      if (signal.aborted) return this.#fail('sign_in_cancelled', 'Remote setup was cancelled');

      // Step 2: Configure route strictly to http://127.0.0.1:<remote-port> (skipped if already routed).
      if (!this.#liveRouteDone) {
        this.#activeStep = 'route';
        this.#log({ event: 'step_started', provider, step: 'route' });
        this.#deps.changed();
        try {
          await this.#runConfigureRoute(provider, options?.targetPortOverride, signal);
          if (signal.aborted) throw new RemoteOnboardingError('sign_in_cancelled', 'Remote setup was cancelled');
          this.#liveRouteDone = true;
          this.#log({ event: 'step_completed', provider, step: 'route' });
        } catch (error) {
          return this.#handleStepError('route', provider, error, signal);
        } finally {
          this.#activeStep = null;
        }
      }

      if (signal.aborted) return this.#fail('sign_in_cancelled', 'Remote setup was cancelled');

      // Step 3: Verify HTTPS reachability before minting any pairing QR (skipped if already verified for live port).
      if (!this.#isReachabilityVerified(this.#deps.mobile.view())) {
        this.#activeStep = 'reachability';
        this.#log({ event: 'step_started', provider, step: 'reachability' });
        this.#deps.changed();
        try {
          await this.#runProbe(provider, signal);
          if (signal.aborted) throw new RemoteOnboardingError('sign_in_cancelled', 'Remote setup was cancelled');
          this.#log({ event: 'step_completed', provider, step: 'reachability' });
        } catch (error) {
          return this.#handleStepError('reachability', provider, error, signal);
        } finally {
          this.#activeStep = null;
        }
      }

      if (signal.aborted) return this.#fail('sign_in_cancelled', 'Remote setup was cancelled');

      // Step 4: Mint pairing QR only after reachability is verified and when no phone is paired yet.
      const afterProbe = this.#deps.mobile.view();
      if (afterProbe.phones.length === 0 && afterProbe.activePairing === null) {
        const minted = await this.#mintVerifiedPairing(afterProbe);
        if (isRefusal(minted)) return minted;
      }

      this.#deps.changed();
      return this.view();
    }, options?.signal);
  }

  /** Runs an explicit HTTPS reachability probe for the configured hostUrl and live remote port. */
  async probeReachability(callerSignal?: AbortSignal): Promise<MobileRemoteChange<MobileRemoteSetupView>> {
    return this.#runExclusive(async signal => {
      await this.#loadPersisted();
      if (signal.aborted) return this.#fail('sign_in_cancelled', 'Remote setup was cancelled');
      const mobile = this.#deps.mobile.view();
      if (!mobile.enabled || !mobile.listening || mobile.port === null) {
        return this.#fail('remote_disabled', 'Turn on mobile remote access first');
      }
      const provider = this.#persisted.provider;
      if (provider === null) {
        return this.#fail('provider_required', 'Choose a remote access provider first');
      }
      if (provider === 'cloudflare') {
        const access = this.#cloudflareAccess.availability();
        if (!access.available) {
          return this.#fail(access.code, access.reason);
        }
      }
      await this.#reconcileLiveState(signal);
      if (signal.aborted) return this.#fail('sign_in_cancelled', 'Remote setup was cancelled');
      if (!this.#liveSignInDone) {
        return this.#fail('sign_in_required', 'Finish signing in before checking connection');
      }
      if (!this.#liveRouteDone) {
        return this.#fail('route_failed', 'Set up the remote route before checking connection');
      }
      this.#activeStep = 'reachability';
      this.#lastError = null;
      this.#deps.changed();
      try {
        await this.#runProbe(provider, signal);
      } catch (error) {
        return this.#handleStepError('reachability', provider, error, signal);
      } finally {
        this.#activeStep = null;
      }
      return this.view();
    }, callerSignal);
  }

  /** Mints a pairing QR ONLY after HTTPS reachability is verified for the live `(hostUrl, remotePort)`. */
  async startVerifiedPairing(callerSignal?: AbortSignal): Promise<MobileRemoteChange<MobileRemoteSetupView>> {
    return this.#runExclusive(async signal => {
      await this.#loadPersisted();
      if (signal.aborted) return this.#fail('sign_in_cancelled', 'Remote setup was cancelled');
      const mobile = this.#deps.mobile.view();
      if (!mobile.enabled || !mobile.listening || mobile.port === null) {
        return this.#fail('remote_disabled', 'Turn on mobile remote access first');
      }
      const provider = this.#persisted.provider;
      if (provider === null) {
        return this.#fail('provider_required', 'Choose a remote access provider first');
      }
      if (provider === 'cloudflare') {
        const access = this.#cloudflareAccess.availability();
        if (!access.available) {
          return this.#fail(access.code, access.reason);
        }
      }
      await this.#reconcileLiveState(signal);
      if (signal.aborted) return this.#fail('sign_in_cancelled', 'Remote setup was cancelled');
      const refreshed = this.#deps.mobile.view();
      const minted = await this.#mintVerifiedPairing(refreshed);
      if (isRefusal(minted)) return minted;
      this.#deps.changed();
      return this.view();
    }, callerSignal);
  }

  /** Why a step makes no sense now. */
  refusalOf({ operation, provider, hostname }: RemoteSetupDraft): Refused | null {
    const view = this.view();
    switch (operation) {
      case 'disable':
      case 'probe': return view.enabled ? null : { code: 'remote_disabled', message: 'Remote access is off.' };
      case 'enable':
        if (view.enabled && view.provider !== null && (provider === undefined || provider === view.provider)) {
          return { code: 'remote_enabled', message: 'Remote access is on already. The operation "continue" finishes the setup.' };
        }
        break;
      case 'continue':
        if (view.nextStep === 'done') return { code: 'remote_ready', message: 'Remote access is set up already.' };
        // Before the first load nobody knows what was chosen.
        if (provider === undefined && view.provider === null && this.#loaded) {
          return { code: 'provider_required', message: 'Name a provider, tailscale or cloudflare.' };
        }
        break;
    }
    if (hostname !== undefined && provider !== 'cloudflare') return { code: 'hostname_invalid', message: 'Only the provider cloudflare takes a hostname.' };
    if (hostname !== undefined && normalizeTunnelHostname(hostname) === null) return { code: 'hostname_invalid', message: 'This is no public hostname.' };
    const next = provider ?? (operation === 'continue' ? view.provider : null);
    if (next !== null && !view.providers[next].available) {
      return { code: 'provider_unavailable', message: `The provider ${next} is not available on this computer.` };
    }
    const hasName = hostname !== undefined || (view.provider === next && view.hostname !== null);
    return next === 'cloudflare' && !hasName && this.#loaded
      ? { code: 'hostname_required', message: 'The provider cloudflare needs a hostname.' }
      : null;
  }

  /**
   * Carries out what the owner confirmed on a `remote_setup` card. Once something is on, chosen or signed in, a step that
   * fails leaves it so, and the phone can still get through later. So only what fails before that did not happen.
   */
  async runAgentOperation(draft: RemoteSetupDraft, signal: AbortSignal): Promise<Outcome> {
    if (signal.aborted) return notDone('sign_in_cancelled', 'Remote setup was cancelled');
    if (this.#busy) return notDone('setup_busy', 'Remote access setup is already running');
    const loaded = this.#queue.then(() => this.#loadPersisted());
    this.#queue = loaded;
    await loaded;
    // The state can have changed while the card was open.
    const refusal = this.refusalOf(draft);
    if (refusal !== null) return notDone(refusal.code, wordsOf(refusal));
    const { change, hasBegun } = await this.#agentOperation(draft, signal);
    if (signal.aborted) return { kind: 'unknown', why: 'remote setup was stopped on its way' };
    return isRefusal(change) && hasBegun ? { kind: 'unknown', why: `${change.code}: ${wordsOf(change)}` } : this.#outcomeOf(change);
  }

  /**
   * What became of {@link runAgentOperation}. While another operation runs, nobody can tell: it can be the same one, which
   * has not noticed yet that nobody waits for it.
   */
  async findAgentOperation({ operation, provider, hostname }: RemoteSetupDraft, signal: AbortSignal): Promise<Outcome> {
    if (this.#busy || this.#closed) return { kind: 'unknown', why: 'remote access is busy' };
    // Turning it on or off changes only this computer.
    if (operation === 'disable' || (operation === 'enable' && provider === undefined)) {
      await this.#queue;
      const view = this.view();
      const wanted = operation === 'enable';
      return view.enabled === wanted
        ? { kind: 'done', receipt: JSON.stringify(toAgentRemoteSetupView(view)) }
        : wanted ? notDone('remote_disabled', 'Remote access is still off.') : notDone('remote_enabled', 'Remote access is still on.');
    }
    if (operation !== 'probe' && !this.view().enabled) return { kind: 'unknown', why: 'remote access is off now' };
    const before = this.#lastError;
    const probed = await this.probeReachability(signal);
    if (operation !== 'probe' && isRefusal(probed) && before !== null) {
      // Settings goes on to show why the setup stopped, and not what this look ran into.
      this.#lastError = before;
      this.#deps.changed();
    }
    if (signal.aborted) return { kind: 'unknown', why: 'the look took too long' };
    // To ask again is all that a probe does.
    if (operation === 'probe') return isRefusal(probed) && probed.code === 'setup_busy' ? { kind: 'unknown', why: 'remote access is busy' } : this.#outcomeOf(probed);
    if (isRefusal(probed)) return { kind: 'unknown', why: `the phone cannot reach this computer yet: ${probed.code}` };
    const isWanted = (provider === undefined || provider === probed.provider)
      && (hostname === undefined || normalizeTunnelHostname(hostname) === probed.hostname);
    return isWanted ? this.#outcomeOf(probed) : { kind: 'unknown', why: 'remote access is on with another provider or name' };
  }

  #outcomeOf(change: MobileRemoteChange<MobileRemoteSetupView>): Outcome {
    return isRefusal(change)
      ? notDone(change.code, wordsOf(change))
      : { kind: 'done', receipt: JSON.stringify(toAgentRemoteSetupView(change)) };
  }

  /** `hasBegun`: something of it can have taken effect, or can still do so. */
  async #agentOperation(
    { operation, provider, hostname }: RemoteSetupDraft,
    signal: AbortSignal,
  ): Promise<{ readonly change: MobileRemoteChange<MobileRemoteSetupView>; readonly hasBegun: boolean }> {
    // The tunnel goes first, and the look afterwards can tell if the rest is off too.
    if (operation === 'disable') return { change: await this.setEnabled(false, signal), hasBegun: true };
    if (operation === 'probe') return { change: await this.probeReachability(signal), hasBegun: false };
    const wasOn = this.#deps.mobile.view().enabled;
    if (operation === 'enable' || !wasOn) {
      const enabled = await this.setEnabled(true, signal);
      if (isRefusal(enabled) || (operation === 'enable' && provider === undefined)) return { change: enabled, hasBegun: false };
    }
    // Each of these does nothing when the signal is aborted.
    if (provider !== undefined) {
      const selected = await this.selectProvider(provider, hostname, signal);
      if (isRefusal(selected)) return { change: selected, hasBegun: true };
    }
    return { change: await this.continueSetup({ signal }), hasBegun: true };
  }

  async #runExclusive(
    work: (signal: AbortSignal) => Promise<MobileRemoteChange<MobileRemoteSetupView>>,
    callerSignal?: AbortSignal,
  ): Promise<MobileRemoteChange<MobileRemoteSetupView>> {
    if (this.#closed) {
      return { ok: false, code: 'mobile_unavailable', message: 'Host remote service is closed' };
    }
    if (callerSignal?.aborted) {
      return { ok: false, code: 'sign_in_cancelled', message: 'Remote setup was cancelled' };
    }
    if (this.#busy) {
      return { ok: false, code: 'setup_busy', message: 'Remote access setup is already running' };
    }
    this.#busy = true;
    const task = this.#queue.then(async (): Promise<MobileRemoteChange<MobileRemoteSetupView>> => {
      let outcome: MobileRemoteChange<MobileRemoteSetupView> | undefined;
      try {
        if (this.#closed) {
          return { ok: false, code: 'mobile_unavailable', message: 'Host remote service is closed' } as const;
        }
        const combined = callerSignal ? AbortSignal.any([this.#opSignal(), callerSignal]) : this.#opSignal();
        if (combined.aborted) {
          return { ok: false, code: 'sign_in_cancelled', message: 'Remote setup was cancelled' } as const;
        }
        outcome = await work(combined);
      } finally {
        this.#busy = false;
        this.#activeStep = null;
      }
      this.#deps.changed();
      return isRefusal(outcome) ? outcome : this.view();
    });
    this.#queue = task.then(() => {}, () => {});
    return task;
  }

  #opSignal(): AbortSignal {
    return this.#deps.shutdownSignal ?? new AbortController().signal;
  }

  async #loadPersisted(): Promise<void> {
    if (this.#loaded) return;
    const file = remoteOnboardingFile(this.#deps.hostStorageRoot);
    try {
      const raw = await readFile(file, 'utf8');
      const parsed = PersistedOnboardingSchema.safeParse(JSON.parse(raw));
      this.#persisted = parsed.success ? parsed.data : EMPTY_PERSISTED;
    } catch {
      this.#persisted = EMPTY_PERSISTED;
    }
    this.#loaded = true;
  }

  async #savePersisted(): Promise<void> {
    const file = remoteOnboardingFile(this.#deps.hostStorageRoot);
    const dir = path.dirname(file);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${randomUUID()}`;
    await writeFile(tmp, `${JSON.stringify(this.#persisted, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, file);
  }

  #clearVerification(): void {
    this.#persisted = {
      ...this.#persisted,
      verifiedHostUrl: null,
      verifiedRemotePort: null,
      verifiedAt: null,
    };
  }

  async #forbiddenPorts(): Promise<readonly number[]> {
    const set = new Set<number>();
    const liveLoopback = this.#deps.loopbackPort?.();
    if (typeof liveLoopback === 'number' && Number.isInteger(liveLoopback) && liveLoopback > 0) {
      set.add(liveLoopback);
    }
    for (const port of this.#deps.options?.forbiddenPorts?.() ?? []) {
      if (Number.isInteger(port) && port > 0) set.add(port);
    }
    const loopbackFilePort = await readPortFileIfPresent(path.join(this.#deps.hostStorageRoot, 'host', 'loopback-port'));
    if (loopbackFilePort !== null) set.add(loopbackFilePort);
    const mcpPort = await readPortFileIfPresent(inboundMcpPortFile(this.#deps.hostStorageRoot));
    if (mcpPort !== null) set.add(mcpPort);
    return [...set];
  }

  async #reconcileLiveState(signal: AbortSignal): Promise<void> {
    const mobile = this.#deps.mobile.view();
    if (!mobile.enabled || !mobile.listening || mobile.port === null) {
      this.#liveRouteDone = false;
      if (this.#persisted.verifiedRemotePort !== null) {
        this.#clearVerification();
        await this.#savePersisted();
      }
      return;
    }

    const provider = this.#persisted.provider;
    if (provider === null) {
      this.#liveSignInDone = false;
      this.#liveRouteDone = false;
      return;
    }

    let persistedChanged = false;
    if (provider === 'tailscale') {
      const statusOut = await runCli(this.#tailscale, ['status', '--json'], {
        signal,
        timeoutMs: CLI_STATUS_TIMEOUT_MS,
      }).catch(() => null);
      const parsed = statusOut?.ok ? parseTailscaleStatusJson(statusOut.stdout) : null;
      this.#liveSignInDone = parsed !== null && parsed.backendState === 'Running' && parsed.dnsName !== null;
      if (this.#liveSignInDone && parsed?.dnsName) {
        const nextUrl = `https://${parsed.dnsName}`;
        if (this.#persisted.hostUrl !== nextUrl || this.#persisted.hostname !== parsed.dnsName) {
          this.#persisted = {
            ...this.#persisted,
            hostname: parsed.dnsName,
            hostUrl: nextUrl,
          };
          persistedChanged = true;
        }
        const serveOut = await runCli(this.#tailscale, ['serve', 'status', '--json'], {
          signal,
          timeoutMs: CLI_STATUS_TIMEOUT_MS,
        }).catch(() => null);
        const expectedTarget = `http://127.0.0.1:${mobile.port}`;
        this.#liveRouteDone = serveOut?.ok === true && tailscaleServeMatchesTarget(serveOut.stdout, parsed.dnsName, expectedTarget);
      } else {
        this.#liveRouteDone = false;
      }
    } else {
      const access = this.#cloudflareAccess.availability();
      if (!access.available) {
        this.#liveSignInDone = false;
        this.#liveRouteDone = false;
      } else {
        const certKey = remoteTunnelSecretName(this.#deps.productId, 'cloudflare', 'cert');
        const tokenKey = remoteTunnelSecretName(this.#deps.productId, 'cloudflare', 'token');
        const [rawCert, token] = await Promise.all([this.#deps.secrets.read(certKey), this.#deps.secrets.read(tokenKey)]);
        this.#liveSignInDone = decodePemFromSecretStore(rawCert) !== null;
        this.#liveRouteDone = this.#liveSignInDone
          && this.#persisted.tunnelId !== null
          && this.#persisted.policyId !== null
          && this.#persisted.hostUrl !== null
          && token !== undefined
          && token.length > 0
          && this.#connector?.running === true
          && this.#connector.port === mobile.port;
      }
    }

    if (!this.#isReachabilityVerified(mobile)) {
      if (this.#persisted.verifiedHostUrl !== null || this.#persisted.verifiedRemotePort !== null) {
        this.#clearVerification();
        persistedChanged = true;
      }
      if (mobile.activePairing !== null) {
        await this.#deps.mobile.cancelPairing();
      }
    }
    if (persistedChanged) {
      await this.#savePersisted();
    }
  }

  async #runSignIn(provider: MobileRemoteProvider, signal: AbortSignal): Promise<void> {
    const signInAbort = new AbortController();
    this.#signInAbort = signInAbort;
    const combined = AbortSignal.any([signal, signInAbort.signal]);
    this.#signIn = { provider, url: null, startedAt: this.#now() };
    this.#deps.changed();

    if (provider === 'tailscale') {
      const version = await runCli(this.#tailscale, ['version'], { signal: combined, timeoutMs: CLI_STATUS_TIMEOUT_MS });
      if (!version.ok) {
        if (version.errnoCode === 'ENOENT') throw new RemoteOnboardingError('cli_missing', 'Tailscale is not installed');
        throw new RemoteOnboardingError('sign_in_failed', 'Could not check Tailscale');
      }

      const preStatus = await runCli(this.#tailscale, ['status', '--json'], { signal: combined, timeoutMs: CLI_STATUS_TIMEOUT_MS });
      const preParsed = preStatus.ok ? parseTailscaleStatusJson(preStatus.stdout) : null;
      if (preParsed?.backendState === 'Running' && preParsed.dnsName !== null) {
        this.#persisted = {
          ...this.#persisted,
          hostname: preParsed.dnsName,
          hostUrl: `https://${preParsed.dnsName}`,
        };
        await this.#savePersisted();
        return;
      }
      if (preParsed?.authUrl) {
        this.#signIn = { provider, url: preParsed.authUrl, startedAt: this.#signIn.startedAt };
        this.#deps.changed();
      }

      const up = await runCli(this.#tailscale, ['up'], {
        signal: combined,
        timeoutMs: CLI_LOGIN_TIMEOUT_MS,
        onLine: line => {
          const url = extractAllowedSignInUrl(line, 'tailscale');
          if (url !== null && this.#signIn && this.#signIn.url !== url) {
            this.#signIn = { ...this.#signIn, url };
            this.#deps.changed();
          }
        },
      });
      if (!up.ok) {
        throw new RemoteOnboardingError('sign_in_failed', 'Tailscale sign-in did not complete');
      }
      const postStatus = await runCli(this.#tailscale, ['status', '--json'], { signal: combined, timeoutMs: CLI_STATUS_TIMEOUT_MS });
      const postParsed = postStatus.ok ? parseTailscaleStatusJson(postStatus.stdout) : null;
      if (!postParsed || postParsed.backendState !== 'Running' || postParsed.dnsName === null) {
        throw new RemoteOnboardingError('sign_in_failed', 'Tailscale is not ready with a tailnet address');
      }
      this.#persisted = {
        ...this.#persisted,
        hostname: postParsed.dnsName,
        hostUrl: `https://${postParsed.dnsName}`,
      };
      await this.#savePersisted();
      return;
    }

    // Cloudflare path (only reachable when cloudflareAccess.availability().available === true).
    const version = await runCli(this.#cloudflared, ['--version'], { signal: combined, timeoutMs: CLI_STATUS_TIMEOUT_MS });
    if (!version.ok) {
      if (version.errnoCode === 'ENOENT') throw new RemoteOnboardingError('cli_missing', 'cloudflared is not installed');
      throw new RemoteOnboardingError('sign_in_failed', 'Could not check cloudflared');
    }
    const certKey = remoteTunnelSecretName(this.#deps.productId, 'cloudflare', 'cert');
    const existingCert = decodePemFromSecretStore(await this.#deps.secrets.read(certKey));
    if (existingCert !== null) return;

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'byok-cf-login-'));
    const certPath = path.join(tmpDir, 'cert.pem');
    try {
      const login = await runCli(this.#cloudflared, ['tunnel', 'login'], {
        signal: combined,
        timeoutMs: CLI_LOGIN_TIMEOUT_MS,
        extraEnv: { TUNNEL_ORIGIN_CERT: certPath, HOME: tmpDir },
        onLine: line => {
          const url = extractAllowedSignInUrl(line, 'cloudflare');
          if (url !== null && this.#signIn && this.#signIn.url !== url) {
            this.#signIn = { ...this.#signIn, url };
            this.#deps.changed();
          }
        },
      });
      if (!login.ok) {
        throw new RemoteOnboardingError('sign_in_failed', 'Cloudflare sign-in did not complete');
      }
      const certPem = (await readFile(certPath, 'utf8').catch(() => '')).trim();
      if (certPem.length === 0) {
        throw new RemoteOnboardingError('sign_in_failed', 'Cloudflare sign-in did not produce an origin certificate');
      }
      await this.#deps.secrets.write(certKey, encodePemForSecretStore(certPem));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  async #runConfigureRoute(
    provider: MobileRemoteProvider,
    targetPortOverride: number | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const mobile = this.#deps.mobile.view();
    if (!mobile.enabled || !mobile.listening || mobile.port === null) {
      throw new RemoteOnboardingError('remote_disabled', 'Remote listener is not active');
    }
    const forbidden = await this.#forbiddenPorts();
    const candidatePort = targetPortOverride ?? mobile.port;
    const target = assertSafeRemoteTarget({
      targetUrl: `http://127.0.0.1:${candidatePort}`,
      remotePort: mobile.port,
      forbiddenPorts: forbidden,
    });

    if (provider === 'tailscale') {
      const dnsName = this.#persisted.hostname;
      if (dnsName === null) {
        throw new RemoteOnboardingError('sign_in_required', 'Tailscale hostname is unavailable');
      }
      const serve = await runCli(this.#tailscale, ['serve', '--bg', '--https=443', target.url], {
        signal,
        timeoutMs: CLI_ACTION_TIMEOUT_MS,
      });
      if (!serve.ok) {
        if (serve.errnoCode === 'ENOENT') throw new RemoteOnboardingError('cli_missing', 'Tailscale is not installed');
        throw new RemoteOnboardingError('route_failed', 'Could not configure Tailscale HTTPS route');
      }
      const verify = await runCli(this.#tailscale, ['serve', 'status', '--json'], {
        signal,
        timeoutMs: CLI_STATUS_TIMEOUT_MS,
      });
      if (!verify.ok || !tailscaleServeMatchesTarget(verify.stdout, dnsName, target.url)) {
        throw new RemoteOnboardingError('route_failed', 'Tailscale HTTPS route did not confirm the remote listener target');
      }
      this.#clearVerification();
      await this.#savePersisted();
      return;
    }

    // Cloudflare path: double-check Access capability BEFORE creating any tunnel or DNS route.
    const access = this.#cloudflareAccess.availability();
    if (!access.available) {
      throw new RemoteOnboardingError(access.code, access.reason);
    }
    const hostname = this.#persisted.hostname;
    if (hostname === null) {
      throw new RemoteOnboardingError('hostname_required', 'A Cloudflare public hostname is required');
    }
    const certKey = remoteTunnelSecretName(this.#deps.productId, 'cloudflare', 'cert');
    const tokenKey = remoteTunnelSecretName(this.#deps.productId, 'cloudflare', 'token');
    const certPem = decodePemFromSecretStore(await this.#deps.secrets.read(certKey));
    if (certPem === null) {
      throw new RemoteOnboardingError('sign_in_required', 'Sign in to Cloudflare before setting up the tunnel');
    }

    let tunnelId = this.#persisted.tunnelId;
    let tunnelName = this.#persisted.tunnelName;
    let token = await this.#deps.secrets.read(tokenKey);
    const expectedHostUrl = `https://${hostname}`;
    const needsDnsRoute = this.#persisted.hostUrl !== expectedHostUrl;

    if (tunnelId === null || !token || needsDnsRoute) {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'byok-cf-setup-'));
      const certPath = path.join(tmpDir, 'cert.pem');
      try {
        await writeFile(certPath, certPem, { mode: 0o600 });
        if (tunnelId === null) {
          tunnelName = `byok-remote-${randomUUID().slice(0, 8)}`;
          const created = await runCli(this.#cloudflared, ['tunnel', 'create', '--output', 'json', tunnelName], {
            signal,
            timeoutMs: CLI_ACTION_TIMEOUT_MS,
            extraEnv: { TUNNEL_ORIGIN_CERT: certPath, HOME: tmpDir },
          });
          if (!created.ok) {
            throw new RemoteOnboardingError('route_failed', 'Could not create Cloudflare Tunnel');
          }
          let parsedId: string | null = null;
          try {
            const data = JSON.parse(created.stdout) as { id?: unknown };
            if (typeof data.id === 'string' && data.id.length > 0 && data.id.length <= 128) parsedId = data.id;
          } catch {
            parsedId = null;
          }
          if (parsedId === null) {
            throw new RemoteOnboardingError('route_failed', 'Cloudflare Tunnel creation returned no tunnel id');
          }
          tunnelId = parsedId;
          // Persist tunnel identity immediately so a later token/DNS failure never orphans this tunnel or pairs a mismatched token on retry.
          this.#persisted = {
            ...this.#persisted,
            tunnelId,
            tunnelName,
          };
          await this.#savePersisted();
        }
        if (!token) {
          const tokenOut = await runCli(this.#cloudflared, ['tunnel', 'token', tunnelId], {
            signal,
            timeoutMs: CLI_ACTION_TIMEOUT_MS,
            extraEnv: { TUNNEL_ORIGIN_CERT: certPath, HOME: tmpDir },
          });
          const rawToken = tokenOut.stdout.trim();
          if (!tokenOut.ok || rawToken.length === 0 || /[\r\n\0]/.test(rawToken)) {
            throw new RemoteOnboardingError('route_failed', 'Could not obtain Cloudflare Tunnel token');
          }
          await this.#deps.secrets.write(tokenKey, rawToken);
          token = rawToken;
        }
        if (needsDnsRoute) {
          const routed = await runCli(this.#cloudflared, ['tunnel', 'route', 'dns', tunnelId, hostname], {
            signal,
            timeoutMs: CLI_ACTION_TIMEOUT_MS,
            extraEnv: { TUNNEL_ORIGIN_CERT: certPath, HOME: tmpDir },
          });
          if (!routed.ok) {
            throw new RemoteOnboardingError('route_failed', 'Could not route Cloudflare Tunnel DNS hostname');
          }
          this.#persisted = {
            ...this.#persisted,
            tunnelId,
            tunnelName,
            hostUrl: expectedHostUrl,
          };
          await this.#savePersisted();
        }
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    }

    if (this.#persisted.policyId === null) {
      try {
        const applied = await this.#cloudflareAccess.ensureWarpPolicy({ hostname, tunnelId }, signal);
        this.#persisted = {
          ...this.#persisted,
          policyId: applied.policyId,
          hostUrl: `https://${hostname}`,
        };
        await this.#savePersisted();
      } catch (error) {
        if (error instanceof RemoteOnboardingError) throw error;
        throw new RemoteOnboardingError('access_policy_failed', 'Could not apply Cloudflare Access WARP device policy', { cause: error });
      }
    }

    await this.#stopConnector();
    // Pass tunnel token strictly via child env (never argv) so process listings cannot expose it.
    this.#connector = await startManagedConnector(
      this.#cloudflared,
      ['tunnel', 'run', '--url', target.url],
      { TUNNEL_TOKEN: token },
      target.port,
      this.#connectorStartupMs,
      signal,
    );
    this.#clearVerification();
    await this.#savePersisted();
  }

  async #runProbe(provider: MobileRemoteProvider, signal: AbortSignal): Promise<void> {
    const mobile = this.#deps.mobile.view();
    if (!mobile.enabled || !mobile.listening || mobile.port === null) {
      throw new RemoteOnboardingError('remote_disabled', 'Remote listener is not active');
    }
    const hostUrl = this.#persisted.hostUrl;
    if (hostUrl === null) {
      throw new RemoteOnboardingError('route_failed', 'Remote HTTPS address is not configured yet');
    }
    const result = await this.#probe(hostUrl, signal);
    if (!result.ok) {
      this.#clearVerification();
      await this.#deps.mobile.cancelPairing();
      await this.#savePersisted();
      this.#log({ event: 'probe_failed', provider, step: 'reachability', code: 'reachability_failed' });
      throw new RemoteOnboardingError('reachability_failed', 'Could not reach this computer over HTTPS yet');
    }
    this.#persisted = {
      ...this.#persisted,
      verifiedHostUrl: hostUrl,
      verifiedRemotePort: mobile.port,
      verifiedAt: this.#now(),
    };
    await this.#savePersisted();
    this.#log({ event: 'probe_passed', provider, step: 'reachability' });
  }

  async #mintVerifiedPairing(mobile: MobileRemoteView): Promise<MobileRemoteChange<MobileRemoteSetupView>> {
    if (!mobile.enabled || !mobile.listening || mobile.port === null) {
      return this.#fail('remote_disabled', 'Turn on mobile remote access first');
    }
    if (!this.#isReachabilityVerified(mobile) || this.#persisted.hostUrl === null) {
      return this.#fail('reachability_required', 'Verify HTTPS reachability before pairing a phone');
    }
    const minted = await this.#deps.mobile.startPairing(this.#persisted.hostUrl);
    if (isRefusal(minted)) return minted;
    this.#log({ event: 'pairing_minted', provider: this.#persisted.provider, step: 'pair' });
    return this.#buildView(minted);
  }

  async #teardownTunnel(_port: number | null, signal: AbortSignal): Promise<void> {
    await this.#stopConnector();
    if (this.#persisted.provider === 'tailscale') {
      const off = await runCli(this.#tailscale, ['serve', '--https=443', 'off'], {
        signal,
        timeoutMs: 5_000,
      }).catch(() => null);
      if (off === null || !off.ok) {
        this.#log({ event: 'teardown_failed', provider: 'tailscale', code: 'route_failed' });
      }
    }
  }

  async #stopConnector(): Promise<void> {
    const active = this.#connector;
    this.#connector = undefined;
    await active?.stop();
  }

  #isReachabilityVerified(mobile: MobileRemoteView): boolean {
    if (!mobile.enabled || !mobile.listening || mobile.port === null) return false;
    if (!this.#liveSignInDone || !this.#liveRouteDone) return false;
    if (this.#persisted.provider === 'cloudflare' && !this.#cloudflareAccess.availability().available) return false;
    return (
      this.#persisted.hostUrl !== null
      && this.#persisted.verifiedHostUrl === this.#persisted.hostUrl
      && this.#persisted.verifiedRemotePort === mobile.port
    );
  }

  #handleStepError(
    step: RemoteOnboardingStepId,
    provider: MobileRemoteProvider,
    error: unknown,
    signal?: AbortSignal,
  ): Extract<MobileRemoteChange<MobileRemoteSetupView>, { readonly ok: false }> {
    const code: RemoteOnboardingErrorCode = error instanceof RemoteOnboardingError
      ? error.code
      : this.#signInAbort?.signal.aborted || signal?.aborted
        ? 'sign_in_cancelled'
        : step === 'sign_in'
          ? 'sign_in_failed'
          : step === 'route'
            ? 'route_failed'
            : 'reachability_failed';
    const message = error instanceof RemoteOnboardingError
      ? scrubOnboardingSecrets(error.message)
      : code === 'sign_in_cancelled'
        ? 'Remote setup was cancelled'
        : 'Remote access setup step did not complete';
    this.#log({ event: 'step_failed', provider, step, code });
    return this.#fail(code, message);
  }

  #fail(code: RemoteOnboardingErrorCode, message: string): Extract<MobileRemoteChange<MobileRemoteSetupView>, { readonly ok: false }> {
    const safeMessage = scrubOnboardingSecrets(message);
    this.#lastError = { code, message: safeMessage };
    this.#deps.changed();
    return { ok: false, code, message: safeMessage };
  }

  #log(entry: Omit<RemoteOnboardingLogEntry, 'kind' | 'at'>): void {
    this.#deps.options?.onLog?.({
      kind: 'remote_onboarding',
      at: this.#now(),
      ...entry,
    });
  }

  #buildView(mobile: MobileRemoteView): MobileRemoteSetupView {
    const cfAccess = this.#cloudflareAccess.availability();
    const providers: MobileRemoteSetupView['providers'] = {
      tailscale: { available: true, reasonCode: null },
      cloudflare: cfAccess.available
        ? { available: true, reasonCode: null }
        : { available: false, reasonCode: cfAccess.code },
    };

    const provider = this.#persisted.provider;
    const verified = this.#isReachabilityVerified(mobile);
    const activePairing = verified ? mobile.activePairing : null;
    const providerBlocked = provider === 'cloudflare' && !cfAccess.available;

    const statusOf = (step: RemoteOnboardingStepId): RemoteOnboardingStepStatus => {
      if (providerBlocked) return 'unavailable';
      if (this.#activeStep === step) return 'in_progress';
      if (step === 'sign_in') {
        if (this.#signIn !== null) return 'in_progress';
        if (this.#liveSignInDone) return 'done';
        if (this.#lastError && (this.#lastError.code === 'sign_in_failed' || this.#lastError.code === 'cli_missing')) {
          return 'failed';
        }
        return 'pending';
      }
      if (step === 'route') {
        if (this.#liveRouteDone) return 'done';
        if (this.#lastError && (
          this.#lastError.code === 'route_failed'
          || this.#lastError.code === 'forbidden_target_port'
          || this.#lastError.code === 'access_policy_failed'
        )) {
          return 'failed';
        }
        return 'pending';
      }
      if (step === 'reachability') {
        if (verified) return 'done';
        if (this.#lastError && this.#lastError.code === 'reachability_failed') return 'failed';
        return 'pending';
      }
      // pair
      if (mobile.phones.length > 0) return 'done';
      if (activePairing !== null) return 'in_progress';
      return 'pending';
    };

    const steps: RemoteOnboardingStepView[] = [
      { id: 'sign_in', status: statusOf('sign_in') },
      { id: 'route', status: statusOf('route') },
      { id: 'reachability', status: statusOf('reachability') },
      { id: 'pair', status: statusOf('pair') },
    ];

    let nextStep: MobileRemoteSetupView['nextStep'];
    if (!mobile.enabled || !mobile.listening) {
      nextStep = 'enable';
    } else if (provider === null) {
      nextStep = 'choose_provider';
    } else if (providerBlocked) {
      nextStep = 'choose_provider';
    } else {
      const firstIncomplete = steps.find(step => step.status !== 'done');
      nextStep = firstIncomplete ? firstIncomplete.id : 'done';
    }

    const anyCompleted = steps.some(step => step.status === 'done');
    const resumable = mobile.enabled
      && mobile.listening
      && provider !== null
      && !providerBlocked
      && anyCompleted
      && mobile.phones.length === 0
      && activePairing === null
      && !this.#busy
      && this.#signIn === null;

    return {
      enabled: mobile.enabled,
      listening: mobile.listening,
      busy: this.#busy,
      provider,
      providers,
      hostname: this.#persisted.hostname,
      hostUrl: this.#persisted.hostUrl,
      steps,
      nextStep,
      resumable,
      reachabilityVerifiedAt: verified ? this.#persisted.verifiedAt : null,
      signIn: this.#signIn,
      activePairing,
      phones: mobile.phones,
      lastError: this.#lastError,
      ...(mobile.damaged === undefined ? {} : { damaged: mobile.damaged }),
    };
  }
}
