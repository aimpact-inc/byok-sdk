/** When the Host works: at the alarm of its clock, and after a request that brought new work. */
import { type AlarmStorage, type DurableObjectState, type Env, type ExecutionContext, clockMs, logFailure } from './env';
import { Host, type HostOptions } from './host';

/** The one clock of the deployment. */
const CLOCK_NAME = 'deployment';
/** The shortest time between two alarms that nobody asked for. After a failure it is longer, so that nothing fails in a loop. */
const GAP_MS = 1_000;
const GAP_AFTER_FAILURE_MS = 5_000;

/** Where a test reaches in. The Worker itself gives none of them. */
export interface Seams {
  readonly store?: HostOptions['store'];
  /** Decides whether a pass happens, and how often. */
  readonly pass?: (cause: 'alarm' | 'request', pass: () => Promise<void>) => Promise<void>;
}

/**
 * The clock of the Host. It is a Durable Object, because its alarm is exact to the second and may work for 15 minutes. It
 * keeps nothing but the time of the next alarm: what there is to do is in Postgres.
 *
 * There is one alarm for all scopes, and two of its alarms never overlap.
 */
export class HostClock {
  readonly #storage: AlarmStorage;

  constructor({ storage }: DurableObjectState, private readonly env: Env, private readonly seams: Seams = {}) {
    this.#storage = storage;
  }

  /** `?at=<milliseconds since 1970>` asks for an alarm at this time or earlier. The answer says whether it changed the alarm. */
  async fetch(url: string | Request): Promise<Response> {
    const at = Number(new URL(typeof url === 'string' ? url : url.url).searchParams.get('at'));
    return Response.json({ moved: await this.#ringBy(at) });
  }

  /**
   * Does everything that is due. The next alarm is set before anything else, so an alarm that is cut off or lost is made up
   * for by the next one. A failure is logged and not thrown, because the platform gives up an alarm that throws again and
   * again.
   */
  async alarm(): Promise<void> {
    await this.#storage.setAlarm(Date.now() + clockMs(this.env));
    const pass = async () => {
      const next = await onHost(this.env, { store: this.seams.store }, async host => {
        const { failures, next: wake } = await host.work({ withActions: true });
        return wake === null ? null : Math.max(wake, Date.now() + (failures > 0 ? GAP_AFTER_FAILURE_MS : GAP_MS));
      });
      if (next !== null) await this.#ringBy(next);
    };
    try {
      await (this.seams.pass ? this.seams.pass('alarm', pass) : pass());
    } catch (error) {
      logFailure('an alarm', error);
    }
  }

  /** The alarm only ever moves forward, so a call for it that comes while an alarm works is not lost. */
  async #ringBy(at: number): Promise<boolean> {
    const set = await this.#storage.getAlarm();
    if (set !== null && set <= at) return false;
    await this.#storage.setAlarm(at);
    return true;
  }
}

/** Asks the clock for an alarm at this time or earlier. */
export async function ringBy(env: Env, at: number): Promise<boolean> {
  const clock = env.HOST_CLOCK.get(env.HOST_CLOCK.idFromName(CLOCK_NAME));
  const { moved } = await (await clock.fetch(`https://host-clock/?at=${at}`)).json() as { readonly moved: boolean };
  return moved;
}

/**
 * Does what a request brought, after its response, so that nobody waits for the alarm. Actions are left to the clock: see
 * {@link Host.work}. When this is lost or happens twice, nothing is lost and nothing happens twice.
 */
export function passAfter(env: Env, ctx: ExecutionContext, seams: Seams, before: (host: Host) => Promise<void> = async () => {}): void {
  const pass = async () => {
    const { failures, next } = await onHost(env, { store: seams.store }, async host => {
      await before(host).catch(error => logFailure('the preparation of the work after a request', error));
      return host.work({ withActions: false });
    });
    // After a failure the clock has its usual time.
    if (failures === 0 && next !== null && next < Date.now() + clockMs(env)) await ringBy(env, next);
  };
  ctx.waitUntil((seams.pass ? seams.pass('request', pass) : pass()).catch(error => logFailure('the work after a request', error)));
}

/** Opens a Host for `act` and closes it afterwards. */
export async function onHost<T>(env: Env, options: HostOptions, act: (host: Host) => Promise<T>): Promise<T> {
  const host = await Host.open(env, options);
  try {
    return await act(host);
  } finally {
    await host.close();
  }
}
