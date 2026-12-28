import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';

/**
 * Each runtime's own login program (ADR-066 D3), run by the device so the person never types a command. The program
 * opens the browser itself where it can, prints its link (and a one-time code for device sign-in), stores the sign-in
 * in its configuration directory and exits 0. The SDK never reads or stores the sign-in: it only watches the output.
 */
export const SIGN_IN_ARGS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  // Claude Code 2.x: opens claude.ai, takes the browser's callback, and asks for a pasted code when it cannot.
  claude: Object.freeze(['auth', 'login', '--claudeai']),
  // Codex: opens auth.openai.com with a localhost callback.
  codex: Object.freeze(['login']),
  // agy 1.5.x: its only sign-in flag; Google sign-in, then it exits.
  agy: Object.freeze(['acp', '--login']),
});

/** The sign-in pages each login program may send the person to: only a link on its runtime's list is reported. */
export const SIGN_IN_ORIGINS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  claude: Object.freeze(['https://claude.ai', 'https://console.anthropic.com', 'https://platform.claude.com']),
  codex: Object.freeze(['https://auth.openai.com']),
  agy: Object.freeze(['https://accounts.google.com']),
});

export const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
/** Enough for a login program's banner, link and prompts; later output is not read. */
const OUTPUT_MAX = 64 * 1024;
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
// Only a link the program has finished printing (whitespace or a quote after it): output arrives in chunks.
const URL_PATTERN = /https:\/\/[^\s"'<>`]+(?=[\s"'<>`])/g;
const USER_CODE = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/;
const ASKS_FOR_CODE = /paste\s+(?:the\s+)?(?:auth(?:orization)?\s+)?code|enter\s+(?:the\s+)?(?:auth(?:orization)?\s+)?code/i;

/** A link a login program printed, admitted only as plain https on its runtime's sign-in origins. */
export function signInUrl(target: string, origins: readonly string[]): string | null {
  if (!URL.canParse(target)) return null;
  const url = new URL(target);
  return url.protocol === 'https:' && !url.username && !url.password && origins.includes(url.origin) ? url.href : null;
}

/**
 * Where one sign-in stands: `starting` until the login program prints its link, `waiting` while the person signs in
 * in the browser, `verifying` after they pasted a code, then `signedIn`, `failed` or `cancelled`.
 */
export type SignInPhase = 'starting' | 'waiting' | 'verifying' | 'signedIn' | 'failed' | 'cancelled';

/** Why a sign-in failed: `not_installed`, `timeout`, `exited`, `no_link`, `duplicate` (already added) or `no_identity`. */
export type SignInError = 'not_installed' | 'timeout' | 'exited' | 'no_link' | 'duplicate' | 'no_identity';

export interface SignInView {
  readonly sessionId: string;
  readonly runtime: string;
  /**
   * The account this sign-in is for: null for the runtime's own default sign-in, a managed account's id, or, for
   * "add another account", absent until the sign-in succeeded and the account was added.
   */
  readonly accountId?: string | null;
  readonly phase: SignInPhase;
  /** The sign-in page, once the login program printed it; always on the runtime's {@link SIGN_IN_ORIGINS}. */
  readonly url?: string;
  /** A one-time code the person types on that page (device sign-in). */
  readonly userCode?: string;
  /** The program asks for a code the browser shows when it cannot hand the sign-in back by itself. */
  readonly needsCode?: boolean;
  /** When the device gives up waiting (ISO time). */
  readonly expiresAt: string;
  readonly error?: SignInError;
}

export type SignInChange =
  | ({ readonly ok: true } & SignInView)
  | { readonly ok: false; readonly code: 'not_installed' | 'unsupported' | 'no_session' | 'busy' | 'account_not_found'; readonly message: string };

/** The part of a child process a sign-in uses; tests pass a fake. */
export interface SignInProcess {
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly stdin: Writable | null;
  once(event: 'exit', listener: (code: number | null) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type SignInSpawn = (command: string, args: readonly string[], env: Readonly<Record<string, string>>) => SignInProcess;

const spawnLogin: SignInSpawn = (command, args, env) =>
  spawn(command, [...args], { env: { ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

/** What one sign-in runs: the program, its environment, and what to do once it exits 0. */
export interface SignInLaunch {
  readonly runtime: string;
  /** The slot this sign-in holds: one running sign-in per slot (`<runtime>` default, `<runtime>:<id>`, `<runtime>:new`). */
  readonly slot: string;
  readonly accountId?: string | null;
  readonly executable: string;
  readonly env: Readonly<Record<string, string>>;
  /** Runs after the program exited 0: returns an error to fail the sign-in, or the account it signed in to. */
  completed(): Promise<{ readonly error: SignInError } | { readonly accountId: string | null }>;
  /** Runs once a sign-in failed or was cancelled (a new account's directory is removed). */
  abandoned(): Promise<void>;
}

interface Session {
  view: SignInView;
  readonly launch: SignInLaunch;
  readonly child: SignInProcess;
  readonly timer: ReturnType<typeof setTimeout>;
  output: string;
  ended: boolean;
  /** The program exited 0 and the account is being read and recorded: no cancel or timeout from here. */
  completing: boolean;
}

export interface SignInSessionsOptions {
  changed(): void;
  spawn?: SignInSpawn;
  timeoutMs?: number;
  now?: () => number;
}

/** The device's running sign-ins: at most one per slot, the latest kept per slot for the view. */
export class SignInSessions {
  readonly #options: SignInSessionsOptions;
  readonly #latest = new Map<string, Session>();

  constructor(options: SignInSessionsOptions) {
    this.#options = options;
  }

  /** The latest sign-in of `slot` this daemon run, or null. */
  latest(slot: string): SignInView | null {
    return this.#latest.get(slot)?.view ?? null;
  }

  /** The running sign-in of `slot`, if one is. */
  running(slot: string): SignInView | undefined {
    const session = this.#latest.get(slot);
    return session !== undefined && !session.ended ? session.view : undefined;
  }

  start(launch: SignInLaunch): SignInChange {
    const args = SIGN_IN_ARGS[launch.runtime];
    if (args === undefined) return { ok: false, code: 'unsupported', message: `${launch.runtime} has no sign-in the app can run` };
    const active = this.running(launch.slot);
    if (active !== undefined) return { ok: true, ...active };
    const now = this.#options.now?.() ?? Date.now();
    const timeoutMs = this.#options.timeoutMs ?? SIGN_IN_TIMEOUT_MS;
    let child: SignInProcess;
    try {
      child = (this.#options.spawn ?? spawnLogin)(launch.executable, args, launch.env);
    } catch {
      void launch.abandoned();
      return { ok: false, code: 'not_installed', message: `${launch.runtime} could not start` };
    }
    const session: Session = {
      view: {
        sessionId: randomUUID(), runtime: launch.runtime, phase: 'starting', expiresAt: new Date(now + timeoutMs).toISOString(),
        ...(launch.accountId === undefined ? {} : { accountId: launch.accountId }),
      },
      launch,
      child,
      timer: setTimeout(() => { if (!session.completing) this.#end(session, 'failed', 'timeout'); }, timeoutMs),
      output: '',
      ended: false,
      completing: false,
    };
    session.timer.unref?.();
    this.#latest.set(launch.slot, session);
    const read = (chunk: Buffer | string) => this.#read(session, String(chunk));
    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    // A login program that exits before reading a pasted code must not crash the daemon on EPIPE.
    child.stdin?.on('error', () => {});
    child.once('error', () => this.#end(session, 'failed', 'not_installed'));
    child.once('exit', code => {
      if (session.ended) return;
      if (code !== 0) {
        this.#end(session, 'failed', session.view.url === undefined ? 'no_link' : 'exited');
        return;
      }
      session.completing = true;
      clearTimeout(session.timer);
      void session.launch.completed().then(
        result => 'error' in result ? this.#end(session, 'failed', result.error) : this.#end(session, 'signedIn', undefined, result.accountId),
        () => this.#end(session, 'failed', 'no_identity'),
      );
    });
    this.#options.changed();
    return { ok: true, ...session.view };
  }

  cancel(sessionId: string): SignInChange {
    const session = this.#find(sessionId);
    if (session === undefined) return { ok: false, code: 'no_session', message: 'No sign-in with that id is running' };
    if (session.completing) return { ok: false, code: 'busy', message: 'The sign-in is finishing' };
    this.#end(session, 'cancelled');
    return { ok: true, ...session.view };
  }

  /** Hands the code the browser showed to the login program, which then finishes the sign-in. */
  submitCode(sessionId: string, code: string): SignInChange {
    const session = this.#find(sessionId);
    if (session === undefined) return { ok: false, code: 'no_session', message: 'No sign-in with that id is running' };
    if (session.view.phase !== 'waiting') return { ok: false, code: 'busy', message: 'The sign-in is not waiting for a code' };
    session.child.stdin?.write(`${code.trim()}\n`);
    session.view = { ...session.view, phase: 'verifying' };
    this.#options.changed();
    return { ok: true, ...session.view };
  }

  /** Stops every running login program (daemon shutdown). */
  close(): void {
    for (const session of this.#latest.values()) if (!session.completing) this.#end(session, 'cancelled');
  }

  #find(sessionId: string): Session | undefined {
    for (const session of this.#latest.values()) {
      if (session.view.sessionId === sessionId && !session.ended) return session;
    }
    return undefined;
  }

  #read(session: Session, chunk: string): void {
    if (session.ended || session.output.length >= OUTPUT_MAX) return;
    session.output = (session.output + chunk.replace(ANSI, '')).slice(0, OUTPUT_MAX);
    const origins = SIGN_IN_ORIGINS[session.view.runtime] ?? [];
    const url = session.view.url ?? [...session.output.matchAll(URL_PATTERN)]
      .map(match => signInUrl(match[0].replace(/[.,;:)\]]+$/, ''), origins))
      .find((href): href is string => href !== null);
    const userCode = session.view.userCode ?? (url === undefined ? undefined : USER_CODE.exec(session.output)?.[1]);
    const needsCode = session.view.needsCode === true || ASKS_FOR_CODE.test(session.output);
    const next: SignInView = {
      ...session.view,
      ...(url === undefined ? {} : { url }),
      ...(userCode === undefined ? {} : { userCode }),
      ...(needsCode ? { needsCode: true } : {}),
      phase: session.view.phase === 'starting' && url !== undefined ? 'waiting' : session.view.phase,
    };
    if (JSON.stringify(next) === JSON.stringify(session.view)) return;
    session.view = next;
    this.#options.changed();
  }

  #end(session: Session, phase: 'signedIn' | 'failed' | 'cancelled', error?: SignInError, accountId?: string | null): void {
    if (session.ended) return;
    session.ended = true;
    clearTimeout(session.timer);
    if (phase !== 'signedIn') {
      session.child.kill();
      void session.launch.abandoned().catch(() => {});
    }
    const { error: _previous, ...view } = session.view;
    session.view = {
      ...view,
      phase,
      ...(phase === 'failed' && error !== undefined ? { error } : {}),
      ...(accountId === undefined ? {} : { accountId }),
    };
    this.#options.changed();
  }
}
