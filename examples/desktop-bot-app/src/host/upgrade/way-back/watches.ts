/** The watches of this version, for `phase.ts`. For 0.57.1 `run.mjs` puts `watches-0.57.1.mjs` in its place. */
import type { HostCompositionOptions } from '../../compose.ts';
import { createWatchPlugin } from '../../watch/plugin.ts';
import { WATCH_PARTS } from './worker.ts';

export const watches: Pick<HostCompositionOptions, 'watchPlugin'> = { watchPlugin: createWatchPlugin(WATCH_PARTS) };
