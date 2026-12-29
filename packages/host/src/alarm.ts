import type { Clock, News } from '@byok-sdk/store';

/** How long work that came due on its own can wait, and how long one that failed waits. */
const PAUSE_MS = 5_000;
/** Work that is due stays due while an advance goes on elsewhere. */
const AT_ONCE_MS = 10;
/** After something was written. A busy device writes many times a second. */
const SOON_MS = 50;

/** Something that has work to do at times that it knows itself, for example `Runs` or `Actions`. */
export interface Waking {
  /** When there is something to do next, in milliseconds since 1970. It can lie in the past. */
  nextWake(): Promise<bigint | null>;
  /** Does everything that is due, and tells what failed. */
  advance(now: bigint): Promise<readonly { readonly error: unknown }[]>;
}

/**
 * Wakes each source on its time, and soon after something was written. One that fails holds no other one up, and is asked
 * again after a pause, whatever is written meanwhile: a source can write before it fails.
 */
export class Alarm {
  readonly #clock: Clock;
  readonly #onError: (error: unknown) => void;
  readonly #listen: (() => Promise<News>) | undefined;
  readonly #stops = new Set<() => Promise<void>>();
  #isClosed = false;

  /** The alarm goes on when `onError` throws. `listen` tells of the next write; without it only the time counts. */
  constructor(clock: Clock, onError: (error: unknown) => void, listen?: () => Promise<News>) {
    this.#clock = clock;
    this.#onError = onError;
    this.#listen = listen;
  }

  add(source: Waking): void {
    if (this.#isClosed) throw new Error('The alarm is closed.');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let news: News | undefined;
    let pass: Promise<void> = Promise.resolve();
    const ringIn = (wait: number): void => {
      clearTimeout(timer);
      timer = setTimeout(ring, wait);
      timer.unref();
    };
    const round = async (): Promise<void> => {
      news?.close();
      // Before the source is asked, so that what is written meanwhile counts.
      const heard = news = await this.#hear();
      const wait = await this.#pass(source);
      if (this.#isClosed) return;
      ringIn(wait ?? PAUSE_MS);
      if (wait === null) return;
      void heard?.arrived.then(() => {
        if (!this.#isClosed && news === heard) ringIn(Math.min(wait, SOON_MS));
      });
    };
    const ring = (): void => {
      pass = round();
    };
    this.#stops.add(async () => {
      clearTimeout(timer);
      await pass;
      news?.close();
    });
    ring();
  }

  /** Waits for what goes on. Nothing starts after it. */
  async close(): Promise<void> {
    this.#isClosed = true;
    await Promise.all([...this.#stops].map((stop) => stop()));
  }

  async #hear(): Promise<News | undefined> {
    try {
      return await this.#listen?.();
    } catch (error) {
      this.#tell(error);
      return undefined;
    }
  }

  /** How long to wait for the next one. `null` when something failed. */
  async #pass(source: Waking): Promise<number | null> {
    const now = BigInt(this.#clock.now().getTime());
    try {
      const next = await source.nextWake();
      if (next === null) return PAUSE_MS;
      if (next > now) return Math.min(PAUSE_MS, Number(next - now));
      const failed = await source.advance(now);
      for (const { error } of failed) this.#tell(error);
      return failed.length > 0 ? null : AT_ONCE_MS;
    } catch (error) {
      this.#tell(error);
      return null;
    }
  }

  #tell(error: unknown): void {
    try {
      this.#onError(error);
    } catch {
      // Nobody else can hear of it.
    }
  }
}
