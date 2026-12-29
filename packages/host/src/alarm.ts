import type { Clock } from '@byok-sdk/store';

/** How long work that came due on its own can wait, and how long one that failed waits. */
const PAUSE_MS = 5_000;
/** Work that is due stays due while an advance goes on elsewhere. */
const AT_ONCE_MS = 10;

/** Something that has work to do at times that it knows itself, for example `Runs` or `Actions`. */
export interface Waking {
  /** When there is something to do next, in milliseconds since 1970. It can lie in the past. */
  nextWake(): Promise<bigint | null>;
  /** Does everything that is due, and tells what failed. */
  advance(now: bigint): Promise<readonly { readonly error: unknown }[]>;
}

/** Wakes each source on its time. One that fails holds no other one up, and is asked again after a pause. */
export class Alarm {
  readonly #stops = new Set<() => Promise<void>>();
  #isClosed = false;

  /** The alarm goes on when `onError` throws. */
  constructor(private readonly clock: Clock, private readonly onError: (error: unknown) => void) {}

  add(source: Waking): void {
    if (this.#isClosed) throw new Error('The alarm is closed.');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pass: Promise<void> = Promise.resolve();
    const ring = (): void => {
      pass = this.#pass(source).then((wait) => {
        if (this.#isClosed) return;
        timer = setTimeout(ring, wait);
        timer.unref();
      });
    };
    this.#stops.add(() => {
      clearTimeout(timer);
      return pass;
    });
    ring();
  }

  /** Waits for what goes on. Nothing starts after it. */
  async close(): Promise<void> {
    this.#isClosed = true;
    await Promise.all([...this.#stops].map((stop) => stop()));
  }

  /** How long to wait for the next one. */
  async #pass(source: Waking): Promise<number> {
    const now = BigInt(this.clock.now().getTime());
    try {
      const next = await source.nextWake();
      if (next === null) return PAUSE_MS;
      if (next > now) return Math.min(PAUSE_MS, Number(next - now));
      const failed = await source.advance(now);
      for (const { error } of failed) this.#tell(error);
      return failed.length > 0 ? PAUSE_MS : AT_ONCE_MS;
    } catch (error) {
      this.#tell(error);
      return PAUSE_MS;
    }
  }

  #tell(error: unknown): void {
    try {
      this.onError(error);
    } catch {
      // Nobody else can hear of it.
    }
  }
}
