import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  CliAuthProgress, CliConnectionState, CliConnectorView, CliLoginMode, CliSaveParams,
} from '../../bridge/domains/cli-connectors.ts';
import type { CliResult, managedCli } from './cli.ts';
import { SignInExpiredError, type Account, type CliStatus, type ConnectorCli, type SavedRemote } from './vendors.ts';

export interface StoredCliArtifact extends SavedRemote {
  readonly rev: number;
}

export interface ArtifactSaves {
  get(account: string, artifact: Pick<CliSaveParams, 'artifactId' | 'format'>): StoredCliArtifact | undefined;
  put(account: string, artifact: Pick<CliSaveParams, 'artifactId' | 'format'>, remote: StoredCliArtifact): void;
}

/** Raised when a Host-internal auto-save precondition (expected account or Bot switch) changed before saving. */
export class CliAutoSaveSkipped extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliAutoSaveSkipped';
  }
}

export interface CliSaveOptions {
  readonly expectedAccount?: string;
  readonly enabled?: () => boolean;
  readonly skipIfSavedRev?: boolean;
}

const STATUS_TIMEOUT = 15_000;
const OPERATION_TIMEOUT = 360_000;
const LOGIN_TIMEOUT = 600_000;

export class CliConnectorService {
  #state: CliConnectionState = 'none';
  #auth: CliAuthProgress | undefined;
  #login: { abort: AbortController; done: Promise<void> } | undefined;
  #operations: Promise<unknown> = Promise.resolve();
  #closing = new AbortController();

  constructor(
    private readonly cli: ReturnType<typeof managedCli>,
    private readonly vendor: ConnectorCli,
    private readonly artifacts: ArtifactSaves,
    private readonly scratchRoot: string,
    private readonly emit: (event: CliAuthProgress) => void,
    private readonly shutdown?: AbortSignal,
    private readonly onConnected?: () => void,
    private readonly onDisconnected?: () => void | Promise<void>,
  ) {}

  #signal(timeout: number): AbortSignal {
    const deadline = AbortSignal.timeout(timeout);
    const signals = [deadline, this.#closing.signal];
    if (this.shutdown) signals.push(this.shutdown);
    return AbortSignal.any(signals);
  }

  #view(): CliConnectorView {
    return { state: this.#state, ...(this.#login && this.#auth ? { auth: this.#auth } : {}) };
  }

  #queue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#operations.then(operation);
    this.#operations = next.catch(() => {});
    return next;
  }

  async #status(signal: AbortSignal): Promise<CliStatus> {
    signal.throwIfAborted();
    return await this.cli.present() ? this.vendor.status(this.cli.run, signal) : { state: 'none' };
  }

  #observe(status: CliStatus, notify = true): void {
    const previous = this.#state;
    if (status.state !== 'none' || this.#state !== 'needs_admin') this.#state = status.state;
    if (notify && previous !== 'connected' && this.#state === 'connected') this.onConnected?.();
  }

  view(): Promise<CliConnectorView> {
    return this.#queue(async () => {
      if (!this.#login) this.#observe(await this.#status(this.#signal(STATUS_TIMEOUT)));
      return this.#view();
    });
  }

  connect(mode: CliLoginMode): Promise<CliConnectorView> {
    return this.#queue(async () => {
      if (this.#login) return this.#view();
      const previous = this.#state;
      const abort = new AbortController();
      const signal = AbortSignal.any([abort.signal, this.#signal(LOGIN_TIMEOUT)]);
      signal.throwIfAborted();
      const update = (event: CliAuthProgress) => {
        this.#auth = event;
        this.emit(event);
      };
      this.#state = 'signing_in';
      const done = Promise.resolve().then(async () => {
        let connected = false;
        try {
          await this.cli.provision(signal);
          let status = await this.#status(signal);
          if (status.state !== 'connected') {
            const outcome = await this.vendor.login(this.cli.run, status, mode, signal, event => {
              this.#state = event.state === 'needs_admin' ? 'needs_admin' : 'signing_in';
              update(event);
            });
            if (outcome === 'needs_admin') {
              if (this.#state !== 'needs_admin') update({ state: 'needs_admin', step: 'authorize' });
              this.#state = 'needs_admin';
              return;
            }
            status = await this.#status(signal);
          }
          signal.throwIfAborted();
          if (status.state !== 'connected') throw new Error('The CLI did not report a connected account');
          this.#state = 'connected';
          connected = true;
          update({ state: 'succeeded', step: 'authorize' });
        } catch (error) {
          const step = this.#auth?.step ?? 'authorize';
          const cancelled = abort.signal.aborted || this.#closing.signal.aborted || this.shutdown?.aborted;
          const timedOut = error instanceof SignInExpiredError || (error instanceof DOMException && error.name === 'TimeoutError');
          this.#state = this.#state === 'needs_admin' ? 'needs_admin' : previous;
          if (cancelled) update({ state: 'cancelled', step });
          else if (this.#state !== 'needs_admin') {
            update({ state: 'failed', step, code: timedOut ? 'sign_in_expired' : 'sign_in_failed' });
          }
        } finally {
          this.#auth = undefined;
          this.#login = undefined;
          if (connected) this.onConnected?.();
        }
      });
      this.#login = { abort, done };
      return this.#view();
    });
  }

  cancel(): Promise<CliConnectorView> {
    return this.#queue(async () => {
      this.#login?.abort.abort();
      await this.#login?.done;
      return this.#view();
    });
  }

  disconnect(): Promise<CliConnectorView> {
    return this.#queue(async () => {
      this.#login?.abort.abort();
      await this.#login?.done;
      const signal = this.#signal(STATUS_TIMEOUT);
      if ((await this.#status(signal)).state !== 'none') await this.vendor.logout(this.cli.run, signal);
      this.#state = 'none';
      await this.onDisconnected?.();
      return this.#view();
    });
  }

  async #account(signal: AbortSignal): Promise<Account> {
    if (this.#login) throw new Error('Finish connector sign-in before using this connection.');
    const status = await this.#status(signal);
    this.#observe(status);
    if (status.state !== 'connected') throw new Error('Connect this account in Settings › Connections.');
    return status.account;
  }

  /** The connected vendor account key, or undefined while disconnected or signing in. */
  connectedAccount(): Promise<string | undefined> {
    return this.#queue(async () => {
      if (this.#login) return undefined;
      const status = await this.#status(this.#signal(STATUS_TIMEOUT));
      this.#observe(status, false);
      return status.state === 'connected' ? status.account.key : undefined;
    });
  }

  saved(input: Pick<CliSaveParams, 'artifactId' | 'format'>): Promise<StoredCliArtifact | undefined> {
    return this.#queue(async () => {
      if (this.#login) return undefined;
      const status = await this.#status(this.#signal(STATUS_TIMEOUT));
      this.#observe(status);
      return status.state === 'connected' ? this.artifacts.get(status.account.key, input) : undefined;
    });
  }

  save(input: CliSaveParams, options?: CliSaveOptions): Promise<StoredCliArtifact> {
    return this.#queue(async () => {
      const signal = this.#signal(OPERATION_TIMEOUT);
      const account = await this.#account(signal);
      if (options?.expectedAccount !== undefined && account.key !== options.expectedAccount) {
        throw new CliAutoSaveSkipped('Connector account changed before saving');
      }
      if (options?.enabled && !options.enabled()) {
        throw new CliAutoSaveSkipped('The Bot connector is off');
      }
      const existing = this.artifacts.get(account.key, input);
      if (options?.skipIfSavedRev && existing && existing.rev >= input.rev) {
        return existing;
      }
      await mkdir(this.scratchRoot, { recursive: true, mode: 0o700 });
      const cwd = await mkdtemp(path.join(this.scratchRoot, 'artifact-'));
      try {
        signal.throwIfAborted();
        if (options?.enabled && !options.enabled()) {
          throw new CliAutoSaveSkipped('The Bot connector is off');
        }
        let remote: SavedRemote;
        if (input.format === 'markdown') {
          remote = await this.vendor.document(this.cli.run, account, input, existing, cwd, signal);
        } else {
          const name = `${input.title}.${input.format}`;
          const file = `artifact.${input.format}`;
          await writeFile(path.join(cwd, file), input.content, { encoding: input.format === 'pdf' ? 'base64' : 'utf8', mode: 0o600 });
          signal.throwIfAborted();
          if (options?.enabled && !options.enabled()) {
            throw new CliAutoSaveSkipped('The Bot connector is off');
          }
          remote = await this.vendor.upload(this.cli.run, account, file, name, existing, cwd, signal);
        }
        // A completed remote write always keeps its receipt, even if the account, switch or Host state changed meanwhile.
        // Without the receipt the next save creates a second remote document.
        const stored: StoredCliArtifact = { ...remote, rev: input.rev };
        this.artifacts.put(account.key, input, stored);
        return stored;
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    });
  }

  /** Resolves the connected owner recipient id (e.g. Feishu `openId`), or undefined while disconnected or signing in. */
  connectedRecipient(signal?: AbortSignal): Promise<string | undefined> {
    return this.#queue(async () => {
      if (this.#login) return undefined;
      const effective = signal ? AbortSignal.any([signal, this.#signal(STATUS_TIMEOUT)]) : this.#signal(STATUS_TIMEOUT);
      const status = await this.#status(effective);
      this.#observe(status, false);
      return status.state === 'connected' ? status.account.recipient : undefined;
    });
  }

  /** Sends one bot message through a vendor CLI that supports Stage A bot push (Feishu only; DingTalk uses enterprise robot API). */
  sendBotMessage(input: { readonly userId: string; readonly idempotencyKey: string; readonly text: string }, signal: AbortSignal): Promise<CliResult> {
    return this.#queue(async () => {
      if (!this.vendor.send) throw new Error('This CLI connector does not support phone push.');
      const effective = AbortSignal.any([signal, this.#closing.signal, ...(this.shutdown ? [this.shutdown] : [])]);
      const account = await this.#account(effective);
      return this.vendor.send(this.cli.run, { ...account, recipient: input.userId }, {
        idempotencyKey: input.idempotencyKey,
        text: input.text,
      }, effective);
    });
  }

  async close(): Promise<void> {
    this.#closing.abort();
    await this.#login?.done;
    await this.#operations;
  }
}
