import { executor, type Executor } from '@byok-sdk/kernel';
import type {
  Descriptor,
  Found,
  Launch,
  OpenError,
  Runtime,
  UnavailableCause,
} from '@byok-sdk/runtime';
import type { RuntimeAccounts } from './accounts/runtime-accounts.js';
import type { Providers } from './providers.js';

/**
 * Permission consent for runtimes on this device. Per #3610, `Consent.Only`
 * is NOT switched on here: consent remains device-wide (`nobody | everybody`).
 */
export type Consent = 'nobody' | 'everybody';

export interface Candidate {
  readonly runtime: Runtime;
  readonly executable?: string;
}

export interface ScanEntry {
  readonly id: Executor;
  readonly descriptor: Descriptor;
  readonly found?: Found;
  readonly unavailable?: UnavailableCause;
  readonly reason?: string;
}

export interface Scan {
  readonly entries: readonly ScanEntry[];
}

export interface Refusal {
  readonly code?: string;
  readonly cause?: UnavailableCause;
  readonly reason: string;
  readonly retryable: boolean;
}

export interface Chosen {
  readonly runtime: Runtime;
  readonly launch: Launch;
  readonly descriptor: Descriptor;
}

export interface RuntimesOptions {
  readonly candidates: readonly Candidate[];
  readonly providers: Providers;
  readonly accounts?: RuntimeAccounts;
  readonly consent?: Consent;
}

function emptyLaunch(): Launch {
  return {
    cwd: '',
    scratch: '',
    state: '',
    env: {},
    subscription: false,
    mcpServers: [],
    readOnly: false,
    withoutAsking: false,
    images: false,
    skills: [],
  };
}

/**
 * Holds the runtime candidates configured by the product (never imported from
 * `@byok-sdk/worker`), scans them via `Runtime.probe`, and applies device-wide
 * consent without enabling `Consent.Only` or `withOwnRules` (#3610).
 */
export class Runtimes {
  readonly #candidates: readonly Candidate[];
  readonly #providers: Providers;
  readonly #accounts: RuntimeAccounts | undefined;
  #consent: Consent;

  constructor(options: RuntimesOptions) {
    const seen = new Set<string>();
    for (const candidate of options.candidates) {
      const id = candidate.runtime.descriptor().id;
      if (seen.has(id)) {
        throw new Error(`duplicate runtime candidate id: ${id}`);
      }
      seen.add(id);
    }
    this.#candidates = [...options.candidates];
    this.#providers = options.providers;
    this.#accounts = options.accounts;
    this.#consent = options.consent ?? 'nobody';
  }

  static new(candidates: readonly Candidate[], providers: Providers): Runtimes {
    return new Runtimes({ candidates, providers });
  }

  get candidates(): readonly Candidate[] {
    return this.#candidates;
  }

  get providers(): Providers {
    return this.#providers;
  }

  get accounts(): RuntimeAccounts | undefined {
    return this.#accounts;
  }

  get consent(): Consent {
    return this.#consent;
  }

  withConsent(consent: Consent): Runtimes {
    return new Runtimes({
      candidates: this.#candidates,
      providers: this.#providers,
      accounts: this.#accounts,
      consent,
    });
  }

  /** Probes every candidate using the `Runtime` contract and returns a structured {@link Scan}. */
  async scan(): Promise<Scan> {
    const entries: ScanEntry[] = [];
    for (const candidate of this.#candidates) {
      const descriptor = candidate.runtime.descriptor();
      const id = executor(descriptor.id);
      const launch: Launch = {
        ...emptyLaunch(),
        ...(candidate.executable === undefined ? {} : { executable: candidate.executable }),
      };
      try {
        const found = await candidate.runtime.probe(launch);
        entries.push({ id, descriptor, found });
      } catch (error) {
        const openError = error as Partial<OpenError>;
        entries.push({
          id,
          descriptor,
          ...(openError.cause === undefined ? {} : { unavailable: openError.cause as UnavailableCause }),
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { entries };
  }

  /**
   * Selects a runtime candidate by id (or first available when omitted),
   * enforcing device-wide `consent` and refusing unknown/unavailable runtimes.
   */
  choose(runtimeId: string | undefined, launch: Launch): Chosen | Refusal {
    if (this.#consent === 'nobody' && launch.withoutAsking) {
      return {
        reason: 'device consent does not allow running without asking',
        retryable: false,
      };
    }
    const candidate = runtimeId === undefined
      ? this.#candidates[0]
      : this.#candidates.find((item) => item.runtime.descriptor().id === runtimeId);
    if (candidate === undefined) {
      return {
        reason: runtimeId === undefined ? 'no runtime candidate is configured' : `runtime ${runtimeId} is not configured`,
        retryable: false,
      };
    }
    const descriptor = candidate.runtime.descriptor();
    return {
      runtime: candidate.runtime,
      descriptor,
      launch: candidate.executable === undefined || launch.executable !== undefined
        ? launch
        : { ...launch, executable: candidate.executable },
    };
  }

  /** Returns the candidate runtime implementing `prepare`, if configured. */
  preparer(runtimeId: string): Runtime | undefined {
    const candidate = this.#candidates.find((item) => item.runtime.descriptor().id === runtimeId);
    return candidate?.runtime.prepare === undefined ? undefined : candidate.runtime;
  }
}
