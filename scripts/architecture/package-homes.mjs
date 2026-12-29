/**
 * The home of each source file: every Rust-aligned package maps 1:1 to its own
 * directory after Stage E (#3526). Non-shipped test/benchmark harnesses stay
 * explicitly marked under `checks`, and product packages stay under `product`.
 */
export const homes = {
  kernel: {
    kernel: [''],
  },
  wire: {
    wire: [''],
  },
  platform: {
    platform: [''],
  },
  runtime: {
    runtime: [''],
  },
  store: {
    store: [''],
  },
  worker: {
    worker: [''],
  },
  device: {
    device: [''],
  },
  host: {
    host: [''],
  },
  'bot-collaboration': {
    'bot-collaboration': [''],
  },
  cli: {
    cli: [''],
  },
  'market-data': {
    product: [''],
  },
  'watch-worker': {
    product: [''],
  },
  conformance: {
    checks: [''],
  },
  testkit: {
    checks: [''],
  },
};
