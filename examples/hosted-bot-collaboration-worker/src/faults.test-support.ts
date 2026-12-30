/** Faults that a test puts between the Host and its store, and between the clock and its passes. */
import { runConclusion } from '@byok-sdk/kernel';
import type { RunStore } from '@byok-sdk/store';
import type { Seams } from './clock';

/**
 * `drop-*` loses a pass after a request or at an alarm, and `double-*` makes two at once. `hang-*` prints a line and stops
 * right after a commit: `offer` after the one that gave a run to a device, `end` after the one that ended a run.
 */
export const FAULTS = ['drop-request', 'double-request', 'drop-alarm', 'double-alarm', 'hang-after-offer', 'hang-after-end'] as const;
/** Longer than any test waits before it kills the instance. */
const HANG_MS = 600_000;

/** @param names Of {@link FAULTS}, with commas between them. */
export function seamsOf(names: string | undefined): Seams {
  const faults = new Set(names ? names.split(',') : []);
  for (const fault of faults) if (!FAULTS.some(known => known === fault)) throw new Error(`Unknown H_FAULT ${fault}`);
  return {
    async pass(cause, pass) {
      if (faults.has(`drop-${cause}`)) {
        console.log(`[pass] ${cause} dropped`);
        return;
      }
      const id = crypto.randomUUID();
      const copies = faults.has(`double-${cause}`) ? 2 : 1;
      await Promise.all(Array.from({ length: copies }, async (_, index) => {
        await pass();
        console.log(`[pass] ${cause} ${id} ${index + 1}/${copies}`);
      }));
    },
    store: store => hanging(store, faults),
  };
}

/** The store, which stops after a commit that a fault names. */
function hanging(store: RunStore, faults: ReadonlySet<string>): RunStore {
  const stop = async (fault: typeof FAULTS[number], id: string) => {
    if (!faults.has(fault)) return;
    console.log(`[fault] ${fault} ${id}`);
    await new Promise(resolve => setTimeout(resolve, HANG_MS));
  };
  const commit: RunStore['commit'] = async (tenant, written) => {
    await store.commit(tenant, written);
    for (const { change: { started, runs } } of written.runs) {
      if (started) await stop('hang-after-offer', started.id);
      const over = runs.find(run => runConclusion(run) !== null);
      if (over) await stop('hang-after-end', over.submission.id);
    }
  };
  return new Proxy(store, {
    get(target, name) {
      if (name === 'commit') return commit;
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) as unknown : value;
    },
  });
}
