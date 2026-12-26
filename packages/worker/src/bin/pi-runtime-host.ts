/** Private, independently emitted runtime artifact. Root imports it only on Pi dispatch. */
export { runPiRpcHost, type PiRpcHostConfig } from './pi-rpc-host.js';
export { openPreparedMemoryCall, parsePreparedExpectedModel, runPiPreparedHost } from './pi-prepared-host.js';
export { runPiDurableHost } from './pi-durable-host.js';
// #1927: a Bun background runner re-entry seeds its graph through this seam, so the root entry does not carry the materializer.
export { usePiJitiSeed } from '../adapters/pi/jiti-seed.mjs';
export { createPreparedGate, registerPreparedProvider } from '../adapters/pi/prepared-session.js';
