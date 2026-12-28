import * as openCode from './opencode/relay.mjs';

// Private lazy entry (`#byok-npm-child`): what a compiled Host runs when it re-enters itself for an npm OAR runtime.
export { runAcpRelay } from './npm-acp/relay.js';
export { runNpmReader } from './npm-reader-run.js';
export const runOpenCodeRelay: () => Promise<void> = openCode.runOpenCodeRelay;
