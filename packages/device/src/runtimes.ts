import { executor, type Executor } from '@byok-sdk/kernel';
import type {
  Descriptor,
  Found,
  Launch,
  OpenError,
  Brain,
  UnavailableCause,
} from '@byok-sdk/brain';
import type { BrainAccounts } from './accounts/runtime-accounts.js';
import type { Providers } from './providers.js';

/**
 * Permission consent for brains on this device. Per #3610, `Consent.Only`
 * is NOT switched on here: consent remains device-wide (`nobody | everybody`).
 */
export type Consent = 'nobody' | 'everybody';

export interface Candidate {
  readonly brain: Brain;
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
  readonly brain: Brain;
  readonly launch: Launch;
  readonly descriptor: Descriptor;
}

export interface BrainsOptions {
  readonly candidates: readonly Candidate[];
  readonly providers: Providers;
  readonly accounts?: BrainAccounts;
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
 * Holds the brain candidates configured by the product (never imported from
 * `@byok-sdk/worker`), scans them via `Brain.probe`, and applies device-wide
 * consent without enabling `Consent.Only` or `withOwnRules` (#3610).
 */
export class Brains {
  readonly #candidates: readonly Candidate[];
  readonly #providers: Providers;
  readonly #accounts: BrainAccounts | undefined;
  #consent: Consent;

  constructor(options: BrainsOptions) {
    const seen = new Set<string>();
    for (const candidate of options.candidates) {
      const id = candidate.brain.descriptor().id;
      if (seen.has(id)) {
        throw new Error(`duplicate brain candidate id: ${id}`);
      }
      seen.add(id);
    }
    this.#candidates = [...options.candidates];
    this.#providers = options.providers;
    this.#accounts = options.accounts;
    this.#consent = options.consent ?? 'nobody';
  }

  static new(candidates: readonly Candidate[], providers: Providers): Brains {
    return new Brains({ candidates, providers });
  }

  get candidates(): readonly Candidate[] {
    return this.#candidates;
  }

  get providers(): Providers {
    return this.#providers;
  }

  get accounts(): BrainAccounts | undefined {
    return this.#accounts;
  }

  get consent(): Consent {
    return this.#consent;
  }

  withConsent(consent: Consent): Brains {
    return new Brains({
      candidates: this.#candidates,
      providers: this.#providers,
      accounts: this.#accounts,
      consent,
    });
  }

  /** Probes every candidate using the `Brain` contract and returns a structured {@link Scan}. */
  async scan(): Promise<Scan> {
    const entries: ScanEntry[] = [];
    for (const candidate of this.#candidates) {
      const descriptor = candidate.brain.descriptor();
      const id = executor(descriptor.id);
      const launch: Launch = {
        ...emptyLaunch(),
        ...(candidate.executable === undefined ? {} : { executable: candidate.executable }),
      };
      try {
        const found = await candidate.brain.probe(launch);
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
   * Selects a brain candidate by id (or first available when omitted),
   * enforcing device-wide `consent` and refusing unknown/unavailable brains.
   */
  choose(brainId: string | undefined, launch: Launch): Chosen | Refusal {
    if (this.#consent === 'nobody' && launch.withoutAsking) {
      return {
        reason: 'device consent does not allow running without asking',
        retryable: false,
      };
    }
    const candidate = brainId === undefined
      ? this.#candidates[0]
      : this.#candidates.find((item) => item.brain.descriptor().id === brainId);
    if (candidate === undefined) {
      return {
        reason: brainId === undefined ? 'no brain candidate is configured' : `brain ${brainId} is not configured`,
        retryable: false,
      };
    }
    const descriptor = candidate.brain.descriptor();
    return {
      brain: candidate.brain,
      descriptor,
      launch: candidate.executable === undefined || launch.executable !== undefined
        ? launch
        : { ...launch, executable: candidate.executable },
    };
  }

  /** Returns the candidate brain implementing `prepare`, if configured. */
  preparer(brainId: string): Brain | undefined {
    const candidate = this.#candidates.find((item) => item.brain.descriptor().id === brainId);
    return candidate?.brain.prepare === undefined ? undefined : candidate.brain;
  }
}
