import type { CliAuthProgress, CliLoginMode, CliSaveParams } from '../../bridge/domains/cli-connectors.ts';
import type { RunCli, CliResult } from './cli.ts';

export interface Account {
  readonly key: string;
  readonly recipient: string;
  readonly profile?: string;
}

export type CliStatus =
  | { readonly state: 'none' | 'expired'; readonly needsSetup?: boolean }
  | { readonly state: 'connected'; readonly account: Account };

export interface SavedRemote {
  readonly id: string;
  readonly url: string | null;
}

export interface ConnectorCli {
  status(run: RunCli, signal: AbortSignal): Promise<CliStatus>;
  login(run: RunCli, status: CliStatus, mode: CliLoginMode, signal: AbortSignal, emit: (event: CliAuthProgress) => void): Promise<'done' | 'needs_admin'>;
  logout(run: RunCli, signal: AbortSignal): Promise<void>;
  document(run: RunCli, account: Account, input: CliSaveParams, existing: SavedRemote | undefined, cwd: string, signal: AbortSignal): Promise<SavedRemote>;
  upload(run: RunCli, account: Account, file: string, name: string, existing: SavedRemote | undefined, cwd: string, signal: AbortSignal): Promise<SavedRemote>;
  /** Feishu Stage A bot push (`lark-cli im +messages-send --as bot --idempotency-key`). Absent on DingTalk (`dws` self-message push removed per #3223). */
  send?(run: RunCli, account: Account, input: { readonly idempotencyKey: string; readonly text: string }, signal: AbortSignal): Promise<CliResult>;
}

type Json = { [key: string]: unknown };

function record(value: unknown): Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : {};
}

function json(stdout: string): Json {
  try { return record(JSON.parse(stdout)); }
  catch { return {}; }
}

/** Parses a JSON object from CLI output, tolerating leading diagnostic lines before a trailing JSON envelope. */
function trailingJson(text: string): Json {
  const direct = json(text);
  if (Object.keys(direct).length > 0) return direct;
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith('}')) return {};
  for (let pos = trimmed.lastIndexOf('\n{'); pos >= 0; pos = trimmed.lastIndexOf('\n{', pos - 1)) {
    const parsed = json(trimmed.slice(pos + 1));
    if (Object.keys(parsed).length > 0) return parsed;
  }
  return {};
}

function output(result: CliResult): Json {
  if (!result.ok) throw new Error('Connector operation failed');
  return json(result.stdout);
}

function accepted(result: CliResult): void {
  if (!result.ok) throw new Error('Connector operation failed');
}

function required(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('Connector response is incomplete');
  return value;
}

function https(value: unknown): URL | undefined {
  const parsed = typeof value === 'string' ? URL.parse(value) : null;
  return parsed?.protocol === 'https:' && !parsed.username && !parsed.password ? parsed : undefined;
}

function saved(id: unknown, url: unknown): SavedRemote {
  return { id: required(id), url: https(url) ? required(url) : null };
}

function larkData(result: CliResult): Json {
  const payload = output(result);
  if (payload.ok !== true) throw new Error('Feishu operation failed');
  return record(payload.data);
}

export class SignInExpiredError extends Error {}

function challenge(url: string, step: 'create_app' | 'authorize', mode: CliLoginMode, userCode?: string): CliAuthProgress {
  return { state: 'challenge', step, mode, verificationUrl: url, ...(userCode ? { userCode } : {}) };
}

function larkChallenge(url: string, step: 'create_app' | 'authorize'): CliAuthProgress | undefined {
  const parsed = https(url);
  if (!parsed) return;
  return challenge(url, step, 'device-code', parsed.searchParams.get('user_code') ?? undefined);
}

const feishuPolicyNotice = /restricted by your organization(?:'|’)s security policy|blocked by data security policy|tenant.*admin.*(?:review|approv)|permission.*review|管理员审核|需要管理员|无权限创建应用|组织安全策略/i;
const feishuExpiredNotice = /expired_token|device code expired|authorization timed out|registration (?:has )?expired|registration timed out|授权码已过期|授权已过期|授权超时/i;

function feishuError(result: CliResult) {
  const fromStderr = trailingJson(result.stderr);
  const fromStdout = trailingJson(result.stdout);
  const errObj = Object.keys(record(fromStderr.error)).length > 0
    ? record(fromStderr.error)
    : record(fromStdout.error);
  const message = typeof errObj.message === 'string'
    ? errObj.message
    : typeof fromStdout.error === 'string'
      ? fromStdout.error
      : '';
  const code = typeof errObj.code === 'number' && Number.isSafeInteger(errObj.code) ? errObj.code : undefined;
  return {
    type: typeof errObj.type === 'string' ? errObj.type : '',
    subtype: typeof errObj.subtype === 'string' ? errObj.subtype : '',
    code,
    message,
    raw: `${result.stderr}\n${result.stdout}`,
  };
}

function isFeishuPolicyError(result: CliResult): boolean {
  const err = feishuError(result);
  return err.code === 21001
    || (err.type === 'policy' && (err.subtype === '' || err.subtype === 'access_denied'))
    || feishuPolicyNotice.test(err.message)
    || feishuPolicyNotice.test(err.raw);
}

function isFeishuExpiredError(result: CliResult): boolean {
  const err = feishuError(result);
  return err.subtype === 'token_expired'
    || err.subtype === 'expired_token'
    || err.subtype === 'timeout'
    || feishuExpiredNotice.test(err.message)
    || feishuExpiredNotice.test(err.raw);
}

export const feishuCli: ConnectorCli = {
  async status(run, signal) {
    const result = await run(['auth', 'status', '--json'], { signal });
    const payload = trailingJson(result.ok ? result.stdout : result.stderr);
    if (!result.ok && record(payload.error).subtype === 'not_configured') {
      return { state: 'none', needsSetup: true };
    }
    accepted(result);
    const user = record(record(payload.identities).user);
    if (user.available === true) {
      const recipient = required(user.openId);
      return { state: 'connected', account: { key: JSON.stringify([required(payload.appId), recipient]), recipient } };
    }
    if (user.available === false && ['missing', 'not_configured'].includes(String(user.status))) {
      required(payload.appId);
      return { state: user.openId ? 'expired' : 'none' };
    }
    throw new Error('Feishu account status is unavailable');
  },

  async login(run, status, _mode, signal, emit) {
    if (status.state !== 'connected' && status.needsSetup) {
      emit({ state: 'starting', step: 'create_app', mode: 'device-code' });
      const init = await run(['config', 'init', '--new', '--brand', 'feishu', '--lang', 'en'], {
        signal,
        onStderr(line) {
          // Registration prints the URL on its own indented line before polling.
          const url = https(line);
          if (url?.pathname === '/page/cli' && url.searchParams.has('user_code')) {
            emit(challenge(line, 'create_app', 'device-code', url.searchParams.get('user_code')!));
          }
        },
      });
      if (!init.ok) {
        signal.throwIfAborted();
        if (isFeishuPolicyError(init)) {
          emit({ state: 'needs_admin', step: 'create_app' });
          return 'needs_admin';
        }
        if (isFeishuExpiredError(init)) throw new SignInExpiredError();
        // lark-cli@1.0.101 runs a post-save probe after writing config.json and may exit non-zero even after saving
        // the app config. Confirm via authoritative `auth status --json`; stay fail-closed if still unconfigured.
        const postInit = await feishuCli.status(run, signal);
        if (postInit.state === 'connected') return 'done';
        if (postInit.needsSetup) accepted(init);
      }
    }
    emit({ state: 'starting', step: 'authorize', mode: 'device-code' });
    // User-identity operations only require `docs` and `drive`; bot push runs `--as bot` using the self-built app.
    const start = await run(['auth', 'login', '--domain', 'docs,drive', '--no-wait', '--json'], { signal });
    if (!start.ok) {
      if (isFeishuPolicyError(start)) {
        emit({ state: 'needs_admin', step: 'authorize' });
        return 'needs_admin';
      }
      accepted(start);
    }
    const payload = output(start);
    const event = larkChallenge(required(payload.verification_url), 'authorize');
    const code = required(payload.device_code);
    const seconds = payload.expires_in;
    if (!event || typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds <= 0) {
      throw new Error('Feishu returned an invalid verification challenge');
    }
    emit(event);
    const expiry = AbortSignal.timeout(Math.min(seconds, 600) * 1000);
    const poll = await run(['auth', 'login', '--device-code', code, '--json'], { signal: AbortSignal.any([signal, expiry]) });
    if (!poll.ok) {
      if (isFeishuPolicyError(poll)) {
        emit({ state: 'needs_admin', step: 'authorize' });
        return 'needs_admin';
      }
      if (isFeishuExpiredError(poll)) throw new SignInExpiredError();
      accepted(poll);
    }
    return 'done';
  },

  async logout(run, signal) {
    const result = await run(['auth', 'logout', '--json'], { signal });
    if (output(result).ok !== true) throw new Error('Feishu sign-out failed');
  },

  async document(run, _account, input, existing, cwd, signal) {
    const args = existing
      ? ['+update', '--doc', existing.id, '--command', 'overwrite']
      : ['+create', '--title', input.title];
    const data = larkData(await run(['docs', ...args, '--as', 'user', '--doc-format', 'markdown', '--content', '-'], {
      signal, cwd, input: input.content,
    }));
    if (existing) return existing;
    const doc = record(data.document);
    return saved(doc.document_id, doc.url);
  },

  async upload(run, _account, file, name, existing, cwd, signal) {
    const target = existing ? ['--file-token', existing.id] : [];
    const data = larkData(await run(['drive', '+upload', '--as', 'user', '--file', file, '--name', name, ...target], { signal, cwd }));
    return saved(data.file_token, data.url ?? existing?.url);
  },

  send(run, account, input, signal) {
    return run([
      'im', '+messages-send', '--as', 'bot', '--user-id', account.recipient,
      '--idempotency-key', input.idempotencyKey, '--text', '-',
    ], { signal, input: input.text });
  },
};

const dwsJson = ['--format', 'json'] as const;
const adminNotice = /该组织尚未开启CLI数据访问权限|您暂无 CLI 数据访问权限|当前渠道.*未获得该组织授权/;

function dwsProfile(account: Account): string[] {
  return ['--profile', required(account.profile)];
}

export const dingtalkCli: ConnectorCli = {
  async status(run, signal) {
    const payload = output(await run(['auth', 'status', '--readonly', ...dwsJson], { signal }));
    if (payload.success !== true || typeof payload.authenticated !== 'boolean') {
      throw new Error('DingTalk account status is unavailable');
    }
    if (!payload.authenticated) {
      if (payload.reason) throw new Error('DingTalk account status is unavailable');
      // auth status omits expired account details. The profile list reports whether the selected login still exists.
      const profiles = output(await run(['profile', 'list', ...dwsJson], { signal }));
      if (profiles.success !== true || !Array.isArray(profiles.profiles)) throw new Error('DingTalk profiles are unavailable');
      const current = profiles.profiles.map(record).find(profile => profile.isCurrent === true);
      return { state: current?.status === 'expired' || current?.status === 'revoked' ? 'expired' : 'none' };
    }
    const recipient = required(payload.user_id);
    const corporation = required(payload.corp_id);
    return { state: 'connected', account: { key: JSON.stringify([corporation, recipient]), recipient, profile: `${corporation}:${recipient}` } };
  },

  async login(run, _status, mode, signal, emit) {
    emit({ state: 'starting', step: 'authorize', mode });
    const args = mode === 'browser' ? [] : ['--device', '--no-browser'];
    let userCode: string | undefined;
    let waitingForLink = false;
    let link: string | undefined;
    let needsAdmin = false;
    const result = await run(['auth', 'login', ...args, ...dwsJson], {
      signal,
      onStderr(line) {
        if (waitingForLink && https(line)) {
          link = line;
          emit(challenge(line, 'authorize', mode, userCode));
        }
        waitingForLink = line === '授权链接（已填入授权码）：' || line === '如果浏览器未自动打开，请手动访问:'
          || (line === '手动输入授权码的链接：' && link === undefined);
        userCode = /^授权码: (\S+)$/.exec(line)?.[1] ?? userCode;
        if (!needsAdmin && adminNotice.test(line)) {
          needsAdmin = true;
          emit({ state: 'needs_admin', step: 'authorize' });
        }
      },
    });
    if (!result.ok && (needsAdmin || adminNotice.test(result.stderr))) return 'needs_admin';
    if (!result.ok && /设备授权码已过期|授权超时/.test(result.stderr)) throw new SignInExpiredError();
    if (output(result).success !== true) throw new Error('DingTalk sign-in failed');
    return 'done';
  },

  async logout(run, signal) {
    accepted(await run(['auth', 'logout'], { signal }));
  },

  async document(run, account, input, existing, cwd, signal) {
    const args = existing
      ? ['+update', '--node', existing.id, '--command', 'overwrite', '--yes']
      : ['+create', '--name', input.title];
    const payload = output(await run(['doc', ...args, '--doc-format', 'markdown', '--content', '-', ...dwsProfile(account), ...dwsJson], {
      signal, cwd, input: input.content,
    }));
    if (payload.ok !== true || payload.complete !== true) throw new Error('DingTalk document write failed');
    if (existing) return existing;
    const data = record(payload.data);
    return saved(data.nodeId, record(data.result).docUrl);
  },

  async upload(run, account, file, name, existing, cwd, signal) {
    const target = existing ? ['--node', existing.id] : [];
    const payload = output(await run(['drive', '+upload', '--file', file, '--file-name', name, ...target, '--yes', ...dwsProfile(account), ...dwsJson], {
      signal, cwd,
    }));
    if (payload.success !== true) throw new Error('DingTalk upload failed');
    return saved(payload.nodeId, record(payload.file).docUrl ?? existing?.url);
  },
};
