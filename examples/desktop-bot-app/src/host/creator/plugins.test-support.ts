/**
 * Test infrastructure only (#3412): the installed plugins' side of Creator, keeping what Creator offered, withdrew and
 * counted, for tests that run a Creator without a plugin service.
 */
import type { CreatorMetric, CreatorPlugins, PluginDraftOffer, PluginDraftOfferResult } from '../plugins/service.ts';

export interface RecordedCreatorPlugins {
  readonly port: CreatorPlugins;
  readonly offers: PluginDraftOffer[];
  readonly withdrawn: string[];
  readonly counts: CreatorMetric[];
}

/** Every offer is answered with `answer`, an install by default. */
export function recordedCreatorPlugins(answer: PluginDraftOfferResult = { ok: true, outcome: 'install' }): RecordedCreatorPlugins {
  const offers: PluginDraftOffer[] = [];
  const withdrawn: string[] = [];
  const counts: CreatorMetric[] = [];
  return {
    offers, withdrawn, counts,
    port: {
      offer: async offer => {
        offers.push(offer);
        return answer;
      },
      withdraw: session => { withdrawn.push(session); },
      count: async metric => { counts.push(metric); },
    },
  };
}
