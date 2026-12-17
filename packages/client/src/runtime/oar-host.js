// Thin host-seam bridge so adapters and readers bind owned processes, env, and hooks into vendored OAR.
export { runWithByokOarHost, currentByokHost, requireByokHost } from '../../vendor/oar/shared/byok-host.js';
