import type { DaemonConfig } from './create-daemon.js';
import type { TaskRunnerOfferOptions } from './task-runner/deps.js';

/**
 * Translates the Stage-C public `DaemonOfferOptions.cloudflareCli` field into the
 * device core's generic per-offer `cliSkills` list so `task-runner/*` carries no
 * product-specific CLI naming.
 */
export function adaptDaemonOfferOptions(
  resolve: DaemonConfig['resolveOfferOptions'],
): ((offer: Parameters<NonNullable<DaemonConfig['resolveOfferOptions']>>[0]) => TaskRunnerOfferOptions | undefined) | undefined {
  if (resolve === undefined) return undefined;
  return offer => {
    const raw = resolve(offer);
    if (raw === undefined) return undefined;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw as TaskRunnerOfferOptions;
    const { cloudflareCli, ...rest } = raw;
    if (cloudflareCli === undefined) return rest;
    return { ...rest, cliSkills: [cloudflareCli] };
  };
}
