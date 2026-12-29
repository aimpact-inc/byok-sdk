/** The Host of one product in a process of Node. */
export { Alarm } from './alarm.js';
export type { Waking } from './alarm.js';
export { openEmbeddedHost } from './embedded.js';
export type { EmbeddedHost, EmbeddedHostOptions, EmbeddedHostStats } from './embedded.js';
export type { UploadInputImage } from './embedded-input-images.js';
export { listenLoopback } from './loopback.js';
export type {
  LoopbackHandler,
  LoopbackListener,
  LoopbackListenerOptions,
  LoopbackPortStore,
} from './loopback.js';
export type { HostMcpTaskContextOptions } from './task-assertion.js';
